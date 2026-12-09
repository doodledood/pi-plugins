// Portable zero-token daily morning brief trigger for a coordinator Pi bot (bot-local trigger).
// Fires once per configured workday at/after `startHour` until `catchupEndHour` (same-morning
// catch-up if the Pi tab or laptop was closed), using the configured IANA timezone (defaulting
// to the host timezone) and workdays (defaulting to Mon–Fri `[1, 2, 3, 4, 5]`).
// When Slack MCP and `ownerUserId` are configured, pre-verifies overnight `slack-inbox.jsonl`
// candidates via `slack_read_thread` / `slack_read_channel` so already-answered threads are
// dropped deterministically before waking the LLM.
// Delivers to Slack self-DM (+ 1-line Pi link) when `selfDmChannelId` is configured in
// `_shared/slack-inbox.config.json`, or directly in the Pi bot tab when Slack is not used.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const DEFAULT_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const DEFAULT_BOTS_ROOT = join(DEFAULT_AGENT_DIR, "bots");
const DEFAULT_WORKDAYS = [1, 2, 3, 4, 5]; // Mon–Fri (0=Sun .. 6=Sat)
const DEFAULT_START_HOUR = 9;
const DEFAULT_CATCHUP_END_HOUR = 15;
const DEFAULT_LOOKBACK_MS = 18 * 60 * 60 * 1000;
const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const PLACEHOLDER_OWNER_NAMES = new Set(["", "your name"]);
const PLACEHOLDER_OWNER_IDS = new Set(["", "U_YOUR_SLACK_USER_ID"]);
const PLACEHOLDER_CHANNELS = new Set(["", "D_YOUR_SELF_DM_CHANNEL_ID"]);

export function resolveBotsRoot(ctx) {
  if (typeof ctx?.botsRoot === "string" && ctx.botsRoot.trim()) return ctx.botsRoot;
  if (typeof ctx?.bot?.dir === "string" && ctx.bot.dir.trim()) return dirname(ctx.bot.dir);
  return DEFAULT_BOTS_ROOT;
}

function defaultHostTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function validateTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new Error(`Invalid morningBrief timeZone "${timeZone}" (expected a valid IANA timezone such as "America/New_York" or "UTC").`);
  }
}

function validateWorkdays(workdays) {
  if (!Array.isArray(workdays) || workdays.length === 0) {
    throw new Error("Invalid morningBrief.workdays (expected a non-empty array of integers 0..6 where 0=Sun and 6=Sat).");
  }
  const normalized = [];
  for (const d of workdays) {
    if (!Number.isInteger(d) || d < 0 || d > 6) {
      throw new Error(`Invalid weekday "${d}" in morningBrief.workdays (expected integers 0..6 where 0=Sun and 6=Sat).`);
    }
    if (!normalized.includes(d)) normalized.push(d);
  }
  return normalized;
}

function validateHourWindow(startHour, catchupEndHour) {
  if (!Number.isInteger(startHour) || startHour < 0 || startHour > 23) {
    throw new Error(`Invalid morningBrief.startHour "${startHour}" (expected integer 0..23).`);
  }
  if (!Number.isInteger(catchupEndHour) || catchupEndHour < 1 || catchupEndHour > 24) {
    throw new Error(`Invalid morningBrief.catchupEndHour "${catchupEndHour}" (expected integer 1..24).`);
  }
  if (startHour >= catchupEndHour) {
    throw new Error(`Invalid morningBrief window: startHour (${startHour}) must be less than catchupEndHour (${catchupEndHour}).`);
  }
}

