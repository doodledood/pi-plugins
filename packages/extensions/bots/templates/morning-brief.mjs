// Portable zero-token workday brief & midday status-update trigger for a coordinator Pi bot.
// Fires on configured workday slots (`morningBrief.hours`, defaulting to `[startHour]` -> `[9]`,
// or multi-slot schedules like `[10, 12, 14, 16]` with catch-up until `catchupEndHour`), using the
// configured IANA timezone (defaulting to the host timezone) and workdays (defaulting to Mon–Fri
// `[1, 2, 3, 4, 5]`).
//   - First slot (morning brief or return-from-OOO re-entry brief): ALWAYS fires once per workday.
//   - Midday slots (`slotHour > hours[0]`): run a fast deterministic fingerprint over open decisions,
//     each bot's `MEMORY.md`, `slack-inbox.jsonl`, and open watch states; if 0 open decisions and the
//     fingerprint is unchanged since the last brief, silently advance `lastSentSlot` at 0 tokens.
// When Slack MCP and `ownerUserId` are configured, pre-verifies overnight/recent `slack-inbox.jsonl`
// candidates via `slack_read_thread`, `slack_read_channel`, and a targeted cross-room
// `slack_search_public_and_private` check so already-answered threads are dropped deterministically
// before waking the LLM. Also reads each bot's local `MEMORY.md` `## Active` section (zero extra
// Slack calls, bounded under the `<4 KB` hot memory contract).
// Delivers to Slack self-DM (+ 1-line Pi link) when `selfDmChannelId` is configured in
// `_shared/slack-inbox.config.json`, or directly in the Pi bot tab when Slack is not used.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

let cachedFleetModeKey = "";
let cachedFleetModeMod = null;
async function loadFleetModeSafe() {
  for (const rel of ["../../_shared/fleet-mode.mjs", "./fleet-mode.mjs"]) {
    const modUrl = new URL(rel, import.meta.url);
    const modPath = fileURLToPath(modUrl);
    let key = "";
    try {
      const st = statSync(modPath);
      key = `${st.mtimeMs}:${st.size}`;
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw err;
    }
    const cacheKey = `${modUrl.href}?v=${encodeURIComponent(key)}`;
    if (cachedFleetModeKey === cacheKey && cachedFleetModeMod) return cachedFleetModeMod;
    const mod = await import(cacheKey);
    cachedFleetModeKey = cacheKey;
    cachedFleetModeMod = mod;
    return mod;
  }
  cachedFleetModeKey = "";
  cachedFleetModeMod = null;
  return null;
}

let cachedDecisionsKey = "";
let cachedDecisionsMod = null;
async function loadDecisionsSafe() {
  for (const rel of ["../../_shared/decisions.mjs", "./decisions.mjs"]) {
    const modUrl = new URL(rel, import.meta.url);
    const modPath = fileURLToPath(modUrl);
    let key = "";
    try {
      const st = statSync(modPath);
      key = `${st.mtimeMs}:${st.size}`;
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw err;
    }
    const cacheKey = `${modUrl.href}?v=${encodeURIComponent(key)}`;
    if (cachedDecisionsKey === cacheKey && cachedDecisionsMod) return cachedDecisionsMod;
    const mod = await import(cacheKey);
    cachedDecisionsKey = cacheKey;
    cachedDecisionsMod = mod;
    return mod;
  }
  cachedDecisionsKey = "";
  cachedDecisionsMod = null;
  return null;
}

const DEFAULT_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const DEFAULT_BOTS_ROOT = join(DEFAULT_AGENT_DIR, "bots");
const DEFAULT_WORKDAYS = [1, 2, 3, 4, 5]; // Mon–Fri (0=Sun .. 6=Sat)
const DEFAULT_START_HOUR = 9;
const DEFAULT_CATCHUP_END_HOUR = 15;
const DEFAULT_LOOKBACK_MS = 18 * 60 * 60 * 1000;
const DEFAULT_MIDDAY_LOOKBACK_MS = 6 * 60 * 60 * 1000;
const BRIEF_RETRY_COOLDOWN_MS = 20 * 60 * 1000;
const BRIEF_MAX_ATTEMPTS = 3;
const DEFAULT_MAX_ACTIVE_BYTES_PER_BOT = 1200;
const DEFAULT_MAX_ACTIVE_TOTAL_BYTES = 3600;
const WATCH_CONFIG_FILES = ["pr-watches.json", "deploy-watches.json", "soak-watches.json"];
const WATCH_STATE_FILES = ["trigger-pr-watch.json", "trigger-deploy-watch.json", "trigger-soak-watch.json"];
const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const PLACEHOLDER_OWNER_NAMES = new Set(["", "your name"]);
const PLACEHOLDER_OWNER_IDS = new Set(["", "U_YOUR_SLACK_USER_ID"]);
const PLACEHOLDER_CHANNELS = new Set(["", "D_YOUR_SELF_DM_CHANNEL_ID"]);
const FORMATTED_TS_RE =
  /(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:\s*(Z|[+-]\d{2}:?\d{2}|(?:UTC|GMT)(?:[+-]\d{1,2}(?::?\d{2})?)?|[A-Z]{2,5}))?/g;

