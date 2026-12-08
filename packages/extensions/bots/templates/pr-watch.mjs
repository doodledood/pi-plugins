// Shared zero-token GitHub PR watcher for Pi bots.
// Reads <bot.dir>/pr-watches.json:
//   [{ id?, url?, repo?, number?, on?, requiredChecks?, autoUnsubscribeOn?, emitIfAlreadyApproved?, until?, expiresAt?, note?, notifyOnExpire? }]
// Polls GitHub via `gh pr view` at zero LLM tokens, supports subscribing/unsubscribing by editing
// pr-watches.json, auto-removes expired or auto-unsubscribed watches atomically, and wakes the bot
// only when tracked PR state transitions match.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PR_URL_RE = /github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/i;
const DEFAULT_AUTO_UNSUBSCRIBE_ON = ["merged", "closed"];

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

export function summarizeChecks(rollup = []) {
  let pass = 0;
  let pending = 0;
  let fail = 0;
  for (const c of rollup || []) {
    if (c.__typename === "CheckRun") {
      if (c.status !== "COMPLETED") {
        pending++;
      } else if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.conclusion)) {
        pass++;
      } else {
        fail++;
      }
    } else if (c.__typename === "StatusContext") {
      if (c.state === "SUCCESS") pass++;
      else if (c.state === "PENDING") pending++;
      else fail++;
    }
  }
  return { pass, pending, fail, summary: `pass:${pass},pending:${pending},fail:${fail}` };
}

export function evaluateRequiredChecks(rollup = [], requiredChecks = []) {
  if (!Array.isArray(requiredChecks) || requiredChecks.length === 0) {
    return { hasRequired: false, allGreen: false, anyFailed: false, summary: "" };
  }
  const byName = new Map();
  for (const c of rollup || []) {
    const name = c.__typename === "CheckRun" ? c.name : c.__typename === "StatusContext" ? c.context : "";
    if (!name) continue;
    let state = "pending";
    if (c.__typename === "CheckRun") {
      if (c.status !== "COMPLETED") state = "pending";
      else if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.conclusion)) state = "pass";
      else state = "fail";
    } else if (c.__typename === "StatusContext") {
      if (c.state === "SUCCESS") state = "pass";
      else if (c.state === "PENDING") state = "pending";
      else state = "fail";
    }
    const prev = byName.get(name);
    if (!prev || prev === "pending" || state === "pass") {
      byName.set(name, state);
    }
  }
  let allGreen = true;
  let anyFailed = false;
  const parts = [];
  for (const req of requiredChecks) {
    const st = byName.get(req) || "missing";
    if (st !== "pass") allGreen = false;
    if (st === "fail") anyFailed = true;
    parts.push(`${req}:${st}`);
  }
  return { hasRequired: true, allGreen, anyFailed, summary: parts.join(",") };
}

export function buildSnapshot(pr, requiredChecks = []) {
  const latestByAuthor = (pr.latestReviews || [])
    .map((r) => `${r.author?.login || "unknown"}:${r.state}`)
    .sort()
    .join(",");
  const checks = summarizeChecks(pr.statusCheckRollup);
  const req = evaluateRequiredChecks(pr.statusCheckRollup, requiredChecks);
  return {
    state: pr.state || "",
    reviewDecision: pr.reviewDecision || "",
    mergeable: pr.mergeable || "",
    mergeStateStatus: pr.mergeStateStatus || "",
    head: String(pr.headRefOid || "").slice(0, 9),
    base: pr.baseRefName || "",
    reviews: latestByAuthor,
    checks: checks.summary,
    checksPass: checks.pass,
    checksPending: checks.pending,
    checksFail: checks.fail,
    ...(req.hasRequired
      ? {
          requiredChecksGreen: req.allGreen,
          requiredChecksFailed: req.anyFailed,
          requiredChecksSummary: req.summary,
        }
      : {}),
  };
}

