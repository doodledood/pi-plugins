// Fleet-wide hybrid Slack inbox trigger for Pi bots.
//
// Architecture ("capture all, pay only for signal, zero middleman routing"):
//   1. Fleet poll lease: install this trigger on any/all bots (e.g. chief-of-staff, specialists)
//      with `fleetLease: true` (plus an internal lock as defense-in-depth). Only one poll runs
//      per interval across all open bots; if one tab closes, another open bot takes over.
//   2. Hybrid capture (zero LLM tokens):
//      - Slack MCP `to:me` (all incoming 1:1 DMs & Group DMs, incl. DM thread replies)
//      - Slack MCP `<@ownerUserId>` (all direct @mentions across public, private, Slack Connect, threads)
//      - Slack MCP tracked active threads the owner posted in (polled every N ticks)
//      - Optional local macOS Notification Center DB (`usernoted`) for followed threads, @here/@channel, keywords
//      - Self-reply check (`from:<@ownerUserId>`) to suppress threads the owner already replied to live
//        and to track threads where 🤖 already participated on their behalf
//      - Dedup against every bot's `slack-watches.json` so explicitly watched threads never double-fire
//   3. 100% rolling local audit log (`_shared/state/slack-inbox.jsonl`) at $0.
//   4. Deterministic noise filter + burst debounce/coalescing at $0.
//   5. Optional single batched stateless triage + direct bot routing via a fast model configured in
//      `slack-inbox.config.json`.
//   6. Direct delivery to target bot (`ctx.emit` if self, or `ctx.sendToBot` / atomic `inbox/`
//      envelope if another online bot — zero coordinator wake for specialist messages; urgent
//      fallback if offline).

import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const DEFAULT_BOTS_ROOT = join(homedir(), ".pi", "agent", "bots");
const DEFAULT_USERNOTED_DB = join(
  homedir(),
  "Library",
  "Group Containers",
  "group.com.apple.usernoted",
  "db2",
  "db",
);
const LOCK_STALE_MS = 180_000;
const SEEN_RETENTION_MS = 24 * 60 * 60 * 1000;
const SEARCH_OVERLAP_SEC = 60;
const BOT_PARTICIPATED_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

let inboxSeq = 0;

// ---------------------------------------------------------------------------
// Timestamp & formatting helpers
// ---------------------------------------------------------------------------

export function compareSlackTs(a, b) {
  const [aSec = "0", aFrac = "0"] = String(a || "0").split(".");
  const [bSec = "0", bFrac = "0"] = String(b || "0").split(".");
  const secDiff = Number(aSec) - Number(bSec);
  if (secDiff !== 0) return secDiff;
  return Number(aFrac.padEnd(6, "0")) - Number(bFrac.padEnd(6, "0"));
}

export function slackTsToMs(ts) {
  const n = Number(ts);
  return Number.isFinite(n) && n > 0 ? Math.floor(n * 1000) : 0;
}

export function isRobotPrefixed(text) {
  return /^\s*(?::robot_face:|🤖)/u.test(String(text || ""));
}

export function hasBotParticipated(messages, ownerUserId) {
  if (!Array.isArray(messages) || !ownerUserId) return false;
  return messages.some(
    (m) => m && m.senderId === ownerUserId && isRobotPrefixed(m.text),
  );
}

export function makeConvKey(channelId, threadTs) {
  return `${channelId}:${threadTs || "root"}`;
}

export function buildSlackPermalink(workspaceUrl, channelId, ts, threadTs = "") {
  const base = String(workspaceUrl || "").trim().replace(/\/+$/, "");
  if (!base || !channelId || !ts) return "";
  const suffix =
    threadTs && threadTs !== ts ? `?thread_ts=${threadTs}&cid=${channelId}` : "";
  return `${base}/archives/${channelId}/p${String(ts).replace(".", "")}${suffix}`;
}

export function extractThreadTsFromPermalink(permalink) {
  if (!permalink) return "";
  try {
    const u = new URL(permalink);
    const t = u.searchParams.get("thread_ts");
    if (t && /^\d{10}\.\d{6}$/.test(t)) return t;
  } catch {
    const m = String(permalink).match(/thread_ts=(\d{10}\.\d{6})/);
    if (m) return m[1];
  }
  return "";
}

function unquoteSlackLines(lines) {
  return lines
    .map((line) => (line.startsWith("> ") ? line.slice(2) : line === ">" ? "" : line))
    .join("\n")
    .trim();
}

export function unwrapSlackMcpPayload(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed?.results === "string") return parsed.results;
      if (typeof parsed?.messages === "string") return parsed.messages;
      if (typeof parsed?.text === "string") return parsed.text;
    } catch {
      // Plain markdown/text output — return as-is.
    }
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Parsers for Slack MCP outputs & macOS usernoted
// ---------------------------------------------------------------------------

export function parseSearchResults(raw, workspaceUrl = "") {
  const unwrapped = unwrapSlackMcpPayload(raw);
  if (!unwrapped) return [];
  const blocks = unwrapped.split(/^### Result \d+ of \d+\s*$/m).slice(1);
  const items = [];

  for (const block of blocks) {
    const trimmed = block.split(/\n---\s*(?:\n|$)/)[0] ?? block;
    const lines = trimmed.split("\n");

    let channelRaw = "";
    let participants = "";
    let fromRaw = "";
    let time = "";
    let ts = "";
    let permalink = "";
    const textLines = [];
    let inText = false;

    for (const line of lines) {
      if (inText) {
        textLines.push(line);
        continue;
      }
      if (line.startsWith("Channel:")) {
        channelRaw = line.slice("Channel:".length).trim();
      } else if (line.startsWith("Participants:")) {
        participants = line.slice("Participants:".length).trim();
      } else if (line.startsWith("From:")) {
        fromRaw = line.slice("From:".length).trim();
      } else if (line.startsWith("Time:")) {
        time = line.slice("Time:".length).trim();
      } else if (line.startsWith("Message_ts:")) {
        ts = line.slice("Message_ts:".length).trim();
      } else if (line.startsWith("Permalink:")) {
        const linkMatch = line.match(/\((https?:\/\/[^)]+)\)/);
        permalink = linkMatch ? linkMatch[1] : line.slice("Permalink:".length).trim();
      } else if (line.startsWith("Text:")) {
        inText = true;
        const rest = line.slice("Text:".length).trim();
        if (rest) textLines.push(rest);
      }
    }

    const chanIdMatch = channelRaw.match(/\(ID:\s*([A-Z0-9]+)\)/);
    const channelId = chanIdMatch ? chanIdMatch[1] : "";
    const channelName = channelRaw.replace(/\s*\(ID:\s*[A-Z0-9]+\)\s*$/, "").trim();
    const isDm =
      channelId.startsWith("D") ||
      /^DM\b/i.test(channelName) ||
      /^Group DM\b/i.test(channelName);

    const senderIdMatch = fromRaw.match(/\(ID:\s*([A-Z0-9]+)\)/);
    const senderId = senderIdMatch ? senderIdMatch[1] : "";
    const isBot = /\[BOT\]/i.test(fromRaw);
    const senderName = fromRaw
      .replace(/\[BOT\]/gi, "")
      .replace(/\s*\(ID:\s*[A-Z0-9]+\)/g, "")
      .replace(/\s*<[^>]+>/g, "")
      .trim();

    const threadTs = extractThreadTsFromPermalink(permalink);
    const text = unquoteSlackLines(textLines);

    if (!channelId || !ts) continue;

    items.push({
      channelId,
      channelName:
        isDm && participants ? `${channelName} (${participants})` : channelName || channelId,
      rawChannelName: channelName,
      isDm,
      participants,
      senderId,
      senderName: senderName || senderId || "unknown",
      isBot,
      time,
      ts,
      threadTs,
      permalink:
        permalink ||
        buildSlackPermalink(workspaceUrl, channelId, ts, threadTs),
      text,
    });
  }

  return items;
}

