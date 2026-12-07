import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { BotLockManager } from "./locks.ts";
import { botIdFromSessionFile, BotStore, getSingleBotPaths } from "./store.ts";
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

test("optional _shared/default-triggers.json auto-seeds new bots and fails loud without partial dirs on invalid schema", () => {
  const { root, agentDir, projectDir } = makeTempWorkspace();
  try {
    const store = new BotStore(agentDir);
    store.ensureShared();
    writeFileSync(
      store.paths().sharedDefaultTriggers,
      JSON.stringify([
        {
          id: "memory-prune",
          name: "Weekly memory prune",
          kind: "cron",
          cron: "0 18 * * 0",
          prompt: "Tidy MEMORY.md.",
          enabled: true,
        },
      ]),
      "utf8",
    );

    const created = store.createBot({ id: "ops", name: "Ops", role: "Operations", cwd: projectDir });
    assert.equal(created.triggers.length, 1);
    assert.equal(created.triggers[0]?.id, "memory-prune");
    assert.equal(created.triggers[0]?.kind, "cron");

    // Invalid default-triggers.json fails loud and leaves no partial bot folder behind.
    writeFileSync(store.paths().sharedDefaultTriggers, JSON.stringify([{ id: "bad", kind: "cron" }]), "utf8");
    assert.throws(
      () => store.createBot({ id: "broken-seed", name: "Broken", role: "Test", cwd: projectDir }),
      ValidationError,
    );
    assert.equal(existsSync(getSingleBotPaths(agentDir, "broken-seed").dir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