export function detectEvents(prev, curr) {
  const events = new Set();

  if (!prev) {
    if (curr.state === "MERGED") events.add("merged");
    if (curr.state === "CLOSED") events.add("closed");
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

  if (prev.reviewDecision !== curr.reviewDecision || prev.reviews !== curr.reviews) {
    events.add("review_change");
    if (curr.reviewDecision === "APPROVED" && prev.reviewDecision !== "APPROVED") {
      events.add("approved");
    }
    if (curr.reviewDecision === "CHANGES_REQUESTED" && prev.reviewDecision !== "CHANGES_REQUESTED") {
      events.add("changes_requested");
    }
    const prevApprovedAuthors = new Set(
      (prev.reviews || "").split(",").filter((x) => x.endsWith(":APPROVED")),
    );
    for (const entry of (curr.reviews || "").split(",").filter((x) => x.endsWith(":APPROVED"))) {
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

  if (prev.mergeable !== curr.mergeable || prev.mergeStateStatus !== curr.mergeStateStatus) {
    events.add("mergeability_change");
    if (curr.mergeable === "CONFLICTING" && prev.mergeable !== "CONFLICTING") {
      events.add("conflict");
    }
  }

  if (prev.head !== curr.head || prev.base !== curr.base) {
    events.add("base_or_head_change");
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

function removeWatchesSafely(filePath, removeIds) {
  if (removeIds.size === 0 || !existsSync(filePath)) return;
  const current = readWatches(filePath);
  const kept = current.filter((w) => {
    if (!w || typeof w !== "object") return false;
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
  const { stdout } = await execFileAsync(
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
    { timeout: 25_000, maxBuffer: 4 * 1024 * 1024, signal },
  );
  return JSON.parse(stdout);
}

export async function run(ctx, deps = {}) {
  const fetchPr = deps.fetchPr || defaultFetchPr;
  const nowMs = typeof deps.nowMs === "number" ? deps.nowMs : Date.now();
  const watchesFile = join(ctx.bot.dir, "pr-watches.json");

  if (!existsSync(watchesFile)) return;

  let watches;
  try {
    watches = readWatches(watchesFile);
  } catch (err) {
    throw new Error(`Invalid JSON in ${watchesFile}: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (watches.length === 0) {
    if (ctx.state?.snapshots && Object.keys(ctx.state.snapshots).length > 0) {
      await ctx.saveState({ snapshots: {}, checkedAt: new Date(nowMs).toISOString() });
    }
    return;
  }

  const active = [];
  const expired = [];
  const idsToRemove = new Set();

  for (const w of watches) {
    if (!w || typeof w !== "object") continue;
    const target = parsePrTarget(w);
    const expMs = typeof w.expiresAt === "string" ? Date.parse(w.expiresAt) : Number.NaN;
    if (Number.isFinite(expMs) && expMs <= nowMs) {
      expired.push({ watch: w, target });
      idsToRemove.add(target.id);
    } else {
      active.push({ watch: w, target });
    }
  }

  const prevSnapshots =
    ctx.state && typeof ctx.state.snapshots === "object" && ctx.state.snapshots !== null
      ? ctx.state.snapshots
      : {};
  const nextSnapshots = {};
  const updates = [];

  for (const { watch, target } of active) {
    const pr = await fetchPr(target.repo, target.number, ctx.signal);
    const curr = buildSnapshot(pr, watch.requiredChecks);
    const prev = prevSnapshots[target.id] && typeof prevSnapshots[target.id] === "object"
      ? prevSnapshots[target.id]
      : null;

    const events = detectEvents(prev, curr);
    const autoUnsubEvents = Array.isArray(watch.autoUnsubscribeOn)
      ? watch.autoUnsubscribeOn
      : DEFAULT_AUTO_UNSUBSCRIBE_ON;
    const onFilter = Array.isArray(watch.on) && watch.on.length > 0 ? new Set(watch.on) : null;

    let shouldNotify = false;
    let matchedEvents = [];

    if (!prev) {
      // Cold start: wake immediately if already terminal (merged/closed), or if opted into emitIfAlreadyApproved.
      const coldTriggerEvents = events.filter(
        (e) =>
          e === "merged" ||
          e === "closed" ||
          (watch.emitIfAlreadyApproved === true && e === "approved"),
      );
      if (coldTriggerEvents.length > 0) {
        shouldNotify = true;
        matchedEvents = coldTriggerEvents;
      }
    } else if (events.length > 0) {
      matchedEvents = onFilter ? events.filter((e) => onFilter.has(e)) : events;
      // Always notify on terminal events even if omitted from `on`, when they cause auto-unsubscribe.
      const terminalAuto = events.filter((e) => autoUnsubEvents.includes(e));
      for (const e of terminalAuto) {
        if (!matchedEvents.includes(e)) matchedEvents.push(e);
      }
      shouldNotify = matchedEvents.length > 0;
    }

    const shouldAutoUnsub =
      autoUnsubEvents.some((e) => events.includes(e)) &&
      (prev !== null ||
        curr.state === "MERGED" ||
        curr.state === "CLOSED" ||
        (watch.emitIfAlreadyApproved === true && events.includes("approved")));

    if (shouldAutoUnsub) {
      idsToRemove.add(target.id);
    } else {
      nextSnapshots[target.id] = curr;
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
    checkedAt: new Date(nowMs).toISOString(),
  });

  const sections = [];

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
    ctx.emit(sections.join("\n\n=====\n\n"));
  }
}
