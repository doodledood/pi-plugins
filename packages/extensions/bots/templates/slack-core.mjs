// Shared primitives for Pi bot Slack triggers (slack-inbox, slack-self-dm, slack-takeover).
// One source of truth for paths, atomic JSON I/O, Slack MCP parsers, target-list matching,
// fleet leases/delivery, and stateless headless Pi triage/routing with fallback models.

import { spawn } from "node:child_process";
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
import { fileURLToPath } from "node:url";

export const DEFAULT_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
export const DEFAULT_BOTS_ROOT = join(DEFAULT_AGENT_DIR, "bots");

const MCP_FOOTER_RE = /[*_]+Sent using[*_]+\s*<@[A-Z0-9]+\|[^>]*>\s*$/i;
const THREAD_LINE_RE = /^Thread:\s*(\d+)\s+repl(?:y|ies)\s*(?:\(latest:\s*(.+?)\))?\s*$/i;

let inboxSeq = 0;

// ---------------------------------------------------------------------------
// Paths, config & atomic JSON I/O
// ---------------------------------------------------------------------------

export function resolveBotsRoot(ctx) {
  if (typeof ctx?.botsRoot === "string" && ctx.botsRoot.trim()) return ctx.botsRoot;
  if (typeof ctx?.bot?.dir === "string" && ctx.bot.dir.trim()) return dirname(ctx.bot.dir);
  return DEFAULT_BOTS_ROOT;
}

export function expandPath(p) {
  if (typeof p !== "string") return "";
  const s = p.trim();
  if (s.startsWith("~/")) return join(homedir(), s.slice(2));
  if (s.startsWith("$PI_CODING_AGENT_DIR/")) return join(DEFAULT_AGENT_DIR, s.slice("$PI_CODING_AGENT_DIR/".length));
  return s;
}

