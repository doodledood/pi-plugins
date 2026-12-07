// Fast zero-token self-DM ("Hey Bot") interactive chat trigger for Pi bots.
//
// Lets the owner talk to their bots from Slack (phone or desktop) by messaging their own self-DM:
//   - Plain messages stay untouched personal scratchpad notes ($0).
//   - Messages starting with "hey bot" (case-insensitive, optional leading @mention) or
//     "hey <bot-id>" / "<bot-id>:" wake the right bot and get a threaded 🤖 reply.
//   - Follow-up replies inside an active bot thread require NO wake phrase and route straight
//     back to the bot that owns that thread.
//   - Strictly loop-proof: ignores 🤖 / :robot_face: and Slack-MCP-footer messages.
//   - Fleet-leased across all open bots (`fleetLease: true` + internal poll lock): only 1 poll
//     runs per interval across the fleet.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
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
const LOCK_STALE_MS = 60_000;
const MCP_FOOTER_RE = /\*Sent using\*\s*<@[A-Z0-9]+\|[^>]*>\s*$/i;
const THREAD_LINE_RE = /^Thread:\s*(\d+)\s+repl(?:y|ies)\s*(?:\(latest:\s*(.+?)\))?\s*$/i;

let selfDmInboxSeq = 0;

function compareSlackTs(a, b) {
  const [aSec = "0", aFrac = "0"] = String(a || "0").split(".");
  const [bSec = "0", bFrac = "0"] = String(b || "0").split(".");
  const secDiff = Number(aSec) - Number(bSec);
  if (secDiff !== 0) return secDiff;
  return Number(aFrac.padEnd(6, "0")) - Number(bFrac.padEnd(6, "0"));
}

function isRobotPrefixed(text) {
  return /^\s*(?::robot_face:|🤖)/u.test(String(text || ""));
}

function unwrapSlackMcpPayload(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed?.results === "string") return parsed.results;
      if (typeof parsed?.messages === "string") return parsed.messages;
      if (typeof parsed?.text === "string") return parsed.text;
    } catch {}
  }
  return raw;
}

function parseThreadMessages(raw) {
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
      if (!pastHeader && line.startsWith("From:")) fromRaw = line.slice("From:".length).trim();
      else if (!pastHeader && line.startsWith("Time:")) time = line.slice("Time:".length).trim();
      else if (!pastHeader && line.startsWith("Message TS:")) {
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
      text: textLines
        .map((l) => (l.startsWith("> ") ? l.slice(2) : l === ">" ? "" : l))
        .join("\n")
        .trim(),
      isParent: i === 1,
    });
  }
  return messages;
}

function discoverBots(botsRootDir = DEFAULT_BOTS_ROOT) {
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
      let online = false;
      if (existsSync(lockFile)) {
        try {
          online = isPidAlive(JSON.parse(readFileSync(lockFile, "utf8"))?.pid);
        } catch {}
      }
      bots.push({
        id: String(cfg.id),
        name: String(cfg.name || cfg.id),
        role: String(cfg.role || ""),
        dir: botDir,
        inboxDir: join(botDir, "inbox"),
        lockFile,
        online,
      });
    } catch {}
  }
  return bots.sort((a, b) => a.id.localeCompare(b.id));
}

function deliverToBot({ targetBotId, runningBotId, bots, emit, sendToBot, message, priority = "now", nowMs = Date.now() }) {
  const target = bots.find((b) => b.id === targetBotId);
  if (targetBotId === runningBotId || !target) {
    emit(message);
    return { deliveredTo: runningBotId, mode: "emit" };
  }
  if (target.online || priority === "digest") {
    if (typeof sendToBot === "function") {
      sendToBot(target.id, message);
    } else {
      mkdirSync(target.inboxDir, { recursive: true });
      const seq = selfDmInboxSeq++;
      const id = randomUUID().slice(0, 12);
      const filename = `${String(nowMs).padStart(15, "0")}-${String(seq).padStart(6, "0")}-${id}.json`;
      writeJsonAtomic(join(target.inboxDir, filename), {
        schemaVersion: 1,
        id,
        ts: new Date(nowMs).toISOString(),
        fromKind: "session",
        fromId: null,
        fromName: "slack-self-dm",
        message,
      });
    }
    return { deliveredTo: target.id, mode: target.online ? "inbox_live" : "inbox_queued" };
  }
  const note = `[Routed for ${target.name} (${target.id}), which is currently offline — surfacing here instead]\n\n`;
  emit(`${note}${message}`);
  return { deliveredTo: runningBotId, mode: "emit_offline_fallback", intendedBot: target.id };
}

