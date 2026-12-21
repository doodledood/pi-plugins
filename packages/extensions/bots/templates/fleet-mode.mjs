// Thin deterministic Fleet Work Mode module for Pi bots.
// Single authoritative file: <botsRoot>/_shared/mode.json
//
// Presets control three orthogonal dials:
//   - notify:    "all" | "p0_only" | "silent"
//   - outbound:  "normal" | "ooo_facts" | "silent"
//   - execution: "normal" | "stage_only" | "frozen"
//
// Missing, unreadable, invalid, or past-`until` mode.json deterministically resolves to
// `normal` (fail-safe auto-expiry with zero manual toggle required).

import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const FLEET_MODE_PRESETS = Object.freeze({
  normal: Object.freeze({ notify: "all", outbound: "normal", execution: "normal" }),
  focus: Object.freeze({ notify: "p0_only", outbound: "normal", execution: "normal" }),
  weekend: Object.freeze({ notify: "silent", outbound: "silent", execution: "stage_only" }),
  sick: Object.freeze({ notify: "p0_only", outbound: "ooo_facts", execution: "stage_only" }),
  vacation: Object.freeze({ notify: "silent", outbound: "ooo_facts", execution: "frozen" }),
});

export const VALID_NOTIFY_DIALS = new Set(["all", "p0_only", "silent"]);
export const VALID_OUTBOUND_DIALS = new Set(["normal", "ooo_facts", "silent"]);
export const VALID_EXECUTION_DIALS = new Set(["normal", "stage_only", "frozen"]);

const MODE_RESET_ALIASES = new Set(["normal", "off", "reset", "resume", "clear"]);
const STANDALONE_DIAL_SHORTCUTS = Object.freeze({
  stage_only: Object.freeze({ execution: "stage_only" }),
  "stage-only": Object.freeze({ execution: "stage_only" }),
  frozen: Object.freeze({ execution: "frozen" }),
  freeze: Object.freeze({ execution: "frozen" }),
  p0_only: Object.freeze({ notify: "p0_only" }),
  "p0-only": Object.freeze({ notify: "p0_only" }),
  p0: Object.freeze({ notify: "p0_only" }),
  silent: Object.freeze({ notify: "silent" }),
  ooo_facts: Object.freeze({ outbound: "ooo_facts" }),
  "ooo-facts": Object.freeze({ outbound: "ooo_facts" }),
});

function defaultHostTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function safeTimeZone(timeZone) {
  const tz = typeof timeZone === "string" ? timeZone.trim() : "";
  if (!tz) return defaultHostTimeZone();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return defaultHostTimeZone();
  }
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

function wallClockToIso(year, month, day, hour, minute, second, timeZone) {
  const tz = safeTimeZone(timeZone);
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);
  let epochMs = utcGuess;
  for (let i = 0; i < 2; i++) {
    const z = zonedDateTimeParts(new Date(epochMs), tz);
    const zonedAsUtc = Date.UTC(z.year, z.month - 1, z.day, z.hour, z.minute, z.second);
    epochMs = utcGuess - (zonedAsUtc - epochMs);
  }
  const d = new Date(epochMs);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function buildNormalResult(extra = {}) {
  return {
    isNormal: true,
    mode: "normal",
    notify: "all",
    outbound: "normal",
    execution: "normal",
    until: null,
    note: "",
    dailySpendCapUsd: null,
    setAt: null,
    setBy: null,
    expired: false,
    expiredFrom: null,
    bots: {},
    botId: null,
    botOverride: null,
    ...extra,
  };
}

