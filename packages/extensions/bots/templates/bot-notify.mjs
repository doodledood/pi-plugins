// Zero-token Slack Workflow Webhook notifier for Pi bots.
// Routes actionable Self-DM messages (Decision Cards / waiting drafts / approvals / P0 emergencies)
// -> pingWebhookUrl (#<name>-bot-pings, push notification) and autonomous bot posts in other rooms
// -> logWebhookUrl (#<name>-bot-log, quiet audit timeline).
// Routine Self-DM acks ("On it", "✅ Done", Morning/Index Briefs, FYIs, chatter) stay completely
// silent on pingWebhookUrl.
// Reads ~/.pi/agent/bot-notify-webhooks.json (create with chmod 600; never committed or backed up).
// Respects _shared/mode.json notify dial:
//   - "silent": suppresses all push pings
//   - "p0_only": allows ONLY urgent / P0 pings
//   - "all": allows both "urgent" and "needs_you" pings

import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PLACEHOLDER_CHANNELS = new Set(["", "D_YOUR_SELF_DM_CHANNEL_ID"]);
const PLACEHOLDER_WORKSPACES = new Set(["", "https://your-workspace.slack.com"]);
const DEFAULT_PING_DEDUPE_WINDOW_MS = 60_000;
const MAX_DEDUPE_ENTRIES = 100;

const SILENT_HEADER_RE =
  /^(?:on\s+it\b|(?:✅|:white_check_mark:)\s*(?:done|locked|merged|sent|saved|completed)\b|[*_~]*(?:morning\s+brief|re-?entry\s+(?:brief|index)|index\s+brief|status\s+update|slack\s+digest|fyi|status|progress|update|summary|recap|note)\b(?:[*_~]*\s*[:—–\-]|[\s*_~]*$)|fleet\s+mode\b|stopped\b|handed\s+off\s+to\b|took\s+over\b|no\s+active\b|multiple\s+active\b)/i;

const URGENT_EMOJI_RE = /(?:🚨|:rotating_light:)/u;
const URGENT_HEADER_CI_RE = /^[*_~]*\[?(?:P0|URGENT|CRITICAL|OUTAGE|INCIDENT)\]?[*_~]*(?:\s*[:—–\-|]|$)/i;
const URGENT_HEADER_CS_RE = /^[*_~]*\[?(?:ERROR|FAILED)\]?[*_~]*(?:\s*[:—–\-|]|$)/;