export function readJsonSafe(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  // `.tmp.` matches pi-bots InboxWatcher's ignore filter so watchers never read partial writes.
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

export function appendJsonlRolling(filePath, records, maxLines = 5000) {
  if (!records?.length) return;
  const limit = Math.max(1, Math.floor(Number(maxLines) || 5000));
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
  try {
    // Every non-empty JSONL line is at least 3 bytes ("{}\n"), so any file with > limit lines
    // necessarily has size > limit * 2; this keeps tiny files fast while strictly enforcing limit.
    if (statSync(filePath).size > limit * 2) {
      const lines = readFileSync(filePath, "utf8").split("\n").filter(Boolean);
      if (lines.length > limit) {
        const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
        writeFileSync(tmp, `${lines.slice(-limit).join("\n")}\n`, "utf8");
        renameSync(tmp, filePath);
      }
    }
  } catch (err) {
    console.error(`[slack-core] appendJsonlRolling rotation failed for ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const DEFAULT_WORKDAYS = [1, 2, 3, 4, 5]; // Mon–Fri (0=Sun .. 6=Sat)

function defaultHostTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function isWithinWorkHours(nowMs, workHours = {}) {
  const rawTz = typeof workHours?.timeZone === "string" ? workHours.timeZone.trim() : "";
  const timeZone = rawTz || defaultHostTimeZone();
  const workdays = Array.isArray(workHours?.workdays) && workHours.workdays.length > 0 ? workHours.workdays : DEFAULT_WORKDAYS;
  const startHour = Number(workHours?.startHour ?? 9);
  const endHour = Number(workHours?.endHour ?? 20);
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(dtf.formatToParts(new Date(nowMs)).map((p) => [p.type, p.value]));
  const weekday = WEEKDAY_MAP[parts.weekday] ?? -1;
  const hour = Number(parts.hour);
  return workdays.includes(weekday) && hour >= startHour && hour < endHour;
}

export const VALID_REPLY_POLICY_MODES = new Set(["ask-first", "three-tier"]);

export function resolveReplyPolicyMode(value) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return "ask-first";
  }
  const normalized = String(value).trim();
  if (!VALID_REPLY_POLICY_MODES.has(normalized)) {
    throw new Error(
      `Invalid replyPolicyMode "${normalized}" in slack-inbox.config.json (expected "ask-first" or "three-tier").`,
    );
  }
  return normalized;
}

export function loadSlackConfig(botsRoot = DEFAULT_BOTS_ROOT, overrides = {}) {
  const defaults = {
    ownerUserId: "",
    ownerName: "the owner",
    workspaceUrl: "",
    selfDmChannelId: "",
    defaultBotId: "chief-of-staff",
    replyPolicyMode: "ask-first",
    minPollIntervalMs: 90_000,
    selfDmMinPollIntervalMs: 18_000,
    selfDmThreadMaxAgeHours: 24,
    selfDmBotPostMaxAgeHours: 4,
    selfDmTopLevelReplyMaxAgeHours: 0,
    selfDmMaxActiveThreads: 10,
    trackedThreadsPollEveryNTicks: 2,
    maxTrackedThreads: 10,
    trackedThreadMaxAgeHours: 48,
    settleWindowMs: 120_000,
    maxBurstWaitMs: 300_000,
    digestFlushIntervalMs: 9_000_000,
    digestWorkHours: {
      timeZone: "",
      workdays: [1, 2, 3, 4, 5],
      startHour: 9,
      endHour: 20,
    },
    digestMaxPending: 40,
    digestMaxAgeHours: 72,
    maxLogLines: 5000,
    usernotedEnabled: true,
    triage: {
      enabled: true,
      model: "",
      thinking: "off",
      serviceTier: "",
      timeoutMs: 35_000,
      extraExtensions: [],
      fallbackModels: [],
    },
    noiseBotUserIds: [],
    noiseBotNames: [],
    noiseChannelNames: [],
    ignoreUsernotedTypes: ["jitcal", "saved"],
    botAlertRegex: "",
    immediateUrgencyChannelPrefixes: ["#ext-"],
    immediateUrgencyRegex: "",
    routingHints: {},
    ...overrides,
  };
  const user = readJsonSafe(join(botsRoot, "_shared", "slack-inbox.config.json"), {});
  return {
    ...defaults,
    ...user,
    triage: { ...defaults.triage, ...(user.triage || {}) },
    digestWorkHours: { ...defaults.digestWorkHours, ...(user.digestWorkHours || {}) },
  };
}

// ---------------------------------------------------------------------------
// Timestamps, links & bot-author checks
// ---------------------------------------------------------------------------

export function compareSlackTs(a, b) {
  const [aSec = "0", aFrac = "0"] = String(a || "0").split(".");
  const [bSec = "0", bFrac = "0"] = String(b || "0").split(".");
  return Number(aSec) - Number(bSec) || Number(aFrac.padEnd(6, "0")) - Number(bFrac.padEnd(6, "0"));
}

export function slackTsToMs(ts) {
  const n = Number(ts);
  return Number.isFinite(n) && n > 0 ? Math.floor(n * 1000) : 0;
}

export function makeConvKey(channelId, threadTs) {
  return `${channelId}:${threadTs || "root"}`;
}

export function isRobotPrefixed(text) {
  return /^\s*(?::robot_face:|🤖)/u.test(String(text || ""));
}

export function isBotAuthoredText(text) {
  const s = String(text || "");
  return isRobotPrefixed(s) || MCP_FOOTER_RE.test(s);
}

export function hasBotParticipated(messages, ownerUserId) {
  return Boolean(
    ownerUserId &&
      Array.isArray(messages) &&
      messages.some((m) => m && m.senderId === ownerUserId && isRobotPrefixed(m.text)),
  );
}

export function buildSlackPermalink(workspaceUrl, channelId, ts, threadTs = "") {
  const base = String(workspaceUrl || "").replace(/\/+$/, "");
  if (!base || !channelId || !ts) return "";
  const query = threadTs && threadTs !== ts ? `?thread_ts=${threadTs}&cid=${channelId}` : "";
  return `${base}/archives/${channelId}/p${String(ts).replace(".", "")}${query}`;
}

export function extractThreadTsFromPermalink(permalink) {
  if (!permalink) return "";
  try {
    const t = new URL(permalink).searchParams.get("thread_ts");
    if (t && /^\d{10}\.\d{6}$/.test(t)) return t;
  } catch {
    const m = String(permalink).match(/thread_ts=(\d{10}\.\d{6})/);
    if (m) return m[1];
  }
  return "";
}

export function extractSlackLinkTarget(text) {
  const m = String(text || "").match(
    /https?:\/\/[a-z0-9.-]*slack\.com\/archives\/([A-Z0-9]+)(?:\/p(\d{10})(\d{6}))?(?:\?[^\s>|)]+)?/i,
  );
  if (!m) return null;
  const link = m[0].replace(/[>.,;!?)]+$/, "");
  const channelId = m[1].toUpperCase();
  const messageTs = m[2] && m[3] ? `${m[2]}.${m[3]}` : "";
  const threadTs = extractThreadTsFromPermalink(link);
  return { link, channelId, messageTs, threadTs, hasExplicitThreadParam: Boolean(threadTs) };
}

// ---------------------------------------------------------------------------
// Slack MCP payload unwrapping & parsers
// ---------------------------------------------------------------------------

function unquoteLines(lines) {
  return lines.map((l) => (l.startsWith("> ") ? l.slice(2) : l === ">" ? "" : l)).join("\n").trim();
}

export function unwrapSlackMcpPayload(raw) {
  if (raw && typeof raw === "object") {
    if (typeof raw.results === "string") return raw.results;
    if (typeof raw.messages === "string") return raw.messages;
    if (typeof raw.text === "string") return raw.text;
    return "";
  }
  if (typeof raw !== "string") return "";
  const t = raw.trim();
  if (t.startsWith("{")) {
    try {
      const p = JSON.parse(t);
      if (typeof p?.results === "string") return p.results;
      if (typeof p?.messages === "string") return p.messages;
      if (typeof p?.text === "string") return p.text;
    } catch {}
  }
  return raw;
}

/**
 * Extracts a Slack pagination cursor from raw MCP payloads.
 * Supports live Slack MCP `pagination_info` ("use cursor: `...`"), `next_cursor`,
 * `response_metadata.next_cursor`, and plain-text cursor hints.
 */
export function extractSlackPaginationCursor(raw) {
  const extractFromString = (s) => {
    if (typeof s !== "string" || !s) return "";
    const backtickMatch = s.match(/\bcursor:\s*`([^`\s]+)`/i);
    if (backtickMatch) return backtickMatch[1].trim();
    const plainMatch = s.match(/\bnext_cursor\s*[:=]\s*["'`]?([A-Za-z0-9_=+/.-]{4,})["'`]?/i);
    if (plainMatch) return plainMatch[1].trim();
    return "";
  };

  let obj = raw && typeof raw === "object" ? raw : null;
  if (!obj && typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object") obj = parsed;
      } catch {}
    }
    if (!obj) return extractFromString(trimmed);
  }
  if (!obj) return "";

  for (const direct of [obj.next_cursor, obj.nextCursor, obj.response_metadata?.next_cursor]) {
    if (typeof direct === "string" && direct.trim()) return direct.trim();
  }
  for (const textField of [obj.pagination_info, obj.paginationInfo, obj.messages, obj.results, obj.text]) {
    const found = extractFromString(textField);
    if (found) return found;
  }
  return "";
}

export function parseSearchResults(raw, workspaceUrl = "") {
  const unwrapped = unwrapSlackMcpPayload(raw);
  if (!unwrapped) return [];
  const items = [];
  for (const block of unwrapped.split(/^### Result \d+ of \d+\s*$/m).slice(1)) {
    const lines = (block.split(/\n---\s*(?:\n|$)/)[0] ?? block).split("\n");
    let channelRaw = "", participants = "", fromRaw = "", time = "", ts = "", permalink = "";
    const textLines = [];
    let inText = false;
    for (const line of lines) {
      if (inText) { textLines.push(line); continue; }
      if (line.startsWith("Channel:")) channelRaw = line.slice(8).trim();
      else if (line.startsWith("Participants:")) participants = line.slice(13).trim();
      else if (line.startsWith("From:")) fromRaw = line.slice(5).trim();
      else if (line.startsWith("Time:")) time = line.slice(5).trim();
      else if (line.startsWith("Message_ts:")) ts = line.slice(11).trim();
      else if (line.startsWith("Permalink:")) {
        const lm = line.match(/\((https?:\/\/[^)]+)\)/);
        permalink = lm ? lm[1] : line.slice(10).trim();
      } else if (line.startsWith("Text:")) {
        inText = true;
        const rest = line.slice(5).trim();
        if (rest) textLines.push(rest);
      }
    }
    const channelId = channelRaw.match(/\(ID:\s*([A-Z0-9]+)\)/)?.[1] || "";
    if (!channelId || !ts) continue;
    const rawChannelName = channelRaw.replace(/\s*\(ID:\s*[A-Z0-9]+\)\s*$/, "").trim();
    const isDm = channelId.startsWith("D") || /^(?:Group )?DM\b/i.test(rawChannelName);
    const senderId = fromRaw.match(/\(ID:\s*([A-Z0-9]+)\)/)?.[1] || "";
    const isBot = /\[BOT\]/i.test(fromRaw);
    const senderName = fromRaw.replace(/\[BOT\]/gi, "").replace(/\s*\(ID:\s*[A-Z0-9]+\)/g, "").replace(/\s*<[^>]+>/g, "").trim();
    const threadTs = extractThreadTsFromPermalink(permalink);
    items.push({
      channelId,
      channelName: isDm && participants ? `${rawChannelName} (${participants})` : rawChannelName || channelId,
      rawChannelName,
      isDm,
      participants,
      senderId,
      senderName: senderName || senderId || "unknown",
      isBot,
      time,
      ts,
      threadTs,
      permalink: permalink || buildSlackPermalink(workspaceUrl, channelId, ts, threadTs),
      text: unquoteLines(textLines),
    });
  }
  return items;
}

export function parseThreadMessages(raw) {
  const unwrapped = unwrapSlackMcpPayload(raw);
  if (!unwrapped) return [];
  const sections = unwrapped.split(/^(?:=== THREAD PARENT MESSAGE ===|--- Reply \d+ of \d+ ---)\s*$/m);
  const messages = [];
  for (let i = 1; i < sections.length; i++) {
    let fromRaw = "", time = "", ts = "", pastHeader = false;
    const textLines = [];
    for (const line of sections[i].split("\n")) {
      if (!pastHeader && line.startsWith("From:")) fromRaw = line.slice(5).trim();
      else if (!pastHeader && line.startsWith("Time:")) time = line.slice(5).trim();
      else if (!pastHeader && line.startsWith("Message TS:")) { ts = line.slice(11).trim(); pastHeader = true; }
      else if (pastHeader) {
        if (/^=== THREAD REPLIES/.test(line)) break;
        if (/^Reactions:/.test(line)) continue;
        textLines.push(line);
      }
    }
    if (!ts) continue;
    const senderId = fromRaw.match(/\(([UW][A-Z0-9]+)\)\s*$/)?.[1] || "";
    const senderName = fromRaw.replace(/\s*\([UW][A-Z0-9]+\)\s*$/, "").replace(/\s*<[^>]+>/g, "").trim();
    messages.push({ senderId, senderName: senderName || senderId || "unknown", time, ts, text: unquoteLines(textLines), isParent: i === 1 });
  }
  return messages;
}

export function parseChannelMessages(raw) {
  const unwrapped = unwrapSlackMcpPayload(raw);
  if (!unwrapped) return [];
  const matches = [...unwrapped.matchAll(/^=== Message from (.*?) \(([A-Z0-9]+)\) at (.*?) ===\s*$/gm)];
  const messages = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const body = unwrapped.slice((m.index ?? 0) + m[0].length, i + 1 < matches.length ? matches[i + 1].index : unwrapped.length).trim();
    let ts = "", threadReplyCount = 0, threadLatest = "";
    const textLines = [];
    for (const line of body.split("\n")) {
      const stripped = line.replace(/^>\s?/, "").trim();
      if (!ts && stripped.startsWith("Message TS:")) { ts = stripped.slice(11).trim(); continue; }
      const tm = THREAD_LINE_RE.exec(stripped);
      if (tm) { threadReplyCount = Number(tm[1] || 0); threadLatest = (tm[2] || "").trim(); continue; }
      if (/^Reactions:/.test(stripped)) continue;
      textLines.push(line);
    }
    if (!ts) continue;
    messages.push({
      senderId: m[2],
      senderName: m[1].replace(/\s*<[^>]+>/g, "").trim() || m[2],
      time: m[3].trim(),
      ts,
      text: unquoteLines(textLines),
      threadReplyCount,
      threadLatest,
    });
  }
  return messages;
}

// ---------------------------------------------------------------------------
// Target sets (slack-watches.json & slack-muted.json)
// ---------------------------------------------------------------------------

export function addTargetEntriesToSet(entries, targetSet, nowMs = Date.now(), { channelMatchesThreads = true } = {}) {
  if (!Array.isArray(entries)) return;
  const channelSuffix = channelMatchesThreads ? "*" : "root";
  for (const e of entries) {
    if (!e || typeof e !== "object") continue;
    const expMs = typeof e.expiresAt === "string" ? Date.parse(e.expiresAt) : Number.NaN;
    if (Number.isFinite(expMs) && expMs <= nowMs) continue;
    let channelId = typeof e.channel_id === "string" ? e.channel_id.trim() : "";
    let threadTs = typeof e.thread_ts === "string" ? e.thread_ts.trim() : "";
    if (typeof e.link === "string" && e.link.trim()) {
      const lt = extractSlackLinkTarget(e.link);
      if (lt) {
        if (!channelId) channelId = lt.channelId;
        if (!threadTs && lt.threadTs) threadTs = lt.threadTs;
        if (!threadTs && e.kind !== "channel" && lt.messageTs) threadTs = lt.messageTs;
      }
    }
    if (!channelId) continue;
    targetSet.add(e.kind === "channel" || !threadTs ? `${channelId}:${channelSuffix}` : `${channelId}:${threadTs}`);
  }
}

export function eventMatchesTargetSet(event, targetSet) {
  if (!targetSet || targetSet.size === 0) return false;
  if (targetSet.has(`${event.channelId}:*`)) return true;
  const isThreadReply = Boolean(event.threadTs && event.threadTs !== event.ts);
  if (!isThreadReply && targetSet.has(`${event.channelId}:root`)) return true;
  return targetSet.has(`${event.channelId}:${event.threadTs || event.ts}`);
}

export const DEFAULT_SLACK_WATCH_STALE_MS = 20 * 60 * 1000;

export function isBotSlackWatchHealthy(botsRoot, botId, nowMs = Date.now(), maxStaleMs = DEFAULT_SLACK_WATCH_STALE_MS) {
  if (!Number.isFinite(maxStaleMs) || maxStaleMs < 0) return false;
  const botDir = join(botsRoot, botId);
  // If bot.json exists, the bot must be online (.lock with live PID) for its slack-watch to run.
  if (existsSync(join(botDir, "bot.json")) && !isBotOnline(join(botDir, ".lock"))) {
    return false;
  }
  const statePath = join(botDir, "state", "trigger-slack-watch.json");
  if (existsSync(statePath)) {
    const triggerState = readJsonSafe(statePath, null);
    if (!triggerState || typeof triggerState !== "object" || Array.isArray(triggerState)) return false;
    if (triggerState.pausedForErrors) return false;
    if (triggerState.lastRunAt !== undefined && triggerState.lastRunAt !== null && triggerState.lastRunAt !== "") {
      const lastRunMs = Date.parse(String(triggerState.lastRunAt));
      if (!Number.isFinite(lastRunMs) || nowMs - lastRunMs > maxStaleMs) return false;
    }
  }
  return true;
}

export function loadActiveSlackWatches(botsRoot = DEFAULT_BOTS_ROOT, opts = {}) {
  const set = new Set();
  if (!existsSync(botsRoot)) return set;
  const nowMs = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();
  const maxStaleMs = typeof opts.maxStaleMs === "number" ? opts.maxStaleMs : DEFAULT_SLACK_WATCH_STALE_MS;
  for (const entry of readdirSync(botsRoot)) {
    if (entry.startsWith("_") || entry.startsWith(".")) continue;
    if (!isBotSlackWatchHealthy(botsRoot, entry, nowMs, maxStaleMs)) continue;
    // slack-watch.mjs kind:"channel" only polls top-level channel messages (slack_read_channel),
    // never thread replies — so channel watches only cover ":root", preventing slack-inbox from
    // silently dropping replies in unwatched threads of a watched channel.
    addTargetEntriesToSet(readJsonSafe(join(botsRoot, entry, "slack-watches.json"), []), set, nowMs, {
      channelMatchesThreads: false,
    });
  }
  return set;
}

export function loadMutedTargets(botsRoot = DEFAULT_BOTS_ROOT) {
  const set = new Set();
  addTargetEntriesToSet(readJsonSafe(join(botsRoot, "_shared", "slack-muted.json"), []), set);
  return set;
}

// ---------------------------------------------------------------------------
// Fleet discovery, locking & zero-middleman delivery
// ---------------------------------------------------------------------------

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function isBotOnline(lockPath) {
  return isPidAlive(readJsonSafe(lockPath, null)?.pid);
}

export function listAllBotIds(botsRoot = DEFAULT_BOTS_ROOT) {
  if (!existsSync(botsRoot)) return [];
  return readdirSync(botsRoot)
    .filter((e) => !e.startsWith("_") && !e.startsWith(".") && existsSync(join(botsRoot, e, "bot.json")))
    .sort();
}

export function discoverBots(botsRoot = DEFAULT_BOTS_ROOT) {
  return listAllBotIds(botsRoot)
    .map((entry) => {
      const botDir = join(botsRoot, entry);
      const cfg = readJsonSafe(join(botDir, "bot.json"), null);
      if (!cfg?.id) return null;
      const lockFile = join(botDir, ".lock");
      return {
        id: String(cfg.id),
        name: String(cfg.name || cfg.id),
        role: String(cfg.role || ""),
        dir: botDir,
        inboxDir: join(botDir, "inbox"),
        lockFile,
        online: isBotOnline(lockFile),
      };
    })
    .filter(Boolean);
}

export function listFleetBots(ctx, botsRoot = DEFAULT_BOTS_ROOT) {
  if (typeof ctx?.listBots === "function") {
    return ctx.listBots().map((b) => ({
      ...b,
      dir: join(botsRoot, b.id),
      inboxDir: join(botsRoot, b.id, "inbox"),
      online: Boolean(b.active),
    }));
  }
  return discoverBots(botsRoot);
}

export function writeInboxEnvelope(inboxDir, message, nowMs = Date.now(), fromName = "slack-inbox") {
  mkdirSync(inboxDir, { recursive: true });
  const id = randomUUID().slice(0, 12);
  const envelope = { schemaVersion: 1, id, ts: new Date(nowMs).toISOString(), fromKind: "session", fromId: null, fromName, message };
  const filename = `${String(nowMs).padStart(15, "0")}-${String(inboxSeq++).padStart(6, "0")}-${id}.json`;
  writeJsonAtomic(join(inboxDir, filename), envelope);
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
  fromName = "slack-inbox",
  queueIfOffline = false,
  fallbackBotId = "",
}) {
  const target = bots.find((b) => b.id === targetBotId);
  if (targetBotId === runningBotId) {
    emit(message);
    return { deliveredTo: runningBotId, mode: "emit" };
  }
  if (!target) {
    if (fallbackBotId && fallbackBotId !== targetBotId) {
      const fallback = bots.find((b) => b.id === fallbackBotId);
      if (fallback) {
        if (fallback.id === runningBotId) {
          emit(message);
          return { deliveredTo: runningBotId, mode: "emit_fallback", intendedBot: targetBotId };
        }
        if (typeof sendToBot === "function") {
          const res = sendToBot(fallback.id, message);
          return {
            deliveredTo: res.botId,
            mode: res.active ? "inbox_live_fallback" : "inbox_queued_fallback",
            intendedBot: targetBotId,
          };
        }
        writeInboxEnvelope(fallback.inboxDir, message, nowMs, fromName);
        return {
          deliveredTo: fallback.id,
          mode: fallback.online ? "inbox_live_fallback" : "inbox_queued_fallback",
          intendedBot: targetBotId,
        };
      }
    }
    emit(message);
    return { deliveredTo: runningBotId, mode: "emit" };
  }
  if (target.online || priority !== "now" || queueIfOffline) {
    if (typeof sendToBot === "function") {
      const res = sendToBot(target.id, message);
      return {
        deliveredTo: res.botId,
        mode: res.active ? "inbox_live" : "inbox_queued",
        ...(res.active ? {} : { targetOffline: true }),
      };
    }
    writeInboxEnvelope(target.inboxDir, message, nowMs, fromName);
    return {
      deliveredTo: target.id,
      mode: target.online ? "inbox_live" : "inbox_queued",
      ...(target.online ? {} : { targetOffline: true }),
    };
  }
  emit(`[Routed for ${target.name} (${target.id}), which is currently offline — surfacing here instead]\n\n${message}`);
  return { deliveredTo: runningBotId, mode: "emit_offline_fallback", intendedBot: target.id };
}

export function acquirePollLease(lockPath, botId, nowMs = Date.now(), staleMs = 180_000) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const payload = JSON.stringify({ pid: process.pid, botId, acquiredAtMs: nowMs });
  const tryCreate = () => {
    const fd = openSync(lockPath, "wx");
    try { writeFileSync(fd, payload, "utf8"); } finally { closeSync(fd); }
  };
  try { tryCreate(); return true; } catch (err) { if (err?.code !== "EEXIST") return false; }

  const existing = readJsonSafe(lockPath, null);
  try {
    if (existing && nowMs - Number(existing.acquiredAtMs || 0) < staleMs && isPidAlive(existing.pid)) return false;
    if (!existing && nowMs - statSync(lockPath).mtimeMs < staleMs) return false;
    unlinkSync(lockPath);
    tryCreate();
    return true;
  } catch {
    return false;
  }
}

