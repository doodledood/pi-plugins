// Shared zero-token Slack thread/channel watcher for Pi bots.
// Reads <bot.dir>/slack-watches.json:
//   [{ id, link?, channel_id?, thread_ts?, kind?: "thread"|"channel", until, expiresAt, note?, emitExisting?, notifyOnExpire? }]
// Polls Slack via ctx.mcp.call at zero LLM tokens, auto-removes expired watches, and wakes the bot
// only when new non-bot messages arrive or a watch expires.
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const fresh = (rel) => {
  const u = new URL(rel, import.meta.url);
  const bust = new URL(import.meta.url).searchParams.get("t") || String(statSync(u).mtimeMs);
  return import(`${u.href}?t=${bust}`);
};
const {
  compareSlackTs,
  isBotAuthoredText,
  isRobotPrefixed,
  loadSlackConfig,
  parseChannelMessages,
  parseThreadMessages,
  resolveBotsRoot,
  unwrapSlackMcpPayload,
} = await fresh("./slack-core.mjs");

const MESSAGE_TS_LINE_RE = /^Message TS:\s*(\d{10}\.\d{6})\b/gm;
const ANY_TS_RE = /\b(\d{10}\.\d{6})\b/g;

export function parseSlackTarget(watch) {
  let channelId = typeof watch.channel_id === "string" ? watch.channel_id.trim() : "";
  let threadTs = typeof watch.thread_ts === "string" ? watch.thread_ts.trim() : "";
  const link = typeof watch.link === "string" ? watch.link.trim() : "";

  if (link) {
    const chanMatch = link.match(/\/archives\/([A-Z0-9]+)/i);
    if (chanMatch && !channelId) channelId = chanMatch[1];

    try {
      const url = new URL(link);
      const qThread = url.searchParams.get("thread_ts");
      if (qThread && !threadTs) threadTs = qThread;
    } catch {
      // Ignore malformed URL; regex fallback below handles raw links.
    }

    if (!threadTs && watch.kind !== "channel") {
      const pMatch = link.match(/\/p(\d{10})(\d{6})\b/);
      if (pMatch) threadTs = `${pMatch[1]}.${pMatch[2]}`;
    }
  }

  const kind = watch.kind === "channel" ? "channel" : threadTs ? "thread" : "channel";
  if (!channelId) {
    throw new Error(`Watch "${watch.id ?? "unnamed"}" is missing channel_id or a valid Slack /archives/<CHANNEL>/ link.`);
  }
  return { kind, channelId, threadTs };
}

function extractFallbackNewestTs(text) {
  let newest = "";
  for (const m of String(text).matchAll(MESSAGE_TS_LINE_RE)) {
    if (!newest || compareSlackTs(m[1], newest) > 0) newest = m[1];
  }
  if (newest) return newest;
  for (const m of String(text).matchAll(ANY_TS_RE)) {
    if (!newest || compareSlackTs(m[1], newest) > 0) newest = m[1];
  }
  return newest;
}

