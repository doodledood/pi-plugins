// Zero-token Slack Workflow Webhook notifier for Pi bots.
// Routes bot replies in the owner's self-DM -> pingWebhookUrl (#<name>-bot-pings, loud push)
// and autonomous bot posts in other rooms -> logWebhookUrl (#<name>-bot-log, quiet audit timeline).
// Reads ~/.pi/agent/bot-notify-webhooks.json (create with chmod 600; never committed or backed up).
// Respects _shared/mode.json notify dial ("silent" suppresses push pings unless bypassQuiet: true;
// "p0_only" allows only urgent: true or bypassQuiet: true).

import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PLACEHOLDER_CHANNELS = new Set(["", "D_YOUR_SELF_DM_CHANNEL_ID"]);
const PLACEHOLDER_WORKSPACES = new Set(["", "https://your-workspace.slack.com"]);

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
  message = "",
  link = "",
  room = "",
  agentDir = defaultAgentDir(),
  timeoutMs = 5000,
  fetchImpl = globalThis.fetch,
  urgent = false,
  bypassQuiet = false,
  nowMs = Date.now(),
} = {}) {
  if (!channelId) return { ok: false, skipped: "missing_channel" };
  const cfg = loadConfig(agentDir);
  const isSelfDm = Boolean(cfg.selfDmChannelId) && channelId === cfg.selfDmChannelId;
  const target = isSelfDm ? "ping" : "log";

  if (isSelfDm && !bypassQuiet) {
    const fmMod = await loadFleetModeSafe();
    if (fmMod?.readFleetMode) {
      const mode = fmMod.readFleetMode(join(agentDir, "bots"), nowMs, bot);
      if (mode.notify === "silent") {
        return { ok: false, skipped: "mode_notify_silent", target };
      }
      if (mode.notify === "p0_only" && !urgent) {
        return { ok: false, skipped: "mode_notify_p0_only", target };
      }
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
    return { ok: res.ok, status: res.status, target };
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
    return { ok: false, error: meta.errorCode ? `${meta.errorName}:${meta.errorCode}` : meta.errorName, ...meta, target };
  } finally {
    clearTimeout(timer);
  }
}