export function releasePollLease(lockPath) {
  try {
    if (readJsonSafe(lockPath, null)?.pid === process.pid) unlinkSync(lockPath);
  } catch {}
}

// ---------------------------------------------------------------------------
// Stateless headless Pi JSON triage helper (provider-agnostic fallback ladder)
// ---------------------------------------------------------------------------

const SERVICE_TIER_EXT = fileURLToPath(new URL("./pi-service-tier.mjs", import.meta.url));

/**
 * Builds deterministic CLI arguments for a stateless headless Pi triage/routing subprocess.
 * Always passes `--no-extensions` so standard catalog models never pay extension or MCP server
 * boot overhead on poll ticks, while allowing opt-in `-e` entries via `triage.extraExtensions`
 * and optional sibling `pi-service-tier.mjs` when `serviceTier` is set.
 */
export function buildHeadlessPiArgs({ sysPrompt, userPrompt, model = "", thinking = "off", extraExts = [] }) {
  return [
    "-p",
    "--no-session",
    "--no-tools",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    "--no-extensions",
    ...extraExts.flatMap((e) => ["-e", e]),
    "--mode",
    "json",
    ...(model ? ["--model", model] : []),
    "--thinking",
    thinking || "off",
    "--system-prompt",
    sysPrompt,
    userPrompt,
  ];
}

