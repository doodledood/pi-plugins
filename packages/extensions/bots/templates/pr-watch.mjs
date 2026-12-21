// Shared zero-token GitHub PR watcher for Pi bots.
// Reads <bot.dir>/pr-watches.json:
//   [{ id?, url?, repo?, number?, on?, requiredChecks?, autoUnsubscribeOn?, emitIfAlreadyApproved?, emitIfAlreadyReady?, emitIfAlreadyGreen?, emitCiGreenBeforeApproval?, allowWhileAway?, until?, expiresAt?, note?, notifyOnExpire? }]
// Polls GitHub via `gh pr view` at zero LLM tokens, supports subscribing/unsubscribing by editing
// pr-watches.json, auto-removes expired or auto-unsubscribed watches atomically, and wakes the bot
// only when tracked PR state transitions match.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

let cachedFleetModeKey = "";
let cachedFleetModeMod = null;
async function loadFleetModeSafe() {
  const modUrl = new URL("./fleet-mode.mjs", import.meta.url);
  let key = "";
  try {
    const st = statSync(fileURLToPath(modUrl));
    key = `${st.mtimeMs}:${st.size}`;
  } catch (err) {
    if (err?.code === "ENOENT") {
      cachedFleetModeKey = "";
      cachedFleetModeMod = null;
      return null;
    }
    throw err;
  }
  if (cachedFleetModeKey === key && cachedFleetModeMod) return cachedFleetModeMod;
  const mod = await import(`${modUrl.href}?v=${encodeURIComponent(key)}`);
  cachedFleetModeKey = key;
  cachedFleetModeMod = mod;
  return mod;
}

function readModeTimeZone(botsRoot) {
  try {
    const cfg = JSON.parse(readFileSync(join(botsRoot, "_shared", "slack-inbox.config.json"), "utf8"));
    return cfg?.digestWorkHours?.timeZone || cfg?.morningBrief?.timeZone || cfg?.morningBriefTimeZone || "";
  } catch {
    return "";
  }
}

const execFileAsync = promisify(execFile);

const PR_URL_RE = /github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/i;
export const DEFAULT_ON_EVENTS = [
  "ready_to_merge",
  "ci_failed",
  "changes_requested",
  "conflict",
  "approved",
  "merged",
  "closed",
];
const DEFAULT_AUTO_UNSUBSCRIBE_ON = ["merged", "closed"];
const KNOWN_BOT_REVIEW_LOGINS = new Set([
  "github-actions",
  "cursor",
  "cursor-bugbot",
  "bugbot",
  "copilot",
  "copilot-pull-request-reviewer",
  "dependabot",
  "renovate",
  "coderabbitai",
  "codecov",
  "sonarcloud",
  "snyk-bot",
  "greptile-apps",
  "graphite-app",
  "vercel",
  "netlify",
  "danger-js",
  "linear",
  "claude",
  "chatgpt-codex-connector",
]);

export function isBotReviewAuthor(author) {
  if (!author) return false;
  if (typeof author === "object") {
    if (author.__typename === "Bot" || author.type === "Bot" || author.is_bot === true) return true;
  }
  const rawLogin = typeof author === "string" ? author : typeof author.login === "string" ? author.login : "";
  const login = rawLogin.trim().toLowerCase();
  if (!login) return false;
  if (login.endsWith("[bot]") || /[-_]bot$/.test(login)) return true;
  const base = login.replace(/\[bot\]$/, "");
  return KNOWN_BOT_REVIEW_LOGINS.has(base);
}

function normalizeReviewsForDiff(reviewsStr) {
  return String(reviewsStr || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((entry) => {
      const idx = entry.lastIndexOf(":");
      if (idx <= 0) return true;
      const login = entry.slice(0, idx);
      const state = entry.slice(idx + 1);
      return !(state === "COMMENTED" && isBotReviewAuthor(login));
    })
    .sort()
    .join(",");
}
const RULES_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const ERROR_ALERT_THRESHOLD = 2;
const PR_POLL_CONCURRENCY = 6;
const GH_PR_VIEW_TIMEOUT_MS = 25_000;
const GH_API_TIMEOUT_MS = 15_000;

async function mapWithConcurrency(items, concurrency, fn) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let nextIdx = 0;
  let fatal = null;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!fatal) {
        const idx = nextIdx++;
        if (idx >= items.length) return;
        try {
          results[idx] = await fn(items[idx], idx);
        } catch (err) {
          fatal ??= err;
          return;
        }
      }
    }),
  );
  if (fatal) throw fatal;
  return results;
}