function parseBotOverridesFailSafe(rawBots) {
  const bots = {};
  if (!rawBots || typeof rawBots !== "object" || Array.isArray(rawBots)) return bots;
  for (const [rawKey, rawEntry] of Object.entries(rawBots)) {
    const key = typeof rawKey === "string" ? rawKey.trim().toLowerCase() : "";
    if (!key || !rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = {};
    const n = typeof rawEntry.notify === "string" ? rawEntry.notify.trim().toLowerCase() : "";
    const o = typeof rawEntry.outbound === "string" ? rawEntry.outbound.trim().toLowerCase() : "";
    const e = typeof rawEntry.execution === "string" ? rawEntry.execution.trim().toLowerCase() : "";
    if (VALID_NOTIFY_DIALS.has(n)) entry.notify = n;
    if (VALID_OUTBOUND_DIALS.has(o)) entry.outbound = o;
    if (VALID_EXECUTION_DIALS.has(e)) entry.execution = e;
    if (Object.keys(entry).length > 0) bots[key] = entry;
  }
  return bots;
}

function validateBotOverridesStrict(rawBots) {
  if (rawBots === undefined || rawBots === null) return null;
  if (typeof rawBots !== "object" || Array.isArray(rawBots)) {
    throw new Error("Invalid bots overrides (expected object mapping botId -> dial overrides).");
  }
  const bots = {};
  for (const [rawKey, rawEntry] of Object.entries(rawBots)) {
    const key = typeof rawKey === "string" ? rawKey.trim().toLowerCase() : "";
    if (!key) {
      throw new Error("Invalid bot override key (expected non-empty bot ID).");
    }
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      throw new Error(`Invalid dial overrides for bot "${rawKey}" (expected object).`);
    }
    const entry = {};
    for (const [dialKey, dialVal] of Object.entries(rawEntry)) {
      if (dialKey !== "notify" && dialKey !== "outbound" && dialKey !== "execution") {
        throw new Error(`Unknown dial "${dialKey}" in bot override "${rawKey}" (expected: notify, outbound, execution).`);
      }
      if (dialVal === undefined || dialVal === null || dialVal === "") continue;
      const v = String(dialVal).trim().toLowerCase();
      if (dialKey === "notify" && !VALID_NOTIFY_DIALS.has(v)) {
        throw new Error(`Invalid notify dial "${dialVal}" for bot "${rawKey}" (expected: ${[...VALID_NOTIFY_DIALS].join(", ")}).`);
      }
      if (dialKey === "outbound" && !VALID_OUTBOUND_DIALS.has(v)) {
        throw new Error(`Invalid outbound dial "${dialVal}" for bot "${rawKey}" (expected: ${[...VALID_OUTBOUND_DIALS].join(", ")}).`);
      }
      if (dialKey === "execution" && !VALID_EXECUTION_DIALS.has(v)) {
        throw new Error(`Invalid execution dial "${dialVal}" for bot "${rawKey}" (expected: ${[...VALID_EXECUTION_DIALS].join(", ")}).`);
      }
      entry[dialKey] = v;
    }
    if (Object.keys(entry).length > 0) bots[key] = entry;
  }
  return Object.keys(bots).length > 0 ? bots : null;
}

export function resolveFleetMode(raw, nowMs = Date.now(), botId = "") {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return buildNormalResult();
  }

  const rawMode = typeof raw.mode === "string" ? raw.mode.trim().toLowerCase() : "";
  const rawNote = typeof raw.note === "string" ? raw.note.trim() : "";
  const rawSetAt = typeof raw.setAt === "string" && raw.setAt.trim() ? raw.setAt.trim() : null;
  const rawSetBy = typeof raw.setBy === "string" && raw.setBy.trim() ? raw.setBy.trim() : null;
  const rawUntil = typeof raw.until === "string" ? raw.until.trim() : "";

  let until = null;
  if (rawUntil) {
    const untilMs = Date.parse(rawUntil);
    if (Number.isFinite(untilMs)) {
      if (untilMs <= nowMs) {
        return buildNormalResult({
          expired: true,
          expiredFrom: {
            mode: rawMode || "custom",
            until: rawUntil,
            note: rawNote,
            ...(rawSetAt ? { setAt: rawSetAt } : {}),
          },
        });
      }
      until = rawUntil;
    }
  }

  const preset = Object.hasOwn(FLEET_MODE_PRESETS, rawMode) ? FLEET_MODE_PRESETS[rawMode] : FLEET_MODE_PRESETS.normal;
  const rawNotify = typeof raw.notify === "string" ? raw.notify.trim().toLowerCase() : "";
  const rawOutbound = typeof raw.outbound === "string" ? raw.outbound.trim().toLowerCase() : "";
  const rawExecution = typeof raw.execution === "string" ? raw.execution.trim().toLowerCase() : "";

  const baseNotify = VALID_NOTIFY_DIALS.has(rawNotify) ? rawNotify : preset.notify;
  const baseOutbound = VALID_OUTBOUND_DIALS.has(rawOutbound) ? rawOutbound : preset.outbound;
  const baseExecution = VALID_EXECUTION_DIALS.has(rawExecution) ? rawExecution : preset.execution;

  const capNum = Number(raw.dailySpendCapUsd);
  const dailySpendCapUsd =
    raw.dailySpendCapUsd !== undefined && raw.dailySpendCapUsd !== null && Number.isFinite(capNum) && capNum > 0
      ? capNum
      : null;

  const baseIsNormal = baseNotify === "all" && baseOutbound === "normal" && baseExecution === "normal";

  // When the fleet mode itself is normal, ignore any stale per-bot overrides.
  if (baseIsNormal) {
    return buildNormalResult({
      until,
      note: rawNote,
      dailySpendCapUsd,
      setAt: rawSetAt,
      setBy: rawSetBy,
    });
  }

  const bots = parseBotOverridesFailSafe(raw.bots);
  const normBotId = typeof botId === "string" ? botId.trim().toLowerCase() : "";
  const botOverride = normBotId && Object.hasOwn(bots, normBotId) ? { ...bots[normBotId] } : null;

  const notify = botOverride?.notify ?? baseNotify;
  const outbound = botOverride?.outbound ?? baseOutbound;
  const execution = botOverride?.execution ?? baseExecution;

  const isNormal = notify === "all" && outbound === "normal" && execution === "normal";
  const mode = isNormal
    ? "normal"
    : Object.hasOwn(FLEET_MODE_PRESETS, rawMode)
      ? rawMode
      : "custom";

  return {
    isNormal,
    mode,
    notify,
    outbound,
    execution,
    until,
    note: rawNote,
    dailySpendCapUsd,
    setAt: rawSetAt,
    setBy: rawSetBy,
    expired: false,
    expiredFrom: null,
    bots,
    botId: normBotId || null,
    botOverride,
  };
}