export function buildTriageAttempts(triageConfig = {}) {
  const primary = {
    model: triageConfig.model || "",
    thinking: triageConfig.thinking || "off",
    serviceTier: String(triageConfig.serviceTier || "").trim(),
  };
  const attempts = [primary];
  const seen = new Set([`${primary.model}|${primary.thinking}|${primary.serviceTier}`]);
  const pushAttempt = (entry) => {
    const norm =
      typeof entry === "string"
        ? { model: entry, thinking: primary.thinking, serviceTier: "" }
        : {
            model: entry?.model || "",
            thinking: entry?.thinking ?? primary.thinking,
            serviceTier: String(entry?.serviceTier || "").trim(),
          };
    const key = `${norm.model}|${norm.thinking}|${norm.serviceTier}`;
    if (!seen.has(key)) {
      seen.add(key);
      attempts.push(norm);
    }
  };
  // Always auto-fallback from flex/priority to standard on the same model before switching models.
  if (primary.serviceTier) {
    pushAttempt({ model: primary.model, thinking: primary.thinking, serviceTier: "" });
  }
  for (const fb of Array.isArray(triageConfig.fallbackModels) ? triageConfig.fallbackModels : []) {
    pushAttempt(fb);
  }
  return attempts;
}

export function extractAssistantFromPiJsonLines(stdout) {
  let text = "";
  let usage = null;
  let errorMessage = "";
  for (const line of String(stdout || "").split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const evt = JSON.parse(line);
      if (evt?.type === "message_end" && evt?.message?.role === "assistant") {
        if (evt.message.stopReason === "error") {
          errorMessage = evt.message.errorMessage || "provider returned stopReason=error";
        } else {
          const blocks = (evt.message.content || [])
            .filter((c) => c?.type === "text" && typeof c.text === "string")
            .map((c) => c.text);
          if (blocks.length > 0) {
            text = blocks.join("\n");
            errorMessage = "";
          }
        }
        if (evt.message.usage) usage = evt.message.usage;
      }
    } catch {}
  }
  if (errorMessage) throw new Error(errorMessage);
  if (!text.trim()) throw new Error("empty assistant output");
  return { text, usage };
}