function pad2(n) {
  return String(n).padStart(2, "0");
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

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

export function normalizeBriefHours(rawHours, fallbackStartHour = DEFAULT_START_HOUR) {
  if (rawHours === undefined) {
    if (!Number.isInteger(fallbackStartHour) || fallbackStartHour < 0 || fallbackStartHour > 23) {
      throw new Error(`Invalid morningBrief.startHour "${fallbackStartHour}" (expected integer 0..23).`);
    }
    return [fallbackStartHour];
  }
  if (!Array.isArray(rawHours) || rawHours.length === 0) {
    throw new Error("Invalid morningBrief.hours (expected a non-empty array of integers 0..23).");
  }
  const seen = new Set();
  for (const h of rawHours) {
    if (!Number.isInteger(h) || h < 0 || h > 23) {
      throw new Error(`Invalid hour "${h}" in morningBrief.hours (expected integers 0..23).`);
    }
    seen.add(h);
  }
  return [...seen].sort((a, b) => a - b);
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

export function formatSlotKey(dateKey, slotHour) {
  return `${dateKey}@${pad2(slotHour)}`;
}

function parseSlotKey(slotKey) {
  const m = /^(\d{4}-\d{2}-\d{2})@(\d{2})$/.exec(String(slotKey || "").trim());
  if (!m) return null;
  const hour = Number(m[2]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  return { dateKey: m[1], hour };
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
  const rawHours = mb.hours !== undefined ? mb.hours : user.morningBriefHours;
  const fallbackStart = mb.startHour !== undefined ? Number(mb.startHour) : DEFAULT_START_HOUR;
  const hours = normalizeBriefHours(rawHours, fallbackStart);
  const startHour = hours[0];
  const maxHour = hours[hours.length - 1];
  const defaultCatchupEnd =
    hours.length === 1 ? Math.min(24, Math.max(DEFAULT_CATCHUP_END_HOUR, maxHour + 1)) : Math.min(24, maxHour + 1);
  const catchupEndHour = mb.catchupEndHour !== undefined ? Number(mb.catchupEndHour) : defaultCatchupEnd;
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
    hours,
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

/**
 * Resolves whether a configured workday brief / midday status-update slot is currently due.
 * Accepts either a legacy `lastSentDate` string ("YYYY-MM-DD"), a `lastSentSlot` string
 * ("YYYY-MM-DD@HH"), or a state object `{ lastSentSlot, lastSentDate }`.
 */
export function resolveDueBriefSlot(now, stateOrLastSent = "", options = {}) {
  const timeZone = options.timeZone || defaultHostTimeZone();
  const workdays = options.workdays !== undefined ? validateWorkdays(options.workdays) : DEFAULT_WORKDAYS;
  const fallbackStart = options.startHour !== undefined ? Number(options.startHour) : DEFAULT_START_HOUR;
  const hours = normalizeBriefHours(options.hours, fallbackStart);
  const startHour = hours[0];
  const maxHour = hours[hours.length - 1];
  const defaultCatchupEnd =
    hours.length === 1 ? Math.min(24, Math.max(DEFAULT_CATCHUP_END_HOUR, maxHour + 1)) : Math.min(24, maxHour + 1);
  const catchupEndHour = options.catchupEndHour !== undefined ? Number(options.catchupEndHour) : defaultCatchupEnd;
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

  let slotHour = startHour;
  for (const h of hours) {
    if (h <= hour) slotHour = h;
  }
  const slotKey = formatSlotKey(dateKey, slotHour);
  const isFirstSlot = slotHour === startHour;

  let lastSentSlot = "";
  let lastSentDate = "";
  if (typeof stateOrLastSent === "string") {
    if (parseSlotKey(stateOrLastSent)) {
      lastSentSlot = stateOrLastSent.trim();
    } else {
      lastSentDate = stateOrLastSent.trim();
    }
  } else if (stateOrLastSent && typeof stateOrLastSent === "object") {
    lastSentSlot = typeof stateOrLastSent.lastSentSlot === "string" ? stateOrLastSent.lastSentSlot.trim() : "";
    lastSentDate = typeof stateOrLastSent.lastSentDate === "string" ? stateOrLastSent.lastSentDate.trim() : "";
  }

  // Backwards compatibility: legacy lastSentDate === today without lastSentSlot counts as first slot sent.
  const effectiveLastSlot = lastSentSlot || (lastSentDate === dateKey ? formatSlotKey(dateKey, startHour) : "");
  const parsedLast = parseSlotKey(effectiveLastSlot);
  if (parsedLast && parsedLast.dateKey === dateKey && parsedLast.hour >= slotHour) {
    return {
      shouldFire: false,
      today: dateKey,
      slotHour,
      slotKey,
      isFirstSlot,
      reason: `already sent ${effectiveLastSlot}`,
    };
  }

  return {
    shouldFire: true,
    today: dateKey,
    slotHour,
    slotKey,
    isFirstSlot,
    hours,
    catchupEndHour,
  };
}

export function shouldFireMorningBrief(now, stateOrLastSent, options = {}) {
  return resolveDueBriefSlot(now, stateOrLastSent, options);
}

function stableJsonStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJsonStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonStringify(value[k])}`).join(",")}}`;
}

function readStableWatchState(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    const ss = parsed?.scriptState;
    if (ss && typeof ss === "object") {
      // Ignore volatile polling timestamps (lastRunAt, history, checkedAt, rulesCache.fetchedAtMs).
      return stableJsonStringify({
        snapshots: ss.snapshots ?? null,
        lastAlerts: ss.lastAlerts ?? null,
        tripCounts: ss.tripCounts ?? null,
        checkedCommits: ss.checkedCommits ?? null,
      });
    }
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    try {
      const st = statSync(filePath);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return "missing";
    }
  }
}

/**
 * Fast, deterministic, zero-token fingerprint over:
 *   - Open/pending_gate decisions in `_shared/state/decisions.json` (id + status + updatedAt)
 *   - Each bot's `MEMORY.md` (`mtimeMs` + `size`)
 *   - `_shared/state/slack-inbox.jsonl` (`mtimeMs` + `size`)
 *   - Open PR/deploy/soak watch config files & stable watch state snapshots
 */
export function computeBriefFingerprint(botsRoot = DEFAULT_BOTS_ROOT, options = {}) {
  const hash = createHash("sha256");
  const slackLogPath = options.slackLogPath || join(botsRoot, "_shared", "state", "slack-inbox.jsonl");

  let openCount = 0;
  let pendingGateCount = 0;
  const activeDecisionEntries = [];
  const decisionsPath = join(botsRoot, "_shared", "state", "decisions.json");
  if (existsSync(decisionsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(decisionsPath, "utf8"));
      const list = Array.isArray(parsed?.decisions) ? parsed.decisions : Array.isArray(parsed) ? parsed : [];
      for (const d of list) {
        if (!d || typeof d !== "object") continue;
        const st = String(d.status || "").toLowerCase();
        if (st === "open") openCount++;
        else if (st === "pending_gate") pendingGateCount++;
        else continue;
        activeDecisionEntries.push(`${d.id || ""}:${st}:${d.updatedAt || ""}`);
      }
      activeDecisionEntries.sort();
    } catch {
      try {
        const st = statSync(decisionsPath);
        activeDecisionEntries.push(`unreadable:${st.mtimeMs}:${st.size}`);
      } catch {}
    }
  }
  hash.update("decisions\0").update(activeDecisionEntries.join("|")).update("\0");

  let botIds = [];
  try {
    botIds = readdirSync(botsRoot)
      .filter((id) => !id.startsWith("_") && !id.startsWith("."))
      .sort();
  } catch {}

  for (const id of botIds) {
    const botDir = join(botsRoot, id);
    try {
      if (!statSync(botDir).isDirectory()) continue;
    } catch {
      continue;
    }
    const memPath = join(botDir, "MEMORY.md");
    if (existsSync(memPath)) {
      try {
        const st = statSync(memPath);
        hash.update(`mem:${id}:${st.mtimeMs}:${st.size}\0`);
      } catch {}
    }
    for (const cfgFile of WATCH_CONFIG_FILES) {
      const p = join(botDir, cfgFile);
      if (!existsSync(p)) continue;
      try {
        const st = statSync(p);
        hash.update(`wcfg:${id}/${cfgFile}:${st.mtimeMs}:${st.size}\0`);
      } catch {}
    }
    for (const stFile of WATCH_STATE_FILES) {
      const p = join(botDir, "state", stFile);
      if (!existsSync(p)) continue;
      hash.update(`wst:${id}/${stFile}:${readStableWatchState(p)}\0`);
    }
  }

  if (existsSync(slackLogPath)) {
    try {
      const st = statSync(slackLogPath);
      hash.update(`slack:${st.mtimeMs}:${st.size}\0`);
    } catch {}
  } else {
    hash.update("slack:missing\0");
  }

  return {
    fingerprint: hash.digest("hex"),
    openCount,
    pendingGateCount,
    totalActiveDecisions: openCount + pendingGateCount,
  };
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
  const includeModeSuppressed = Boolean(options.includeModeSuppressed);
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
          senderId: String(r.senderId || "").trim(),
          reason: String(r.text || "Saved-for-later reminder").trim().slice(0, 200),
          targetBot: "",
          saved: true,
        });
      }
      continue;
    }

    if (includeModeSuppressed && (r.kind === "mode_suppressed" || r.kind === "mode_deferred")) {
      const ev = lastEvent.get(r.convKey);
      if (!ev || isBotSender(ev, noiseBotNames)) continue;
      const ref = extractSlackRef(ev, r.permalink);
      if (!ref) continue;
      const key = `${ref.channelId}:${ref.threadTs}`;
      if (!out.has(key)) {
        out.set(key, {
          ...ref,
          channelName: r.channelName || ev.channelName || ref.channelId,
          sender: ev.senderName || "",
          senderId: String(ev.senderId || "").trim(),
          reason: `missed during ${r.mode || "OOO"} mode`,
          targetBot: "",
          saved: false,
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
      senderId: String(ev?.senderId || "").trim(),
      reason: String(r.reason || "").trim(),
      targetBot: String(r.targetBot || "").trim(),
      saved,
    });
  }

  return [...out.values()];
}