export function formatExecError(cmdLabel, err, timeoutMs, signal) {
  if (!err || typeof err !== "object") return new Error(`${cmdLabel} failed: ${String(err)}`);
  const parts = [];
  if (signal?.aborted || err.name === "AbortError" || err.code === "ABORT_ERR") {
    parts.push("aborted");
  } else if (err.killed && (err.signal || timeoutMs)) {
    parts.push(`timed out after ${timeoutMs}ms${err.signal ? ` (${err.signal})` : ""}`);
  } else if (err.code !== undefined && err.code !== null && err.code !== "") {
    parts.push(`exit ${err.code}`);
  } else if (err.signal) {
    parts.push(`signal ${err.signal}`);
  }
  const stderr = typeof err.stderr === "string" ? err.stderr.replace(/\s+/g, " ").trim().slice(0, 300) : "";
  const fallback = typeof err.message === "string" ? err.message.replace(/\s+/g, " ").trim().slice(0, 300) : String(err);
  const detail = stderr || fallback;
  const prefix = parts.length > 0 ? `${cmdLabel} failed (${parts.join(", ")})` : `${cmdLabel} failed`;
  const formatted = new Error(detail ? `${prefix}: ${detail}` : prefix, { cause: err });
  if (err.code !== undefined) formatted.code = err.code;
  if (err.killed !== undefined) formatted.killed = err.killed;
  if (err.signal !== undefined) formatted.signal = err.signal;
  return formatted;
}

export const KNOWN_EVENTS = new Set([
  "merged",
  "closed",
  "state_change",
  "review_change",
  "approved",
  "changes_requested",
  "ci_change",
  "ci_green",
  "ci_failed",
  "mergeability_change",
  "conflict",
  "base_or_head_change",
  "ready_to_merge",
]);

export function findInvalidEvents(watch) {
  const invalid = [];
  for (const field of ["on", "autoUnsubscribeOn"]) {
    if (!Array.isArray(watch?.[field])) continue;
    for (const ev of watch[field]) {
      const name = String(ev ?? "");
      if (!KNOWN_EVENTS.has(name)) {
        invalid.push(`${field}:"${name}"`);
      }
    }
  }
  return invalid;
}

export async function defaultFetchRequiredChecks(repo, base, signal) {
  try {
    const { stdout } = await execFileAsync("gh", ["api", `repos/${repo}/rules/branches/${encodeURIComponent(base)}`], {
      timeout: GH_API_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      signal,
    });
    const rules = JSON.parse(stdout || "[]");
    if (Array.isArray(rules)) {
      const contexts = [];
      for (const r of rules) {
        if (r?.type === "required_status_checks" && Array.isArray(r?.parameters?.required_status_checks)) {
          for (const c of r.parameters.required_status_checks) {
            if (typeof c?.context === "string" && c.context.trim()) contexts.push(c.context.trim());
          }
        }
      }
      if (contexts.length > 0) return [...new Set(contexts)];
    }
  } catch {
    // Fall through to classic branch protection
  }

  try {
    const { stdout } = await execFileAsync(
      "gh",
      ["api", `repos/${repo}/branches/${encodeURIComponent(base)}/protection/required_status_checks`],
      { timeout: GH_API_TIMEOUT_MS, maxBuffer: 1024 * 1024, signal },
    );
    const prot = JSON.parse(stdout || "{}");
    const contexts = [
      ...(Array.isArray(prot?.contexts) ? prot.contexts : []),
      ...(Array.isArray(prot?.checks) ? prot.checks.map((c) => c?.context) : []),
    ].filter((x) => typeof x === "string" && x.trim());
    if (contexts.length > 0) return [...new Set(contexts)];
  } catch {
    // No branch protection / insufficient permission — gracefully fall back to rollup
  }

  return [];
}

export function parsePrTarget(watch) {
  let repo = typeof watch.repo === "string" ? watch.repo.trim() : "";
  let number = watch.number != null ? Number(watch.number) : Number.NaN;
  const url = typeof watch.url === "string" ? watch.url.trim() : "";

  if (url) {
    const match = url.match(PR_URL_RE);
    if (match) {
      if (!repo) repo = match[1];
      if (!Number.isFinite(number)) number = Number(match[2]);
    }
  }

  if (!repo || !Number.isInteger(number) || number <= 0) {
    throw new Error(
      `PR watch "${watch.id ?? url ?? "unnamed"}" is missing a valid GitHub PR url or { repo, number }.`,
    );
  }

  const key = `${repo}#${number}`;
  const id = typeof watch.id === "string" && watch.id.trim() ? watch.id.trim() : key;
  return { id, key, repo, number, url: url || `https://github.com/${repo}/pull/${number}` };
}