export async function invokePiOnce({
  sysPrompt,
  userPrompt,
  model,
  thinking,
  serviceTier = "",
  extraExts = [],
  timeoutMs,
  signal,
  failFastOnAutoRetry = false,
  piBin = "pi",
}) {
  const tier = String(serviceTier || "").trim();
  const effectiveExts = [
    ...extraExts,
    ...(tier && existsSync(SERVICE_TIER_EXT) && !extraExts.includes(SERVICE_TIER_EXT) ? [SERVICE_TIER_EXT] : []),
  ];
  const args = buildHeadlessPiArgs({ sysPrompt, userPrompt, model, thinking, extraExts: effectiveExts });
  const env = {
    ...process.env,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_SERVICE_TIER: tier,
  };
  const stdout = await new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) return rejectPromise(new Error("aborted"));
    const child = spawn(piBin, args, { stdio: ["ignore", "pipe", "pipe"], env });
    let out = "", err = "", lineBuf = "", lastObservedError = "", settled = false, exited = false;
    let forceKillTimer = null;
    const clearForceKill = () => {
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
    };
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn(val);
    };
    const kill = () => {
      if (exited) return;
      try { child.kill("SIGTERM"); } catch {}
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          forceKillTimer = null;
          if (!exited) {
            try { child.kill("SIGKILL"); } catch {}
          }
        }, 1_500);
        forceKillTimer.unref?.();
      }
    };
    const timer = setTimeout(() => {
      kill();
      const stderrErrors = err
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !/^Warning:/i.test(l))
        .join(" ")
        .slice(0, 200);
      const detail = (lastObservedError || stderrErrors).replace(/\s+/g, " ").trim().slice(0, 200);
      done(
        rejectPromise,
        new Error(detail ? `timed out after ${timeoutMs}ms (${detail})` : `timed out after ${timeoutMs}ms`),
      );
    }, timeoutMs);
    timer.unref?.();
    const onAbort = () => { kill(); done(rejectPromise, new Error("aborted")); };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (d) => {
      const chunk = d.toString("utf8");
      out += chunk;
      lineBuf += chunk;
      let nl;
      while ((nl = lineBuf.indexOf("\n")) !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line.startsWith("{")) continue;
        try {
          const evt = JSON.parse(line);
          if (evt?.type === "message_end" && evt?.message?.role === "assistant") {
            if (evt.message.stopReason === "error") {
              lastObservedError = evt.message.errorMessage || "provider returned stopReason=error";
            } else if ((evt.message.content || []).some((c) => c?.type === "text" && typeof c.text === "string" && c.text.trim())) {
              lastObservedError = "";
            }
          } else if (evt?.type === "auto_retry_start") {
            const retryErr = evt.errorMessage || lastObservedError || "provider retryable error";
            lastObservedError = retryErr;
            if (failFastOnAutoRetry) {
              kill();
              done(rejectPromise, new Error(retryErr));
              return;
            }
          }
        } catch {}
      }
    });
    child.stderr.on("data", (d) => { err += d.toString("utf8"); });
    child.on("error", (e) => { exited = true; clearForceKill(); done(rejectPromise, e); });
    child.on("close", (code) => {
      exited = true;
      clearForceKill();
      done(code === 0 ? resolvePromise : rejectPromise, code === 0 ? out : new Error(`pi exited ${code}: ${err.trim().slice(0, 200)}`));
    });
  });

  const { text, usage } = extractAssistantFromPiJsonLines(stdout);
  return { text, usage, model, serviceTier: tier || "standard" };
}