export function parseThreadMessages(raw) {
  const unwrapped = unwrapSlackMcpPayload(raw);
  if (!unwrapped) return [];
  const sections = unwrapped.split(
    /^(?:=== THREAD PARENT MESSAGE ===|--- Reply \d+ of \d+ ---)\s*$/m,
  );
  const messages = [];

  for (let i = 1; i < sections.length; i++) {
    const sec = sections[i];
    if (!sec) continue;
    const lines = sec.split("\n");
    let fromRaw = "";
    let time = "";
    let ts = "";
    const textLines = [];
    let pastHeader = false;

    for (const line of lines) {
      if (!pastHeader && line.startsWith("From:")) {
        fromRaw = line.slice("From:".length).trim();
      } else if (!pastHeader && line.startsWith("Time:")) {
        time = line.slice("Time:".length).trim();
      } else if (!pastHeader && line.startsWith("Message TS:")) {
        ts = line.slice("Message TS:".length).trim();
        pastHeader = true;
      } else if (pastHeader) {
        if (/^=== THREAD REPLIES/.test(line)) break;
        if (/^Reactions:/.test(line)) continue;
        textLines.push(line);
      }
    }

    const senderIdMatch = fromRaw.match(/\(([UW][A-Z0-9]+)\)\s*$/);
    const senderId = senderIdMatch ? senderIdMatch[1] : "";
    const senderName = fromRaw
      .replace(/\s*\([UW][A-Z0-9]+\)\s*$/, "")
      .replace(/\s*<[^>]+>/g, "")
      .trim();

    if (!ts) continue;
    messages.push({
      senderId,
      senderName: senderName || senderId || "unknown",
      time,
      ts,
      text: unquoteSlackLines(textLines),
      isParent: i === 1,
    });
  }

  return messages;
}

export function parseChannelMessages(raw) {
  const unwrapped = unwrapSlackMcpPayload(raw);
  if (!unwrapped) return [];
  const headerRe =
    /^=== Message from (.*?) \(([A-Z0-9]+)\) at (.*?) ===\s*$/gm;
  const matches = [...unwrapped.matchAll(headerRe)];
  const messages = [];

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const startIdx = (m.index ?? 0) + m[0].length;
    const endIdx = i + 1 < matches.length ? matches[i + 1].index : unwrapped.length;
    const body = unwrapped.slice(startIdx, endIdx).trim();
    const lines = body.split("\n");

    let ts = "";
    const textLines = [];
    for (const line of lines) {
      if (!ts && line.startsWith("Message TS:")) {
        ts = line.slice("Message TS:".length).trim();
      } else if (/^Reactions:/.test(line)) {
        continue;
      } else {
        textLines.push(line);
      }
    }

    const senderName = m[1].replace(/\s*<[^>]+>/g, "").trim();
    const senderId = m[2];
    const time = m[3].trim();
    if (!ts) continue;

    messages.push({
      senderId,
      senderName: senderName || senderId || "unknown",
      time,
      ts,
      text: unquoteSlackLines(textLines),
    });
  }

  return messages;
}

export function parseUsernotedIden(iden) {
  const parts = String(iden || "").split("|");
  if (parts.length < 3) return { kind: "unknown", raw: String(iden || "") };
  const [teamId, kind, third, fourth, fifth] = parts;
  if (kind === "msg" && third && fourth) {
    return {
      kind: "msg",
      teamId,
      channelId: third,
      ts: fourth,
      threadTs: fifth && /^\d{10}\.\d{6}$/.test(fifth) ? fifth : "",
    };
  }
  return { kind: kind || "unknown", teamId, id: third || "", ts: fourth || "" };
}