function classifyRollupEntry(c) {
  if (c?.__typename === "CheckRun") {
    if (c.status !== "COMPLETED") return "pending";
    if (c.conclusion === "SKIPPED") return "skipped";
    if (c.conclusion === "SUCCESS" || c.conclusion === "NEUTRAL") return "pass";
    return "fail";
  }
  if (c?.__typename === "StatusContext") {
    if (c.state === "SUCCESS") return "pass";
    if (c.state === "PENDING") return "pending";
    return "fail";
  }
  return null;
}

export function summarizeChecks(rollup = []) {
  let pass = 0;
  let pending = 0;
  let fail = 0;
  for (const c of rollup || []) {
    const state = classifyRollupEntry(c);
    if (state === "pending") pending++;
    else if (state === "pass" || state === "skipped") pass++;
    else if (state === "fail") fail++;
  }
  return { pass, pending, fail, summary: `pass:${pass},pending:${pending},fail:${fail}` };
}

export function evaluateRequiredChecks(rollup = [], requiredChecks = []) {
  if (!Array.isArray(requiredChecks) || requiredChecks.length === 0) {
    return { hasRequired: false, allGreen: false, anyFailed: false, summary: "" };
  }
  const statesByName = new Map();
  for (const c of rollup || []) {
    const name = c?.__typename === "CheckRun" ? c.name : c?.__typename === "StatusContext" ? c.context : "";
    if (!name) continue;
    const state = classifyRollupEntry(c);
    if (!state) continue;
    let states = statesByName.get(name);
    if (!states) {
      states = new Set();
      statesByName.set(name, states);
    }
    states.add(state);
  }
  let allGreen = true;
  let anyFailed = false;
  const parts = [];
  for (const req of requiredChecks) {
    const states = statesByName.get(req);
    let st = "missing";
    if (states) {
      if (states.has("pending")) st = "pending";
      else if (states.has("pass")) st = "pass";
      else if (states.has("fail")) st = "fail";
      else if (states.has("skipped")) st = "pass";
    }
    if (st !== "pass") allGreen = false;
    if (st === "fail") anyFailed = true;
    parts.push(`${req}:${st}`);
  }
  return { hasRequired: true, allGreen, anyFailed, summary: parts.join(",") };
}

export function buildSnapshot(pr, requiredChecks = []) {
  const latestByAuthor = (pr.latestReviews || [])
    .filter((r) => !(r?.state === "COMMENTED" && isBotReviewAuthor(r?.author)))
    .map((r) => `${r.author?.login || "unknown"}:${r.state}`)
    .sort()
    .join(",");
  const checks = summarizeChecks(pr.statusCheckRollup);
  const req = evaluateRequiredChecks(pr.statusCheckRollup, requiredChecks);
  const state = pr.state || "";
  const reviewDecision = pr.reviewDecision || "";
  const mergeable = pr.mergeable || "";
  const mergeStateStatus = pr.mergeStateStatus || "";
  const checksReady = req.hasRequired
    ? req.allGreen
    : checks.pending === 0 && checks.fail === 0 && checks.pass > 0;
  const readyToMerge =
    state === "OPEN" &&
    reviewDecision === "APPROVED" &&
    mergeable === "MERGEABLE" &&
    !["DIRTY", "CONFLICTING", "DRAFT", "UNKNOWN"].includes(mergeStateStatus) &&
    checksReady;

  return {
    state,
    reviewDecision,
    mergeable,
    mergeStateStatus,
    head: String(pr.headRefOid || "").slice(0, 9),
    base: pr.baseRefName || "",
    reviews: latestByAuthor,
    checks: checks.summary,
    checksPass: checks.pass,
    checksPending: checks.pending,
    checksFail: checks.fail,
    checksReady,
    readyToMerge,
    ...(req.hasRequired
      ? {
          requiredChecksGreen: req.allGreen,
          requiredChecksFailed: req.anyFailed,
          requiredChecksSummary: req.summary,
        }
      : {}),
  };
}