export const MIN_FAIR_SHARE_MS = 15_000;
export const TICK_DEADLINE_SAFETY_MARGIN_MS = 8_000;
export const MIN_TICK_BUDGET_MS = 30_000;

export function computeTickDeadlineMs(ctx, deps = {}, defaultTimeoutMs = 90_000) {
  const wallNow = typeof deps?.wallNow === "function" ? deps.wallNow : Date.now;
  const rawTimeout = Number(ctx?.trigger?.timeoutMs);
  const triggerTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : defaultTimeoutMs;
  const budgetMs =
    typeof deps?.tickBudgetMs === "number"
      ? deps.tickBudgetMs
      : Math.max(MIN_TICK_BUDGET_MS, triggerTimeoutMs - TICK_DEADLINE_SAFETY_MARGIN_MS);
  return wallNow() + budgetMs;
}

export function hasConfiguredTriageModel(config) {
  return (
    Boolean(String(config?.triage?.model || "").trim()) ||
    (Array.isArray(config?.triage?.fallbackModels) && config.triage.fallbackModels.length > 0)
  );
}

export const TRANSPORT_DEFER_MAX_AGE_MS = 6 * 3600 * 1000;
export const TRANSPORT_BACKOFF_STEPS_MS = [2 * 60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000];

const TRANSPORT_UNREACHABLE_RE =
  /\b(?:UND_ERR_CONNECT_TIMEOUT|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ETIMEDOUT)\b|Connect Timeout Error|\bfetch failed\b/i;