// ---------------------------------------------------------------------------
// Parsing & wake-phrase detection
// ---------------------------------------------------------------------------

export function isBotAuthoredMessage(text) {
  const s = String(text || "");
  return isRobotPrefixed(s) || MCP_FOOTER_RE.test(s);
}

/**
 * Parses `slack_read_channel(..., response_format: "detailed")` including thread reply counts
 * so idle ticks need zero extra `slack_read_thread` calls.
 */
export function parseSelfDmChannelMessages(raw) {
  const unwrapped = unwrapSlackMcpPayload(raw);
  if (!unwrapped) return [];
  const headerRe = /^=== Message from (.*?) \(([A-Z0-9]+)\) at (.*?) ===\s*$/gm;
  const matches = [...unwrapped.matchAll(headerRe)];
  const messages = [];

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const startIdx = (m.index ?? 0) + m[0].length;
    const endIdx = i + 1 < matches.length ? matches[i + 1].index : unwrapped.length;
    const body = unwrapped.slice(startIdx, endIdx).trim();
    const lines = body.split("\n");

    let ts = "";
    let threadReplyCount = 0;
    let threadLatest = "";
    const textLines = [];

    for (const line of lines) {
      if (!ts && line.startsWith("Message TS:")) {
        ts = line.slice("Message TS:".length).trim();
        continue;
      }
      const tm = THREAD_LINE_RE.exec(line.trim());
      if (tm) {
        threadReplyCount = Number(tm[1] || 0);
        threadLatest = (tm[2] || "").trim();
        continue;
      }
      if (/^Reactions:/.test(line)) continue;
      textLines.push(line);
    }

    const senderName = m[1].replace(/\s*<[^>]+>/g, "").trim();
    const senderId = m[2];
    const time = m[3].trim();
    const text = textLines
      .map((l) => (l.startsWith("> ") ? l.slice(2) : l === ">" ? "" : l))
      .join("\n")
      .trim();

    if (!ts) continue;
    messages.push({
      senderId,
      senderName: senderName || senderId || "unknown",
      time,
      ts,
      text,
      threadReplyCount,
      threadLatest,
    });
  }

  return messages;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Matches wake phrases (case-insensitive, stripping optional leading @mention):
 *   - "hey bot ..." / "hey bot, ..." / "hey bot: ..."
 *   - "hey <bot-id> ..." / "hey bot <bot-id> ..." / "<bot-id>: ..."
 *   - "hey cos ..." / "hey chief ..." / "cos: ..." (when chief-of-staff exists)
 *   - Dynamic match for any bot id or display name in `bots`.
 */