// GitHub briefly returns mergeable/mergeStateStatus="UNKNOWN" for every open PR targeting a base
// branch whenever any commit lands on that base. Carrying forward the last-known mergeability
// (and readyToMerge when review + required checks still hold on the same head/base) prevents
// transient recomputation ticks from re-firing ready_to_merge, conflict, or mergeability_change.
export function stabilizeSnapshot(prev, curr) {
  if (!prev || curr.state !== "OPEN" || prev.state !== "OPEN") return curr;
  if (prev.head !== curr.head || prev.base !== curr.base) return curr;
  const mergeableUnknown = curr.mergeable === "UNKNOWN";
  const mergeStateUnknown = curr.mergeStateStatus === "UNKNOWN";
  if (!mergeableUnknown && !mergeStateUnknown) return curr;

  const preservedMergeable =
    mergeableUnknown && prev.mergeable && prev.mergeable !== "UNKNOWN"
      ? prev.mergeable
      : curr.mergeable;
  const preservedMergeStateStatus =
    mergeStateUnknown && prev.mergeStateStatus && prev.mergeStateStatus !== "UNKNOWN"
      ? prev.mergeStateStatus
      : curr.mergeStateStatus;
  const preservedReadyToMerge = Boolean(
    prev.readyToMerge &&
      curr.reviewDecision === "APPROVED" &&
      curr.checksReady &&
      preservedMergeable === "MERGEABLE" &&
      !["DIRTY", "CONFLICTING", "DRAFT", "UNKNOWN"].includes(preservedMergeStateStatus),
  );

  return {
    ...curr,
    mergeable: preservedMergeable,
    mergeStateStatus: preservedMergeStateStatus,
    readyToMerge: preservedReadyToMerge,
  };
}