export function loadMorningBriefConfig(botsRoot = DEFAULT_BOTS_ROOT) {
  const cfgPath = join(botsRoot, "_shared", "slack-inbox.config.json");
  let user = {};
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) user = parsed;
    } catch (err) {
      throw new Error(`Invalid JSON in ${cfgPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const mb = user.morningBrief && typeof user.morningBrief === "object" && !Array.isArray(user.morningBrief)
    ? user.morningBrief
    : {};

  const timeZone = String(mb.timeZone || user.morningBriefTimeZone || defaultHostTimeZone()).trim();
  validateTimeZone(timeZone);

  const workdays = mb.workdays !== undefined ? validateWorkdays(mb.workdays) : DEFAULT_WORKDAYS;
  const startHour = mb.startHour !== undefined ? Number(mb.startHour) : DEFAULT_START_HOUR;
  const catchupEndHour = mb.catchupEndHour !== undefined ? Number(mb.catchupEndHour) : DEFAULT_CATCHUP_END_HOUR;
  validateHourWindow(startHour, catchupEndHour);

  const rawOwner = String(user.ownerName || "").trim();
  const ownerName = PLACEHOLDER_OWNER_NAMES.has(rawOwner.toLowerCase()) ? "the owner" : rawOwner;
  const rawOwnerId = String(user.ownerUserId || "").trim();
  const ownerUserId = PLACEHOLDER_OWNER_IDS.has(rawOwnerId) ? "" : rawOwnerId;
  const rawSelfDm = String(user.selfDmChannelId || "").trim();
  const selfDmChannelId = PLACEHOLDER_CHANNELS.has(rawSelfDm) ? "" : rawSelfDm;
  const defaultBotId = String(user.defaultBotId || "chief-of-staff").trim() || "chief-of-staff";
  const noiseBotNames = Array.isArray(user.noiseBotNames)
    ? user.noiseBotNames.map((item) => String(item || "").trim().toLowerCase()).filter(Boolean)
    : [];
  const slackLogPath = join(botsRoot, "_shared", "state", "slack-inbox.jsonl");
  const includeGitHubPrs = mb.includeGitHubPrs !== false;
  const extraChecks = Array.isArray(mb.extraChecks)
    ? mb.extraChecks.map((item) => String(item || "").trim()).filter(Boolean)
    : [];

  return {
    timeZone,
    workdays,
    startHour,
    catchupEndHour,
    ownerName,
    ownerUserId,
    selfDmChannelId,
    defaultBotId,
    noiseBotNames,
    slackLogPath,
    includeGitHubPrs,
    includeSlackLog: Boolean(selfDmChannelId) || existsSync(slackLogPath),
    extraChecks,
  };
}

export function getZonedParts(date, timeZone = defaultHostTimeZone()) {
  validateTimeZone(timeZone);
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(dtf.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    dateKey: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: WEEKDAY_MAP[parts.weekday] ?? -1,
    hour: Number(parts.hour),
  };
}

export function shouldFireMorningBrief(now, lastSentDate, options = {}) {
  const timeZone = options.timeZone || defaultHostTimeZone();
  const workdays = options.workdays !== undefined ? validateWorkdays(options.workdays) : DEFAULT_WORKDAYS;
  const startHour = options.startHour ?? DEFAULT_START_HOUR;
  const catchupEndHour = options.catchupEndHour ?? DEFAULT_CATCHUP_END_HOUR;
  validateHourWindow(startHour, catchupEndHour);

  const { dateKey, weekday, hour } = getZonedParts(now, timeZone);

  if (!workdays.includes(weekday)) {
    return { shouldFire: false, today: dateKey, reason: "outside configured workdays" };
  }
  if (hour < startHour) {
    return { shouldFire: false, today: dateKey, reason: `before ${startHour}:00 (${timeZone})` };
  }
  if (hour >= catchupEndHour) {
    return { shouldFire: false, today: dateKey, reason: `past ${catchupEndHour}:00 catch-up window (${timeZone})` };
  }
  if (lastSentDate === dateKey) {
    return { shouldFire: false, today: dateKey, reason: `already sent for ${dateKey}` };
  }
  return { shouldFire: true, today: dateKey };
}

export function parsePermalink(link) {
  const m = /archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/i.exec(String(link || ""));
  if (!m) return undefined;
  const ts = `${m[2]}.${m[3]}`;
  const t = /thread_ts=(\d+\.\d+)/.exec(String(link || ""));
  return { channelId: m[1].toUpperCase(), ts, threadTs: t ? t[1] : ts };
}

function isBotSender(ev, noiseBotNames = []) {
  if (!ev) return false;
  if (ev.isBot) return true;
  const sender = String(ev.senderName || "").trim();
  if (!sender) return false;
  if (/\bbot\b/i.test(sender)) return true;
  const lower = sender.toLowerCase();
  return noiseBotNames.some((name) => name && lower.includes(name));
}

function extractSlackRef(ev, fallbackPermalink = "") {
  const permalink = ev?.permalink || fallbackPermalink || "";
  const parsed = parsePermalink(permalink);
  if (parsed) return { ...parsed, permalink };
  const channelId = String(ev?.channelId || "").trim().toUpperCase();
  const ts = String(ev?.ts || "").trim();
  if (channelId && !channelId.startsWith("USERNOTED:") && ts) {
    const threadTs = String(ev?.threadTs || "").trim() || ts;
    return { channelId, ts, threadTs, permalink };
  }
  return undefined;
}

/** Collects recent `now` triage and Saved-for-Later Slack items from `slack-inbox.jsonl`, deduplicated per thread. */
export function collectSlackCandidates(lines, nowMs, options = {}) {
  const lookbackMs = Number(options.lookbackMs) > 0 ? Number(options.lookbackMs) : DEFAULT_LOOKBACK_MS;
  const noiseBotNames = Array.isArray(options.noiseBotNames)
    ? options.noiseBotNames.map((n) => String(n || "").trim().toLowerCase()).filter(Boolean)
    : [];
  const since = new Date(nowMs - lookbackMs).toISOString();
  const lastEvent = new Map();
  const out = new Map();

  for (const line of lines) {
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (!r || typeof r !== "object" || (r.loggedAt || "") < since) continue;

    if (r.kind === "event") {
      if (r.convKey) lastEvent.set(r.convKey, r);
      if (r.stage2Status === "logged_noise:usernoted:saved") {
        const ref = extractSlackRef(r);
        if (!ref) continue;
        const key = `${ref.channelId}:${ref.threadTs}`;
        out.set(key, {
          ...ref,
          channelName: r.channelName || ref.channelId,
          sender: r.senderName || "",
          reason: String(r.text || "Saved-for-later reminder").trim().slice(0, 200),
          targetBot: "",
          saved: true,
        });
      }
      continue;
    }

    const saved = r.saved === true || String(r.stage2Status || "").includes("usernoted:saved");
    if (r.kind !== "triage" || (r.priority !== "now" && !saved)) continue;
    const ev = lastEvent.get(r.convKey);
    if (!saved && isBotSender(ev, noiseBotNames)) continue;
    const ref = extractSlackRef(ev, r.permalink);
    if (!ref) continue;
    const key = `${ref.channelId}:${ref.threadTs}`;
    out.set(key, {
      ...ref,
      channelName: r.channelName || ev?.channelName || ref.channelId,
      sender: ev?.senderName || "",
      reason: String(r.reason || "").trim(),
      targetBot: String(r.targetBot || "").trim(),
      saved,
    });
  }

  return [...out.values()];
}

function mcpText(res) {
  if (typeof res === "string") return res;
  const c = res?.content;
  if (Array.isArray(c)) return c.map((x) => x?.text || "").join("\n");
  return JSON.stringify(res ?? "");
}

function extractAuthorIds(text) {
  const s = String(text || "");
  const ids = [];
  for (const m of s.matchAll(/^(?:From: .*|=== Message from .+?)\s*\(([UW][A-Z0-9]+)\)(?:\s+at .*===)?\s*$/gm)) {
    ids.push(m[1]);
  }
  return ids;
}

/** Drops Slack candidates the owner already answered (latest thread reply or later DM post by `ownerId`). */
export async function filterUnanswered(ctx, candidates, ownerId) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  if (!ownerId || typeof ctx?.mcp?.call !== "function") return candidates;

  const kept = [];
  for (const c of candidates) {
    if (c.saved) {
      kept.push(c);
      continue;
    }
    try {
      const thread = mcpText(
        await ctx.mcp.call(
          "slack_read_thread",
          { channel_id: c.channelId, message_ts: c.threadTs, response_format: "detailed" },
          "slack",
        ),
      );
      if (extractAuthorIds(thread).at(-1) === ownerId) continue;

      if (c.channelId.startsWith("D") && c.threadTs === c.ts) {
        const hist = mcpText(
          await ctx.mcp.call(
            "slack_read_channel",
            { channel_id: c.channelId, oldest: c.ts, limit: 20, response_format: "detailed" },
            "slack",
          ),
        );
        const histAuthors = extractAuthorIds(hist);
        const ownerPostedLater =
          histAuthors.length > 0 ? histAuthors.includes(ownerId) : hist.includes(`(${ownerId})`);
        if (ownerPostedLater) continue;
      }
      kept.push(c);
    } catch {
      kept.push({ ...c, unverified: true });
    }
  }
  return kept;
}

export function buildMorningBriefPrompt(now, options = {}) {
  const timeZone = options.timeZone || defaultHostTimeZone();
  validateTimeZone(timeZone);
  const ownerName = options.ownerName || "the owner";
  const ownerUserId = options.ownerUserId || "";
  const defaultBotId = options.defaultBotId || "chief-of-staff";
  const selfDmChannelId = options.selfDmChannelId || "";
  const slackLogPath = options.slackLogPath || join(DEFAULT_BOTS_ROOT, "_shared", "state", "slack-inbox.jsonl");
  const includeGitHubPrs = options.includeGitHubPrs !== false;
  const includeSlackLog = options.includeSlackLog ?? Boolean(selfDmChannelId);
  const slackCandidates = Array.isArray(options.slackCandidates) ? options.slackCandidates : null;
  const extraChecks = Array.isArray(options.extraChecks) ? options.extraChecks.filter(Boolean) : [];

  const dateLabel = now.toLocaleDateString("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
  });

  const checks = [];
  if (includeGitHubPrs) {
    checks.push(
      `**GitHub PRs (\`gh search prs --state=open --author=@me\` and \`--review-requested=@me\`):** ONLY your PRs that are approved and ready to merge, have failing CI or new unaddressed review comments, or PRs where a *person* explicitly asked ${ownerName} to review. Skip bot-authored PRs that merely request review through CODEOWNERS/teams (no count, no list), quiet drafts, and PRs waiting on someone else unless stale > 2 days.`,
    );
  }
  if (slackCandidates) {
    const itemLines = slackCandidates.length
      ? slackCandidates.map((c) => {
          const routedTag = c.targetBot && c.targetBot !== defaultBotId ? ` (routed to \`${c.targetBot}\`)` : "";
          const savedTag = c.saved ? " [saved reminder]" : "";
          const unverifiedTag = c.unverified ? " [answered-check failed]" : "";
          const linkPart = c.permalink ? ` ${c.permalink}` : "";
          return `   - ${c.sender || "?"} in ${c.channelName} — ${c.reason || "needs attention"}${linkPart}${routedTag}${savedTag}${unverifiedTag}`;
        })
      : ["   - (none — all clear on Slack)"];
    checks.push(
      [
        `**Overnight Slack — pre-verified, use ONLY this list** (the trigger already dropped every thread ${ownerName} answered by reading each thread and DM; do NOT re-read the log or add other Slack items):`,
        ...itemLines,
        `   Include an item only if it still needs ${ownerName} directly (a question, decision, or review addressed to them). If an item was routed to a specialist bot, list it only when it needs ${ownerName}'s own input.`,
      ].join("\n"),
    );
  } else if (includeSlackLog) {
    const ownerTag = ownerUserId ? ` (\`${ownerUserId}\`)` : "";
    checks.push(
      `**Overnight Slack (\`${slackLogPath}\`):** Check the last ~18h ONLY for unanswered human DMs / @mentions, Saved-for-Later reminders (\`logged_noise:usernoted:saved\`), or alert failures. Before listing any item, read its thread with \`slack_read_thread\` (thread replies included) and drop it if ${ownerName}${ownerTag} wrote the latest reply. Skip routine successes, banter, and anything ${ownerName} already answered.`,
    );
  }
  checks.push(
    "**Peer bots & background work:** Any unread notes from specialist bots or stalled `bot_session` workers waiting on input.",
  );
  for (const extra of extraChecks) {
    checks.push(extra);
  }

  const deliveryLines = selfDmChannelId
    ? [
        `1. Post the brief to ${ownerName}'s self-DM via \`slack_send_message(channel_id="${selfDmChannelId}", message="...")\`. (Do not set \`thread_ts\` — post as a top-level message so replies in its thread route back here via \`slack-self-dm\`.)`,
        "2. In this Pi chat, output **ONLY** one short line with the Slack link (for example `Morning brief posted to Slack (N items need you): <message_link>` or `Morning brief posted to Slack (all clear): <message_link>`). Do not repeat the brief body here.",
      ]
    : [
        "1. Post the concise brief directly in this Pi chat (no Slack self-DM channel is configured).",
      ];

  return [
    `Compile ${ownerName}'s signal-only morning brief for ${dateLabel}.`,
    "",
    "### What to check (signal only — never dump unchanged backlogs):",
    ...checks.map((line, idx) => `${idx + 1}. ${line}`),
    "",
    "### Formatting rules (scannable, zero fluff):",
    `- Open with \`🤖 *Morning brief — ${dateLabel}*\`.`,
    `- If nothing actually needs ${ownerName}, keep it to one line: \`🤖 *Morning brief — ${dateLabel}* — all clear today.\``,
    "- Otherwise use at most two short sections:",
    "  1. `*Needs you now*` — bullet per item with inline link + crisp 1-line recommendation.",
    "  2. `*Worth knowing*` *(optional, max 3 bullets — omit if empty)*.",
    ...(selfDmChannelId
      ? ["- End with a short hint only if there are actionable items (for example `_Reply in this thread to act on any of these._`)."]
      : []),
    "",
    "### Delivery:",
    ...deliveryLines,
  ].join("\n");
}

export async function run(ctx) {
  const botsRoot = resolveBotsRoot(ctx);
  const cfg = loadMorningBriefConfig(botsRoot);
  const now = typeof ctx.now === "function" ? new Date(ctx.now()) : new Date();
  const lastSentDate = typeof ctx.state?.lastSentDate === "string" ? ctx.state.lastSentDate : "";
  const check = shouldFireMorningBrief(now, lastSentDate, cfg);

  if (!check.shouldFire) {
    return;
  }

  let slackCandidates;
  if (cfg.includeSlackLog && cfg.ownerUserId && typeof ctx.mcp?.call === "function" && existsSync(cfg.slackLogPath)) {
    const lines = readFileSync(cfg.slackLogPath, "utf8").split("\n").filter(Boolean);
    const candidates = collectSlackCandidates(lines, now.getTime(), { noiseBotNames: cfg.noiseBotNames });
    slackCandidates = await filterUnanswered(ctx, candidates, cfg.ownerUserId);
  }

  const prompt = buildMorningBriefPrompt(now, { ...cfg, slackCandidates });
  ctx.emit(prompt);
  await ctx.saveState({
    lastSentDate: check.today,
    firedAt: now.toISOString(),
  });
}
