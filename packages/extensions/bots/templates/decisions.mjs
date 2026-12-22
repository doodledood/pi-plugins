// Authoritative, atomic CEO Decision Register for Pi bots.
// Single source of truth for open/pending/closed decisions and their pinned Slack threads:
//   - Specialists upsert unsolicited decisions (deduped by dedupeKey) as `pending_gate`.
//   - Chief of Staff vets, publishes a Decision Card with `🤖 [<ownerBot>]`, and calls `markSurfaced`
//     (attaching `slackThreadTs` + `slackLink`, setting status `open`).
//   - `slack-self-dm.mjs` merges `getOpenPinnedThreads()` so open Decision Card threads never expire
//     or get evicted and always route the owner's replies straight to `ownerBot`.
//   - Specialists close decisions once resolved (`closeDecision`), keeping `decisions.json` clean.
//
// CLI usage:
//   node _shared/decisions.mjs list [--limit 5] [--all] [--json]
//   node _shared/decisions.mjs pinned [--json]
//   node _shared/decisions.mjs upsert --owner <bot> --title <text> --dedupe-key <key> [--summary <text>] [--recommendation <text>] [--urgency p0|normal] [--status pending_gate|open] [--thread-ts <ts>] [--link <url>] [--id <id>]
//   node _shared/decisions.mjs surface --id <id-or-dedupeKey> --thread-ts <ts> [--link <url>]
//   node _shared/decisions.mjs close --id <id-or-dedupeKey-or-threadTs> [--resolution <text>] [--status closed|superseded]

import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
export const DEFAULT_BOTS_ROOT = join(DEFAULT_AGENT_DIR, "bots");
export const DECISIONS_SCHEMA_VERSION = 1;
export const VALID_URGENCIES = new Set(["p0", "normal"]);
export const VALID_STATUSES = new Set(["pending_gate", "open", "closed", "superseded"]);
const ACTIVE_STATUSES = new Set(["pending_gate", "open"]);
const CLOSED_STATUSES = new Set(["closed", "superseded"]);
const MAX_STORED_DECISIONS = 200;
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 2_000;