export function readUsernotedNotifications({
  afterRecId = 0,
  afterDeliveredDate = 0,
  dbPath = DEFAULT_USERNOTED_DB,
  limit = 60,
} = {}) {
  if (!existsSync(dbPath)) return { items: [], maxRecId: afterRecId, maxDeliveredDate: afterDeliveredDate };

  const pyScript = `
import sqlite3, plistlib, json, sys
db, after_rec, after_date, lim = sys.argv[1], int(sys.argv[2]), float(sys.argv[3]), int(sys.argv[4])
conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=2.0)
cur = conn.cursor()
cur.execute("""
  SELECT COALESCE(MAX(r.rec_id), 0), COALESCE(MAX(r.delivered_date), 0)
  FROM record r JOIN app a ON r.app_id = a.app_id
  WHERE a.identifier = 'com.tinyspeck.slackmacgap'
""")
max_rec, max_date = cur.fetchone()
if after_rec == 0 and after_date == 0:
    print(json.dumps({"items": [], "maxRecId": int(max_rec or 0), "maxDeliveredDate": float(max_date or 0)}))
    sys.exit(0)
cur.execute("""
  SELECT r.rec_id, r.delivered_date, r.data
  FROM record r JOIN app a ON r.app_id = a.app_id
  WHERE a.identifier = 'com.tinyspeck.slackmacgap'
    AND (r.rec_id > ? OR r.delivered_date > ?)
  ORDER BY r.delivered_date ASC, r.rec_id ASC
  LIMIT ?
""", (after_rec, after_date, lim))
items = []
for rec_id, ddate, blob in cur.fetchall():
    try:
        pl = plistlib.loads(blob)
        req = pl.get("req", {})
        items.append({
            "recId": int(rec_id),
            "deliveredDate": float(ddate or 0),
            "unixSec": float(ddate + 978307200) if ddate else 0,
            "title": req.get("titl") or "",
            "subtitle": req.get("subt") or "",
            "body": req.get("body") or "",
            "iden": req.get("iden") or "",
            "thread": req.get("thre") or "",
        })
    except Exception:
        pass
print(json.dumps({"items": items, "maxRecId": int(max_rec or 0), "maxDeliveredDate": float(max_date or 0)}))
`;

  try {
    const out = execFileSync(
      "python3",
      ["-c", pyScript, dbPath, String(afterRecId), String(afterDeliveredDate), String(limit)],
      { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    if (!out) return { items: [], maxRecId: afterRecId, maxDeliveredDate: afterDeliveredDate };
    return JSON.parse(out);
  } catch {
    return { items: [], maxRecId: afterRecId, maxDeliveredDate: afterDeliveredDate };
  }
}

// ---------------------------------------------------------------------------
// Filtering, urgency, watches, fleet discovery, locking, atomic I/O
// ---------------------------------------------------------------------------

function compileRegex(pattern) {
  if (!pattern || typeof pattern !== "string") return null;
  try {
    return new RegExp(pattern, "i");
  } catch {
    return null;
  }
}

export function isNoiseEvent(event, config) {
  const alertRe = compileRegex(config.botAlertRegex);
  const textToCheck = `${event.channelName || ""} ${event.text || ""}`;
  const hasAlert = Boolean(alertRe && alertRe.test(textToCheck));

  const ignoreTypes = new Set(
    (config.ignoreUsernotedTypes || []).map((s) => String(s).toLowerCase()),
  );
  if (event.usernotedKind && ignoreTypes.has(String(event.usernotedKind).toLowerCase())) {
    return { noise: !hasAlert, brokeThroughAlert: hasAlert, reason: `usernoted:${event.usernotedKind}` };
  }

  const noiseBotIds = new Set(config.noiseBotUserIds || []);
  const noiseBotNames = new Set(
    (config.noiseBotNames || []).map((s) => String(s).toLowerCase()),
  );
  const noiseChannels = new Set(
    (config.noiseChannelNames || []).map((s) => String(s).toLowerCase()),
  );

  const rawChanLower = String(event.rawChannelName || event.channelName || "").toLowerCase();
  const chanNoHash = rawChanLower.replace(/^#/, "");
  const senderLower = String(event.senderName || "").toLowerCase();

  const isNoiseChannel =
    noiseChannels.has(rawChanLower) || noiseChannels.has(chanNoHash);
  const isNoiseBot =
    (event.senderId && noiseBotIds.has(event.senderId)) ||
    noiseBotNames.has(senderLower) ||
    noiseBotNames.has(rawChanLower);

  if (isNoiseChannel || isNoiseBot) {
    return {
      noise: !hasAlert,
      brokeThroughAlert: hasAlert,
      reason: isNoiseChannel ? `channel:${rawChanLower}` : `bot:${senderLower || event.senderId}`,
    };
  }

  return { noise: false, brokeThroughAlert: false, reason: "" };
}

export function isImmediateUrgent(burst, config) {
  const prefixes = (config.immediateUrgencyChannelPrefixes || []).map((p) =>
    String(p).toLowerCase(),
  );
  const chanLower = String(burst.rawChannelName || burst.channelName || "").toLowerCase();
  if (prefixes.some((p) => chanLower.startsWith(p))) return true;

  const urgentRe = compileRegex(config.immediateUrgencyRegex);
  if (!urgentRe) return false;
  return burst.messages.some((m) => urgentRe.test(String(m.text || "")));
}

export function loadActiveSlackWatches(botsRootDir = DEFAULT_BOTS_ROOT) {
  const watched = new Set();
  if (!existsSync(botsRootDir)) return watched;
  const nowMs = Date.now();

  for (const entry of readdirSync(botsRootDir)) {
    if (entry.startsWith("_") || entry.startsWith(".")) continue;
    const watchesPath = join(botsRootDir, entry, "slack-watches.json");
    if (!existsSync(watchesPath)) continue;
    try {
      const arr = JSON.parse(readFileSync(watchesPath, "utf8"));
      if (!Array.isArray(arr)) continue;
      for (const w of arr) {
        if (!w || typeof w !== "object") continue;
        const expMs = typeof w.expiresAt === "string" ? Date.parse(w.expiresAt) : Number.NaN;
        if (Number.isFinite(expMs) && expMs <= nowMs) continue;

        let channelId = typeof w.channel_id === "string" ? w.channel_id.trim() : "";
        let threadTs = typeof w.thread_ts === "string" ? w.thread_ts.trim() : "";
        const link = typeof w.link === "string" ? w.link.trim() : "";
        if (link) {
          const cm = link.match(/\/archives\/([A-Z0-9]+)/i);
          if (cm && !channelId) channelId = cm[1];
          const t = extractThreadTsFromPermalink(link);
          if (t && !threadTs) threadTs = t;
          if (!threadTs && w.kind !== "channel") {
            const pm = link.match(/\/p(\d{10})(\d{6})\b/);
            if (pm) threadTs = `${pm[1]}.${pm[2]}`;
          }
        }
        if (!channelId) continue;
        if (w.kind === "channel" || !threadTs) {
          watched.add(`${channelId}:*`);
        } else {
          watched.add(`${channelId}:${threadTs}`);
        }
      }
    } catch {
      // Ignore malformed watch files.
    }
  }
  return watched;
}

export function isCoveredBySlackWatch(event, watchedSet) {
  if (!watchedSet || watchedSet.size === 0) return false;
  if (watchedSet.has(`${event.channelId}:*`)) return true;
  const threadKey = event.threadTs || event.ts;
  return watchedSet.has(`${event.channelId}:${threadKey}`);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function isBotOnline(lockPath) {
  if (!existsSync(lockPath)) return false;
  try {
    const data = JSON.parse(readFileSync(lockPath, "utf8"));
    return isPidAlive(data?.pid);
  } catch {
    return false;
  }
}

export function discoverBots(botsRootDir = DEFAULT_BOTS_ROOT) {
  const bots = [];
  if (!existsSync(botsRootDir)) return bots;
  for (const entry of readdirSync(botsRootDir)) {
    if (entry.startsWith("_") || entry.startsWith(".")) continue;
    const botDir = join(botsRootDir, entry);
    const cfgPath = join(botDir, "bot.json");
    if (!existsSync(cfgPath)) continue;
    try {
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      if (!cfg?.id) continue;
      const lockFile = join(botDir, ".lock");
      bots.push({
        id: String(cfg.id),
        name: String(cfg.name || cfg.id),
        role: String(cfg.role || ""),
        dir: botDir,
        inboxDir: join(botDir, "inbox"),
        lockFile,
        online: isBotOnline(lockFile),
      });
    } catch {
      // Skip unreadable bot configs.
    }
  }
  return bots.sort((a, b) => a.id.localeCompare(b.id));
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  // Use `.tmp.` (matching pi-bots InboxWatcher filter) so watchers never read partial files.
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

export function writeInboxEnvelope(inboxDir, message, nowMs = Date.now()) {
  mkdirSync(inboxDir, { recursive: true });
  const seq = inboxSeq++;
  const id = randomUUID().slice(0, 12);
  const envelope = {
    schemaVersion: 1,
    id,
    ts: new Date(nowMs).toISOString(),
    fromKind: "session",
    fromId: null,
    fromName: "slack-inbox",
    message,
  };
  const filename = `${String(nowMs).padStart(15, "0")}-${String(seq).padStart(6, "0")}-${id}.json`;
  const target = join(inboxDir, filename);
  writeJsonAtomic(target, envelope);
  return { filename, envelope };
}

export function deliverToBot({
  targetBotId,
  runningBotId,
  bots,
  emit,
  sendToBot,
  message,
  priority = "now",
  nowMs = Date.now(),
}) {
  const botMap = new Map(bots.map((b) => [b.id, b]));
  const target = botMap.get(targetBotId);

  if (targetBotId === runningBotId || !target) {
    emit(message);
    return { deliveredTo: runningBotId, mode: "emit" };
  }

  if (target.online || priority === "digest") {
    if (typeof sendToBot === "function") {
      sendToBot(target.id, message);
    } else {
      writeInboxEnvelope(target.inboxDir, message, nowMs);
    }
    return {
      deliveredTo: target.id,
      mode: target.online ? "inbox_live" : "inbox_queued",
    };
  }

  // Target specialist bot is offline and this item is urgent (`now`): surface on the active
  // running bot so urgent pings never wait behind a closed tab.
  const note = `[Routed for ${target.name} (${target.id}), which is currently offline — surfacing here instead]\n\n`;
  emit(`${note}${message}`);
  return { deliveredTo: runningBotId, mode: "emit_offline_fallback", intendedBot: target.id };
}

function acquirePollLease(lockPath, botId, nowMs = Date.now()) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const payload = JSON.stringify({ pid: process.pid, botId, acquiredAtMs: nowMs });

  const tryCreate = () => {
    const fd = openSync(lockPath, "wx");
    try {
      writeFileSync(fd, payload, "utf8");
    } finally {
      closeSync(fd);
    }
  };

  try {
    tryCreate();
    return true;
  } catch (err) {
    if (err?.code !== "EEXIST") return false;
  }

  // Check if existing lock is stale or its PID died.
  try {
    const existing = JSON.parse(readFileSync(lockPath, "utf8"));
    const age = nowMs - Number(existing?.acquiredAtMs || 0);
    if (age < LOCK_STALE_MS && isPidAlive(existing?.pid)) {
      return false;
    }
    unlinkSync(lockPath);
  } catch {
    try {
      const st = statSync(lockPath);
      if (nowMs - st.mtimeMs < LOCK_STALE_MS) return false;
      unlinkSync(lockPath);
    } catch {
      return false;
    }
  }

  try {
    tryCreate();
    return true;
  } catch {
    return false;
  }
}

function releasePollLease(lockPath) {
  try {
    const existing = JSON.parse(readFileSync(lockPath, "utf8"));
    if (existing?.pid === process.pid) {
      unlinkSync(lockPath);
    }
  } catch {
    // Ignore already removed.
  }
}

function appendJsonlRolling(filePath, records, maxLines = 5000) {
  if (!records || records.length === 0) return;
  mkdirSync(dirname(filePath), { recursive: true });
  const chunk = `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;
  appendFileSync(filePath, chunk, "utf8");

  try {
    const st = statSync(filePath);
    // Only check line count once file grows past ~1.5MB to keep steady-state O(1).
    if (st.size > 1_500_000) {
      const lines = readFileSync(filePath, "utf8").trim().split("\n");
      if (lines.length > maxLines) {
        const kept = `${lines.slice(-maxLines).join("\n")}\n`;
        const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
        writeFileSync(tmp, kept, "utf8");
        renameSync(tmp, filePath);
      }
    }
  } catch {
    // Non-fatal rotation skip.
  }
}

// ---------------------------------------------------------------------------
// Stage 3: Stateless Gemini 3.8 Flash triage & direct bot routing
// ---------------------------------------------------------------------------

export function parseFlashTriageOutput(rawText, bursts, validBotIds, defaultBotId) {
  const cleaned = String(rawText || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;
    try {
      parsed = JSON.parse(jsonMatch[0]);
    } catch {
      return null;
    }
  }

  const list = Array.isArray(parsed?.decisions)
    ? parsed.decisions
    : Array.isArray(parsed)
      ? parsed
      : null;
  if (!list) return null;

  const byKey = new Map();
  for (const d of list) {
    if (!d || typeof d.convKey !== "string") continue;
    const priority = ["now", "digest", "log"].includes(d.priority) ? d.priority : "digest";
    const targetBot = validBotIds.has(d.targetBot) ? d.targetBot : defaultBotId;
    byKey.set(d.convKey, {
      convKey: d.convKey,
      priority,
      targetBot,
      reason: String(d.reason || "").slice(0, 180),
      hasActionRequest: Boolean(d.hasActionRequest),
    });
  }

  return bursts.map((b) => {
    const hit = byKey.get(b.convKey);
    if (hit) return hit;
    return {
      convKey: b.convKey,
      priority: b.hasHumanMessage ? "now" : "digest",
      targetBot: defaultBotId,
      reason: "triage omitted key; defaulted safely",
      hasActionRequest: false,
    };
  });
}

export function buildFallbackDecisions(bursts, defaultBotId, reason = "triage fallback") {
  return bursts.map((b) => ({
    convKey: b.convKey,
    priority: b.hasHumanMessage || b.urgent ? "now" : "digest",
    targetBot: defaultBotId,
    reason,
    hasActionRequest: false,
  }));
}

export async function triageWithFlash(bursts, bots, config, signal) {
  const defaultBotId = config.defaultBotId || "chief-of-staff";
  const validBotIds = new Set(bots.map((b) => b.id));
  if (!validBotIds.has(defaultBotId) && bots.length > 0) {
    validBotIds.add(defaultBotId);
  }

  if (!config.triage?.enabled || bursts.length === 0) {
    return {
      decisions: buildFallbackDecisions(bursts, defaultBotId, "triage disabled"),
      usedFlash: false,
    };
  }

  const rosterLines = bots.map((b) => {
    const hint = config.routingHints?.[b.id] ? ` | Routing hint: ${config.routingHints[b.id]}` : "";
    return `- ${b.id} (${b.name}): ${b.role}${hint}`;
  });

  const ownerName = config.ownerName || "the owner";
  const sysPrompt = [
    `You are a fast, strict Slack inbox router for ${ownerName}.`,
    'Return ONLY valid JSON matching {"decisions":[{"convKey":string,"priority":"now"|"digest"|"log","targetBot":string,"reason":string,"hasActionRequest":boolean}]}.',
    "Priority rules:",
    `- "now": direct question to ${ownerName}, blocker, PR approval/review ready, production/API/external incident, urgent request, or reply in a thread needing attention soon.`,
    '- "digest": informational updates, non-urgent discussions, FYIs, soft "let\'s chat later" pings.',
    '- "log": pure banter/jokes, single-word acks ("ok", "thanks", "👍"), automated routine status noise.',
    "Routing rules:",
    `- Pick the single best targetBot ID from the roster based on topic/channel. Default to ${defaultBotId} when unsure or cross-domain.`,
    `- Set hasActionRequest=true if anyone is asking ${ownerName}/bot to DO an action (merge PR, deploy, edit code/KB/DB/ticket, send a message, schedule meeting, grant access).`,
  ].join("\n");

  const compactBursts = bursts.map((b) => ({
    convKey: b.convKey,
    channel: b.channelName,
    isDm: b.isDm,
    sources: [...new Set(b.messages.map((m) => m.source))],
    botAlreadyInThread: Boolean(b.botParticipated),
    messages: b.messages.slice(-8).map((m) => ({
      from: m.senderName,
      isBot: Boolean(m.isBot),
      text: String(m.text || "").slice(0, 600),
    })),
  }));

  const userPrompt = `Available bots:\n${rosterLines.join("\n")}\n\nConversations to triage:\n${JSON.stringify(compactBursts)}`;

  const model = config.triage.model || "";
  const thinking = config.triage.thinking || "off";
  const timeoutMs = config.triage.timeoutMs || 35_000;
  const extraExts = [
    ...(Array.isArray(config.triage.extraExtensions) ? config.triage.extraExtensions : []),
    ...(typeof config.triage.extensionPath === "string" && config.triage.extensionPath ? [config.triage.extensionPath] : []),
  ].filter((p) => typeof p === "string" && existsSync(p));

  const args = [
    "-p",
    "--no-session",
    "--no-tools",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--mode",
    "json",
    ...(model ? ["--model", model] : []),
    "--thinking",
    thinking,
    "--system-prompt",
    sysPrompt,
  ];
  if (extraExts.length > 0) {
    args.push("--no-extensions");
    for (const ext of extraExts) args.push("-e", ext);
  }
  args.push(userPrompt);

  try {
    const rawJsonLines = await new Promise((resolvePromise, rejectPromise) => {
      if (signal?.aborted) {
        rejectPromise(new Error("aborted"));
        return;
      }
      const child = spawn("pi", args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: process.env,
      });
      let stdout = "";
      let stderr = "";
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill("SIGTERM");
          } catch {}
          rejectPromise(new Error(`flash triage timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          try {
            child.kill("SIGTERM");
          } catch {}
          rejectPromise(new Error("aborted"));
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (d) => {
        stdout += d.toString("utf8");
      });
      child.stderr.on("data", (d) => {
        stderr += d.toString("utf8");
      });
      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          rejectPromise(err);
        }
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (code !== 0) {
          rejectPromise(new Error(`pi exited ${code}: ${stderr.trim().slice(0, 200)}`));
        } else {
          resolvePromise(stdout);
        }
      });
    });

    // Extract assistant message_end text from Pi JSON-lines stream.
    let assistantText = "";
    let usage = null;
    for (const line of rawJsonLines.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const evt = JSON.parse(trimmed);
        if (evt?.type === "message_end" && evt?.message?.role === "assistant") {
          const textBlocks = (evt.message.content || [])
            .filter((c) => c?.type === "text" && typeof c.text === "string")
            .map((c) => c.text);
          if (textBlocks.length > 0) assistantText = textBlocks.join("\n");
          if (evt.message.usage) usage = evt.message.usage;
        }
      } catch {
        // Ignore non-JSON lines.
      }
    }

    const decisions = parseFlashTriageOutput(assistantText, bursts, validBotIds, defaultBotId);
    if (!decisions) {
      return {
        decisions: buildFallbackDecisions(bursts, defaultBotId, "flash unparseable JSON"),
        usedFlash: false,
        error: `unparseable output: ${assistantText.slice(0, 200)}`,
      };
    }
    return { decisions, usedFlash: true, usage };
  } catch (err) {
    return {
      decisions: buildFallbackDecisions(
        bursts,
        defaultBotId,
        `flash error: ${err instanceof Error ? err.message : String(err)}`,
      ),
      usedFlash: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// Message formatting for waking target bot
// ---------------------------------------------------------------------------

export function formatNowNotification({
  burst,
  decision,
  contextText,
  botParticipated,
  ownerName = "the owner",
}) {
  const latest = burst.messages[burst.messages.length - 1];
  const senders = [...new Set(burst.messages.map((m) => m.senderName))].join(", ");
  const policyLine = botParticipated
    ? `Policy: 🤖 ALREADY IN THIS THREAD — You may reply directly on ${ownerName}'s behalf (with 🤖 prefix, following Slack voice rules) for informational/Q&A/status replies ONLY. NEVER execute actions requested on Slack (PR merges, deploys, code/KB/DB/ticket changes, external comms) without asking ${ownerName} first.`
    : `Policy: NEW / HUMAN THREAD (ASK FIRST) — Do NOT send any Slack message on your own. Brief ${ownerName} concisely with context and a suggested reply/next step, and wait for approval.`;

  const actionWarning = decision.hasActionRequest
    ? `\n⚠️ Action request detected — ask ${ownerName} before taking any action.`
    : "";

  const newMsgs = burst.messages
    .map((m) => `- **${m.senderName}** (${m.time || m.ts}): ${m.text || "(empty / Block Kit)"}`)
    .join("\n");

  const sections = [
    `### Slack Inbox [NOW] — ${burst.channelName}`,
    `From: ${senders} | Triage: ${decision.reason || "actionable"}${actionWarning}`,
    ...(latest.permalink ? [`Link: ${latest.permalink}`] : []),
    policyLine,
    "",
    "**New message(s):**",
    newMsgs,
  ];

  if (contextText) {
    sections.push("", "**Recent thread/channel context:**", contextText.slice(0, 3500));
  }

  return sections.join("\n");
}

export function formatDigestNotification(items, logPath, ownerName = "the owner") {
  const lines = items.map((item, idx) => {
    const preview = String(item.preview || "").replace(/\s+/g, " ").slice(0, 180);
    const linkLine = item.permalink ? `\n   ${item.permalink}` : "";
    return `${idx + 1}. **${item.channelName}** (${item.senders}) — ${item.reason || "FYI"}\n   ${preview}${linkLine}`;
  });
  return [
    `### Slack Digest (${items.length} non-urgent item${items.length === 1 ? "" : "s"})`,
    "",
    ...lines,
    "",
    `Policy: Summarize briefly for ${ownerName} (or highlight anything that actually needs action). Do NOT send Slack messages without asking unless 🤖 is already active in that thread (info-only, never actions). Full raw log: ${logPath}`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// State load/save
// ---------------------------------------------------------------------------

function loadConfig(configPath) {
  const defaults = {
    ownerUserId: "",
    ownerName: "the owner",
    workspaceUrl: "",
    defaultBotId: "chief-of-staff",
    minPollIntervalMs: 90_000,
    trackedThreadsRefreshMs: 600_000,
    trackedThreadsPollEveryNTicks: 2,
    maxTrackedThreads: 10,
    trackedThreadMaxAgeHours: 48,
    settleWindowMs: 120_000,
    maxBurstWaitMs: 300_000,
    digestIntervalMs: 10_800_000,
    maxLogLines: 5000,
    usernotedEnabled: true,
    triage: { enabled: true, model: "", thinking: "off", timeoutMs: 35_000, extraExtensions: [] },
    noiseBotUserIds: [],
    noiseBotNames: [],
    noiseChannelNames: [],
    ignoreUsernotedTypes: ["jitcal"],
    botAlertRegex: "",
    immediateUrgencyChannelPrefixes: ["#ext-"],
    immediateUrgencyRegex: "",
    routingHints: {},
  };
  if (!existsSync(configPath)) return defaults;
  try {
    const user = JSON.parse(readFileSync(configPath, "utf8"));
    return {
      ...defaults,
      ...user,
      triage: { ...defaults.triage, ...(user.triage || {}) },
    };
  } catch {
    return defaults;
  }
}

function loadSharedState(statePath) {
  const empty = {
    initialized: false,
    tickCount: 0,
    lastPollAtMs: 0,
    lastPollByBot: "",
    lastSearchTs: 0,
    lastUsernotedRecId: 0,
    lastUsernotedDate: 0,
    lastTrackedRefreshMs: 0,
    seenKeys: {},
    myLastReplyByConv: {},
    botParticipatedThreads: {},
    trackedThreads: {},
    pendingBursts: {},
    digests: {},
    lastDigestFlushAt: {},
  };
  if (!existsSync(statePath)) return empty;
  try {
    return { ...empty, ...JSON.parse(readFileSync(statePath, "utf8")) };
  } catch {
    return empty;
  }
}

function pruneStateMaps(state, nowMs, config) {
  const seenCutoff = nowMs - SEEN_RETENTION_MS;
  for (const [k, tsMs] of Object.entries(state.seenKeys)) {
    if (Number(tsMs) < seenCutoff) delete state.seenKeys[k];
  }
  const botCutoff = nowMs - BOT_PARTICIPATED_RETENTION_MS;
  for (const [k, tsMs] of Object.entries(state.botParticipatedThreads)) {
    if (Number(tsMs) < botCutoff) delete state.botParticipatedThreads[k];
  }
  for (const [k, ts] of Object.entries(state.myLastReplyByConv)) {
    if (slackTsToMs(ts) < seenCutoff) delete state.myLastReplyByConv[k];
  }
  const threadCutoff = nowMs - (config.trackedThreadMaxAgeHours || 48) * 3600 * 1000;
  for (const [k, info] of Object.entries(state.trackedThreads)) {
    if (Number(info?.updatedAtMs || 0) < threadCutoff) delete state.trackedThreads[k];
  }
}

// ---------------------------------------------------------------------------
// Main trigger entrypoint
// ---------------------------------------------------------------------------

export async function run(ctx) {
  const botsRoot = ctx.botsRoot || DEFAULT_BOTS_ROOT;
  const sharedDir = join(botsRoot, "_shared");
  const stateDir = join(sharedDir, "state");
  const configPath = join(sharedDir, "slack-inbox.config.json");
  const statePath = join(stateDir, "slack-inbox-state.json");
  const logPath = join(stateDir, "slack-inbox.jsonl");
  const lockPath = join(stateDir, "slack-inbox.lock");

  const config = loadConfig(configPath);
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  if (!acquirePollLease(lockPath, ctx.bot.id, nowMs)) {
    return;
  }

  try {
    const state = loadSharedState(statePath);

    // Fleet dedup: if another open bot already polled recently, skip this tick (0 MCP calls, 0 tokens).
    if (
      state.initialized &&
      !ctx.force &&
      nowMs - Number(state.lastPollAtMs || 0) < (config.minPollIntervalMs || 90_000)
    ) {
      return;
    }

    const ownerId = config.ownerUserId;
    const ownerName = config.ownerName || "the owner";
    const workspaceUrl = config.workspaceUrl || "";
    if (!ownerId) {
      throw new Error(`Missing ownerUserId in ${configPath}. Set your Slack user ID (e.g. "U0123456789").`);
    }

    // -----------------------------------------------------------------------
    // Cold baseline: capture current high-watermarks without replaying history
    // -----------------------------------------------------------------------
    if (!state.initialized) {
      const un = config.usernotedEnabled
        ? readUsernotedNotifications({ afterRecId: 0, afterDeliveredDate: 0 })
        : { maxRecId: 0, maxDeliveredDate: 0 };

      // Seed active tracked threads & 🤖 participation from recent sent messages (last 24h).
      try {
        const recentOwnRaw = await ctx.mcp.call(
          "slack_search_public_and_private",
          {
            filters: `from:<@${ownerId}>`,
            after: String(nowSec - 24 * 3600),
            sort: "timestamp",
            sort_dir: "desc",
            limit: 20,
            response_format: "detailed",
            include_context: false,
            natural_language_query: "",
          },
          "slack",
        );
        const ownItems = parseSearchResults(recentOwnRaw, workspaceUrl);
        for (const item of ownItems) {
          const convKey = makeConvKey(item.channelId, item.threadTs);
          if (!state.myLastReplyByConv[convKey] || compareSlackTs(item.ts, state.myLastReplyByConv[convKey]) > 0) {
            state.myLastReplyByConv[convKey] = item.ts;
          }
          if (item.threadTs && isRobotPrefixed(item.text)) {
            state.botParticipatedThreads[convKey] = nowMs;
          }
          if (item.threadTs && !item.isDm && Object.keys(state.trackedThreads).length < config.maxTrackedThreads) {
            const tKey = `${item.channelId}:${item.threadTs}`;
            if (!state.trackedThreads[tKey]) {
              state.trackedThreads[tKey] = {
                channelId: item.channelId,
                channelName: item.channelName,
                rawChannelName: item.rawChannelName,
                threadTs: item.threadTs,
                lastTs: item.ts,
                updatedAtMs: slackTsToMs(item.ts) || nowMs,
              };
            }
          }
        }
      } catch (err) {
        state.lastSeedError = err instanceof Error ? err.message : String(err);
      }

      state.initialized = true;
      state.tickCount = 1;
      state.lastPollAtMs = nowMs;
      state.lastPollByBot = ctx.bot.id;
      state.lastSearchTs = nowSec;
      state.lastUsernotedRecId = un.maxRecId || 0;
      state.lastUsernotedDate = un.maxDeliveredDate || 0;
      state.lastTrackedRefreshMs = nowMs;
      writeJsonAtomic(statePath, state);
      await ctx.saveState({
        lastFleetPollAt: new Date(nowMs).toISOString(),
        lastPollByBot: ctx.bot.id,
        initialized: true,
      });
      return;
    }

    // -----------------------------------------------------------------------
    // Steady-state hybrid poll
    // -----------------------------------------------------------------------
    state.tickCount = Number(state.tickCount || 0) + 1;
    const afterTs = String(Math.max(0, Number(state.lastSearchTs || nowSec) - SEARCH_OVERLAP_SEC));
    const watchedSet = loadActiveSlackWatches(botsRoot);

    const [dmRaw, mentionRaw, selfRaw] = await Promise.all([
      ctx.mcp.call(
        "slack_search_public_and_private",
        {
          filters: "to:me",
          after: afterTs,
          sort: "timestamp",
          sort_dir: "desc",
          limit: 20,
          response_format: "detailed",
          include_context: false,
          natural_language_query: "",
        },
        "slack",
      ),
      ctx.mcp.call(
        "slack_search_public_and_private",
        {
          keywords: [`<@${ownerId}>`],
          after: afterTs,
          sort: "timestamp",
          sort_dir: "desc",
          limit: 20,
          response_format: "detailed",
          include_context: false,
          natural_language_query: "",
        },
        "slack",
      ),
      ctx.mcp.call(
        "slack_search_public_and_private",
        {
          filters: `from:<@${ownerId}>`,
          after: afterTs,
          sort: "timestamp",
          sort_dir: "desc",
          limit: 15,
          response_format: "detailed",
          include_context: false,
          natural_language_query: "",
        },
        "slack",
      ),
    ]);

    // Update self-reply tracking & 🤖 thread markers first.
    const selfItems = parseSearchResults(selfRaw, workspaceUrl);
    for (const item of selfItems) {
      const convKey = makeConvKey(item.channelId, item.threadTs);
      if (!state.myLastReplyByConv[convKey] || compareSlackTs(item.ts, state.myLastReplyByConv[convKey]) > 0) {
        state.myLastReplyByConv[convKey] = item.ts;
      }
      if (item.threadTs && isRobotPrefixed(item.text)) {
        state.botParticipatedThreads[convKey] = nowMs;
      }
      if (item.threadTs && !item.isDm) {
        const tKey = `${item.channelId}:${item.threadTs}`;
        const prev = state.trackedThreads[tKey];
        const nextLast = prev && compareSlackTs(prev.lastTs, item.ts) > 0 ? prev.lastTs : item.ts;
        state.trackedThreads[tKey] = {
          channelId: item.channelId,
          channelName: item.channelName,
          rawChannelName: item.rawChannelName,
          threadTs: item.threadTs,
          lastTs: nextLast,
          updatedAtMs: Math.max(Number(prev?.updatedAtMs || 0), slackTsToMs(item.ts) || nowMs),
        };
      }
    }

    // Cap trackedThreads to the N most recently active ones.
    const threadEntries = Object.entries(state.trackedThreads)
      .sort((a, b) => Number(b[1].updatedAtMs || 0) - Number(a[1].updatedAtMs || 0))
      .slice(0, config.maxTrackedThreads || 10);
    state.trackedThreads = Object.fromEntries(threadEntries);

    // Collect candidate events with per-(channelId:ts) deduplication.
    const rawEvents = [];
    const pushCandidate = (ev) => {
      if (!ev.channelId || !ev.ts) return;
      if (ev.senderId === ownerId) return;
      const dedupKey = `${ev.channelId}:${ev.ts}`;
      if (state.seenKeys[dedupKey]) return;
      state.seenKeys[dedupKey] = nowMs;
      rawEvents.push(ev);
    };

    for (const item of parseSearchResults(dmRaw, workspaceUrl)) {
      pushCandidate({ ...item, source: "mcp_dm" });
    }
    for (const item of parseSearchResults(mentionRaw, workspaceUrl)) {
      pushCandidate({ ...item, source: "mcp_mention" });
    }

    // Poll tracked active threads every N ticks (for replies without @mentions).
    const pollEvery = Math.max(1, Number(config.trackedThreadsPollEveryNTicks || 2));
    if (state.tickCount % pollEvery === 0) {
      for (const [tKey, info] of Object.entries(state.trackedThreads)) {
        if (watchedSet.has(`${info.channelId}:*`) || watchedSet.has(tKey)) continue;
        try {
          const raw = await ctx.mcp.call(
            "slack_read_thread",
            {
              channel_id: info.channelId,
              message_ts: info.threadTs,
              oldest: info.lastTs,
              limit: 20,
              response_format: "detailed",
            },
            "slack",
          );
          const msgs = parseThreadMessages(raw);
          let newestTs = info.lastTs;
          for (const m of msgs) {
            if (m.isParent) continue;
            if (compareSlackTs(m.ts, newestTs) > 0) newestTs = m.ts;
            if (compareSlackTs(m.ts, info.lastTs) <= 0) continue;
            if (m.senderId === ownerId) {
              const convKey = makeConvKey(info.channelId, info.threadTs);
              if (!state.myLastReplyByConv[convKey] || compareSlackTs(m.ts, state.myLastReplyByConv[convKey]) > 0) {
                state.myLastReplyByConv[convKey] = m.ts;
              }
              if (isRobotPrefixed(m.text)) state.botParticipatedThreads[convKey] = nowMs;
              continue;
            }
            pushCandidate({
              channelId: info.channelId,
              channelName: info.channelName,
              rawChannelName: info.rawChannelName,
              isDm: false,
              participants: "",
              senderId: m.senderId,
              senderName: m.senderName,
              isBot: false,
              time: m.time,
              ts: m.ts,
              threadTs: info.threadTs,
              permalink: buildSlackPermalink(workspaceUrl, info.channelId, m.ts, info.threadTs),
              text: m.text,
              source: "mcp_tracked_thread",
            });
          }
          info.lastTs = newestTs;
          info.updatedAtMs = Math.max(info.updatedAtMs, slackTsToMs(newestTs) || nowMs);
        } catch {
          // Non-fatal: thread may have been deleted or channel inaccessible.
        }
      }
    }

    // Local macOS Notification Center DB supplement (catches followed threads, @here/@channel, keywords).
    if (config.usernotedEnabled) {
      const un = readUsernotedNotifications({
        afterRecId: Number(state.lastUsernotedRecId || 0),
        afterDeliveredDate: Number(state.lastUsernotedDate || 0),
      });
      if (un.maxRecId > Number(state.lastUsernotedRecId || 0)) {
        state.lastUsernotedRecId = un.maxRecId;
      }
      if (un.maxDeliveredDate > Number(state.lastUsernotedDate || 0)) {
        state.lastUsernotedDate = un.maxDeliveredDate;
      }

      for (const n of un.items || []) {
        const parsed = parseUsernotedIden(n.iden);
        const channelId = parsed.channelId || `usernoted:${n.recId}`;
        const ts = parsed.ts || `${Math.floor(n.unixSec || nowSec)}.000000`;
        const threadTs = parsed.threadTs || "";
        const dedupKey = `${channelId}:${ts}`;
        if (state.seenKeys[dedupKey]) continue;

        const isDm = channelId.startsWith("D");
        const channelLabel = n.subtitle || n.title || channelId;
        pushCandidate({
          channelId,
          channelName: channelLabel,
          rawChannelName: channelLabel,
          isDm,
          participants: "",
          senderId: "",
          senderName: n.subtitle || n.title || "Slack notification",
          isBot: false,
          time: n.unixSec ? new Date(n.unixSec * 1000).toISOString() : new Date(nowMs).toISOString(),
          ts,
          threadTs,
          permalink:
            parsed.kind === "msg"
              ? buildSlackPermalink(workspaceUrl, channelId, ts, threadTs)
              : "",
          text: n.body || n.title || "",
          source: "usernoted",
          usernotedKind: parsed.kind,
        });
      }
    }

    // Enrich empty-text DM hits (e.g. integration Block Kit messages) so alert keywords work on real text.
    const enrichedChannels = new Set();
    for (const ev of rawEvents) {
      if (ev.text || !ev.isDm || !ev.channelId.startsWith("D") || enrichedChannels.has(ev.channelId)) continue;
      enrichedChannels.add(ev.channelId);
      try {
        const chRaw = await ctx.mcp.call(
          "slack_read_channel",
          { channel_id: ev.channelId, limit: 4, response_format: "detailed" },
          "slack",
        );
        const chMsgs = parseChannelMessages(chRaw);
        const match = chMsgs.find((m) => m.ts === ev.ts) || chMsgs[0];
        if (match?.text) ev.text = match.text;
      } catch {
        // Best-effort enrichment.
      }
    }

    // -----------------------------------------------------------------------
    // Stage 1 + Stage 2: Log 100% to JSONL, filter noise, coalesce bursts
    // -----------------------------------------------------------------------
    const logRecords = [];
    for (const ev of rawEvents) {
      const convKey = makeConvKey(ev.channelId, ev.threadTs);
      const myReplyTs = state.myLastReplyByConv[convKey];
      const coveredByWatch = isCoveredBySlackWatch(ev, watchedSet);
      const alreadyReplied = Boolean(myReplyTs && compareSlackTs(myReplyTs, ev.ts) > 0);
      const noiseCheck = isNoiseEvent(ev, config);

      let stage2Status = "queued";
      if (coveredByWatch) stage2Status = "skipped_watched";
      else if (alreadyReplied) stage2Status = "skipped_replied_live";
      else if (noiseCheck.noise) stage2Status = `logged_noise:${noiseCheck.reason}`;

      logRecords.push({
        kind: "event",
        loggedAt: new Date(nowMs).toISOString(),
        convKey,
        ts: ev.ts,
        threadTs: ev.threadTs || "",
        channelId: ev.channelId,
        channelName: ev.channelName,
        senderId: ev.senderId,
        senderName: ev.senderName,
        isBot: Boolean(ev.isBot),
        source: ev.source,
        permalink: ev.permalink,
        text: String(ev.text || "").slice(0, 1200),
        stage2Status,
        brokeThroughAlert: noiseCheck.brokeThroughAlert,
      });

      if (stage2Status !== "queued") continue;

      const existing = state.pendingBursts[convKey];
      if (existing) {
        if (!existing.messages.some((m) => m.ts === ev.ts)) {
          existing.messages.push(ev);
          existing.messages.sort((a, b) => compareSlackTs(a.ts, b.ts));
          existing.lastEventAtMs = nowMs;
          existing.hasHumanMessage = existing.hasHumanMessage || !ev.isBot;
          if (noiseCheck.brokeThroughAlert) existing.brokeThroughAlert = true;
        }
      } else {
        state.pendingBursts[convKey] = {
          convKey,
          channelId: ev.channelId,
          channelName: ev.channelName,
          rawChannelName: ev.rawChannelName || ev.channelName,
          isDm: Boolean(ev.isDm),
          threadTs: ev.threadTs || "",
          firstEventAtMs: nowMs,
          lastEventAtMs: nowMs,
          hasHumanMessage: !ev.isBot,
          brokeThroughAlert: noiseCheck.brokeThroughAlert,
          botParticipated: Boolean(state.botParticipatedThreads[convKey]),
          messages: [ev],
        };
      }
    }

    // Select settled bursts ready for Stage 3 triage.
    const readyBursts = [];
    for (const [convKey, burst] of Object.entries(state.pendingBursts)) {
      const latestMsg = burst.messages[burst.messages.length - 1];
      const myReplyTs = state.myLastReplyByConv[convKey];
      if (myReplyTs && latestMsg && compareSlackTs(myReplyTs, latestMsg.ts) > 0) {
        logRecords.push({
          kind: "burst_dropped",
          loggedAt: new Date(nowMs).toISOString(),
          convKey,
          reason: "owner_replied_during_settle_window",
        });
        delete state.pendingBursts[convKey];
        continue;
      }

      const urgent = isImmediateUrgent(burst, config) || Boolean(burst.brokeThroughAlert);
      burst.urgent = urgent;
      burst.botParticipated = Boolean(burst.threadTs && state.botParticipatedThreads[convKey]);

      const settledByQuiet = nowMs - Number(burst.lastEventAtMs || 0) >= (config.settleWindowMs || 120_000);
      const settledByCap = nowMs - Number(burst.firstEventAtMs || 0) >= (config.maxBurstWaitMs || 300_000);

      if (urgent || settledByQuiet || settledByCap) {
        readyBursts.push(burst);
        delete state.pendingBursts[convKey];
      }
    }

    // -----------------------------------------------------------------------
    // Stage 3 + Stage 4: Batched Flash triage + direct bot routing
    // -----------------------------------------------------------------------
    const bots =
      typeof ctx.listBots === "function"
        ? ctx.listBots().map((b) => ({
            ...b,
            dir: join(botsRoot, b.id),
            inboxDir: join(botsRoot, b.id, "inbox"),
            online: Boolean(b.active),
          }))
        : discoverBots(botsRoot);
    const deliveries = [];
    const nowBatchesByBot = new Map();

    if (readyBursts.length > 0) {
      const triageResult = await triageWithFlash(readyBursts, bots, config, ctx.signal);
      const decisionMap = new Map(triageResult.decisions.map((d) => [d.convKey, d]));

      for (const burst of readyBursts) {
        const decision = decisionMap.get(burst.convKey) || {
          convKey: burst.convKey,
          priority: "digest",
          targetBot: config.defaultBotId || "chief-of-staff",
          reason: "default",
          hasActionRequest: false,
        };

        logRecords.push({
          kind: "triage",
          loggedAt: new Date(nowMs).toISOString(),
          convKey: burst.convKey,
          channelName: burst.channelName,
          messageCount: burst.messages.length,
          priority: decision.priority,
          targetBot: decision.targetBot,
          hasActionRequest: decision.hasActionRequest,
          reason: decision.reason,
          usedFlash: triageResult.usedFlash,
          ...(triageResult.error ? { flashError: triageResult.error } : {}),
        });

        if (decision.priority === "log") continue;

        if (decision.priority === "digest") {
          const latest = burst.messages[burst.messages.length - 1];
          const senders = [...new Set(burst.messages.map((m) => m.senderName))].join(", ");
          const targetId = decision.targetBot;
          if (!Array.isArray(state.digests[targetId])) state.digests[targetId] = [];
          state.digests[targetId].push({
            convKey: burst.convKey,
            channelName: burst.channelName,
            senders,
            reason: decision.reason,
            preview: burst.messages.map((m) => m.text).filter(Boolean).join(" | ").slice(0, 240),
            permalink: latest.permalink,
            at: new Date(nowMs).toISOString(),
          });
          continue;
        }

        // Priority === "now": pull fresh thread/channel context and verify 🤖 thread participation.
        let contextText = "";
        let botParticipated = Boolean(burst.threadTs && state.botParticipatedThreads[burst.convKey]);
        let ownerRepliedLive = false;
        const latest = burst.messages[burst.messages.length - 1];

        if (burst.channelId && !burst.channelId.startsWith("usernoted:")) {
          try {
            if (burst.threadTs) {
              const rawThread = await ctx.mcp.call(
                "slack_read_thread",
                {
                  channel_id: burst.channelId,
                  message_ts: burst.threadTs,
                  limit: 25,
                  response_format: "detailed",
                },
                "slack",
              );
              const tMsgs = parseThreadMessages(rawThread);
              if (hasBotParticipated(tMsgs, ownerId)) {
                botParticipated = true;
                state.botParticipatedThreads[burst.convKey] = nowMs;
              }
              const latestOwner = tMsgs.filter((m) => m.senderId === ownerId).pop();
              if (latestOwner && compareSlackTs(latestOwner.ts, latest.ts) > 0) {
                ownerRepliedLive = true;
              }
              contextText = tMsgs
                .slice(-8)
                .map((m) => `${m.senderName} (${m.time}): ${m.text}`)
                .join("\n\n");
            } else {
              const rawChan = await ctx.mcp.call(
                "slack_read_channel",
                {
                  channel_id: burst.channelId,
                  limit: 6,
                  response_format: "detailed",
                },
                "slack",
              );
              const cMsgs = parseChannelMessages(rawChan).reverse();
              const latestOwner = cMsgs.filter((m) => m.senderId === ownerId).pop();
              if (latestOwner && compareSlackTs(latestOwner.ts, latest.ts) > 0) {
                ownerRepliedLive = true;
              }
              contextText = cMsgs
                .map((m) => `${m.senderName} (${m.time}): ${m.text}`)
                .join("\n\n");
            }
          } catch {
            // Non-fatal: still deliver with the messages we already captured.
          }
        }

        if (ownerRepliedLive) {
          logRecords.push({
            kind: "burst_dropped",
            loggedAt: new Date(nowMs).toISOString(),
            convKey: burst.convKey,
            reason: "owner_replied_confirmed_in_context",
          });
          continue;
        }

        const formatted = formatNowNotification({
          burst,
          decision,
          contextText,
          botParticipated,
          ownerName,
        });

        const bucket = nowBatchesByBot.get(decision.targetBot) || [];
        bucket.push({ convKey: burst.convKey, formatted });
        nowBatchesByBot.set(decision.targetBot, bucket);
      }

      // Combine all `now` notifications for the same bot in this tick into ONE wake/envelope.
      for (const [targetBotId, entries] of nowBatchesByBot.entries()) {
        const combined = entries.map((e) => e.formatted).join("\n\n---\n\n");
        const delivery = deliverToBot({
          targetBotId,
          runningBotId: ctx.bot.id,
          bots,
          emit: (msg) => ctx.emit(msg),
          sendToBot: ctx.sendToBot,
          message: combined,
          priority: "now",
          nowMs,
        });
        deliveries.push({
          convKeys: entries.map((e) => e.convKey),
          ...delivery,
        });
      }
    }

    // Periodic digest flush per bot (1 batched turn every digestIntervalMs, default 3h).
    for (const [botId, items] of Object.entries(state.digests)) {
      if (!Array.isArray(items) || items.length === 0) continue;
      const lastFlush = Number(state.lastDigestFlushAt[botId] || 0);
      const interval = Number(config.digestIntervalMs || 10_800_000);
      if (lastFlush === 0) {
        state.lastDigestFlushAt[botId] = nowMs;
        continue;
      }
      if (nowMs - lastFlush >= interval) {
        const digestMsg = formatDigestNotification(items, logPath, ownerName);
        const delivery = deliverToBot({
          targetBotId: botId,
          runningBotId: ctx.bot.id,
          bots,
          emit: (msg) => ctx.emit(msg),
          sendToBot: ctx.sendToBot,
          message: digestMsg,
          priority: "digest",
          nowMs,
        });
        deliveries.push({ digestFor: botId, count: items.length, ...delivery });
        state.digests[botId] = [];
        state.lastDigestFlushAt[botId] = nowMs;
      }
    }

    // Persist audit log & shared state.
    appendJsonlRolling(logPath, logRecords, config.maxLogLines || 5000);
    state.lastPollAtMs = nowMs;
    state.lastPollByBot = ctx.bot.id;
    state.lastSearchTs = nowSec;
    pruneStateMaps(state, nowMs, config);
    writeJsonAtomic(statePath, state);

    await ctx.saveState({
      lastFleetPollAt: new Date(nowMs).toISOString(),
      lastPollByBot: ctx.bot.id,
      rawEventCount: rawEvents.length,
      readyBurstCount: readyBursts.length,
      deliveries,
    });
  } finally {
    releasePollLease(lockPath);
  }
}