function isTimeoutError(err) {
  if (err && typeof err === "object" && (err.code === "ETIMEDOUT" || err.name === "TimeoutError")) return true;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /\b(?:timed?\s*out|timeout|etimedout)\b/i.test(msg);
}

export function isTransportUnreachableError(err) {
  if (err && typeof err === "object") {
    if (err.code === "TRANSPORT_UNREACHABLE") return true;
    const code = String(err.code || err.cause?.code || "");
    if (TRANSPORT_UNREACHABLE_RE.test(code)) return true;
  }
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return TRANSPORT_UNREACHABLE_RE.test(msg);
}

export function isTriageTransportUnreachableError(err) {
  return Boolean(err && typeof err === "object" && err.code === "TRANSPORT_UNREACHABLE");
}

function extractModelProvider(model) {
  const s = String(model || "").trim();
  const slash = s.indexOf("/");
  return slash > 0 ? s.slice(0, slash).toLowerCase() : "";
}

export async function runPiFlashJson({
  sysPrompt,
  userPrompt,
  config,
  signal,
  maxTimeoutMs = 50_000,
  totalBudgetMs = 0,
  perAttemptMaxMs = 0,
  invoke = invokePiOnce,
  now = Date.now,
}) {
  const t = config.triage || {};
  const baseTimeoutMs = Math.min(t.timeoutMs || maxTimeoutMs, maxTimeoutMs);
  const effectivePerAttemptMs = perAttemptMaxMs > 0 ? Math.min(baseTimeoutMs, perAttemptMaxMs) : baseTimeoutMs;
  const deadlineMs = totalBudgetMs > 0 ? now() + totalBudgetMs : 0;
  const extraExts = [
    ...(Array.isArray(t.extraExtensions) ? t.extraExtensions : []),
    ...(typeof t.extensionPath === "string" ? [t.extensionPath] : []),
  ]
    .map(expandPath)
    .filter((p) => p && existsSync(p));

  const queue = buildTriageAttempts(t);
  const errors = [];
  let sawTransportUnreachable = false;
  let sawOtherError = false;
  const unreachableProviders = new Set();
  while (queue.length > 0) {
    if (signal?.aborted) throw new Error("aborted");
    const remainingAttempts = queue.length;
    const attempt = queue.shift();
    let timeoutMs = effectivePerAttemptMs;
    if (deadlineMs > 0) {
      const remainingMs = Math.floor(deadlineMs - now());
      if (remainingMs < 1_000) {
        errors.push("budget exhausted");
        sawOtherError = true;
        break;
      }
      const fairShareMs = Math.max(MIN_FAIR_SHARE_MS, Math.floor(remainingMs / remainingAttempts));
      timeoutMs = Math.min(effectivePerAttemptMs, remainingMs, fairShareMs);
    }
    try {
      return await invoke({
        sysPrompt,
        userPrompt,
        ...attempt,
        extraExts,
        timeoutMs,
        signal,
        failFastOnAutoRetry: remainingAttempts > 1,
      });
    } catch (err) {
      errors.push(`${attempt.model || "default"}(${attempt.serviceTier || "std"}): ${err instanceof Error ? err.message : String(err)}`);
      const provider = extractModelProvider(attempt.model);
      const transportDown = isTransportUnreachableError(err);
      if (transportDown) {
        sawTransportUnreachable = true;
        if (provider) unreachableProviders.add(provider);
      } else {
        sawOtherError = true;
      }
      // A TCP/DNS connect failure (e.g. UND_ERR_CONNECT_TIMEOUT, ECONNREFUSED, ENOTFOUND, ETIMEDOUT, fetch failed) means
      // the provider's gateway itself is unreachable — skip remaining attempts on that same provider
      // so distinct-provider fallbacks run immediately (or fail fast instead of burning the whole tick).
      if (provider && transportDown && queue.length > 0) {
        let skipped = 0;
        for (let i = queue.length - 1; i >= 0; i--) {
          if (extractModelProvider(queue[i].model) === provider) {
            queue.splice(i, 1);
            skipped++;
          }
        }
        if (skipped > 0) {
          errors.push(`skipped ${skipped} remaining ${provider}/* attempt(s) (provider unreachable)`);
        }
      } else if (isTimeoutError(err) && queue.length > 1) {
        // When a timed-out attempt still has same-model retries queued ahead of other distinct models
        // (e.g. flex -> standard on a hung provider), defer the same-model retries behind the distinct
        // fallbacks so cross-provider failover happens immediately instead of timing out twice.
        const otherModels = [];
        const sameModel = [];
        for (const next of queue) {
          if (next.model === attempt.model) sameModel.push(next);
          else otherModels.push(next);
        }
        if (otherModels.length > 0 && sameModel.length > 0) {
          queue.length = 0;
          queue.push(...otherModels, ...sameModel);
        }
      }
    }
  }
  const finalErr = new Error(errors.join(" -> "));
  if (sawTransportUnreachable && !sawOtherError) {
    finalErr.code = "TRANSPORT_UNREACHABLE";
    if (unreachableProviders.size === 1) {
      finalErr.provider = [...unreachableProviders][0];
    } else if (unreachableProviders.size > 1) {
      finalErr.providers = [...unreachableProviders];
    }
  }
  throw finalErr;
}