export function getDecisionsPath(botsRoot = DEFAULT_BOTS_ROOT) {
  return join(botsRoot, "_shared", "state", "decisions.json");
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

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(3).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

function withFileLock(lockPath, fn) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;
  const payload = JSON.stringify({ pid: process.pid, at: Date.now() });

  while (!acquired) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeFileSync(fd, payload, "utf8");
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const raw = JSON.parse(readFileSync(lockPath, "utf8"));
        const stale =
          !raw ||
          !isPidAlive(Number(raw.pid)) ||
          Date.now() - Number(raw.at || 0) > LOCK_STALE_MS;
        if (stale) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {}
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring decisions lock: ${lockPath}`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }

  try {
    return fn();
  } finally {
    try {
      const raw = JSON.parse(readFileSync(lockPath, "utf8"));
      if (raw?.pid === process.pid) unlinkSync(lockPath);
    } catch {}
  }
}

function sanitizeString(val, maxLen = 2000) {
  const s = typeof val === "string" ? val.trim() : "";
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function normalizeUrgency(raw, fallback = "normal") {
  const s = String(raw || "").trim().toLowerCase();
  if (VALID_URGENCIES.has(s)) return s;
  if (raw === undefined || raw === null || s === "") return fallback;
  throw new Error(`Invalid decision urgency "${raw}" (expected "p0" or "normal").`);
}

function normalizeStatus(raw, fallback = "pending_gate") {
  const s = String(raw || "").trim().toLowerCase();
  if (VALID_STATUSES.has(s)) return s;
  if (raw === undefined || raw === null || s === "") return fallback;
  throw new Error(`Invalid decision status "${raw}" (expected "pending_gate", "open", "closed", or "superseded").`);
}

function makeDecisionId(title, dedupeKey, nowMs) {
  const base = (dedupeKey || title || "decision")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "decision";
  const suffix = randomBytes(3).toString("hex");
  return `dec-${base}-${String(nowMs).slice(-4)}${suffix}`;
}

function normalizeStoredDecision(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const id = sanitizeString(raw.id, 120);
  const ownerBot = sanitizeString(raw.ownerBot, 80).toLowerCase();
  const title = sanitizeString(raw.title, 300);
  if (!id || !ownerBot || !title) return null;
  const urgency = VALID_URGENCIES.has(String(raw.urgency || "").toLowerCase())
    ? String(raw.urgency).toLowerCase()
    : "normal";
  const status = VALID_STATUSES.has(String(raw.status || "").toLowerCase())
    ? String(raw.status).toLowerCase()
    : "pending_gate";
  const slackThreadTs = sanitizeString(raw.slackThreadTs, 64);
  const createdAt = sanitizeString(raw.createdAt, 64);
  const updatedAt = sanitizeString(raw.updatedAt, 64);
  const surfacedAt = raw.surfacedAt
    ? sanitizeString(raw.surfacedAt, 64)
    : status === "open" && slackThreadTs
      ? updatedAt || createdAt || null
      : null;
  return {
    id,
    ownerBot,
    title,
    summary: sanitizeString(raw.summary, 2000),
    recommendation: sanitizeString(raw.recommendation, 1000),
    urgency,
    status,
    slackThreadTs,
    slackLink: sanitizeString(raw.slackLink, 500),
    dedupeKey: sanitizeString(raw.dedupeKey, 200),
    createdAt,
    updatedAt,
    surfacedAt,
    closedAt: raw.closedAt ? sanitizeString(raw.closedAt, 64) : null,
    resolution: sanitizeString(raw.resolution, 1000),
  };
}

function readStoreUnsafe(botsRoot) {
  const filePath = getDecisionsPath(botsRoot);
  if (!existsSync(filePath)) {
    return { schemaVersion: DECISIONS_SCHEMA_VERSION, decisions: [] };
  }
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { schemaVersion: DECISIONS_SCHEMA_VERSION, decisions: [] };
    }
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    const list = Array.isArray(parsed?.decisions) ? parsed.decisions : Array.isArray(parsed) ? parsed : [];
    const decisions = list.map(normalizeStoredDecision).filter(Boolean);
    return { schemaVersion: DECISIONS_SCHEMA_VERSION, decisions };
  } catch {
    return { schemaVersion: DECISIONS_SCHEMA_VERSION, decisions: [] };
  }
}

function pruneOverflowDecisions(decisions) {
  if (decisions.length <= MAX_STORED_DECISIONS) return decisions;
  const active = decisions.filter((d) => ACTIVE_STATUSES.has(d.status));
  const closed = decisions
    .filter((d) => !ACTIVE_STATUSES.has(d.status))
    .sort((a, b) => Date.parse(b.closedAt || b.updatedAt || 0) - Date.parse(a.closedAt || a.updatedAt || 0));
  const keepClosed = Math.max(0, MAX_STORED_DECISIONS - active.length);
  return [...active, ...closed.slice(0, keepClosed)];
}

function writeStoreUnsafe(botsRoot, decisions) {
  const filePath = getDecisionsPath(botsRoot);
  const pruned = pruneOverflowDecisions(decisions);
  writeJsonAtomic(filePath, {
    schemaVersion: DECISIONS_SCHEMA_VERSION,
    decisions: pruned,
  });
  return pruned;
}

export function loadDecisions(botsRoot = DEFAULT_BOTS_ROOT) {
  return readStoreUnsafe(botsRoot).decisions;
}

export function upsertDecision(botsRoot = DEFAULT_BOTS_ROOT, input = {}, nowMs = Date.now()) {
  if (!input || typeof input !== "object") {
    throw new Error("upsertDecision requires a decision input object.");
  }
  const ownerBot = sanitizeString(input.ownerBot, 80).toLowerCase();
  const title = sanitizeString(input.title, 300);
  if (!ownerBot) throw new Error("upsertDecision requires ownerBot.");
  if (!title) throw new Error("upsertDecision requires title.");

  const dedupeKey = sanitizeString(input.dedupeKey, 200);
  const explicitId = sanitizeString(input.id, 120);
  const urgency = normalizeUrgency(input.urgency, "normal");
  const slackThreadTs = sanitizeString(input.slackThreadTs, 64);
  const slackLink = sanitizeString(input.slackLink, 500);
  const summary = sanitizeString(input.summary, 2000);
  const recommendation = sanitizeString(input.recommendation, 1000);
  const defaultStatus = slackThreadTs ? "open" : "pending_gate";
  const requestedStatus = input.status !== undefined ? normalizeStatus(input.status, defaultStatus) : null;
  const nowIso = new Date(nowMs).toISOString();

  const lockPath = `${getDecisionsPath(botsRoot)}.lock`;
  return withFileLock(lockPath, () => {
    const store = readStoreUnsafe(botsRoot);
    const decisions = store.decisions;

    let existingIdx = -1;
    if (explicitId) {
      existingIdx = decisions.findIndex((d) => d.id === explicitId);
    }
    if (existingIdx < 0 && dedupeKey) {
      // Deduplicate against any active (pending_gate | open) decision sharing the same dedupeKey.
      existingIdx = decisions.findIndex((d) => d.dedupeKey === dedupeKey && ACTIVE_STATUSES.has(d.status));
    }

    if (existingIdx >= 0) {
      const prev = decisions[existingIdx];
      const nextThreadTs = slackThreadTs || prev.slackThreadTs;
      const nextLink = slackLink || prev.slackLink;
      const nextStatus =
        requestedStatus ||
        (prev.status === "pending_gate" && nextThreadTs ? "open" : prev.status);
      const isNowClosed = CLOSED_STATUSES.has(nextStatus);
      const surfacedAt =
        nextStatus === "open" && nextThreadTs
          ? prev.surfacedAt && prev.slackThreadTs === nextThreadTs
            ? prev.surfacedAt
            : nowIso
          : prev.surfacedAt || null;
      const updated = {
        ...prev,
        ownerBot,
        title,
        summary: summary || prev.summary,
        recommendation: recommendation || prev.recommendation,
        urgency: input.urgency !== undefined ? urgency : prev.urgency,
        status: nextStatus,
        slackThreadTs: nextThreadTs,
        slackLink: nextLink,
        dedupeKey: dedupeKey || prev.dedupeKey,
        updatedAt: nowIso,
        surfacedAt,
        closedAt: isNowClosed ? prev.closedAt || nowIso : null,
        resolution: input.resolution !== undefined ? sanitizeString(input.resolution, 1000) : prev.resolution,
      };
      decisions[existingIdx] = updated;
      writeStoreUnsafe(botsRoot, decisions);
      return { decision: updated, created: false };
    }

    const status = requestedStatus || defaultStatus;
    const isNowClosed = CLOSED_STATUSES.has(status);
    const created = {
      id: explicitId || makeDecisionId(title, dedupeKey, nowMs),
      ownerBot,
      title,
      summary,
      recommendation,
      urgency,
      status,
      slackThreadTs,
      slackLink,
      dedupeKey,
      createdAt: nowIso,
      updatedAt: nowIso,
      surfacedAt: status === "open" && slackThreadTs ? nowIso : null,
      closedAt: isNowClosed ? nowIso : null,
      resolution: sanitizeString(input.resolution, 1000),
    };
    decisions.push(created);
    writeStoreUnsafe(botsRoot, decisions);
    return { decision: created, created: true };
  });
}

function findDecisionIndex(decisions, key) {
  const needle = sanitizeString(key, 200);
  if (!needle) return -1;
  const byId = decisions.findIndex((d) => d.id === needle);
  if (byId >= 0) return byId;
  const byActiveDedupe = decisions.findIndex((d) => d.dedupeKey === needle && ACTIVE_STATUSES.has(d.status));
  if (byActiveDedupe >= 0) return byActiveDedupe;
  const byActiveThread = decisions.findIndex((d) => d.slackThreadTs === needle && ACTIVE_STATUSES.has(d.status));
  if (byActiveThread >= 0) return byActiveThread;
  const byAnyDedupe = decisions.findIndex((d) => d.dedupeKey === needle);
  if (byAnyDedupe >= 0) return byAnyDedupe;
  return decisions.findIndex((d) => d.slackThreadTs === needle);
}

export function markSurfaced(
  botsRoot = DEFAULT_BOTS_ROOT,
  idOrKey,
  { slackThreadTs = "", slackLink = "", nowMs = Date.now() } = {},
) {
  const threadTs = sanitizeString(slackThreadTs, 64);
  if (!threadTs) throw new Error("markSurfaced requires slackThreadTs.");
  const link = sanitizeString(slackLink, 500);
  const nowIso = new Date(nowMs).toISOString();

  const lockPath = `${getDecisionsPath(botsRoot)}.lock`;
  return withFileLock(lockPath, () => {
    const store = readStoreUnsafe(botsRoot);
    const idx = findDecisionIndex(store.decisions, idOrKey);
    if (idx < 0) throw new Error(`Decision not found: ${idOrKey}`);
    const prev = store.decisions[idx];
    const updated = {
      ...prev,
      status: "open",
      slackThreadTs: threadTs,
      slackLink: link || prev.slackLink,
      surfacedAt: nowIso,
      updatedAt: nowIso,
      closedAt: null,
    };
    store.decisions[idx] = updated;
    writeStoreUnsafe(botsRoot, store.decisions);
    return updated;
  });
}

export function closeDecision(
  botsRoot = DEFAULT_BOTS_ROOT,
  idOrKey,
  { status = "closed", resolution = "", nowMs = Date.now() } = {},
) {
  const targetStatus = normalizeStatus(status, "closed");
  if (!CLOSED_STATUSES.has(targetStatus)) {
    throw new Error(`closeDecision status must be "closed" or "superseded" (got "${status}").`);
  }
  const nowIso = new Date(nowMs).toISOString();
  const resText = sanitizeString(resolution, 1000);

  const lockPath = `${getDecisionsPath(botsRoot)}.lock`;
  return withFileLock(lockPath, () => {
    const store = readStoreUnsafe(botsRoot);
    const idx = findDecisionIndex(store.decisions, idOrKey);
    if (idx < 0) throw new Error(`Decision not found: ${idOrKey}`);
    const prev = store.decisions[idx];
    const updated = {
      ...prev,
      status: targetStatus,
      updatedAt: nowIso,
      closedAt: prev.closedAt || nowIso,
      resolution: resText || prev.resolution,
    };
    store.decisions[idx] = updated;
    writeStoreUnsafe(botsRoot, store.decisions);
    return updated;
  });
}

function compareDecisionsForRanking(a, b) {
  const urgA = a.urgency === "p0" ? 0 : 1;
  const urgB = b.urgency === "p0" ? 0 : 1;
  if (urgA !== urgB) return urgA - urgB;
  const statusA = a.status === "open" ? 0 : 1;
  const statusB = b.status === "open" ? 0 : 1;
  if (statusA !== statusB) return statusA - statusB;
  const tsA = Date.parse(a.createdAt || "") || 0;
  const tsB = Date.parse(b.createdAt || "") || 0;
  if (tsA !== tsB) return tsA - tsB;
  return a.id.localeCompare(b.id);
}

export function listOpenDecisions(
  botsRoot = DEFAULT_BOTS_ROOT,
  { limit = 5, includePendingGate = false } = {},
) {
  const all = loadDecisions(botsRoot);
  const open = all.filter((d) => d.status === "open").sort(compareDecisionsForRanking);
  const pendingGate = all.filter((d) => d.status === "pending_gate").sort(compareDecisionsForRanking);
  const items = includePendingGate ? [...open, ...pendingGate].sort(compareDecisionsForRanking) : open;
  const cap = Math.max(0, Math.floor(Number(limit) || 0));
  const top = cap > 0 ? items.slice(0, cap) : items.slice();
  return {
    items,
    top,
    overflowCount: Math.max(0, items.length - top.length),
    totalOpen: open.length,
    pendingGateCount: pendingGate.length,
    pendingGate,
  };
}

export function getOpenPinnedThreads(botsRoot = DEFAULT_BOTS_ROOT) {
  const all = loadDecisions(botsRoot);
  const seen = new Set();
  const pinned = [];
  for (const d of all.filter((x) => x.status === "open" && x.slackThreadTs).sort(compareDecisionsForRanking)) {
    if (seen.has(d.slackThreadTs)) continue;
    seen.add(d.slackThreadTs);
    pinned.push({
      threadTs: d.slackThreadTs,
      ownerBot: d.ownerBot,
      decisionId: d.id,
      urgency: d.urgency,
      title: d.title,
      slackLink: d.slackLink,
      surfacedAt: d.surfacedAt || d.updatedAt || d.createdAt || "",
    });
  }
  return pinned;
}

// ---------------------------------------------------------------------------
// Minimal CLI entrypoint for bots & scripts
// ---------------------------------------------------------------------------

function parseCliFlags(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

function runCli(argv) {
  const [cmd, ...rest] = argv;
  const { flags } = parseCliFlags(rest);
  const botsRoot = typeof flags["bots-root"] === "string" && flags["bots-root"].trim()
    ? resolve(flags["bots-root"].trim())
    : DEFAULT_BOTS_ROOT;

  if (cmd === "list") {
    const limit = flags.limit !== undefined ? Number(flags.limit) : 5;
    const includePendingGate = Boolean(flags["include-pending"] || flags.all);
    const res = listOpenDecisions(botsRoot, { limit, includePendingGate });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (res.items.length === 0) {
      console.log("No open decisions.");
      return;
    }
    for (const d of res.top) {
      const urg = d.urgency === "p0" ? "[P0] " : "";
      const st = d.status === "pending_gate" ? " (pending_gate)" : "";
      const link = d.slackLink ? ` — ${d.slackLink}` : "";
      console.log(`- ${urg}[${d.ownerBot}] ${d.title}${st} (${d.id})${link}`);
    }
    if (res.overflowCount > 0) {
      console.log(`+ ${res.overflowCount} more queued`);
    }
    return;
  }

  if (cmd === "pinned") {
    const pinned = getOpenPinnedThreads(botsRoot);
    console.log(JSON.stringify(pinned, null, 2));
    return;
  }

  if (cmd === "upsert") {
    const result = upsertDecision(botsRoot, {
      id: flags.id,
      ownerBot: flags.owner || flags["owner-bot"],
      title: flags.title,
      summary: flags.summary,
      recommendation: flags.recommendation,
      urgency: flags.urgency,
      status: flags.status,
      slackThreadTs: flags["thread-ts"] || flags.threadTs,
      slackLink: flags.link || flags["slack-link"],
      dedupeKey: flags["dedupe-key"] || flags.dedupeKey,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (cmd === "surface") {
    const key = flags.id || flags["dedupe-key"];
    const updated = markSurfaced(botsRoot, key, {
      slackThreadTs: flags["thread-ts"] || flags.threadTs,
      slackLink: flags.link || flags["slack-link"] || "",
    });
    console.log(JSON.stringify(updated, null, 2));
    return;
  }

  if (cmd === "close") {
    const key = flags.id || flags["dedupe-key"] || flags["thread-ts"];
    const updated = closeDecision(botsRoot, key, {
      status: flags.status || "closed",
      resolution: flags.resolution || "",
    });
    console.log(JSON.stringify(updated, null, 2));
    return;
  }

  console.error(
    "Usage: node _shared/decisions.mjs <list|pinned|upsert|surface|close> [--bots-root <dir>] ...",
  );
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2));
}