export function matchWakePhrase(rawText, bots = []) {
  const original = String(rawText || "").trim();
  if (!original || isBotAuthoredMessage(original)) return null;

  // Strip optional leading Slack mention like `<@U0123456789|Owner Name>`
  const stripped = original
    .replace(/^(?:<@[A-Z0-9]+(?:\|[^>]+)?>\s*)+/i, "")
    .trim();

  // Build alias map -> botId
  const aliases = new Map();
  for (const b of bots) {
    aliases.set(b.id.toLowerCase(), b.id);
    if (b.name) aliases.set(b.name.toLowerCase(), b.id);
  }
  if (aliases.has("chief-of-staff")) {
    aliases.set("cos", "chief-of-staff");
    aliases.set("chief", "chief-of-staff");
  }

  // Sort longest aliases first so "chief of staff" matches before "chief".
  const sortedAliases = [...aliases.keys()].sort((a, b) => b.length - a.length);
  const aliasPattern = sortedAliases.map(escapeRegExp).join("|");

  // 1. Explicit bot address: "hey [bot] <alias>[,:]? ..." OR "<alias>: ..."
  if (aliasPattern) {
    const heyBotAliasRe = new RegExp(
      `^hey\\s+(?:bot\\s+)?(${aliasPattern})(?:\\s*[,:\\-–—]\\s*|\\s+|$)([\\s\\S]*)$`,
      "i",
    );
    const m1 = heyBotAliasRe.exec(stripped);
    if (m1) {
      return {
        matched: true,
        explicitBotId: aliases.get(m1[1].toLowerCase()),
        body: (m1[2] || "").trim(),
      };
    }

    const prefixColonRe = new RegExp(`^(${aliasPattern})\\s*:\\s*([\\s\\S]+)$`, "i");
    const m2 = prefixColonRe.exec(stripped);
    if (m2) {
      return {
        matched: true,
        explicitBotId: aliases.get(m2[1].toLowerCase()),
        body: (m2[2] || "").trim(),
      };
    }
  }

  // 2. General wake phrase: "hey bot[,:]? ..."
  const heyBotRe = /^hey\s+bot(?:\s*[,:\-–—]\s*|\s+|$)([\s\S]*)$/i;
  const m3 = heyBotRe.exec(stripped);
  if (m3) {
    return {
      matched: true,
      explicitBotId: null,
      body: (m3[1] || "").trim(),
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Cheap stateless Gemini 3.8 Flash routing (only for general "hey bot" prompts)
// ---------------------------------------------------------------------------

export async function routeWithFlash(promptText, bots, config, signal) {
  const defaultBotId = config.defaultBotId || "chief-of-staff";
  const validBotIds = new Set(bots.map((b) => b.id));
  if (!config.triage?.enabled || bots.length <= 1 || !promptText) {
    return { targetBotId: defaultBotId, usedFlash: false };
  }

  const rosterLines = bots.map((b) => {
    const hint = config.routingHints?.[b.id] ? ` | Hint: ${config.routingHints[b.id]}` : "";
    return `- ${b.id} (${b.name}): ${b.role}${hint}`;
  });

  const ownerName = config.ownerName || "the owner";
  const sysPrompt =
    `Route ${ownerName}'s self-DM request to the single best bot ID from the roster. ` +
    `Default to "${defaultBotId}" for general/ambiguous/test pings or cross-domain asks. ` +
    `Reply ONLY with JSON: {"targetBot":"<botId>","reason":"<short>"}`;
  const userPrompt = `Bots:\n${rosterLines.join("\n")}\n\nRequest:\n${promptText.slice(0, 1200)}`;

  const model = config.triage.model || "";
  const thinking = config.triage.thinking || "off";
  const timeoutMs = Math.min(config.triage.timeoutMs || 25_000, 25_000);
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
    const stdout = await new Promise((resolvePromise, rejectPromise) => {
      if (signal?.aborted) return rejectPromise(new Error("aborted"));
      const child = spawn("pi", args, { stdio: ["ignore", "pipe", "pipe"], env: process.env });
      let out = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill("SIGTERM");
          } catch {}
          rejectPromise(new Error("timeout"));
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
        out += d.toString("utf8");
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
        if (code !== 0) rejectPromise(new Error(`exit ${code}`));
        else resolvePromise(out);
      });
    });

    let assistantText = "";
    for (const line of stdout.split("\n")) {
      const t = line.trim();
      if (!t.startsWith("{")) continue;
      try {
        const evt = JSON.parse(t);
        if (evt?.type === "message_end" && evt?.message?.role === "assistant") {
          const textBlocks = (evt.message.content || [])
            .filter((c) => c?.type === "text" && typeof c.text === "string")
            .map((c) => c.text);
          if (textBlocks.length > 0) assistantText = textBlocks.join("\n");
        }
      } catch {}
    }

    const cleaned = assistantText
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (parsed?.targetBot && validBotIds.has(parsed.targetBot)) {
        return { targetBotId: parsed.targetBot, reason: parsed.reason || "", usedFlash: true };
      }
    }
  } catch {
    // Fall back safely to defaultBotId.
  }
  return { targetBotId: defaultBotId, usedFlash: false };
}