export async function fetchSlackContext(mcp, channelId, threadTs, limit = 10) {
  try {
    if (threadTs) {
      const raw = await mcp.call("slack_read_thread", { channel_id: channelId, message_ts: threadTs, limit: Math.max(limit, 20), response_format: "detailed" }, "slack");
      const msgs = parseThreadMessages(raw);
      return { msgs, text: msgs.slice(-limit).map((m) => `${m.senderName} (${m.time}): ${m.text}`).join("\n\n") };
    }
    const raw = await mcp.call("slack_read_channel", { channel_id: channelId, limit, response_format: "detailed" }, "slack");
    const msgs = parseChannelMessages(raw).reverse();
    return { msgs, text: msgs.map((m) => `${m.senderName} (${m.time}): ${m.text}`).join("\n\n") };
  } catch {
    return { msgs: [], text: "" };
  }
}

export function extractSlackMessageLink(res) {
  const raw = typeof res === "string" ? res : JSON.stringify(res ?? "");
  const m = raw.match(/https:\/\/[a-z0-9.-]*slack\.com\/archives\/[^\s"'\\>)]+/i);
  return m ? m[0] : "";
}

export function resolveModeTimeZone(config = {}) {
  const tz =
    (typeof config?.digestWorkHours?.timeZone === "string" && config.digestWorkHours.timeZone.trim()) ||
    (typeof config?.morningBrief?.timeZone === "string" && config.morningBrief.timeZone.trim()) ||
    (typeof config?.morningBriefTimeZone === "string" && config.morningBriefTimeZone.trim()) ||
    "";
  return tz || defaultHostTimeZone();
}

let cachedBotNotifyKey = "";
let cachedBotNotifyMod = null;
async function loadBotNotifySafe() {
  const notifyUrl = new URL("./bot-notify.mjs", import.meta.url);
  let key = "";
  try {
    const st = statSync(fileURLToPath(notifyUrl));
    key = `${st.mtimeMs}:${st.size}`;
  } catch {
    cachedBotNotifyKey = "";
    cachedBotNotifyMod = null;
    return null;
  }
  if (cachedBotNotifyKey === key && cachedBotNotifyMod) return cachedBotNotifyMod;
  try {
    const mod = await import(`${notifyUrl.href}?v=${encodeURIComponent(key)}`);
    cachedBotNotifyKey = key;
    cachedBotNotifyMod = mod;
    return mod;
  } catch {
    return cachedBotNotifyMod;
  }
}

export async function notifySlackWebhookSafe({
  bot = "bot",
  channelId = "",
  message = "",
  link = "",
  room = "",
  threadTs = "",
  botsRoot = "",
  urgency = "",
  urgent = false,
  needsAttention = false,
  nowMs,
} = {}) {
  if (!channelId || !message) return;
  try {
    const notifyMod = await loadBotNotifySafe();
    if (!notifyMod?.notifySlackSend) return;
    const agentDir = botsRoot ? dirname(botsRoot) : DEFAULT_AGENT_DIR;
    await notifyMod.notifySlackSend({
      bot,
      channelId,
      message,
      link,
      room,
      threadTs,
      agentDir,
      urgency,
      urgent,
      needsAttention,
      ...(typeof nowMs === "number" ? { nowMs } : {}),
    });
  } catch {}
}

export async function sendSelfDmMessage(mcp, selfDmChannelId, message, threadTs = "", opts = {}) {
  if (!selfDmChannelId) return;
  try {
    const res = await mcp.call(
      "slack_send_message",
      { channel_id: selfDmChannelId, message, ...(threadTs ? { thread_ts: threadTs } : {}) },
      "slack",
    );
    await notifySlackWebhookSafe({
      bot: opts.bot || "bot",
      channelId: selfDmChannelId,
      message,
      link: extractSlackMessageLink(res),
      threadTs,
      botsRoot: opts.botsRoot || "",
      urgency: opts.urgency || "",
      urgent: Boolean(opts.urgent),
      needsAttention: Boolean(opts.needsAttention),
      ...(typeof opts.nowMs === "number" ? { nowMs: opts.nowMs } : {}),
    });
  } catch {}
}
