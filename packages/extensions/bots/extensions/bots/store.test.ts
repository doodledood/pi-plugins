import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { BotLockManager } from "./locks.ts";
import { botIdFromSessionFile, BotStore, getSingleBotPaths, parseTrigger } from "./store.ts";
import { ValidationError } from "./types.ts";

function makeTempWorkspace(): { root: string; agentDir: string; projectDir: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-store-"));
  const agentDir = join(root, "agent");
  const projectDir = join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  return { root, agentDir, projectDir };
}

test("create, get, list, update, resolve, and delete enforce schemas and valid Pi v3 session.jsonl", () => {
  const { root, agentDir, projectDir } = makeTempWorkspace();
  try {
    const store = new BotStore(agentDir);
    const procStarts = new Map<number, string>([
      [5001, "Mon Jan 01 00:00:00 2026"],
      [5002, "Mon Jan 01 00:05:00 2026"],
    ]);
    const alive = (pid: number) => procStarts.has(pid);
    const startOf = (pid: number) => {
      const at = procStarts.get(pid);
      return at ? ({ kind: "started", at } as const) : ({ kind: "gone" } as const);
    };
    const locks = new BotLockManager({ pid: 5001, instanceId: "s1", alive, startOf });

    // Reject invalid/reserved ids and nonexistent cwd.
    assert.throws(() => store.createBot({ id: "_shared", name: "X", role: "R", cwd: projectDir }), ValidationError);
    assert.throws(() => store.createBot({ id: "../escape", name: "X", role: "R", cwd: projectDir }), ValidationError);
    assert.throws(() => store.createBot({ id: "Upper", name: "X", role: "R", cwd: projectDir }), ValidationError);
    assert.throws(() => store.createBot({ id: "ok", name: "X", role: "R", cwd: join(root, "missing") }), ValidationError);

    const created = store.createBot({
      id: "builder",
      name: "Builder Bot",
      role: "Spins up project bots",
      cwd: projectDir,
      model: "anthropic/claude-opus-5-5",
      thinking: "high",
    });

    assert.equal(created.schemaVersion, 1);
    assert.equal(created.inheritSharedRules, true);
    assert.equal(created.inheritSharedTriggers, true);
    assert.deepEqual(created.triggers, []);
    const bp = getSingleBotPaths(agentDir, "builder");
    assert.equal(existsSync(bp.config), true);
    assert.equal(existsSync(bp.instructions), true);
    assert.equal(existsSync(bp.memory), true);
    assert.equal(existsSync(bp.session), true);
    assert.equal(existsSync(store.paths().sharedRules), true);
    assert.equal(existsSync(store.paths().sharedInstructions), true);
    assert.equal(existsSync(store.paths().sharedMemory), true);

    // SessionManager.open accepts the initialized session.jsonl with exact cwd header.
    const sm = SessionManager.open(bp.session);
    assert.equal(sm.getCwd(), projectDir);

    // Duplicate create rejected.
    assert.throws(() => store.createBot({ id: "builder", name: "Dup", role: "R", cwd: projectDir }), ValidationError);

    // Update preserves untouched fields, clears model/thinking, and syncs session.jsonl header cwd!
    const newCwd = join(root, "project-moved");
    mkdirSync(newCwd, { recursive: true });
    const updated = store.updateBot("builder", { role: "Fleet architect", cwd: newCwd, model: null, thinking: null }, locks);
    assert.equal(updated.name, "Builder Bot");
    assert.equal(updated.role, "Fleet architect");
    assert.equal(updated.cwd, newCwd);
    assert.equal(updated.model, undefined);
    assert.equal(updated.thinking, undefined);
    assert.equal(SessionManager.open(bp.session).getCwd(), newCwd, "session.jsonl header cwd synced on updateBot");

    // Resolution: exact id, case-insensitive name, unique partial, ambiguous partial, and allowPartial:false.
    store.createBot({ id: "build-helper", name: "Build Helper", role: "Helps builds", cwd: projectDir });
    assert.equal(store.resolveBot("builder").kind, "exact");
    const byName = store.resolveBot("builder bot");
    assert.equal(byName.kind, "exact");
    if (byName.kind === "exact") assert.equal(byName.bot.id, "builder");
    const byPartial = store.resolveBot("helper");
    assert.equal(byPartial.kind, "exact");
    if (byPartial.kind === "exact") assert.equal(byPartial.bot.id, "build-helper");
    assert.equal(store.resolveBot("helper", { allowPartial: false }).kind, "none", "exact-only mode rejects substring matches");
    assert.equal(store.resolveBot("build").kind, "ambiguous");
    assert.equal(store.resolveBot("nonexistent").kind, "none");

    // Delete refuses when another live session holds lock.
    const otherLocks = new BotLockManager({ pid: 5002, instanceId: "s2", alive, startOf });
    assert.equal(otherLocks.acquire(bp.lock).ok, true);
    assert.throws(() => store.deleteBot("builder", locks), /PID 5002/);
    otherLocks.release(bp.lock);

    // Deferred self-delete tombstones immediately, blocks recreate while tombstoned, and removes on finalizeDeferredDelete.
    assert.equal(locks.acquire(bp.lock).ok, true);
    const selfDel = store.deleteBot("builder", locks, { currentBotId: "builder", deferSelfDelete: true });
    assert.deepEqual(selfDel, { deleted: false, deferred: true });
    assert.equal(store.getConfig("builder"), undefined, "tombstoned bot hidden from getConfig");
    assert.equal(store.listConfigs().some((b) => b.id === "builder"), false, "tombstoned bot hidden from listConfigs");
    assert.throws(() => store.createBot({ id: "builder", name: "Reborn", role: "R", cwd: projectDir }), ValidationError);
    // Repeat deleteBot on an already-tombstoned bot must stay deferred and never delete its live dir prematurely!
    const repeatSelfDel = store.deleteBot("builder", locks);
    assert.deepEqual(repeatSelfDel, { deleted: false, deferred: true });
    assert.equal(existsSync(bp.session), true, "repeat delete keeps session.jsonl intact until session_shutdown");
    store.finalizeDeferredDelete("builder", locks);
    assert.equal(existsSync(bp.dir), false, "directory removed on finalizeDeferredDelete");

    // Delete idle bot removes immediately.
    const delOther = store.deleteBot("build-helper", locks);
    assert.deepEqual(delOther, { deleted: true, deferred: false });
    assert.equal(existsSync(getSingleBotPaths(agentDir, "build-helper").dir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("botIdFromSessionFile matches symlinked agentDir/session paths and rejects worker/non-bot paths", () => {
  const { root, agentDir, projectDir } = makeTempWorkspace();
  try {
    const linkDir = join(root, "agent-symlink");
    symlinkSync(agentDir, linkDir);
    const store = new BotStore(agentDir);
    store.createBot({ id: "ops", name: "Ops", role: "Monitors alerts", cwd: projectDir });

    const viaLink = join(linkDir, "bots", "ops", "session.jsonl");
    assert.equal(botIdFromSessionFile(agentDir, viaLink), "ops");
    assert.equal(botIdFromSessionFile(linkDir, join(agentDir, "bots", "ops", "session.jsonl")), "ops");

    // Sidecar worker sessions and shared files must never match as top-level bots.
    assert.equal(botIdFromSessionFile(agentDir, join(agentDir, "bots", "ops", "session", "workers", "w1.jsonl")), undefined);
    assert.equal(botIdFromSessionFile(agentDir, join(agentDir, "bots", "_shared", "session.jsonl")), undefined);
    assert.equal(botIdFromSessionFile(agentDir, join(agentDir, "sessions", "regular.jsonl")), undefined);
    assert.equal(botIdFromSessionFile(agentDir, undefined), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("default _shared/rules.json starts permissive with allowSelfRuleEdit=false and rejects string 'false' booleans", () => {
  const { root, agentDir } = makeTempWorkspace();
  try {
    const store = new BotStore(agentDir);
    const rules = store.readSharedRules();
    assert.equal(rules.schemaVersion, 1);
    assert.equal(rules.defaultEffect, "allow");
    assert.equal(rules.allowSelfRuleEdit, false);
    assert.deepEqual(rules.rules, []);
    const onDisk = JSON.parse(readFileSync(store.paths().sharedRules, "utf8"));
    assert.equal(onDisk.defaultEffect, "allow");

    // Strict boolean validation: "false" string must throw instead of coercing to true!
    const badPath = store.paths().sharedRules;
    const raw = JSON.stringify({ schemaVersion: 1, defaultEffect: "allow", allowSelfRuleEdit: "false", rules: [] });
    writeFileSync(badPath, raw, "utf8");
    assert.throws(() => store.readSharedRules(), ValidationError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live-inherited _shared/triggers.json: read/write, empty triggers on createBot, bot-local overrides, inheritSharedTriggers=false, and invalid schema errors", () => {
  const { root, agentDir, projectDir } = makeTempWorkspace();
  try {
    const store = new BotStore(agentDir);
    const locks = new BotLockManager({ instanceId: "shared-trig-store" });
    assert.deepEqual(store.readSharedTriggers(), [], "missing _shared/triggers.json returns []");

    store.writeSharedTriggers([
      {
        id: "memory-prune",
        name: "Weekly memory prune",
        kind: "cron",
        cron: "0 18 * * 0",
        prompt: "Tidy MEMORY.md.",
        enabled: true,
      },
      {
        id: "pr-watch",
        kind: "interval",
        intervalMs: 180_000,
        prompt: "Check PRs.",
        enabled: true,
      },
    ]);

    // createBot creates triggers: [] (never copies shared triggers into bot.json).
    const ops = store.createBot({ id: "ops", name: "Ops", role: "Operations", cwd: projectDir });
    assert.equal(ops.inheritSharedTriggers, true);
    assert.deepEqual(ops.triggers, [], "createBot must not copy shared triggers into bot.json");

    // Effective triggers inherit both shared triggers live with source="shared".
    const eff1 = store.getEffectiveTriggers("ops");
    assert.deepEqual(
      eff1.map((e) => ({ id: e.trigger.id, source: e.source, overridesShared: e.overridesShared })),
      [
        { id: "memory-prune", source: "shared", overridesShared: false },
        { id: "pr-watch", source: "shared", overridesShared: false },
      ],
    );

    // Bot-local trigger with same id overrides shared trigger; bot-only trigger sits alongside.
    const cfg = store.requireConfig("ops");
    cfg.triggers.push(
      { id: "pr-watch", kind: "interval", intervalMs: 60_000, prompt: "Fast PR check.", enabled: true },
      { id: "daily-standup", kind: "cron", cron: "0 9 * * 1-5", prompt: "Standup.", enabled: true },
    );
    store.saveBotConfig(cfg);
    const eff2 = store.getEffectiveTriggers("ops");
    assert.deepEqual(
      eff2.map((e) => ({
        id: e.trigger.id,
        source: e.source,
        overridesShared: e.overridesShared,
        intervalMs: e.trigger.kind === "interval" ? e.trigger.intervalMs : undefined,
      })),
      [
        { id: "pr-watch", source: "bot", overridesShared: true, intervalMs: 60_000 },
        { id: "daily-standup", source: "bot", overridesShared: false, intervalMs: undefined },
        { id: "memory-prune", source: "shared", overridesShared: false, intervalMs: undefined },
      ],
    );

    // listSummaries reflects effective trigger count AND paused shared trigger count.
    store.writeTriggerState("ops", "memory-prune", {
      schemaVersion: 1,
      errorStreak: 5,
      pausedForErrors: true,
      backoffAttempt: 2,
      nextRetryAt: "2026-12-10T12:30:00.000Z",
      lastError: "script failed",
      history: [],
    });
    const persistedBackoff = store.readTriggerState("ops", "memory-prune");
    assert.equal(persistedBackoff.backoffAttempt, 2);
    assert.equal(persistedBackoff.nextRetryAt, "2026-12-10T12:30:00.000Z");
    const summary = store.listSummaries(locks).find((s) => s.config.id === "ops")!;
    assert.equal(summary.effectiveTriggerCount, 3);
    assert.equal(summary.pausedTriggerCount, 1);

    // resetTriggerErrorState clears errorStreak, pausedForErrors, lastError, backoffAttempt, and nextRetryAt together.
    store.resetTriggerErrorState("ops", "memory-prune");
    const resetBackoff = store.readTriggerState("ops", "memory-prune");
    assert.equal(resetBackoff.errorStreak, 0);
    assert.equal(resetBackoff.pausedForErrors, false);
    assert.equal(resetBackoff.lastError, undefined);
    assert.equal(resetBackoff.backoffAttempt, undefined);
    assert.equal(resetBackoff.nextRetryAt, undefined);

    // Storage boundary normalization: partial legacy state with pausedForErrors+nextRetryAt normalizes backoffAttempt=1;
    // orphan backoffAttempt/nextRetryAt with pausedForErrors=false are stripped cleanly.
    const statePath = store.triggerStatePath("ops", "memory-prune");
    writeFileSync(
      statePath,
      JSON.stringify({ schemaVersion: 1, errorStreak: 5, pausedForErrors: true, nextRetryAt: "2026-12-10T12:45:00.000Z", history: [] }),
      "utf8",
    );
    const normalizedPaused = store.readTriggerState("ops", "memory-prune");
    assert.equal(normalizedPaused.backoffAttempt, 1, "missing backoffAttempt paired with valid nextRetryAt normalizes to 1");
    assert.equal(normalizedPaused.nextRetryAt, "2026-12-10T12:45:00.000Z");

    writeFileSync(
      statePath,
      JSON.stringify({ schemaVersion: 1, errorStreak: 0, pausedForErrors: false, backoffAttempt: 2, nextRetryAt: "2026-12-10T12:45:00.000Z", history: [] }),
      "utf8",
    );
    const normalizedHealthy = store.readTriggerState("ops", "memory-prune");
    assert.equal(normalizedHealthy.backoffAttempt, undefined, "orphan backoffAttempt dropped when pausedForErrors=false");
    assert.equal(normalizedHealthy.nextRetryAt, undefined, "orphan nextRetryAt dropped when pausedForErrors=false");

    // Disabling inheritSharedTriggers detaches from _shared/triggers.json cleanly.
    store.updateBot("ops", { inheritSharedTriggers: false });
    const effDetached = store.getEffectiveTriggers("ops");
    assert.deepEqual(
      effDetached.map((e) => ({ id: e.trigger.id, source: e.source, overridesShared: e.overridesShared })),
      [
        { id: "pr-watch", source: "bot", overridesShared: false },
        { id: "daily-standup", source: "bot", overridesShared: false },
      ],
    );

    // Legacy bot.json omitting inheritSharedTriggers parses as inheritSharedTriggers: true.
    const legacyBot = store.createBot({ id: "legacy-cfg", name: "Legacy Config", role: "Test", cwd: projectDir });
    const legacyPath = getSingleBotPaths(agentDir, legacyBot.id).config;
    const rawLegacy = JSON.parse(readFileSync(legacyPath, "utf8")) as Record<string, unknown>;
    delete rawLegacy.inheritSharedTriggers;
    writeFileSync(legacyPath, JSON.stringify(rawLegacy), "utf8");
    assert.equal(store.requireConfig("legacy-cfg").inheritSharedTriggers, true);
    assert.equal(store.getEffectiveTriggers("legacy-cfg").length, 2);

    // Invalid _shared/triggers.json fails loud on read/getEffectiveTriggers (but detached bots stay unaffected).
    writeFileSync(store.paths().sharedTriggers, JSON.stringify([{ id: "bad", kind: "cron" }]), "utf8");
    assert.throws(() => store.readSharedTriggers(), ValidationError);
    assert.throws(() => store.getEffectiveTriggers("legacy-cfg"), ValidationError);
    assert.equal(store.getEffectiveTriggers("ops").length, 2, "detached bot unaffected by malformed shared triggers");
    // Duplicate ids in writeSharedTriggers rejected cleanly.
    assert.throws(
      () =>
        store.writeSharedTriggers([
          { id: "dup", kind: "interval", intervalMs: 1_000, prompt: "A", enabled: true },
          { id: "dup", kind: "interval", intervalMs: 2_000, prompt: "B", enabled: true },
        ]),
      ValidationError,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unique bot identity: createBot and updateBot enforce case-insensitive uniqueness across all ids and names while allowing self-rename case changes", () => {
  const { root, agentDir, projectDir } = makeTempWorkspace();
  try {
    const store = new BotStore(agentDir);

    // Creating a bot whose own name matches its own id (case-insensitively) must succeed.
    const searchBot = store.createBot({ id: "search-api", name: "search-api", role: "Search domain", cwd: projectDir });
    const opsBot = store.createBot({ id: "ops", name: "Operations", role: "Infra ops", cwd: projectDir });
    assert.equal(searchBot.name, "search-api");
    assert.equal(opsBot.name, "Operations");

    // 1. Create collision: duplicate name (case-insensitive + trimmed) rejected with conflicting bot named, and no partial dir created.
    assert.throws(
      () => store.createBot({ id: "ops-two", name: "  operations  ", role: "Dup", cwd: projectDir }),
      (err) => err instanceof ValidationError && /Operations.*\(ops\)/.test(err.message),
    );
    assert.equal(existsSync(getSingleBotPaths(agentDir, "ops-two").dir), false, "failed create leaves no partial dir");

    // 2. Create id-vs-name cross-collision: new bot's id matches existing bot's name (case-insensitively).
    assert.throws(
      () => store.createBot({ id: "operations", name: "Ops Helper", role: "Cross", cwd: projectDir }),
      (err) => err instanceof ValidationError && /Operations.*\(ops\)/.test(err.message),
    );
    assert.equal(existsSync(getSingleBotPaths(agentDir, "operations").dir), false);

    // 3. Create name-vs-id cross-collision: new bot's name matches existing bot's id (case-insensitively).
    assert.throws(
      () => store.createBot({ id: "ops-helper", name: "OPS", role: "Cross", cwd: projectDir }),
      (err) => err instanceof ValidationError && /ops.*Operations/.test(err.message),
    );
    assert.equal(existsSync(getSingleBotPaths(agentDir, "ops-helper").dir), false);

    // 4. Self-rename case change on the SAME bot ("search-api" -> "Search-API" -> "SEARCH-API") MUST succeed!
    const renamed1 = store.updateBot("search-api", { name: "Search-API" });
    assert.equal(renamed1.name, "Search-API");
    const renamed2 = store.updateBot("search-api", { name: "SEARCH-API" });
    assert.equal(renamed2.name, "SEARCH-API");
    // Unchanged name update (updating only role) also succeeds cleanly.
    const roleUpdated = store.updateBot("search-api", { role: "Search API owner" });
    assert.equal(roleUpdated.role, "Search API owner");

    // 5. Rename collision: renaming search-api to another bot's name ("OPERATIONS") or another bot's id ("Ops") rejected, leaving disk untouched!
    assert.throws(
      () => store.updateBot("search-api", { name: "OPERATIONS" }),
      (err) => err instanceof ValidationError && /Operations.*\(ops\)/.test(err.message),
    );
    assert.throws(
      () => store.updateBot("search-api", { name: "  Ops " }),
      (err) => err instanceof ValidationError && /ops.*Operations/.test(err.message),
    );
    assert.equal(store.requireConfig("search-api").name, "SEARCH-API", "rejected rename must leave bot.json unchanged");

    // 6. Case-insensitive exact id resolution works unambiguously.
    const resolved = store.resolveBot("SEARCH-API", { allowPartial: false });
    assert.equal(resolved.kind, "exact");
    if (resolved.kind === "exact") assert.equal(resolved.bot.id, "search-api");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("shared roster and shared-triggers mutation locks serialize concurrent writers and release cleanly on error", () => {
  const { root, agentDir, projectDir } = makeTempWorkspace();
  try {
    const alivePids = new Map<number, string>([
      [6001, "Mon Jan 01 00:00:00 2026"],
      [6002, "Mon Jan 01 00:01:00 2026"],
    ]);
    const alive = (pid: number) => alivePids.has(pid);
    const startOf = (pid: number) => {
      const at = alivePids.get(pid);
      return at ? ({ kind: "started", at } as const) : ({ kind: "gone" } as const);
    };

    const storeA = new BotStore(agentDir, Date.now, undefined, {
      lockDeps: { pid: 6001, instanceId: "writer-a", alive, startOf },
      mutationLockTimeoutMs: 60,
    });
    const otherLocks = new BotLockManager({ pid: 6002, instanceId: "writer-b", alive, startOf });

    // 1. Holding .roster.lock blocks concurrent createBot and updateBot until released.
    const rosterLockPath = join(storeA.paths().sharedStateDir, ".roster.lock");
    assert.equal(otherLocks.acquire(rosterLockPath).ok, true);
    assert.throws(
      () => storeA.createBot({ id: "ops", name: "Ops", role: "R", cwd: projectDir }),
      /Timed out waiting for shared roster lock.*PID 6002/,
    );
    otherLocks.release(rosterLockPath);
    const ops = storeA.createBot({ id: "ops", name: "Ops", role: "R", cwd: projectDir });
    assert.equal(ops.id, "ops");
    assert.equal(existsSync(rosterLockPath), false, "roster lock released cleanly after createBot");

    // Lock also released cleanly when createBot throws ValidationError!
    assert.throws(() => storeA.createBot({ id: "ops-dup", name: "OPS", role: "R", cwd: projectDir }), ValidationError);
    assert.equal(existsSync(rosterLockPath), false, "roster lock released cleanly on ValidationError");

    // 1b. Holding .roster.lock ALSO blocks saveBotConfig and mutateBotConfig (no unlocked race against updateBot).
    assert.equal(otherLocks.acquire(rosterLockPath).ok, true);
    const opsCfg = storeA.requireConfig("ops");
    assert.throws(
      () => storeA.saveBotConfig(opsCfg),
      /Timed out waiting for shared roster lock.*PID 6002/,
    );
    assert.throws(
      () => storeA.mutateBotConfig("ops", (c) => ({ config: c, result: undefined })),
      /Timed out waiting for shared roster lock.*PID 6002/,
    );
    otherLocks.release(rosterLockPath);
    storeA.mutateBotConfig("ops", (c) => {
      c.triggers.push({ id: "t-local", kind: "interval", intervalMs: 5_000, prompt: "ping", enabled: true });
      return { config: c, result: undefined };
    });
    assert.equal(storeA.requireConfig("ops").triggers.length, 1);
    assert.equal(existsSync(rosterLockPath), false, "roster lock released cleanly after mutateBotConfig");

    // 2. Holding .shared-triggers.lock blocks concurrent mutateSharedTriggers until released.
    const trigLockPath = join(storeA.paths().sharedStateDir, ".shared-triggers.lock");
    assert.equal(otherLocks.acquire(trigLockPath).ok, true);
    assert.throws(
      () =>
        storeA.mutateSharedTriggers((cur) => ({
          triggers: [...cur, { id: "t1", kind: "interval", intervalMs: 1_000, prompt: "hi", enabled: true }],
          result: undefined,
        })),
      /Timed out waiting for shared shared-triggers lock.*PID 6002/,
    );
    otherLocks.release(trigLockPath);
    storeA.mutateSharedTriggers((cur) => ({
      triggers: [...cur, { id: "t1", kind: "interval", intervalMs: 1_000, prompt: "hi", enabled: true }],
      result: undefined,
    }));
    assert.equal(storeA.readSharedTriggers().length, 1);
    assert.equal(existsSync(trigLockPath), false, "shared-triggers lock released cleanly after mutation");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseTrigger validates optional single-line usage, collapses whitespace/newlines, clears empty usage, and rejects non-strings", () => {
  const withUsage = parseTrigger({
    id: "pr-watch",
    name: "PR watcher",
    kind: "script",
    intervalMs: 60_000,
    scriptPath: "pr-watch.mjs",
    enabled: true,
    usage: "  Add { url } entries\n\tto  <bot>/pr-watches.json \x1b[31mfast\x1b[0m  ",
  });
  assert.equal(withUsage.usage, "Add { url } entries to <bot>/pr-watches.json fast");

  const cleared = parseTrigger({
    id: "pr-watch",
    kind: "interval",
    intervalMs: 60_000,
    prompt: "check",
    usage: "   \n\t  ",
  });
  assert.equal("usage" in cleared, false, "blank usage must be omitted from parsed trigger");

  const omitted = parseTrigger({
    id: "no-usage",
    kind: "interval",
    intervalMs: 60_000,
    prompt: "check",
  });
  assert.equal("usage" in omitted, false);

  for (const bad of [123, true, null, ["x"], { a: 1 }]) {
    assert.throws(
      () =>
        parseTrigger({
          id: "bad-usage",
          kind: "interval",
          intervalMs: 60_000,
          prompt: "check",
          usage: bad,
        }),
      ValidationError,
      `non-string usage (${JSON.stringify(bad)}) must throw ValidationError`,
    );
  }
});