export function detectEvents(prev, curr) {
  const events = new Set();

  if (!prev) {
    if (curr.state === "MERGED") events.add("merged");
    if (curr.state === "CLOSED") events.add("closed");
    if (curr.readyToMerge) events.add("ready_to_merge");
    if (curr.checksReady) events.add("ci_green");
    if (curr.reviewDecision === "APPROVED") events.add("approved");
    if (curr.reviewDecision === "CHANGES_REQUESTED") events.add("changes_requested");
    if (curr.mergeable === "CONFLICTING") events.add("conflict");
    return [...events];
  }

  if (prev.state !== curr.state) {
    if (curr.state === "MERGED") events.add("merged");
    else if (curr.state === "CLOSED") events.add("closed");
    else events.add("state_change");
  }

  const prevReviewsNorm = normalizeReviewsForDiff(prev.reviews);
  const currReviewsNorm = normalizeReviewsForDiff(curr.reviews);
  if (prev.reviewDecision !== curr.reviewDecision || prevReviewsNorm !== currReviewsNorm) {
    events.add("review_change");
    if (curr.reviewDecision === "APPROVED" && prev.reviewDecision !== "APPROVED") {
      events.add("approved");
    }
    if (curr.reviewDecision === "CHANGES_REQUESTED" && prev.reviewDecision !== "CHANGES_REQUESTED") {
      events.add("changes_requested");
    }
    const prevApprovedAuthors = new Set(
      prevReviewsNorm.split(",").filter((x) => x.endsWith(":APPROVED")),
    );
    for (const entry of currReviewsNorm.split(",").filter((x) => x.endsWith(":APPROVED"))) {
      if (!prevApprovedAuthors.has(entry)) events.add("approved");
    }
  }

  const hasReq = typeof curr.requiredChecksGreen === "boolean";
  if (prev.checks !== curr.checks || prev.requiredChecksSummary !== curr.requiredChecksSummary) {
    events.add("ci_change");
    if (hasReq) {
      if (typeof prev.requiredChecksGreen === "boolean") {
        if (curr.requiredChecksGreen && !prev.requiredChecksGreen) events.add("ci_green");
        if (
          (curr.requiredChecksFailed && !prev.requiredChecksFailed) ||
          (curr.checksFail > 0 && curr.checksFail > (prev.checksFail || 0))
        ) {
          events.add("ci_failed");
        }
      }
    } else {
      const wasGreen = prev.checksPending === 0 && prev.checksFail === 0 && prev.checksPass > 0;
      const isGreen = curr.checksPending === 0 && curr.checksFail === 0 && curr.checksPass > 0;
      if (isGreen && !wasGreen) events.add("ci_green");
      if (curr.checksFail > 0 && curr.checksFail > (prev.checksFail || 0)) events.add("ci_failed");
    }
  }

  const mergeableKnown = curr.state !== "OPEN" || curr.mergeable !== "UNKNOWN";
  const mergeStateKnown = curr.state !== "OPEN" || curr.mergeStateStatus !== "UNKNOWN";
  const mergeableChanged = mergeableKnown && prev.mergeable !== curr.mergeable;
  const mergeStateChanged = mergeStateKnown && prev.mergeStateStatus !== curr.mergeStateStatus;
  if (mergeableChanged || mergeStateChanged) {
    events.add("mergeability_change");
    if (mergeableChanged && curr.mergeable === "CONFLICTING" && prev.mergeable !== "CONFLICTING") {
      events.add("conflict");
    }
  }

  if (prev.head !== curr.head || prev.base !== curr.base) {
    events.add("base_or_head_change");
  }

  if (curr.readyToMerge && (!prev.readyToMerge || prev.head !== curr.head)) {
    events.add("ready_to_merge");
  }

  return [...events];
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

function readWatches(filePath) {
  const raw = readFileSync(filePath, "utf8").trim();
  const parsed = raw ? JSON.parse(raw) : [];
  if (!Array.isArray(parsed)) {
    throw new Error(`Expected JSON array in ${filePath}`);
  }
  return parsed;
}

function invalidEntryDescriptor(entry, idx) {
  const isObj = Boolean(entry && typeof entry === "object" && !Array.isArray(entry));
  const id = isObj && typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : "";
  const rawSig = JSON.stringify(entry);
  const key = id ? `id:${id}` : `idx:${idx}:${rawSig.slice(0, 120)}`;
  const label = id ? `"${id}" (index ${idx})` : `index ${idx}`;
  return { key, label, signature: rawSig };
}

function removeWatchesSafely(filePath, removeIds) {
  if (removeIds.size === 0 || !existsSync(filePath)) return;
  const current = readWatches(filePath);
  const kept = current.filter((w) => {
    if (!w || typeof w !== "object" || Array.isArray(w)) return true;
    try {
      const { id } = parsePrTarget(w);
      return !removeIds.has(id);
    } catch {
      return !removeIds.has(String(w.id ?? ""));
    }
  });
  writeJsonAtomic(filePath, kept);
}

async function defaultFetchPr(repo, number, signal) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      "gh",
      [
        "pr",
        "view",
        String(number),
        "--repo",
        repo,
        "--json",
        "number,title,state,reviewDecision,mergeable,mergeStateStatus,headRefOid,baseRefName,url,latestReviews,statusCheckRollup",
      ],
      { timeout: GH_PR_VIEW_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, signal },
    ));
  } catch (err) {
    throw formatExecError(`gh pr view ${repo}#${number}`, err, GH_PR_VIEW_TIMEOUT_MS, signal);
  }
  return JSON.parse(stdout);
}

