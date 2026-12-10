#!/usr/bin/env node
// Read-only 1-command fleet watch-health summary across all Pi bots.
// Auto-discovers per-bot `<kind>-watches.json` files (plus matching `state/trigger-<kind>-watch.json`
// state), shared `_shared/state/*-state.json` trigger states, and any paused/erroring triggers.
//
// Usage:
//   node ~/.pi/agent/bots/_shared/watch-health.mjs [--json] [--bots-root <dir>]

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const DEFAULT_BOTS_ROOT = join(DEFAULT_AGENT_DIR, "bots");
const WATCH_FILE_RE = /^([a-z0-9][a-z0-9_-]*)-watches\.json$/i;
const TRIGGER_WATCH_ID_RE = /^([a-z0-9][a-z0-9_-]*)-watch$/i;
const TRIGGER_STATE_FILE_RE = /^trigger-(.+)\.json$/i;
const SHARED_STATE_FILE_RE = /^([a-z0-9][a-z0-9_-]*)-state\.json$/i;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readJsonStatus(filePath) {
  if (!existsSync(filePath)) return { exists: false, invalidJson: false, data: null };
  try {
    return { exists: true, invalidJson: false, data: JSON.parse(readFileSync(filePath, "utf8")) };
  } catch {
    return { exists: true, invalidJson: true, data: null };
  }
}