function unwrapMcpPayloadString(text) {
  const s = String(text ?? "");
  const trimmed = s.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed?.results === "string") return parsed.results;
      if (typeof parsed?.messages === "string") return parsed.messages;
      if (typeof parsed?.text === "string") return parsed.text;
    } catch {}
  }
  return s;
}

function mcpText(res) {
  if (typeof res === "string") return unwrapMcpPayloadString(res);
  if (res && typeof res === "object") {
    if (typeof res.results === "string") return res.results;
    if (typeof res.messages === "string") return res.messages;
    if (typeof res.text === "string") return res.text;
    const c = res.content;
    if (Array.isArray(c)) return unwrapMcpPayloadString(c.map((x) => x?.text || "").join("\n"));
  }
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

function zonedDateTimeParts(date, timeZone) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(dtf.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

function wallClockToEpochSec(year, month, day, hour, minute, second, timeZone) {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);
  let epochMs = utcGuess;
  for (let i = 0; i < 2; i++) {
    const z = zonedDateTimeParts(new Date(epochMs), timeZone);
    const zonedAsUtc = Date.UTC(z.year, z.month - 1, z.day, z.hour, z.minute, z.second);
    epochMs = utcGuess - (zonedAsUtc - epochMs);
  }
  return epochMs / 1000;
}

function parseFormattedTimestampsSec(text, timeZone) {
  const out = [];
  for (const m of String(text || "").matchAll(FORMATTED_TS_RE)) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = Number(m[6]);
    const tzToken = m[7] || "";

    let sec = Number.NaN;
    if (tzToken === "Z" || tzToken === "UTC" || tzToken === "GMT") {
      sec = Date.UTC(year, month - 1, day, hour, minute, second) / 1000;
    } else if (/^[+-]\d{2}:?\d{2}$/.test(tzToken)) {
      const normTz = tzToken.includes(":") ? tzToken : `${tzToken.slice(0, 3)}:${tzToken.slice(3)}`;
      sec = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${normTz}`) / 1000;
    } else {
      const utcOffset = /^(?:UTC|GMT)([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(tzToken);
      if (utcOffset) {
        const sign = utcOffset[1] === "-" ? -1 : 1;
        const offsetMins = sign * (Number(utcOffset[2]) * 60 + Number(utcOffset[3] || 0));
        sec = (Date.UTC(year, month - 1, day, hour, minute, second) - offsetMins * 60_000) / 1000;
      } else {
        sec = wallClockToEpochSec(year, month, day, hour, minute, second, timeZone);
      }
    }
    if (Number.isFinite(sec) && sec > 0) out.push(sec);
  }
  return out;
}

/**
 * Extracts message Unix epoch seconds from either `detailed` or `concise` Slack search output,
 * resolving local wall-clock timestamps against `timeZone` (with zero hardcoded timezone offsets).
 */
export function extractSearchHitTimestampsSec(raw, options = {}) {
  const timeZone = options.timeZone || defaultHostTimeZone();
  validateTimeZone(timeZone);
  const ownerId = String(options.ownerId || "").trim();
  const text = mcpText(raw);
  if (!text) return [];

  const blocks = text.split(/^### Result \d+ of \d+\s*$/m);
  if (blocks.length > 1) {
    const out = [];
    for (const block of blocks.slice(1)) {
      const fromLine = /^From:\s*(.+)$/im.exec(block)?.[1] || "";
      const blockAuthorId = fromLine.match(/\((?:ID:\s*)?([UW][A-Z0-9]+)\)/)?.[1] || "";
      if (ownerId && blockAuthorId && blockAuthorId !== ownerId) continue;

      const tsMatch = /^Message[_ ]ts:\s*(\d+(?:\.\d+)?)/im.exec(block);
      if (tsMatch) {
        const sec = Number(tsMatch[1]);
        if (Number.isFinite(sec) && sec > 0) out.push(sec);
        continue;
      }
      const permMatch = /archives\/[A-Z0-9]+\/p(\d{10})(\d{6})/i.exec(block);
      if (permMatch) {
        const sec = Number(`${permMatch[1]}.${permMatch[2]}`);
        if (Number.isFinite(sec) && sec > 0) out.push(sec);
        continue;
      }
      const timeLine = /^Time:\s*(.+)$/im.exec(block)?.[1] || "";
      if (timeLine) out.push(...parseFormattedTimestampsSec(timeLine, timeZone));
    }
    return out;
  }

  const explicitTs = [...text.matchAll(/^Message[_ ]ts:\s*(\d+(?:\.\d+)?)/gim)]
    .map((m) => Number(m[1]))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (explicitTs.length > 0) return explicitTs;

  const permTs = [...text.matchAll(/archives\/[A-Z0-9]+\/p(\d{10})(\d{6})/gi)]
    .map((m) => Number(`${m[1]}.${m[2]}`))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (permTs.length > 0) return permTs;

  return parseFormattedTimestampsSec(text, timeZone);
}

/**
 * Drops Slack candidates the owner already answered — in the same thread, later in the same DM,
 * or elsewhere in a conversation with that sender after `c.ts`.
 */
export async function filterUnanswered(ctx, candidates, ownerId, options = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  if (!ownerId || typeof ctx?.mcp?.call !== "function") return candidates;
  const timeZone = options.timeZone || defaultHostTimeZone();
  validateTimeZone(timeZone);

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
      const threadAuthors = extractAuthorIds(thread);
      if (threadAuthors.at(-1) === ownerId) continue;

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

      // Handled elsewhere? Lightweight cross-room search for any newer message from owner with sender.
      const senderId = String(c.senderId || threadAuthors.at(-1) || "").trim();
      const candidateSec = Number(c.ts);
      if (senderId && senderId !== ownerId && Number.isFinite(candidateSec) && candidateSec > 0) {
        try {
          const afterDay = getZonedParts(new Date(Math.floor(candidateSec * 1000) - 86_400_000), timeZone).dateKey;
          const hits = await ctx.mcp.call(
            "slack_search_public_and_private",
            {
              filters: `from:<@${ownerId}> with:<@${senderId}> after:${afterDay}`,
              sort: "timestamp",
              sort_dir: "desc",
              limit: 5,
              response_format: "detailed",
              include_context: false,
              natural_language_query: "",
            },
            "slack",
          );
          const hitSecs = extractSearchHitTimestampsSec(hits, { timeZone, ownerId });
          if (hitSecs.some((t) => t > candidateSec)) continue;
        } catch {
          // Cross-room search is best-effort; never drop an unanswered item on search failure.
        }
      }

      kept.push(c);
    } catch {
      kept.push({ ...c, unverified: true });
    }
  }
  return kept;
}

function truncateUtf8(text, maxBytes, suffix = "… [truncated]") {
  const s = String(text ?? "");
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;

  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const limit = maxBytes > suffixBytes ? maxBytes - suffixBytes : maxBytes;
  let acc = "";
  let used = 0;
  for (const ch of s) {
    const b = Buffer.byteLength(ch, "utf8");
    if (used + b > limit) break;
    acc += ch;
    used += b;
  }
  if (maxBytes <= suffixBytes) return acc;
  return `${acc.trimEnd()}${suffix}`;
}

/**
 * Reads each bot's local `<bot>/MEMORY.md` `## Active` section (zero external calls),
 * bounded safely per bot and across the fleet under the `<4 KB` hot memory contract.
 */
export function readBotActiveSections(botsRoot = DEFAULT_BOTS_ROOT, options = {}) {
  const maxBytesPerBot =
    Number(options.maxBytesPerBot) > 0 ? Math.floor(Number(options.maxBytesPerBot)) : DEFAULT_MAX_ACTIVE_BYTES_PER_BOT;
  const maxTotalBytes =
    Number(options.maxTotalBytes) > 0 ? Math.floor(Number(options.maxTotalBytes)) : DEFAULT_MAX_ACTIVE_TOTAL_BYTES;
  if (!botsRoot || !existsSync(botsRoot)) return "";

  let entries;
  try {
    entries = readdirSync(botsRoot).sort();
  } catch {
    return "";
  }

  const blocks = [];
  let usedBytes = 0;

  for (const id of entries) {
    if (id.startsWith("_") || id.startsWith(".")) continue;
    const botDir = join(botsRoot, id);
    try {
      if (!statSync(botDir).isDirectory()) continue;
    } catch {
      continue;
    }
    const memPath = join(botDir, "MEMORY.md");
    if (!existsSync(memPath)) continue;

    let raw;
    try {
      raw = readFileSync(memPath, "utf8");
    } catch {
      continue;
    }
    const match = /^## Active[ \t]*\r?\n([\s\S]*?)(?=\r?\n## |\r?\n# |$)/m.exec(raw);
    if (!match) continue;

    const cleaned = match[1].replace(/<!--[\s\S]*?-->/g, "").replace(/\r\n/g, "\n").trim();
    if (!cleaned) continue;

    const sepBytes = blocks.length > 0 ? 1 : 0;
    const header = `- \`${id}\`:\n`;
    const headerBytes = Buffer.byteLength(header, "utf8");
    const perBotBodyBudget = maxBytesPerBot - headerBytes;
    const remainingForBody = maxTotalBytes - usedBytes - sepBytes - headerBytes;
    if (perBotBodyBudget <= 0 || remainingForBody <= 16) break;

    const indentedRaw = cleaned
      .split("\n")
      .map((line) => (line ? `  ${line}` : ""))
      .join("\n");
    const effectiveCap = Math.min(perBotBodyBudget, remainingForBody);
    const body = truncateUtf8(indentedRaw, effectiveCap);
    const block = `${header}${body}`;
    const blockBytes = Buffer.byteLength(block, "utf8");
    if (usedBytes + sepBytes + blockBytes > maxTotalBytes) break;

    blocks.push(block);
    usedBytes += sepBytes + blockBytes;
  }

  return blocks.join("\n");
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
  const botActive = typeof options.botActive === "string" ? options.botActive.trim() : "";
  const extraChecks = Array.isArray(options.extraChecks) ? options.extraChecks.filter(Boolean) : [];

  const dateLabel = now.toLocaleDateString("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const isReturnFromOoo = Boolean(options.returnedFromMode?.mode && options.returnedFromMode?.until);
  const isMiddayCheckin = Boolean(options.isMiddayCheckin) && !isReturnFromOoo;
  const slotHour = Number.isInteger(options.slotHour) ? options.slotHour : getZonedParts(now, timeZone).hour;
  const slotHourLabel = `${pad2(slotHour)}:00`;

  const briefTitle = isReturnFromOoo
    ? `Re-entry brief — ${dateLabel}`
    : isMiddayCheckin
      ? `Status update — ${dateLabel} (${slotHourLabel})`
      : `Morning brief — ${dateLabel}`;

  const checks = [];
  if (includeGitHubPrs) {
    checks.push(
      `**GitHub PRs (\`gh search prs --state=open --author=@me\` and \`--review-requested=@me\`):** ONLY your PRs that are approved and ready to merge, have failing CI or new unaddressed review comments, or PRs where a *person* explicitly asked ${ownerName} to review. Skip bot-authored PRs that merely request review through CODEOWNERS/teams (no count, no list), quiet drafts, and PRs waiting on someone else unless stale > 2 days.`,
    );
  }
  const slackWindowLabel = isMiddayCheckin ? "Recent Slack" : "Overnight Slack";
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
        `**${slackWindowLabel} — pre-verified, use ONLY this list** (the trigger already dropped every thread ${ownerName} answered in-thread, in-DM, or elsewhere with that sender; do NOT re-read the log or add other Slack items):`,
        ...itemLines,
        `   Include an item only if it still needs ${ownerName} directly (a question, decision, or review addressed to them). If an item was routed to a specialist bot, list it only when it needs ${ownerName}'s own input.`,
      ].join("\n"),
    );
  } else if (includeSlackLog) {
    const ownerTag = ownerUserId ? ` (\`${ownerUserId}\`)` : "";
    checks.push(
      `**${slackWindowLabel} (\`${slackLogPath}\`):** Check the last ~${isMiddayCheckin ? "6h" : "18h"} ONLY for unanswered human DMs / @mentions, Saved-for-Later reminders (\`logged_noise:usernoted:saved\`), or alert failures. Before listing any item, read its thread with \`slack_read_thread\` (thread replies included) and drop it if ${ownerName}${ownerTag} wrote the latest reply. Skip routine successes, banter, and anything ${ownerName} already answered.`,
    );
  }
  if (botActive) {
    checks.push(
      [
        "**Active efforts per bot (from each bot's local `MEMORY.md` `## Active`, zero extra Slack calls):**",
        botActive,
        `   Use this for a short ${isMiddayCheckin ? "**Done / moved since last update** / **In motion**" : "**What moved**"} summary: what each effort is doing and the next decision for ${ownerName}, if any. Skip efforts with nothing to say.`,
      ].join("\n"),
    );
  }
  checks.push(
    "**Peer bots & background work:** Any unread notes from specialist bots or stalled `bot_session` workers waiting on input.",
  );
  for (const extra of extraChecks) {
    checks.push(extra);
  }

  const deliveryLabel = isMiddayCheckin ? `Status update (${slotHourLabel})` : "Morning brief";
  const deliveryLines = selfDmChannelId
    ? [
        `1. Post ONE scannable **${isMiddayCheckin ? "Status update" : "Index Brief"}** to ${ownerName}'s self-DM via \`slack_send_message(channel_id="${selfDmChannelId}", message="...")\` (top-level message, no \`thread_ts\`). Do **NOT** add a "_Reply in this thread to act on any of these_" mega-thread footer — every decision lives in its own thread.`,
        `2. In this Pi chat, output **ONLY** one short line with the Slack link (for example \`${deliveryLabel} posted to Slack (N open decisions): <message_link>\` or \`${deliveryLabel} posted to Slack (all clear): <message_link>\`). Do not repeat the body here.`,
      ]
    : [
        `1. Post the concise ${isMiddayCheckin ? "Status update" : "Index Brief"} directly in this Pi chat (no Slack self-DM channel is configured).`,
      ];

  const decisionListing = options.openDecisions;
  if (decisionListing) {
    const decLines = [];
    if (decisionListing.top.length > 0) {
      for (const d of decisionListing.top) {
        const prio = d.priority === "p0" || d.urgency === "p0" ? "[P0] " : "";
        const link = d.slackLink ? ` — ${d.slackLink}` : "";
        const rec = d.recommendation ? ` (Rec: ${d.recommendation})` : "";
        decLines.push(`   - ${prio}[${d.ownerBot}] ${d.title}${rec}${link}`);
      }
      if (decisionListing.overflowCount > 0) {
        decLines.push(`   - + ${decisionListing.overflowCount} more queued`);
      }
    } else {
      decLines.push("   - (none open in `_shared/state/decisions.json`)");
    }
    if (decisionListing.pendingGate?.length > 0) {
      decLines.push(
        `   - (${decisionListing.pendingGate.length} pending_gate candidate(s) awaiting coordinator review before surfacing)`,
      );
    }
    checks.unshift(
      [
        "**Open decisions register (`_shared/state/decisions.json` — single source of truth for `**Needs your call**`):**",
        ...decLines,
        "   Keep the top 5 inline (linked to each decision's own thread) + `+ N more queued` if more than 5 exist.",
      ].join("\n"),
    );
  }

  const sectionRules = isMiddayCheckin
    ? [
        "- Use real `**bold**` headings (Slack MCP renders single `*text*` as italics) and at most three short sections:",
        "  1. `**Needs your call**` — max 5 inline bullets (ranked P0-first), 1 crisp plain-English line per decision with the recommended path and direct link to its own Self-DM thread tucked at the end (omit if 0 open; add `+ N more queued` if >5 open).",
        "  2. `**Done / moved since last update**` — max 4 bullets of what actually landed, merged, deployed, or changed since the previous update (plain English, link tucked at the end). Skip unchanged efforts.",
        "  3. `**In motion**` — max 4 concise bullets of active work currently running or waiting on someone else (plain English, omit if empty).",
      ]
    : botActive
      ? [
          "- Use real `**bold**` headings (Slack MCP renders single `*text*` as italics) and at most three short sections:",
          "  1. `**Needs your call**` — max 5 inline bullets (ranked P0-first), 1 crisp plain-English line per decision with the recommended path and direct link to its own Self-DM thread tucked at the end, plus `+ N more queued` if >5 open.",
          "  2. `**What moved**` — max 4 bullets, one per active effort that actually landed or changed (plain English, link tucked at the end). Skip efforts with no movement.",
          "  3. `**Worth knowing**` *(optional, max 2 bullets — omit if empty)*.",
        ]
      : [
          "- Use real `**bold**` headings (Slack MCP renders single `*text*` as italics) and at most two short sections:",
          "  1. `**Needs your call**` — max 5 inline bullets (ranked P0-first), 1 crisp plain-English line per decision with the recommended path and direct link to its own Self-DM thread tucked at the end, plus `+ N more queued` if >5 open.",
          "  2. `**Worth knowing**` *(optional, max 3 bullets — omit if empty)*.",
        ];

  const quietFallback = isMiddayCheckin
    ? `- If nothing actually moved and nothing needs ${ownerName}, keep it to one line: \`🤖 **${briefTitle}** — all quiet since the last update.\``
    : `- If nothing actually needs ${ownerName}, keep it to one line: \`🤖 **${briefTitle}** — all clear today.\``;

  const introLine = isReturnFromOoo
    ? `Compile ${ownerName}'s signal-only Index re-entry brief for ${dateLabel}.`
    : isMiddayCheckin
      ? `Compile ${ownerName}'s calm, plain-English **Status update** for ${dateLabel} (${slotHourLabel}) — delta since the last update only.`
      : `Compile ${ownerName}'s signal-only Index morning brief for ${dateLabel}.`;

  const returnedNote = isReturnFromOoo
    ? `[Returned from ${options.returnedFromMode.mode} mode (ended ${options.returnedFromMode.until}) — widen Slack lookback to cover missed OOO window concisely]`
    : "";

  return [
    ...(returnedNote ? [returnedNote, ""] : []),
    introLine,
    "",
    "### What to check (signal only — never dump unchanged backlogs):",
    ...checks.map((line, idx) => `${idx + 1}. ${line}`),
    "",
    "### Formatting rules (calm, low cognitive load, plain English):",
    `- Open with \`🤖 **${briefTitle}**\`.`,
    quietFallback,
    "- Lead right at the top with a 1–2 sentence **TL;DR** summarizing the whole picture in plain English.",
    "- Write in warm, everyday plain English — **no backtick code tags, PR/ticket numbers, commit hashes, file paths, or repo slugs**; name projects and work in plain words and tuck links cleanly at the end of bullets.",
    ...sectionRules,
    "- Never invite replies inside the brief thread itself — every decision gets its own thread.",
    "",
    "### Delivery:",
    ...deliveryLines,
  ].join("\n");
}

export async function checkConfirmedBriefDelivery(
  ctx,
  { selfDmChannelId, sinceMs, slotHour = null, isMiddayCheckin = undefined },
) {
  if (!selfDmChannelId || typeof ctx.mcp?.call !== "function") return { confirmed: false };
  try {
    const raw = await ctx.mcp.call(
      "slack_read_channel",
      { channel_id: selfDmChannelId, limit: 15, response_format: "detailed" },
      "slack",
    );
    const text = mcpText(raw);
    const blocks = text.split(/(?====\s*Message from\b)/i);
    const slotPattern = Number.isInteger(slotHour)
      ? `\\(${escapeRegExp(`${pad2(slotHour)}:00`)}\\)`
      : `\\(\\d{2}:00\\)`;
    const morningRe = /(?:🤖|:robot_face:)\s*[*_~]*(?:Morning\s+brief|Re-?entry\s+(?:index|brief))\b/i;
    const statusRe = new RegExp(`(?:🤖|:robot_face:)\\s*[*_~]*Status\\s+update\\b[^\\n]*${slotPattern}`, "i");
    const headerRe =
      isMiddayCheckin === true
        ? statusRe
        : isMiddayCheckin === false
          ? morningRe
          : new RegExp(
              `(?:🤖|:robot_face:)\\s*[*_~]*(?:(?:Morning\\s+brief|Re-?entry\\s+(?:index|brief))\\b|Status\\s+update\\b[^\\n]*${slotPattern})`,
              "i",
            );

    for (const block of blocks) {
      const tsMatch = /Message TS:\s*(\d+\.\d+)/i.exec(block);
      if (!tsMatch) continue;
      const msgMs = Math.floor(Number.parseFloat(tsMatch[1]) * 1000);
      if (!Number.isFinite(msgMs) || msgMs < sinceMs - 60_000) continue;
      if (headerRe.test(block)) {
        return { confirmed: true, messageTs: tsMatch[1] };
      }
    }
  } catch {}
  return { confirmed: false };
}

export async function run(ctx) {
  const botsRoot = resolveBotsRoot(ctx);
  const cfg = loadMorningBriefConfig(botsRoot);
  const now = typeof ctx.now === "function" ? new Date(ctx.now()) : new Date();
  const nowMs = now.getTime();
  const manual = Boolean(ctx.manual || ctx.force);
  const fmMod = await loadFleetModeSafe();
  const fleetMode = fmMod?.readFleetMode ? fmMod.readFleetMode(botsRoot, nowMs, ctx.bot?.id || "") : null;

  // Skip while notify=silent or vacation without stamping lastSentSlot/lastSentDate so an early return catches up.
  if (!manual && fleetMode && (fleetMode.notify === "silent" || fleetMode.mode === "vacation")) {
    return;
  }

  const check = resolveDueBriefSlot(now, ctx.state || {}, cfg);
  if (!check.shouldFire) {
    return;
  }

  const zoned = getZonedParts(now, cfg.timeZone);
  const todayKey = check.today || zoned.dateKey;
  const slotHour = Number.isInteger(check.slotHour) ? check.slotHour : cfg.hours[0];
  const slotKey = check.slotKey || formatSlotKey(todayKey, slotHour);
  const isFirstSlot = check.isFirstSlot !== undefined ? check.isFirstSlot : slotHour === cfg.hours[0];

  const rawPending = ctx.state?.pendingBrief;
  const pendingSlot =
    rawPending && typeof rawPending === "object"
      ? rawPending.slotKey || (rawPending.date === todayKey ? formatSlotKey(todayKey, cfg.hours[0]) : "")
      : "";
  const pending = pendingSlot === slotKey ? rawPending : null;
  const pendingReturnedFromMode =
    rawPending && rawPending.date === todayKey ? rawPending.returnedFromMode || null : null;
  const returnedFromMode =
    pendingReturnedFromMode || (fleetMode?.expired && fleetMode?.expiredFrom ? fleetMode.expiredFrom : null);
  const isMiddayCheckin = !isFirstSlot && !returnedFromMode;

  // Deterministic zero-token change gate for midday check-ins (slotHour > hours[0]):
  // skip silently with 0 MCP calls and 0 tokens when 0 open decisions AND fingerprint matches last brief.
  if (!manual && isMiddayCheckin && !pending) {
    const fp = computeBriefFingerprint(botsRoot, { slackLogPath: cfg.slackLogPath });
    if (
      fp.totalActiveDecisions === 0 &&
      typeof ctx.state?.lastBriefFingerprint === "string" &&
      ctx.state.lastBriefFingerprint.length > 0 &&
      fp.fingerprint === ctx.state.lastBriefFingerprint
    ) {
      await ctx.saveState({
        ...(ctx.state || {}),
        lastSentSlot: slotKey,
        skippedNoChangeAt: now.toISOString(),
        pendingBrief: null,
      });
      return;
    }
  }

  // Confirmed delivery check: if we already emitted for this slot in Slack self-DM, confirm delivery
  // before stamping lastSentSlot, lastSentDate, lastBriefFingerprint, and clearing expired mode.json.
  if (!manual && pending && cfg.selfDmChannelId) {
    const delivery = await checkConfirmedBriefDelivery(ctx, {
      selfDmChannelId: cfg.selfDmChannelId,
      sinceMs: Number(pending.emittedAtMs || 0),
      slotHour,
      isMiddayCheckin,
    });
    if (delivery.confirmed) {
      const fp = computeBriefFingerprint(botsRoot, { slackLogPath: cfg.slackLogPath });
      await ctx.saveState({
        lastSentSlot: slotKey,
        lastSentDate: todayKey,
        lastBriefFingerprint: fp.fingerprint,
        firedAt: now.toISOString(),
        confirmedMessageTs: delivery.messageTs || "",
      });
      if (returnedFromMode && fmMod?.writeFleetMode) {
        try {
          fmMod.writeFleetMode(botsRoot, { mode: "normal" }, nowMs);
        } catch {}
      }
      return;
    }
    const lastAttemptMs = Number(pending.emittedAtMs || 0);
    const attempts = Number(pending.attempts || 1);
    if (attempts >= BRIEF_MAX_ATTEMPTS || (lastAttemptMs > 0 && nowMs - lastAttemptMs < BRIEF_RETRY_COOLDOWN_MS)) {
      return;
    }
  }

  let lookbackMs = isMiddayCheckin ? DEFAULT_MIDDAY_LOOKBACK_MS : DEFAULT_LOOKBACK_MS;
  if (returnedFromMode) {
    const startedMs = returnedFromMode.setAt ? Date.parse(returnedFromMode.setAt) : Number.NaN;
    lookbackMs = Number.isFinite(startedMs)
      ? Math.min(7 * 24 * 3600 * 1000, Math.max(DEFAULT_LOOKBACK_MS, nowMs - startedMs + 3600 * 1000))
      : 96 * 3600 * 1000;
  }

  let slackCandidates;
  if (cfg.includeSlackLog && cfg.ownerUserId && typeof ctx.mcp?.call === "function" && existsSync(cfg.slackLogPath)) {
    const lines = readFileSync(cfg.slackLogPath, "utf8").split("\n").filter(Boolean);
    const candidates = collectSlackCandidates(lines, nowMs, {
      noiseBotNames: cfg.noiseBotNames,
      lookbackMs,
      includeModeSuppressed: Boolean(returnedFromMode),
    });
    slackCandidates = await filterUnanswered(ctx, candidates, cfg.ownerUserId, { timeZone: cfg.timeZone });
  }

  const decMod = await loadDecisionsSafe();
  const openDecisions = decMod?.listOpenDecisions ? decMod.listOpenDecisions(botsRoot, { limit: 5, includePendingGate: true }) : null;

  const botActive = readBotActiveSections(botsRoot);
  const rawPrompt = buildMorningBriefPrompt(now, {
    ...cfg,
    slackCandidates,
    botActive,
    returnedFromMode,
    openDecisions,
    slotHour,
    isMiddayCheckin,
  });
  const prompt =
    fmMod?.prependFleetModeBanner && fleetMode && !fleetMode.isNormal
      ? fmMod.prependFleetModeBanner(rawPrompt, fleetMode, cfg.timeZone)
      : rawPrompt;
  ctx.emit(prompt);

  if (cfg.selfDmChannelId && typeof ctx.mcp?.call === "function") {
    await ctx.saveState({
      ...(ctx.state || {}),
      pendingBrief: {
        date: todayKey,
        slotKey,
        emittedAtMs: nowMs,
        attempts: Number(pending?.attempts || 0) + 1,
        ...(returnedFromMode ? { returnedFromMode } : {}),
      },
    });
  } else {
    const fp = computeBriefFingerprint(botsRoot, { slackLogPath: cfg.slackLogPath });
    await ctx.saveState({
      lastSentSlot: slotKey,
      lastSentDate: todayKey,
      lastBriefFingerprint: fp.fingerprint,
      firedAt: now.toISOString(),
    });
    if (returnedFromMode && fmMod?.writeFleetMode) {
      try {
        fmMod.writeFleetMode(botsRoot, { mode: "normal" }, nowMs);
      } catch {}
    }
  }
}