export async function run(ctx, deps = {}) {
  const fetchPr = deps.fetchPr || defaultFetchPr;
  const fetchRequiredChecks =
    deps.fetchRequiredChecks || (deps.fetchPr ? async () => [] : defaultFetchRequiredChecks);
  const nowMs = typeof deps.nowMs === "number" ? deps.nowMs : typeof ctx.now === "function" ? ctx.now() : Date.now();
  const botsRoot = typeof ctx.botsRoot === "string" && ctx.botsRoot.trim() ? ctx.botsRoot : dirname(ctx.bot.dir);
  const botId = ctx.bot?.id || "";
  const fmMod = await loadFleetModeSafe();
  const fleetMode = fmMod?.readFleetMode ? fmMod.readFleetMode(botsRoot, nowMs, botId) : null;
  const frozenOnlyAway = fleetMode?.execution === "frozen";

  const watchesFile = join(ctx.bot.dir, "pr-watches.json");

  if (!existsSync(watchesFile)) return;

  let watches;
  try {
    watches = readWatches(watchesFile);
  } catch (err) {
    if (frozenOnlyAway) return;
    throw new Error(`Invalid JSON in ${watchesFile}: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (frozenOnlyAway && !watches.some((w) => w && typeof w === "object" && w.allowWhileAway === true)) {
    return;
  }

  if (watches.length === 0) {
    const hasStaleState =
      (ctx.state?.snapshots && Object.keys(ctx.state.snapshots).length > 0) ||
      (ctx.state?.schemaErrors && Object.keys(ctx.state.schemaErrors).length > 0) ||
      (ctx.state?.watchErrors && Object.keys(ctx.state.watchErrors).length > 0);
    if (hasStaleState) {
      await ctx.saveState({
        snapshots: {},
        schemaErrors: {},
        watchErrors: {},
        rulesCache: ctx.state?.rulesCache || {},
        checkedAt: new Date(nowMs).toISOString(),
      });
    }
    return;
  }

  const errorAlertThreshold =
    typeof deps.errorAlertThreshold === "number" ? deps.errorAlertThreshold : ERROR_ALERT_THRESHOLD;
  const prevSnapshots =
    ctx.state && typeof ctx.state.snapshots === "object" && ctx.state.snapshots !== null
      ? ctx.state.snapshots
      : {};
  const prevInvalidWarned =
    ctx.state && typeof ctx.state.invalidWarned === "object" && ctx.state.invalidWarned !== null
      ? ctx.state.invalidWarned
      : {};
  const prevSchemaErrors =
    ctx.state && typeof ctx.state.schemaErrors === "object" && ctx.state.schemaErrors !== null
      ? ctx.state.schemaErrors
      : {};
  const prevWatchErrors =
    ctx.state && typeof ctx.state.watchErrors === "object" && ctx.state.watchErrors !== null
      ? ctx.state.watchErrors
      : {};
  const rulesCache =
    ctx.state && typeof ctx.state.rulesCache === "object" && ctx.state.rulesCache !== null
      ? { ...ctx.state.rulesCache }
      : {};

  const active = [];
  const expired = [];
  const idsToRemove = new Set();
  const nextSchemaErrors = {};
  const schemaWarnings = [];

  for (let idx = 0; idx < watches.length; idx++) {
    const w = watches[idx];
    let target;
    try {
      if (!w || typeof w !== "object" || Array.isArray(w)) {
        throw new Error("entry must be a JSON object with a GitHub PR url or { repo, number }.");
      }
      target = parsePrTarget(w);
    } catch (err) {
      const desc = invalidEntryDescriptor(w, idx);
      const reason = err instanceof Error ? err.message : String(err);
      nextSchemaErrors[desc.key] = desc.signature;
      if (prevSchemaErrors[desc.key] !== desc.signature) {
        schemaWarnings.push(`- Entry ${desc.label}: ${reason} Fix or remove in ${watchesFile}.`);
      }
      continue;
    }
    const expMs = typeof w.expiresAt === "string" ? Date.parse(w.expiresAt) : Number.NaN;
    if (Number.isFinite(expMs) && expMs <= nowMs) {
      expired.push({ watch: w, target });
      idsToRemove.add(target.id);
    } else {
      active.push({ watch: w, target });
    }
  }

  const nextSnapshots = {};
  const nextInvalidWarned = {};
  const nextWatchErrors = {};
  const updates = [];
  const configWarnings = [];
  const fetchErrorAlerts = [];

  const activeToPoll = [];
  for (const item of active) {
    if (frozenOnlyAway && item.watch?.allowWhileAway !== true) {
      if (prevSnapshots[item.target.id]) nextSnapshots[item.target.id] = prevSnapshots[item.target.id];
      if (prevInvalidWarned[item.target.id]) nextInvalidWarned[item.target.id] = prevInvalidWarned[item.target.id];
      if (prevWatchErrors[item.target.id]) nextWatchErrors[item.target.id] = prevWatchErrors[item.target.id];
      continue;
    }
    activeToPoll.push(item);
  }

  const pollConcurrency = typeof deps.concurrency === "number" ? deps.concurrency : PR_POLL_CONCURRENCY;
  const inFlightRules = new Map();
  const resolveRequiredChecks = async (repo, base) => {
    const cacheKey = `${repo}:${base}`;
    const cached = rulesCache[cacheKey];
    if (cached && Array.isArray(cached.checks) && nowMs - Number(cached.fetchedAtMs || 0) < RULES_CACHE_TTL_MS) {
      return cached.checks;
    }
    if (!inFlightRules.has(cacheKey)) {
      const pending = Promise.resolve()
        .then(() => fetchRequiredChecks(repo, base, ctx.signal))
        .then((checks) => {
          rulesCache[cacheKey] = { checks, fetchedAtMs: nowMs };
          return checks;
        })
        .finally(() => {
          inFlightRules.delete(cacheKey);
        });
      inFlightRules.set(cacheKey, pending);
    }
    return inFlightRules.get(cacheKey);
  };

  const fetchedEntries = await mapWithConcurrency(activeToPoll, pollConcurrency, async ({ watch, target }) => {
    try {
      const pr = await fetchPr(target.repo, target.number, ctx.signal);
      let requiredChecks = Array.isArray(watch.requiredChecks) ? watch.requiredChecks : null;
      if (requiredChecks === null && pr.baseRefName) {
        requiredChecks = await resolveRequiredChecks(target.repo, pr.baseRefName);
      }
      return { ok: true, watch, target, pr, requiredChecks };
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      return { ok: false, watch, target, err };
    }
  });

  for (const entry of fetchedEntries) {
    const { watch, target } = entry;
    const invalidEvents = findInvalidEvents(watch);
    if (invalidEvents.length > 0) {
      const sig = invalidEvents.join(",");
      nextInvalidWarned[target.id] = sig;
      if (prevInvalidWarned[target.id] !== sig) {
        configWarnings.push(
          `- PR "${target.id}" (${target.url}): unknown event name(s) ${invalidEvents.join(", ")}. Valid events: ${[...KNOWN_EVENTS].join(", ")}.`,
        );
      }
    }

    const prev = prevSnapshots[target.id] && typeof prevSnapshots[target.id] === "object"
      ? prevSnapshots[target.id]
      : null;

    if (!entry.ok) {
      const message = entry.err instanceof Error ? entry.err.message : String(entry.err);
      if (prev) nextSnapshots[target.id] = prev;
      const prevErr = prevWatchErrors[target.id];
      const count = Number(prevErr?.count || 0) + 1;
      const alreadyAlerted = Boolean(prevErr?.alerted);
      const shouldAlert = count >= errorAlertThreshold && !alreadyAlerted;
      nextWatchErrors[target.id] = { count, lastError: message, alerted: alreadyAlerted || shouldAlert };
      if (shouldAlert) {
        fetchErrorAlerts.push(
          `- PR "${target.id}" (${target.url}): failed ${count} consecutive error(s) — ${message}. Fix or remove in ${watchesFile}.`,
        );
      }
      continue;
    }

    const { pr, requiredChecks } = entry;
    const curr = buildSnapshot(pr, requiredChecks || []);

    const events = detectEvents(prev, curr);
    const autoUnsubEvents = Array.isArray(watch.autoUnsubscribeOn)
      ? watch.autoUnsubscribeOn
      : DEFAULT_AUTO_UNSUBSCRIBE_ON;
    const explicitOn = Array.isArray(watch.on) && watch.on.length > 0 ? new Set(watch.on) : null;
    const onFilter = explicitOn ?? new Set(DEFAULT_ON_EVENTS);
    const suppressCiGreenBeforeApproval =
      onFilter.has("ready_to_merge") &&
      watch.emitCiGreenBeforeApproval !== true &&
      curr.reviewDecision !== "APPROVED";
    const effectiveEvents = suppressCiGreenBeforeApproval
      ? events.filter((e) => e !== "ci_green")
      : events;

    let shouldNotify = false;
    let matchedEvents = [];

    if (!prev) {
      // Cold start: wake immediately if already terminal (merged/closed), explicitly opted into
      // emitIfAlreadyApproved/emitIfAlreadyReady/emitIfAlreadyGreen, or explicitly watching `ready_to_merge`/`ci_green` on an already-ready PR.
      const wantReadyOnCold =
        watch.emitIfAlreadyReady === true || Boolean(explicitOn && explicitOn.has("ready_to_merge"));
      const wantGreenOnCold =
        !suppressCiGreenBeforeApproval &&
        (watch.emitIfAlreadyGreen === true || Boolean(explicitOn && explicitOn.has("ci_green")));
      const coldTriggerEvents = effectiveEvents.filter(
        (e) =>
          e === "merged" ||
          e === "closed" ||
          (watch.emitIfAlreadyApproved === true && e === "approved") ||
          (wantReadyOnCold && e === "ready_to_merge") ||
          (wantGreenOnCold && e === "ci_green"),
      );
      if (coldTriggerEvents.length > 0) {
        shouldNotify = true;
        matchedEvents = coldTriggerEvents;
      }
    } else if (effectiveEvents.length > 0) {
      matchedEvents = effectiveEvents.filter((e) => onFilter.has(e));
      // Always notify on terminal events even if omitted from `on`, when they cause auto-unsubscribe.
      const terminalAuto = effectiveEvents.filter((e) => autoUnsubEvents.includes(e));
      for (const e of terminalAuto) {
        if (!matchedEvents.includes(e)) matchedEvents.push(e);
      }
      shouldNotify = matchedEvents.length > 0;
    }

    const shouldAutoUnsub =
      autoUnsubEvents.some((e) => effectiveEvents.includes(e)) &&
      (prev !== null ||
        curr.state === "MERGED" ||
        curr.state === "CLOSED" ||
        (watch.emitIfAlreadyApproved === true && effectiveEvents.includes("approved")) ||
        ((watch.emitIfAlreadyReady === true || Boolean(explicitOn && explicitOn.has("ready_to_merge"))) &&
          effectiveEvents.includes("ready_to_merge")) ||
        (!suppressCiGreenBeforeApproval &&
          (watch.emitIfAlreadyGreen === true || Boolean(explicitOn && explicitOn.has("ci_green"))) &&
          effectiveEvents.includes("ci_green")));

    if (shouldAutoUnsub) {
      idsToRemove.add(target.id);
    } else {
      nextSnapshots[target.id] = stabilizeSnapshot(prev, curr);
    }

    if (shouldNotify) {
      updates.push({
        watch,
        target,
        pr,
        curr,
        matchedEvents,
        unsubscribed: shouldAutoUnsub,
      });
    }
  }

  removeWatchesSafely(watchesFile, idsToRemove);

  await ctx.saveState({
    snapshots: nextSnapshots,
    invalidWarned: nextInvalidWarned,
    schemaErrors: nextSchemaErrors,
    watchErrors: nextWatchErrors,
    rulesCache,
    checkedAt: new Date(nowMs).toISOString(),
  });

  const sections = [];

  if (schemaWarnings.length > 0) {
    sections.push(`Invalid PR watch entry(s) in ${watchesFile}:\n${schemaWarnings.join("\n")}`);
  }

  if (fetchErrorAlerts.length > 0) {
    sections.push(`PR watch poll error(s) (isolated — sibling PRs still polled):\n${fetchErrorAlerts.join("\n")}`);
  }

  if (configWarnings.length > 0) {
    sections.push(
      `Invalid event name(s) in ${watchesFile} (fix so these watches do not silently miss transitions):\n${configWarnings.join("\n")}`,
    );
  }

  if (updates.length > 0) {
    const blocks = updates.map(({ watch, target, pr, curr, matchedEvents, unsubscribed }) => {
      const lines = [
        `### PR "${target.id}" — ${pr.url || target.url}`,
        pr.title ? `Title: ${pr.title}` : "",
        `Events: ${matchedEvents.join(", ")}${unsubscribed ? " (auto-unsubscribed from pr-watches.json)" : ""}`,
        `Status: state=${curr.state}, review=${curr.reviewDecision || "PENDING"}, merge=${curr.mergeable}/${curr.mergeStateStatus}, checks=${curr.checks}${curr.requiredChecksSummary ? `, required=${curr.requiredChecksSummary}` : ""}, head=${curr.head}, base=${curr.base}${curr.reviews ? `, reviews=${curr.reviews}` : ""}`,
        watch.note ? `Note: ${watch.note}` : "",
        watch.until ? `Stop when: ${watch.until}` : "",
      ].filter(Boolean);
      return lines.join("\n");
    });

    sections.push(
      `GitHub PR update(s) on ${updates.length} watch(es):\n\n${blocks.join("\n\n---\n\n")}\n\nAct on any ready PRs. To unsubscribe a still-active watch once handled, remove its entry from ${watchesFile}.`,
    );
  }

  const notifyExpired = expired.filter(({ watch }) => watch.notifyOnExpire !== false);
  if (notifyExpired.length > 0) {
    const lines = notifyExpired.map(
      ({ watch, target }) =>
        `- ${target.id} (${target.url}) — expired ${watch.expiresAt}${watch.until ? `; stop condition: ${watch.until}` : ""}`,
    );
    sections.push(
      `Auto-removed ${notifyExpired.length} expired PR watch(es) from ${watchesFile}:\n${lines.join("\n")}\n\nCheck briefly if any still need follow-up or a renewed watch.`,
    );
  }

  if (sections.length > 0) {
    const body = sections.join("\n\n=====\n\n");
    const msg =
      fmMod?.prependFleetModeBanner && fleetMode && !fleetMode.isNormal
        ? fmMod.prependFleetModeBanner(body, fleetMode, readModeTimeZone(botsRoot))
        : body;
    ctx.emit(msg);
  }
}