export function getModeFilePath(botsRoot) {
  return join(botsRoot, "_shared", "mode.json");
}

export function readFleetMode(botsRoot, nowMs = Date.now(), botId = "") {
  if (!botsRoot || typeof botsRoot !== "string") return buildNormalResult();
  const modePath = getModeFilePath(botsRoot);
  if (!existsSync(modePath)) return buildNormalResult();
  try {
    const st = lstatSync(modePath);
    if (st.isSymbolicLink() || !st.isFile()) return buildNormalResult();
    const raw = JSON.parse(readFileSync(modePath, "utf8"));
    return resolveFleetMode(raw, nowMs, botId);
  } catch {
    return buildNormalResult();
  }
}

export function writeFleetMode(botsRoot, spec, nowMs = Date.now()) {
  if (!botsRoot || typeof botsRoot !== "string") {
    throw new Error("writeFleetMode requires a valid botsRoot path.");
  }
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    throw new Error("writeFleetMode requires a mode specification object.");
  }

  let modeName = "";
  if (spec.mode !== undefined && spec.mode !== null && spec.mode !== "") {
    if (typeof spec.mode !== "string") {
      throw new Error(`Invalid mode "${String(spec.mode)}".`);
    }
    modeName = spec.mode.trim().toLowerCase();
    if (modeName !== "custom" && !Object.hasOwn(FLEET_MODE_PRESETS, modeName)) {
      throw new Error(
        `Unknown fleet mode preset "${spec.mode}" (expected one of: ${Object.keys(FLEET_MODE_PRESETS).join(", ")}, custom).`,
      );
    }
  }

  const basePreset = Object.hasOwn(FLEET_MODE_PRESETS, modeName)
    ? FLEET_MODE_PRESETS[modeName]
    : FLEET_MODE_PRESETS.normal;

  let notify = basePreset.notify;
  if (spec.notify !== undefined && spec.notify !== null && spec.notify !== "") {
    const v = String(spec.notify).trim().toLowerCase();
    if (!VALID_NOTIFY_DIALS.has(v)) {
      throw new Error(`Invalid notify dial "${spec.notify}" (expected: ${[...VALID_NOTIFY_DIALS].join(", ")}).`);
    }
    notify = v;
  }

  let outbound = basePreset.outbound;
  if (spec.outbound !== undefined && spec.outbound !== null && spec.outbound !== "") {
    const v = String(spec.outbound).trim().toLowerCase();
    if (!VALID_OUTBOUND_DIALS.has(v)) {
      throw new Error(`Invalid outbound dial "${spec.outbound}" (expected: ${[...VALID_OUTBOUND_DIALS].join(", ")}).`);
    }
    outbound = v;
  }

  let execution = basePreset.execution;
  if (spec.execution !== undefined && spec.execution !== null && spec.execution !== "") {
    const v = String(spec.execution).trim().toLowerCase();
    if (!VALID_EXECUTION_DIALS.has(v)) {
      throw new Error(`Invalid execution dial "${spec.execution}" (expected: ${[...VALID_EXECUTION_DIALS].join(", ")}).`);
    }
    execution = v;
  }

  let until = null;
  if (spec.until !== undefined && spec.until !== null && spec.until !== "") {
    if (typeof spec.until !== "string") {
      throw new Error(`Invalid until timestamp "${String(spec.until)}".`);
    }
    const parsed = Date.parse(spec.until.trim());
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid until timestamp "${spec.until}" (expected ISO-8601 date/time).`);
    }
    until = new Date(parsed).toISOString();
  }

  let dailySpendCapUsd = null;
  if (spec.dailySpendCapUsd !== undefined && spec.dailySpendCapUsd !== null && spec.dailySpendCapUsd !== "") {
    const n = Number(spec.dailySpendCapUsd);
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(`Invalid dailySpendCapUsd "${String(spec.dailySpendCapUsd)}" (expected positive number).`);
    }
    dailySpendCapUsd = n;
  }

  const bots = validateBotOverridesStrict(spec.bots);

  const note = typeof spec.note === "string" ? spec.note.trim() : "";
  const setBy = typeof spec.setBy === "string" && spec.setBy.trim() ? spec.setBy.trim() : "owner";
  const allNormal = notify === "all" && outbound === "normal" && execution === "normal";

  const modePath = getModeFilePath(botsRoot);

  // Clean reset to normal removes mode.json so zero stale state lingers on disk.
  if (allNormal && dailySpendCapUsd === null && !until && !note) {
    if (existsSync(modePath)) {
      try {
        unlinkSync(modePath);
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
    }
    return buildNormalResult();
  }

  const effectiveMode = Object.hasOwn(FLEET_MODE_PRESETS, modeName)
    ? modeName
    : allNormal
      ? "normal"
      : "custom";

  const payload = {
    mode: effectiveMode,
    notify,
    outbound,
    execution,
    ...(until ? { until } : {}),
    ...(dailySpendCapUsd !== null ? { dailySpendCapUsd } : {}),
    ...(note ? { note } : {}),
    ...(bots ? { bots } : {}),
    setAt: new Date(nowMs).toISOString(),
    setBy,
  };

  mkdirSync(dirname(modePath), { recursive: true });
  const tmp = `${modePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tmp, modePath);

  return resolveFleetMode(payload, nowMs);
}