// ---------------------------------------------------------------------------
// Formatting, locking, state
// ---------------------------------------------------------------------------

function buildPermalink(workspaceUrl, channelId, messageTs, threadTs) {
  const base = String(workspaceUrl || "").trim().replace(/\/+$/, "");
  if (!base || !channelId || !messageTs) return "";
  const suffix = threadTs && threadTs !== messageTs ? `?thread_ts=${threadTs}&cid=${channelId}` : "";
  return `${base}/archives/${channelId}/p${messageTs.replace(".", "")}${suffix}`;
}

export function formatSelfDmPrompt({
  channelId,
  threadTs,
  messageTs,
  body,
  rawText,
  isFollowUp,
  threadContext,
  ownerName = "the owner",
  workspaceUrl = "",
}) {
  const permalink = buildPermalink(workspaceUrl, channelId, messageTs, threadTs);
  const metaLine = `Channel: ${channelId} | Thread TS: ${threadTs}${permalink ? ` | Link: ${permalink}` : ""}`;
  const lines = [
    `### Slack Self-DM from ${ownerName} (${isFollowUp ? "thread follow-up" : "new 'hey bot' chat"})`,
    metaLine,
    `Policy: This message is from **${ownerName}** in their private self-DM. Reply directly back in this Slack thread using \`slack_send_message(channel_id="${channelId}", thread_ts="${threadTs}", message="🤖 ...")\` (channel affinity — keep replies concise and easy to read on a phone). Still pause and ask ${ownerName} in that thread before destructive/irreversible actions or messaging other people.`,
    "",
    `**${ownerName} wrote:**`,
    body || rawText,
  ];
  if (threadContext) {
    lines.push("", "**Recent thread context:**", threadContext.slice(0, 3000));
  }
  return lines.join("\n");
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

function acquireLease(lockPath, botId, nowMs) {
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
  try {
    const existing = JSON.parse(readFileSync(lockPath, "utf8"));
    if (nowMs - Number(existing?.acquiredAtMs || 0) < LOCK_STALE_MS && isPidAlive(existing?.pid)) {
      return false;
    }
    unlinkSync(lockPath);
  } catch {
    try {
      if (nowMs - statSync(lockPath).mtimeMs < LOCK_STALE_MS) return false;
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

function releaseLease(lockPath) {
  try {
    const existing = JSON.parse(readFileSync(lockPath, "utf8"));
    if (existing?.pid === process.pid) unlinkSync(lockPath);
  } catch {}
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

function loadConfig(configPath) {
  const defaults = {
    ownerUserId: "",
    ownerName: "the owner",
    workspaceUrl: "",
    selfDmChannelId: "",
    selfDmMinPollIntervalMs: 18_000,
    selfDmThreadMaxAgeHours: 72,
    defaultBotId: "chief-of-staff",
    triage: { enabled: true, model: "", thinking: "off", timeoutMs: 25_000, extraExtensions: [] },
    routingHints: {},
  };
  if (!existsSync(configPath)) return defaults;
  try {
    const user = JSON.parse(readFileSync(configPath, "utf8"));
    return { ...defaults, ...user, triage: { ...defaults.triage, ...(user.triage || {}) } };
  } catch {
    return defaults;
  }
}

function loadState(statePath) {
  const empty = {
    initialized: false,
    lastPollAtMs: 0,
    lastPollByBot: "",
    lastRootTs: "",
    activeThreads: {},
  };
  if (!existsSync(statePath)) return empty;
  try {
    return { ...empty, ...JSON.parse(readFileSync(statePath, "utf8")) };
  } catch {
    return empty;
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
  const statePath = join(stateDir, "slack-self-dm-state.json");
  const lockPath = join(stateDir, "slack-self-dm.lock");

  const config = loadConfig(configPath);
  const nowMs = Date.now();

  if (!acquireLease(lockPath, ctx.bot.id, nowMs)) return;

  try {
    const state = loadState(statePath);
    if (
      state.initialized &&
      !ctx.force &&
      nowMs - Number(state.lastPollAtMs || 0) < (config.selfDmMinPollIntervalMs || 18_000)
    ) {
      return;
    }

    const channelId = config.selfDmChannelId;
    const ownerId = config.ownerUserId;
    const ownerName = config.ownerName || "the owner";
    const workspaceUrl = config.workspaceUrl || "";
    if (!channelId || !ownerId) {
      throw new Error(
        `Missing selfDmChannelId or ownerUserId in ${configPath}. Set both to enable self-DM chat.`,
      );
    }

    const rawChannel = await ctx.mcp.call(
      "slack_read_channel",
      { channel_id: channelId, limit: 12, response_format: "detailed" },
      "slack",
    );
    const rootMsgs = parseSelfDmChannelMessages(rawChannel).sort((a, b) =>
      compareSlackTs(a.ts, b.ts),
    );

    const newestRootTs = rootMsgs.length > 0 ? rootMsgs[rootMsgs.length - 1].ts : "";

    // Cold baseline: record latest existing ts without replaying history.
    if (!state.initialized) {
      state.initialized = true;
      state.lastPollAtMs = nowMs;
      state.lastPollByBot = ctx.bot.id;
      state.lastRootTs = newestRootTs || `${Math.floor(nowMs / 1000)}.000000`;
      writeJsonAtomic(statePath, state);
      await ctx.saveState({
        initialized: true,
        lastPollAt: new Date(nowMs).toISOString(),
        lastPollByBot: ctx.bot.id,
      });
      return;
    }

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

    // 1. Check new top-level messages in self-DM for "hey bot" / "hey <bot>"
    for (const msg of rootMsgs) {
      if (state.lastRootTs && compareSlackTs(msg.ts, state.lastRootTs) <= 0) continue;
      if (msg.senderId !== ownerId) continue;
      if (isBotAuthoredMessage(msg.text)) continue;

      const wake = matchWakePhrase(msg.text, bots);
      if (!wake) continue;

      let targetBotId = wake.explicitBotId;
      if (!targetBotId) {
        const routed = await routeWithFlash(wake.body || msg.text, bots, config, ctx.signal);
        targetBotId = routed.targetBotId;
      }

      // Register active thread so follow-ups inside this thread need no wake phrase.
      state.activeThreads[msg.ts] = {
        botId: targetBotId,
        lastTs: msg.ts,
        replyCount: msg.threadReplyCount || 0,
        threadLatest: msg.threadLatest || "",
        updatedAtMs: nowMs,
      };

      const formatted = formatSelfDmPrompt({
        channelId,
        threadTs: msg.ts,
        messageTs: msg.ts,
        body: wake.body,
        rawText: msg.text,
        isFollowUp: false,
        threadContext: "",
        ownerName,
        workspaceUrl,
      });

      const d = deliverToBot({
        targetBotId,
        runningBotId: ctx.bot.id,
        bots,
        emit: (m) => ctx.emit(m),
        sendToBot: ctx.sendToBot,
        message: formatted,
        priority: "now",
        nowMs,
      });
      deliveries.push({ threadTs: msg.ts, ...d });
    }

    if (newestRootTs && (!state.lastRootTs || compareSlackTs(newestRootTs, state.lastRootTs) > 0)) {
      state.lastRootTs = newestRootTs;
    }

    // 2. Check active bot threads for prefix-free follow-ups ONLY when thread replyCount/latest changed.
    const rootByTs = new Map(rootMsgs.map((m) => [m.ts, m]));
    const maxAgeMs = (config.selfDmThreadMaxAgeHours || 72) * 3600 * 1000;

    for (const [threadTs, info] of Object.entries(state.activeThreads)) {
      if (nowMs - Number(info.updatedAtMs || 0) > maxAgeMs) {
        delete state.activeThreads[threadTs];
        continue;
      }

      const root = rootByTs.get(threadTs);
      // If thread is visible in the top-12 channel window and its replyCount/latest haven't moved, skip MCP call!
      if (
        root &&
        root.threadReplyCount === Number(info.replyCount || 0) &&
        (root.threadLatest || "") === (info.threadLatest || "")
      ) {
        continue;
      }
      // If thread scrolled past the top-12 window, only poll it every ~3rd minute instead of every 25s.
      if (!root && nowMs - Number(info.lastScrolledPollMs || 0) < 180_000) {
        continue;
      }
      if (!root) info.lastScrolledPollMs = nowMs;

      try {
        const rawThread = await ctx.mcp.call(
          "slack_read_thread",
          {
            channel_id: channelId,
            message_ts: threadTs,
            limit: 20,
            response_format: "detailed",
          },
          "slack",
        );
        const tMsgs = parseThreadMessages(rawThread);
        const replies = tMsgs.filter((m) => !m.isParent);

        if (root) {
          info.replyCount = root.threadReplyCount;
          info.threadLatest = root.threadLatest || "";
        }

        const newOwnerReplies = [];
        let newestTs = info.lastTs || threadTs;
        for (const r of replies) {
          if (compareSlackTs(r.ts, newestTs) > 0) newestTs = r.ts;
          if (compareSlackTs(r.ts, info.lastTs || threadTs) <= 0) continue;
          if (r.senderId !== ownerId) continue;
          if (isBotAuthoredMessage(r.text)) continue;
          newOwnerReplies.push(r);
        }

        info.lastTs = newestTs;
        if (newOwnerReplies.length === 0) continue;

        info.updatedAtMs = nowMs;
        const combinedBody = newOwnerReplies.map((r) => r.text).join("\n\n");
        const latestReply = newOwnerReplies[newOwnerReplies.length - 1];

        // Allow optional explicit handoff inside a thread ("hey <bot-id> ..." / "hey cos ...")
        const explicitHandoff = matchWakePhrase(latestReply.text, bots);
        if (explicitHandoff?.explicitBotId) {
          info.botId = explicitHandoff.explicitBotId;
        }

        const threadContext = tMsgs
          .slice(-8)
          .map((m) => `${m.senderName} (${m.time}): ${m.text}`)
          .join("\n\n");

        const formatted = formatSelfDmPrompt({
          channelId,
          threadTs,
          messageTs: latestReply.ts,
          body: explicitHandoff?.explicitBotId ? explicitHandoff.body || combinedBody : combinedBody,
          rawText: combinedBody,
          isFollowUp: true,
          threadContext,
          ownerName,
          workspaceUrl,
        });

        const d = deliverToBot({
          targetBotId: info.botId,
          runningBotId: ctx.bot.id,
          bots,
          emit: (m) => ctx.emit(m),
          sendToBot: ctx.sendToBot,
          message: formatted,
          priority: "now",
          nowMs,
        });
        deliveries.push({ threadTs, followUp: true, ...d });
      } catch {
        // Non-fatal: thread may have been deleted.
      }
    }

    state.lastPollAtMs = nowMs;
    state.lastPollByBot = ctx.bot.id;
    writeJsonAtomic(statePath, state);

    await ctx.saveState({
      lastPollAt: new Date(nowMs).toISOString(),
      lastPollByBot: ctx.bot.id,
      activeThreadCount: Object.keys(state.activeThreads).length,
      deliveries,
    });
  } finally {
    releaseLease(lockPath);
  }
}