const NEEDS_YOU_MARKER_RE = /(?:^|[\s\[#(])(?:needs_owner|needs_you)(?:$|[\s\]):,])/i;
const NEEDS_YOU_HEADER_RE =
  /^[*_~]*(?:decision(?:\s+needed)?(?:\s*\([^)]*\))?|draft\s+ready|approval\s+needed|action\s+needed|needs\s+you|needs\s+your(?:\s+[a-z]+)?|your\s+call|blocked\s+on\s+you)[*_~]*\s*:/i;

const inMemoryPingDedupe = new Map();

function defaultAgentDir() {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function readJsonSafe(p) {
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function validateSlackWebhookUrl(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || parsed.hostname !== "hooks.slack.com") return "";
    if (parsed.username || parsed.password || parsed.pathname.length <= 1) return "";
    return trimmed;
  } catch {
    return "";
  }
}

function sanitizeChannelId(raw) {
  const s = typeof raw === "string" ? raw.trim() : "";
  return PLACEHOLDER_CHANNELS.has(s) ? "" : s;
}

function sanitizeWorkspaceUrl(raw) {
  const s = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
  return PLACEHOLDER_WORKSPACES.has(s.toLowerCase()) ? "" : s;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function loadConfig(agentDir = defaultAgentDir()) {
  const webhooks = readJsonSafe(join(agentDir, "bot-notify-webhooks.json")) || {};
  const slackCfg = readJsonSafe(join(agentDir, "bots", "_shared", "slack-inbox.config.json")) || {};
  return {
    pingWebhookUrl: validateSlackWebhookUrl(webhooks.pingWebhookUrl),
    logWebhookUrl: validateSlackWebhookUrl(webhooks.logWebhookUrl),
    selfDmChannelId: sanitizeChannelId(slackCfg.selfDmChannelId),
    workspaceUrl: sanitizeWorkspaceUrl(slackCfg.workspaceUrl),
    maxLogLines: Math.max(1, Math.floor(Number(slackCfg.maxLogLines) || 5000)),
  };
}

let cachedFleetModeKey = "";
let cachedFleetModeMod = null;
async function loadFleetModeSafe() {
  const modUrl = new URL("./fleet-mode.mjs", import.meta.url);
  let key = "";
  try {
    const st = statSync(fileURLToPath(modUrl));
    key = `${st.mtimeMs}:${st.size}`;
  } catch {
    cachedFleetModeKey = "";
    cachedFleetModeMod = null;
    return null;
  }
  if (cachedFleetModeKey === key && cachedFleetModeMod) return cachedFleetModeMod;
  try {
    const mod = await import(`${modUrl.href}?v=${encodeURIComponent(key)}`);
    cachedFleetModeKey = key;
    cachedFleetModeMod = mod;
    return mod;
  } catch {
    return cachedFleetModeMod;
  }
}

export function resolveRoomLabel(channelId, agentDir = defaultAgentDir()) {
  if (!channelId) return "unknown";
  const peoplePath = join(agentDir, "bots", "_shared", "memory", "people.md");
  if (existsSync(peoplePath)) {
    try {
      const idRe = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(channelId)}(?![A-Za-z0-9_])`);
      const text = readFileSync(peoplePath, "utf8");
      for (const line of text.split("\n")) {
        if (!idRe.test(line)) continue;
        // Match markdown table row "| Name | ... |" or "- **Name** ..."
        const mTable = line.match(/^\|\s*\*?\*?([^|*]+?)\*?\*?\s*\|/);
        if (mTable) return `${mTable[1].trim()} (${channelId})`;
        const mBullet = line.match(/^-\s+\*\*([^*]+)\*\*/);
        if (mBullet) return `${mBullet[1].trim()} (${channelId})`;
      }
    } catch {}
  }
  return channelId;
}

export function cleanPreview(message, maxLen = 200) {
  const oneLine = String(message || "")
    .replace(/^:robot_face:\s*|^🤖\s*/u, "")
    .replace(/\s+/g, " ")
    .trim();
  if (oneLine.length <= maxLen) return oneLine || "(empty message)";
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

/**
 * Deterministically classifies a Self-DM message for push-ping gating:
 *   - "urgent": explicit P0/emergency/error header or urgency="urgent"/urgent=true
 *   - "needs_you": explicit Decision Card / draft ready / approval needed / action needed /
 *                  needs_owner / needs_you marker or urgency="needs_you"/needsAttention=true
 *   - "none": acks ("On it", "✅ Done"), Morning/Index Briefs, FYIs, routine status/chatter
 */
export function classifySelfDmNotification(
  message = "",
  { urgency = "", urgent = false, needsAttention = false } = {},
) {
  const explicit = String(urgency || "").trim().toLowerCase();
  if (explicit === "urgent" || urgent === true) return "urgent";
  if (explicit === "needs_you" || needsAttention === true) return "needs_you";
  if (explicit === "none") return "none";

  const firstLine =
    String(message || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || "";
  if (!firstLine) return "none";

  const stripped = firstLine
    .replace(/^(?::robot_face:|🤖)\s*/u, "")
    .replace(/^\[[a-z0-9_-]+\]\s*/i, "")
    .trim();
  if (!stripped) return "none";

  if (URGENT_EMOJI_RE.test(stripped) || URGENT_HEADER_CI_RE.test(stripped) || URGENT_HEADER_CS_RE.test(stripped)) {
    return "urgent";
  }
  if (SILENT_HEADER_RE.test(stripped)) {
    return "none";
  }
  if (NEEDS_YOU_MARKER_RE.test(stripped) || NEEDS_YOU_HEADER_RE.test(stripped)) {
    return "needs_you";
  }
  return "none";
}

function buildPingDedupeKey({ channelId, threadTs = "", classification, message }) {
  const cleanThread = String(threadTs || "").trim();
  if (cleanThread) {
    return `${channelId}:t:${cleanThread}:${classification}`;
  }
  return `${channelId}:r:${classification}:${cleanPreview(message, 100)}`;
}

function isDuplicatePingAndRecord(agentDir, key, nowMs, dedupeWindowMs) {
  if (!Number.isFinite(dedupeWindowMs) || dedupeWindowMs <= 0) return false;
  const stateDir = join(agentDir, "bots", "_shared", "state");
  const dedupePath = join(stateDir, "bot-notify-dedupe.json");
  const useFile = existsSync(stateDir);

  if (useFile) {
    try {
      const stored = readJsonSafe(dedupePath);
      const map = stored && typeof stored === "object" && !Array.isArray(stored) ? { ...stored } : {};
      const lastMs = Number(map[key] || 0);
      if (lastMs > 0 && nowMs - lastMs < dedupeWindowMs && nowMs >= lastMs) {
        return true;
      }
      // Prune expired entries and cap size
      const next = {};
      const entries = Object.entries(map)
        .filter(([, ts]) => Number.isFinite(Number(ts)) && nowMs - Number(ts) < dedupeWindowMs * 2)
        .sort((a, b) => Number(b[1]) - Number(a[1]))
        .slice(0, MAX_DEDUPE_ENTRIES - 1);
      for (const [k, ts] of entries) next[k] = Number(ts);
      next[key] = nowMs;
      const tmp = `${dedupePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
      writeFileSync(tmp, `${JSON.stringify(next)}\n`, "utf8");
      renameSync(tmp, dedupePath);
      return false;
    } catch {}
  }

  const memKey = `${agentDir}::${key}`;
  const prevMs = inMemoryPingDedupe.get(memKey) || 0;
  if (prevMs > 0 && nowMs - prevMs < dedupeWindowMs && nowMs >= prevMs) {
    return true;
  }
  if (inMemoryPingDedupe.size >= MAX_DEDUPE_ENTRIES) {
    for (const [k, ts] of inMemoryPingDedupe.entries()) {
      if (nowMs - ts >= dedupeWindowMs * 2) inMemoryPingDedupe.delete(k);
    }
  }
  inMemoryPingDedupe.set(memKey, nowMs);
  return false;
}

function extractSafeErrorMeta(err) {
  const errorName =
    err && typeof err === "object" && typeof err.name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(err.name)
      ? err.name
      : "Error";
  const rawCode =
    (err && typeof err === "object" && typeof err.code === "string" && err.code) ||
    (err && typeof err === "object" && err.cause && typeof err.cause === "object" && typeof err.cause.code === "string" && err.cause.code) ||
    "";
  const errorCode = /^[A-Za-z0-9_.-]{1,64}$/.test(rawCode) ? rawCode : "";
  return { errorName, ...(errorCode ? { errorCode } : {}) };
}

function logWebhookErrorSafe(agentDir, record, maxLines = 5000) {
  try {
    const stateDir = join(agentDir, "bots", "_shared", "state");
    if (!existsSync(stateDir)) return;
    const limit = Math.max(1, Math.floor(Number(maxLines) || 5000));
    const logPath = join(stateDir, "slack-inbox.jsonl");
    appendFileSync(logPath, `${JSON.stringify(record)}\n`, "utf8");
    if (statSync(logPath).size > limit * 2) {
      const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
      if (lines.length > limit) {
        const tmp = `${logPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
        writeFileSync(tmp, `${lines.slice(-limit).join("\n")}\n`, "utf8");
        renameSync(tmp, logPath);
      }
    }
  } catch {}
}

export async function notifySlackSend({
  bot = "bot",
  channelId = "",
  threadTs = "",
  message = "",
  link = "",
  room = "",
  agentDir = defaultAgentDir(),
  timeoutMs = 5000,
  fetchImpl = globalThis.fetch,
  urgency = "",
  urgent = false,
  needsAttention = false,
  dedupeWindowMs = DEFAULT_PING_DEDUPE_WINDOW_MS,
  nowMs = Date.now(),
} = {}) {
  if (!channelId) return { ok: false, skipped: "missing_channel" };
  const cfg = loadConfig(agentDir);
  const isSelfDm = Boolean(cfg.selfDmChannelId) && channelId === cfg.selfDmChannelId;
  const target = isSelfDm ? "ping" : "log";
  let classification = "none";

  if (isSelfDm) {
    classification = classifySelfDmNotification(message, { urgency, urgent, needsAttention });
    if (classification === "none") {
      return { ok: false, skipped: "not_actionable", target, classification };
    }

    const fmMod = await loadFleetModeSafe();
    if (fmMod?.readFleetMode) {
      const mode = fmMod.readFleetMode(join(agentDir, "bots"), nowMs, bot);
      if (mode.notify === "silent") {
        return { ok: false, skipped: "mode_notify_silent", target, classification };
      }
      if (mode.notify === "p0_only" && classification !== "urgent") {
        return { ok: false, skipped: "mode_notify_p0_only", target, classification };
      }
    }

    const dedupeKey = buildPingDedupeKey({ channelId, threadTs, classification, message });
    if (isDuplicatePingAndRecord(agentDir, dedupeKey, nowMs, dedupeWindowMs)) {
      return { ok: false, skipped: "duplicate_ping", target, classification };
    }
  }

  const url = isSelfDm ? cfg.pingWebhookUrl : cfg.logWebhookUrl;
  if (!url) return { ok: false, skipped: isSelfDm ? "no_ping_webhook" : "no_log_webhook" };

  const preview = cleanPreview(message);
  const resolvedLink = link || (cfg.workspaceUrl ? `${cfg.workspaceUrl}/archives/${channelId}` : "");
  const payload = isSelfDm
    ? { bot: String(bot), preview, link: resolvedLink }
    : { bot: String(bot), room: room || resolveRoomLabel(channelId, agentDir), preview, link: resolvedLink };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      logWebhookErrorSafe(
        agentDir,
        {
          kind: "webhook_notify_error",
          loggedAt: new Date().toISOString(),
          bot: String(bot),
          target,
          status: res.status,
        },
        cfg.maxLogLines,
      );
    }
    return { ok: res.ok, status: res.status, target, ...(isSelfDm ? { classification } : {}) };
  } catch (err) {
    const meta = extractSafeErrorMeta(err);
    logWebhookErrorSafe(
      agentDir,
      {
        kind: "webhook_notify_error",
        loggedAt: new Date().toISOString(),
        bot: String(bot),
        target,
        ...meta,
      },
      cfg.maxLogLines,
    );
    return {
      ok: false,
      error: meta.errorCode ? `${meta.errorName}:${meta.errorCode}` : meta.errorName,
      ...meta,
      target,
      ...(isSelfDm ? { classification } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}