export function formatUntilLocal(untilIso, timeZone = "") {
  if (!untilIso) return "";
  const ms = Date.parse(untilIso);
  if (!Number.isFinite(ms)) return String(untilIso);
  const tz = safeTimeZone(timeZone);
  try {
    const formatted = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(ms));
    return `${formatted} ${tz} (${untilIso})`;
  } catch {
    return untilIso;
  }
}

export function formatFleetModeBanner(resolved, timeZone = "") {
  if (!resolved || resolved.isNormal) return "";

  const modeLabel = resolved.botOverride && resolved.botId
    ? `${resolved.mode} (override: ${resolved.botId})`
    : resolved.mode;
  const headerParts = [
    `[FLEET MODE: ${modeLabel}`,
    `notify=${resolved.notify}, outbound=${resolved.outbound}, execution=${resolved.execution}`,
  ];
  if (resolved.until) {
    headerParts.push(`until ${formatUntilLocal(resolved.until, timeZone)}`);
  }
  const lines = [`${headerParts.join(" | ")}]`];
  if (resolved.note) lines.push(`Note: ${resolved.note}`);
  if (resolved.dailySpendCapUsd !== null && resolved.dailySpendCapUsd !== undefined) {
    lines.push(`Daily spend cap: $${resolved.dailySpendCapUsd}`);
  }

  const rules = [];
  if (resolved.execution === "frozen") {
    rules.push(
      "- execution=frozen: Do NOT launch new workers, PRs, or remote sessions, and do NOT merge any PR (even Tier A) unless the owner explicitly directs you right now.",
    );
  } else if (resolved.execution === "stage_only") {
    rules.push(
      "- execution=stage_only: Advancing pre-authorized work (code, CI, reviews, evals, drafts) is allowed, but HOLD all merges to main/master and production deploys until normal mode resumes.",
    );
  }

  if (resolved.outbound === "ooo_facts") {
    rules.push(
      "- outbound=ooo_facts: Answer factual questions in active owned threads briefly noting the owner is out (no review pings, no new threads, no commitments).",
    );
  } else if (resolved.outbound === "silent") {
    rules.push(
      "- outbound=silent: Do NOT send outbound Slack messages to other people (queue for normal hours).",
    );
  }

  if (resolved.notify === "silent") {
    rules.push("- notify=silent: Suppress proactive owner pings (only reply when the owner messages you directly).");
  } else if (resolved.notify === "p0_only") {
    rules.push("- notify=p0_only: Ping the owner only for true P0/production emergencies or direct owner replies.");
  }

  if (rules.length > 0) {
    lines.push("Active overrides (precedence over regular Tier 1 / Tier A / launch rules):", ...rules);
  }
  return lines.join("\n");
}