function isDir(dirPath) {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function fmtAge(ts, nowMs = Date.now()) {
  if (ts === null || ts === undefined || ts === "") return "never";
  let ms;
  if (typeof ts === "number") {
    ms = ts > 0 && ts < 1e11 ? ts * 1000 : ts;
  } else {
    ms = Date.parse(String(ts));
  }
  if (!Number.isFinite(ms)) return String(ts);
  const mins = Math.max(0, Math.floor((nowMs - ms) / 60_000));
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h ${mins % 60}m ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function summarizeTrigger(stateStatus) {
  const state = isPlainObject(stateStatus?.data) ? stateStatus.data : {};
  const errorStreak = Number(state.errorStreak || 0);
  return {
    checkedAt: state.lastRunAt || state.scriptState?.checkedAt || state.checkedAt || null,
    errorStreak: Number.isFinite(errorStreak) && errorStreak > 0 ? errorStreak : 0,
    paused: Boolean(state.pausedForErrors),
    triggerInvalidJson: Boolean(stateStatus?.invalidJson),
  };
}

function extractWatchItemId(item) {
  if (!isPlainObject(item)) return String(item ?? "unnamed");
  if (item.id) return String(item.id);
  if (item.url) return String(item.url);
  if (item.link) return String(item.link);
  if (item.repo && item.number !== undefined) return `${item.repo}#${item.number}`;
  if (item.channel_id) return item.thread_ts ? `${item.channel_id}:${item.thread_ts}` : String(item.channel_id);
  if (item.name) return String(item.name);
  if (item.title) return String(item.title);
  if (item.target) return String(item.target);
  if (item.workflow) return String(item.workflow);
  if (item.feature) return String(item.feature);
  if (item.repository) return String(item.repository);
  return "unnamed";
}

function summarizeSharedTracked(data) {
  if (isPlainObject(data.botParticipatedThreads)) {
    const botParticipatedThreads = Object.keys(data.botParticipatedThreads).length;
    const details = { botParticipatedThreads };
    if (isPlainObject(data.trackedThreads)) details.trackedThreads = Object.keys(data.trackedThreads).length;
    if (isPlainObject(data.pendingBursts)) details.pendingBursts = Object.keys(data.pendingBursts).length;
    return { trackedCount: botParticipatedThreads, trackedLabel: "tracked bot threads", details };
  }
  if (isPlainObject(data.activeThreads)) {
    const activeThreads = Object.keys(data.activeThreads).length;
    return { trackedCount: activeThreads, trackedLabel: "active threads", details: { activeThreads } };
  }
  for (const key of ["states", "sessions", "watches", "items", "entries"]) {
    const val = data[key];
    if (Array.isArray(val)) return { trackedCount: val.length, trackedLabel: "tracked items", details: { [key]: val.length } };
    if (isPlainObject(val)) {
      const count = Object.keys(val).length;
      return { trackedCount: count, trackedLabel: "tracked items", details: { [key]: count } };
    }
  }
  return { trackedCount: 0, trackedLabel: "tracked items", details: {} };
}

function discoverSharedStates(botsRoot) {
  const shared = {};
  const sharedStateDir = join(botsRoot, "_shared", "state");
  if (!isDir(sharedStateDir)) return shared;

  for (const entry of readdirSync(sharedStateDir).sort()) {
    const match = SHARED_STATE_FILE_RE.exec(entry);
    if (!match) continue;
    const id = match[1];
    const stateStatus = readJsonStatus(join(sharedStateDir, entry));
    const leaseStatus = readJsonStatus(join(sharedStateDir, `lease-${id}.meta.json`));
    const lease = isPlainObject(leaseStatus.data) ? leaseStatus.data : {};
    const leaseCheckedAt = lease.lastCompletedAt || lease.lastStartedAt || null;
    const leaseCheckedBy = lease.holderBotId || null;

    if (stateStatus.invalidJson || !isPlainObject(stateStatus.data)) {
      shared[id] = {
        id,
        checkedAt: leaseCheckedAt,
        checkedBy: leaseCheckedBy,
        errors: 0,
        trackedCount: 0,
        trackedLabel: "tracked items",
        details: {},
        invalidJson: true,
      };
      continue;
    }

    const data = stateStatus.data;
    const rawErrors = data.cliFailures ?? data.errorCount ?? data.errors ?? 0;
    const errors = Number.isFinite(Number(rawErrors)) && Number(rawErrors) > 0 ? Number(rawErrors) : 0;
    const tracked = summarizeSharedTracked(data);
    shared[id] = {
      id,
      checkedAt: data.lastPollAtMs || data.lastPollAt || data.checkedAt || leaseCheckedAt || null,
      checkedBy: data.lastPollByBot || data.checkedBy || leaseCheckedBy || null,
      errors,
      ...tracked,
      invalidJson: false,
    };
  }
  return shared;
}

export function collectWatchHealth(botsRoot = DEFAULT_BOTS_ROOT, nowMs = Date.now()) {
  const shared = discoverSharedStates(botsRoot);
  const sharedIds = new Set(Object.keys(shared));
  const fleetLeaseTriggerIds = new Set();

  const botEntries = [];
  const watchKindsSet = new Set();

  // Inspect `_shared/triggers.json` first so fleetLease pollers are distinguished from per-bot watchers.
  const sharedTriggersStatus = readJsonStatus(join(botsRoot, "_shared", "triggers.json"));
  if (Array.isArray(sharedTriggersStatus.data)) {
    for (const trigger of sharedTriggersStatus.data) {
      if (!isPlainObject(trigger) || typeof trigger.id !== "string") continue;
      if (trigger.fleetLease) {
        fleetLeaseTriggerIds.add(trigger.id);
        continue;
      }
      const tm = TRIGGER_WATCH_ID_RE.exec(trigger.id);
      if (!tm) continue;
      const kind = tm[1];
      if (!sharedIds.has(trigger.id) && !sharedIds.has(kind)) {
        watchKindsSet.add(kind);
      }
    }
  }

  if (isDir(botsRoot)) {
    for (const entry of readdirSync(botsRoot).sort()) {
      if (entry.startsWith("_") || entry.startsWith(".")) continue;
      const dir = join(botsRoot, entry);
      const botJsonPath = join(dir, "bot.json");
      if (!isDir(dir) || !existsSync(botJsonPath)) continue;
      const botMeta = readJsonStatus(botJsonPath).data;
      botEntries.push({ id: entry, dir, botMeta });

      if (Array.isArray(botMeta?.triggers)) {
        for (const trigger of botMeta.triggers) {
          if (isPlainObject(trigger) && trigger.fleetLease && typeof trigger.id === "string") {
            fleetLeaseTriggerIds.add(trigger.id);
          }
        }
      }
    }

    for (const { dir, botMeta } of botEntries) {
      if (Array.isArray(botMeta?.triggers)) {
        for (const trigger of botMeta.triggers) {
          if (!isPlainObject(trigger) || trigger.fleetLease || typeof trigger.id !== "string") continue;
          const tm = TRIGGER_WATCH_ID_RE.exec(trigger.id);
          if (tm && !sharedIds.has(trigger.id) && !sharedIds.has(tm[1])) {
            watchKindsSet.add(tm[1]);
          }
        }
      }

      for (const file of readdirSync(dir)) {
        const wm = WATCH_FILE_RE.exec(file);
        if (wm) watchKindsSet.add(wm[1]);
      }

      const stateDir = join(dir, "state");
      if (isDir(stateDir)) {
        for (const file of readdirSync(stateDir)) {
          const sm = TRIGGER_STATE_FILE_RE.exec(file);
          if (!sm) continue;
          const triggerId = sm[1];
          if (fleetLeaseTriggerIds.has(triggerId) || sharedIds.has(triggerId)) continue;
          const tm = TRIGGER_WATCH_ID_RE.exec(triggerId);
          if (tm && !sharedIds.has(tm[1])) {
            watchKindsSet.add(tm[1]);
          }
        }
      }
    }
  }

  const watchKinds = [...watchKindsSet].sort();
  const watchTriggerIds = new Set(watchKinds.map((kind) => `${kind}-watch`));

  const bots = botEntries.map(({ id, dir }) => {
    const watches = {};
    for (const kind of watchKinds) {
      const watchStatus = readJsonStatus(join(dir, `${kind}-watches.json`));
      const trigStatus = readJsonStatus(join(dir, "state", `trigger-${kind}-watch.json`));
      const trig = summarizeTrigger(trigStatus);
      const badWatchJson = watchStatus.exists && (watchStatus.invalidJson || !Array.isArray(watchStatus.data));
      const items = !badWatchJson && Array.isArray(watchStatus.data) ? watchStatus.data : [];
      watches[kind] = {
        count: items.length,
        ids: items.map(extractWatchItemId),
        invalidJson: badWatchJson,
        ...trig,
      };
    }

    const unhealthyTriggers = [];
    const stateDir = join(dir, "state");
    if (isDir(stateDir)) {
      for (const file of readdirSync(stateDir).sort()) {
        const tm = TRIGGER_STATE_FILE_RE.exec(file);
        if (!tm) continue;
        const triggerId = tm[1];
        if (watchTriggerIds.has(triggerId)) continue;
        const trigStatus = readJsonStatus(join(stateDir, file));
        const trig = summarizeTrigger(trigStatus);
        if (trig.paused || trig.errorStreak > 0 || trig.triggerInvalidJson) {
          unhealthyTriggers.push({ id: triggerId, ...trig });
        }
      }
    }

    return { id, watches, unhealthyTriggers };
  });

  return {
    now: new Date(nowMs).toISOString(),
    botsRoot,
    watchKinds,
    bots,
    shared,
  };
}

function fmtBucket(label, bucket, nowMs) {
  const errTags = [];
  if (bucket.paused) errTags.push("PAUSED!");
  else if (bucket.errorStreak > 0) errTags.push(`err=${bucket.errorStreak}`);
  if (bucket.triggerInvalidJson) errTags.push("STATE_INVALID_JSON");
  const errSuffix = errTags.length ? ` ${errTags.join(" ")}` : "";

  if (bucket.invalidJson) {
    return `${label}=INVALID_JSON (${fmtAge(bucket.checkedAt, nowMs)}${errSuffix})`;
  }
  if (bucket.count === 0) return `${label}=0${errSuffix}`;
  return `${label}=${bucket.count} [${bucket.ids.join(", ")}] (${fmtAge(bucket.checkedAt, nowMs)}${errSuffix})`;
}

export function formatWatchHealth(health, nowMs = Date.parse(health?.now || "") || Date.now()) {
  const lines = ["Fleet Watch Health:"];
  const sharedKeys = Object.keys(health.shared || {}).sort();
  for (const key of sharedKeys) {
    const s = health.shared[key];
    if (s.invalidJson) {
      lines.push(`  shared  ${s.id}: INVALID_JSON`);
      continue;
    }
    const errPart = s.errors > 0 ? `, errors=${s.errors}` : "";
    lines.push(
      `  shared  ${s.id}: ${s.trackedCount} ${s.trackedLabel}, last ${fmtAge(s.checkedAt, nowMs)} (by ${s.checkedBy || "-"}${errPart})`,
    );
  }

  const bots = Array.isArray(health.bots) ? health.bots : [];
  if (bots.length === 0) {
    lines.push("  (no bots found)");
    return lines.join("\n");
  }

  const kinds = Array.isArray(health.watchKinds) ? health.watchKinds : [];
  const padWidth = Math.max(16, ...bots.map((b) => b.id.length + 2));
  for (const b of bots) {
    if (kinds.length === 0) {
      lines.push(`  ${b.id.padEnd(padWidth)}(no watch files)`);
      continue;
    }
    const buckets = kinds.map((kind) => fmtBucket(kind, b.watches[kind], nowMs));
    lines.push(`  ${b.id.padEnd(padWidth)}${buckets.join(" | ")}`);
  }

  for (const b of bots) {
    if (!Array.isArray(b.unhealthyTriggers) || b.unhealthyTriggers.length === 0) continue;
    const parts = b.unhealthyTriggers.map((t) => {
      if (t.triggerInvalidJson) return `${t.id} STATE_INVALID_JSON`;
      if (t.paused) return `${t.id} PAUSED! (err=${t.errorStreak})`;
      return `${t.id} err=${t.errorStreak}`;
    });
    lines.push(`  alerts  ${b.id}: ${parts.join(", ")}`);
  }

  return lines.join("\n");
}

export function parseCliArgs(argv) {
  const opts = { json: false, help: false, botsRoot: DEFAULT_BOTS_ROOT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--bots-root") {
      const next = argv[++i];
      if (!next || next.startsWith("-")) throw new Error("Missing value for --bots-root.");
      opts.botsRoot = next;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    if (cli.help) {
      console.log("Usage: node watch-health.mjs [--json] [--bots-root <dir>]");
      process.exit(0);
    }
    const health = collectWatchHealth(cli.botsRoot);
    console.log(cli.json ? JSON.stringify(health, null, 2) : formatWatchHealth(health));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