export function extractWatchMessages(raw, kind) {
  const text = unwrapSlackMcpPayload(raw);
  const parsed = kind === "thread" ? parseThreadMessages(text) : parseChannelMessages(text);
  let newest = "";
  for (const m of parsed) {
    if (m.ts && (!newest || compareSlackTs(m.ts, newest) > 0)) newest = m.ts;
  }
  if (!newest) newest = extractFallbackNewestTs(text);
  return { text, parsed, newest };
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

export async function run(ctx) {
  const watchesFile = join(ctx.bot.dir, "slack-watches.json");
  if (!existsSync(watchesFile)) return;

  let watches;
  try {
    const raw = readFileSync(watchesFile, "utf8").trim();
    watches = raw ? JSON.parse(raw) : [];
  } catch (err) {
    throw new Error(`Invalid JSON in ${watchesFile}: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!Array.isArray(watches) || watches.length === 0) {
    if (ctx.state?.cursors && Object.keys(ctx.state.cursors).length > 0) {
      await ctx.saveState({ ...(ctx.state ?? {}), cursors: {} });
    }
    return;
  }

  const nowMs = typeof ctx.now === "function" ? ctx.now() : Date.now();
  const active = [];
  const expired = [];

  for (const w of watches) {
    if (!w || typeof w !== "object") continue;
    const expMs = typeof w.expiresAt === "string" ? Date.parse(w.expiresAt) : Number.NaN;
    if (Number.isFinite(expMs) && expMs <= nowMs) {
      expired.push(w);
    } else {
      active.push(w);
    }
  }

  if (expired.length > 0) {
    writeJsonAtomic(watchesFile, active);
  }

  const ownerUserId = loadSlackConfig(resolveBotsRoot(ctx)).ownerUserId || "";
  const isOwnBotReply = (m) =>
    ownerUserId ? m?.senderId === ownerUserId && isBotAuthoredText(m?.text) : isRobotPrefixed(m?.text);

  const prevCursors =
    ctx.state && typeof ctx.state.cursors === "object" && ctx.state.cursors !== null
      ? ctx.state.cursors
      : {};
  const nextCursors = {};
  const updates = [];

  for (const w of active) {
    const id = String(w.id || w.link || w.channel_id || "watch");
    const target = parseSlackTarget(w);
    const prev = typeof prevCursors[id] === "string" ? prevCursors[id] : "";

    // Always request "detailed" format so Slack MCP includes `Message TS:` for every message
    // ("concise" strips timestamps, which silently broke cursor advancement).
    const args =
      target.kind === "thread"
        ? {
            channel_id: target.channelId,
            message_ts: target.threadTs,
            limit: 30,
            response_format: "detailed",
            ...(prev ? { oldest: prev } : {}),
          }
        : {
            channel_id: target.channelId,
            limit: 20,
            response_format: "detailed",
            ...(prev ? { oldest: prev } : {}),
          };

    const toolName = target.kind === "thread" ? "slack_read_thread" : "slack_read_channel";
    const raw = await ctx.mcp.call(toolName, args, "slack");
    const { text, parsed, newest } = extractWatchMessages(raw, target.kind);

    if (!prev) {
      // Cold baseline: record latest existing ts without replaying history unless emitExisting is true.
      const baseline = newest || `${Math.floor(nowMs / 1000)}.000000`;
      nextCursors[id] = baseline;
      if (w.emitExisting && text.trim()) {
        updates.push({ watch: w, id, target, newest: baseline, body: text.trim() });
      }
      continue;
    }

    if (newest && compareSlackTs(newest, prev) > 0) {
      nextCursors[id] = newest;
      const newMsgs = parsed.filter((m) => m.ts && compareSlackTs(m.ts, prev) > 0);
      const nonBotNew = newMsgs.filter((m) => !isOwnBotReply(m));

      // If we parsed structured messages and every new one is our own 🤖/MCP reply, advance cursor quietly.
      if (newMsgs.length > 0 && nonBotNew.length === 0) {
        continue;
      }

      const body =
        nonBotNew.length > 0
          ? nonBotNew
              .sort((a, b) => compareSlackTs(a.ts, b.ts))
              .map((m) => `- **${m.senderName || m.senderId || "unknown"}** (${m.time || m.ts}) [ts=${m.ts}]: ${m.text}`)
              .join("\n\n")
          : text.trim();

      updates.push({ watch: w, id, target, newest, body });
    } else {
      nextCursors[id] = prev;
    }
  }

  await ctx.saveState({
    cursors: nextCursors,
    checkedAt: new Date(nowMs).toISOString(),
  });

  const sections = [];

  if (updates.length > 0) {
    const fmtList = (v) => (Array.isArray(v) ? v.filter(Boolean).join("; ") : typeof v === "string" ? v.trim() : "");
    const blocks = updates.map(({ watch, id, target, newest, body }) => {
      const scope = fmtList(watch.scope);
      const outOfScope = fmtList(watch.outOfScope);
      const escalateWhen = fmtList(watch.escalateWhen);
      const header = [
        `### Watch "${id}" (${target.kind} ${target.channelId}${target.threadTs ? ` / ${target.threadTs}` : ""})`,
        watch.link ? `Link: ${watch.link}` : "",
        scope ? `Scope: ${scope}` : "",
        outOfScope ? `Out of scope: ${outOfScope}` : "",
        escalateWhen ? `Escalate when: ${escalateWhen}` : "",
        watch.note ? `Note: ${watch.note}` : "",
        watch.until ? `Stop when: ${watch.until}` : "",
        `Latest ts: ${newest}`,
      ]
        .filter(Boolean)
        .join("\n");
      return `${header}\n\n${body.slice(0, 3500)}`;
    });
    sections.push(
      `New Slack activity on ${updates.length} watch(es):\n\n${blocks.join("\n\n---\n\n")}\n\nVerify premise, live code/state, and watch scope before acting, replying (plain English for PM/CX/QA — omit code symbols/file paths/PR internals; actionable detail for engineers), or staying quiet — run a deletion pass before launching code, push back on bloat, and escalate only on escalateWhen or a real boundary crossing. If "Stop when" is met, remove this entry from ${watchesFile}.`,
    );
  }

  const notifyExpired = expired.filter((w) => w.notifyOnExpire !== false);
  if (notifyExpired.length > 0) {
    const lines = notifyExpired.map(
      (w) => `- ${w.id ?? w.link ?? w.channel_id} (expired ${w.expiresAt}${w.until ? `; stop condition: ${w.until}` : ""})${w.link ? ` — ${w.link}` : ""}`,
    );
    sections.push(
      `Auto-removed ${notifyExpired.length} expired Slack watch(es) from ${watchesFile}:\n${lines.join("\n")}\n\nCheck briefly if any still need follow-up or a renewed watch.`,
    );
  }

  if (sections.length > 0) {
    ctx.emit(sections.join("\n\n=====\n\n"));
  }
}