export function prependFleetModeBanner(message, resolved, timeZone = "") {
  const banner = formatFleetModeBanner(resolved, timeZone);
  return banner ? `${banner}\n\n${message}` : message;
}

export function formatFleetModeStatus(resolved, timeZone = "", { updated = false } = {}) {
  const r = resolved || buildNormalResult();
  const verb = updated ? "Fleet mode set to" : "Fleet mode:";
  const dials = `notify=\`${r.notify}\`, outbound=\`${r.outbound}\`, execution=\`${r.execution}\``;
  const parts = [`🤖 ${verb} *${r.mode}* (${dials})`];
  if (r.until) parts.push(`until ${formatUntilLocal(r.until, timeZone)}`);
  if (r.dailySpendCapUsd !== null && r.dailySpendCapUsd !== undefined) parts.push(`cap=$${r.dailySpendCapUsd}/d`);
  if (r.bots && Object.keys(r.bots).length > 0 && !r.botOverride) {
    const summary = Object.entries(r.bots)
      .map(([id, d]) => `${id}(${Object.entries(d).map(([k, v]) => `${k}=${v}`).join(",")})`)
      .join(", ");
    parts.push(`overrides: ${summary}`);
  }
  if (r.note) parts.push(`— ${r.note}`);
  if (!updated && r.expired && r.expiredFrom) {
    parts.push(`_(auto-expired from ${r.expiredFrom.mode} at ${r.expiredFrom.until})_`);
  }
  return parts.join(" ");
}

function parseDurationMs(token) {
  const m = /^(\d+(?:\.\d+)?)(m|min|mins|h|hr|hrs|d|day|days)$/i.exec(token);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = m[2].toLowerCase();
  if (unit.startsWith("m")) return Math.round(n * 60_000);
  if (unit.startsWith("h")) return Math.round(n * 3_600_000);
  return Math.round(n * 86_400_000);
}

function parseUntilTokens(tokens, startIdx, timeZone) {
  const first = tokens[startIdx];
  if (!first) return null;

  // Full ISO timestamp with time/zone (e.g. 2026-12-20T07:00:00Z or 2026-12-20T09:00:00+02:00)
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(first)) {
    const ms = Date.parse(first);
    if (!Number.isFinite(ms)) return null;
    return { until: new Date(ms).toISOString(), consumed: 1 };
  }

  // Date YYYY-MM-DD with optional HH:MM (default 09:00 in local timeZone)
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(first);
  if (dateMatch) {
    const year = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const day = Number(dateMatch[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    let hour = 9;
    let minute = 0;
    let consumed = 1;
    const next = tokens[startIdx + 1];
    const timeMatch = next ? /^(\d{1,2}):(\d{2})$/.exec(next) : null;
    if (timeMatch) {
      hour = Number(timeMatch[1]);
      minute = Number(timeMatch[2]);
      if (hour > 23 || minute > 59) return null;
      consumed = 2;
    }
    const iso = wallClockToIso(year, month, day, hour, minute, 0, timeZone);
    if (!iso) return null;
    return { until: iso, consumed };
  }

  return null;
}

function parseKeyValueDial(token, spec) {
  const m = /^(notify|outbound|execution|cap|dailySpendCapUsd)=([^\s]+)$/i.exec(token);
  if (!m) return false;
  const key = m[1].toLowerCase();
  const val = m[2].trim();
  if (key === "notify") {
    const norm = val.toLowerCase();
    if (!VALID_NOTIFY_DIALS.has(norm)) return false;
    spec.notify = norm;
    return true;
  }
  if (key === "outbound") {
    const norm = val.toLowerCase();
    if (!VALID_OUTBOUND_DIALS.has(norm)) return false;
    spec.outbound = norm;
    return true;
  }
  if (key === "execution") {
    const norm = val.toLowerCase();
    if (!VALID_EXECUTION_DIALS.has(norm)) return false;
    spec.execution = norm;
    return true;
  }
  if (key === "cap" || key === "dailyspendcapusd") {
    const num = Number(val.replace(/^\$/, ""));
    if (!Number.isFinite(num) || num <= 0) return false;
    spec.dailySpendCapUsd = num;
    return true;
  }
  return false;
}

/**
 * Parses crisp deterministic self-DM mode commands:
 *   "hey bot mode" / "mode status"
 *   "hey bot mode normal" / "mode off" / "mode reset"
 *   "hey bot mode focus 3h" / "mode weekend" / "mode sick"
 *   "hey bot mode vacation until 2026-12-20" / "mode vacation until 2026-12-20 09:00 -- OOO trip"
 *   "hey bot mode stage_only" / "mode frozen" / "mode notify=silent execution=stage_only"
 * Returns null for unmatched natural language so it falls straight through to the normal LLM router.
 */
export function parseModeCommand(text, nowMs = Date.now(), timeZone = "") {
  const raw = String(text || "").trim();
  if (!raw) return null;

  // Strip optional leading "hey[,] bot" prefix when called on full self-DM text.
  const withoutWake = raw.replace(/^(?:<@[A-Z0-9]+>\s*)?hey[,!.:;]?\s+bot\b[,!.:;]?\s*/i, "").trim();
  const m = /^mode(?:\s+([\s\S]+))?$/i.exec(withoutWake);
  if (!m) return null;

  const rest = (m[1] || "").trim();
  if (!rest || /^(?:status|show|info|\?)$/i.test(rest)) {
    return { action: "status" };
  }

  // Split optional trailing note ("-- <note>" or "note: <note>")
  let mainPart = rest;
  let note = "";
  const noteDashIdx = mainPart.indexOf(" -- ");
  if (noteDashIdx >= 0) {
    note = mainPart.slice(noteDashIdx + 4).trim();
    mainPart = mainPart.slice(0, noteDashIdx).trim();
  } else {
    const noteLabelMatch = /\bnote:\s*([\s\S]+)$/i.exec(mainPart);
    if (noteLabelMatch) {
      note = noteLabelMatch[1].trim();
      mainPart = mainPart.slice(0, noteLabelMatch.index).trim();
    }
  }

  const tokens = mainPart.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;

  const first = tokens[0].toLowerCase();
  const spec = {};
  let mergeCurrent = false;
  let idx = 0;

  if (MODE_RESET_ALIASES.has(first)) {
    if (tokens.length > 1 || note) return null;
    return { action: "set", mergeCurrent: false, spec: { mode: "normal" } };
  }

  if (Object.hasOwn(FLEET_MODE_PRESETS, first)) {
    spec.mode = first;
    idx = 1;
  } else if (Object.hasOwn(STANDALONE_DIAL_SHORTCUTS, first)) {
    Object.assign(spec, STANDALONE_DIAL_SHORTCUTS[first]);
    mergeCurrent = true;
    idx = 1;
  } else if (parseKeyValueDial(tokens[0], spec)) {
    mergeCurrent = true;
    idx = 1;
  } else {
    // Unmatched natural language (e.g. "mode of failure on PR #42") -> fall through to LLM.
    return null;
  }

  while (idx < tokens.length) {
    const tok = tokens[idx];
    const lower = tok.toLowerCase();

    if (lower === "for" && tokens[idx + 1]) {
      const durMs = parseDurationMs(tokens[idx + 1]);
      if (!durMs) return null;
      spec.until = new Date(nowMs + durMs).toISOString();
      idx += 2;
      continue;
    }

    const durMs = parseDurationMs(tok);
    if (durMs) {
      spec.until = new Date(nowMs + durMs).toISOString();
      idx += 1;
      continue;
    }

    if (lower === "until" && tokens[idx + 1]) {
      const parsed = parseUntilTokens(tokens, idx + 1, timeZone);
      if (!parsed) return null;
      spec.until = parsed.until;
      idx += 1 + parsed.consumed;
      continue;
    }

    if (parseKeyValueDial(tok, spec)) {
      idx += 1;
      continue;
    }

    // Any unrecognized bare word aborts command parsing so natural prose is never hijacked.
    return null;
  }

  if (note) spec.note = note;
  return { action: "set", mergeCurrent, spec };
}
