import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildBotPromptSnapshot } from "./prompt.ts";
import { BotStore } from "./store.ts";

test("prompt snapshot includes base guidance, editable _shared/INSTRUCTIONS.md, durable fleet roster, and zero volatile status", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-prompt-"));
  try {
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const store = new BotStore(agentDir);

    const alpha = store.createBot({
      id: "alpha",
      name: "Alpha",
      role: "Project lead",
      cwd,
      instructions: "Lead feature X.",
      memory: "Prefers short updates.",
    });
    store.createBot({ id: "beta", name: "Beta", role: "QA specialist", cwd });

    const snap1 = buildBotPromptSnapshot(store, alpha);
    const snap2 = buildBotPromptSnapshot(store, alpha);
    assert.equal(snap1.sectionText, snap2.sectionText, "consecutive builds are byte-identical (cache-safe)");

    assert.match(snap1.sectionText, /Alpha/);
    assert.match(snap1.sectionText, /`alpha`/);
    assert.match(snap1.sectionText, /`beta` \(Beta\): QA specialist/);
    assert.match(snap1.sectionText, /\/figure-out/);
    assert.match(snap1.sectionText, /\/auto/);
    assert.match(snap1.sectionText, /default, not an exclusive rule/i);
    assert.match(snap1.sectionText, /Lead feature X\./);
    assert.match(snap1.sectionText, /Prefers short updates\./);
    assert.match(snap1.sectionText, /<shared_instructions>/);
    assert.match(snap1.sectionText, /<bot_instructions>/);
    assert.match(snap1.sectionText, /<bot_memory>/);
    assert.match(snap1.sectionText, /edited freely by the owner or authorized bots/);
    assert.match(snap1.sectionText, /bot_session stop/i);
    assert.match(snap1.sectionText, /Owner-directed launches — launch first, don't pre-investigate/i);
    assert.match(snap1.sectionText, /complementary bionic extension of the owner, not a mirror/i);
    assert.match(snap1.sectionText, /Self-calibrate and earn wider autonomy/i);
    assert.match(snap1.sectionText, /widening permissions silently/i);
    assert.match(snap1.sectionText, /premise and deletion pass/i);
    assert.match(snap1.sectionText, /<4 KB and ~40–60 lines max/i);
    assert.match(snap1.sectionText, /explicit scope boundaries/i);
    assert.match(snap1.sectionText, /never auto-delete `\.jsonl` files/i);
    assert.match(snap1.sectionText, /never duplicate rules from `INSTRUCTIONS\.md` into `MEMORY\.md`/i);
    assert.match(snap1.sectionText, /ctx\.sendToBot/);
    assert.match(snap1.sectionText, /Context Firewall/i);
    assert.match(snap1.sectionText, /Skip courtesy acknowledgements on pure `bot_message` handoffs/i);
    // Built-in defaults stay channel-agnostic (no Slack, GitHub, or workspace coupling).
    const seededShared = readFileSync(store.paths().sharedInstructions, "utf8");
    assert.doesNotMatch(seededShared, /\b(slack|github|gh pr|D_YOUR_SELF_DM)\b/i);
    assert.ok(seededShared.split("\n").length <= 45, `DEFAULT_SHARED_INSTRUCTIONS should stay lean (got ${seededShared.split("\n").length} lines)`);
    assert.doesNotMatch(snap1.sectionText, /<shared_memory>/, "empty default _shared/MEMORY.md spends zero prompt tokens");
    // Must not inject live active/offline status into the fleet roster.
    const rosterSection = snap1.sectionText.split("### Fleet Roster")[1]?.split("<")[0] ?? "";
    assert.doesNotMatch(rosterSection, /\b(offline|active|pid=)\b/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prompt snapshot handles empty instructions, empty memory, and zero peer bots cleanly", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-prompt-empty-"));
  try {
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const store = new BotStore(agentDir);

    const solo = store.createBot({ id: "solo", name: "Solo", role: "Helper", cwd, instructions: "", memory: "" });
    writeFileSync(store.paths().sharedInstructions, "", "utf8");
    writeFileSync(store.paths().sharedMemory, "", "utf8");

    const snap = buildBotPromptSnapshot(store, solo);
    assert.match(snap.sectionText, /No peer bots are configured yet/);
    assert.doesNotMatch(snap.sectionText, /<shared_instructions>/);
    assert.doesNotMatch(snap.sectionText, /<bot_instructions>/);
    assert.doesNotMatch(snap.sectionText, /<shared_memory>/);
    assert.doesNotMatch(snap.sectionText, /<bot_memory>/);
    assert.doesNotMatch(snap.sectionText, /### Active Triggers/, "omit Active Triggers section cleanly when bot has zero enabled triggers");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prompt snapshot renders compact deterministic ### Active Triggers for enabled effective triggers and stays byte-identical across runtime state, locks, and clock ticks", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-prompt-triggers-"));
  try {
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    let clock = Date.parse("2026-12-08T10:00:00Z");
    const store = new BotStore(agentDir, () => clock);

    store.writeSharedTriggers([
      {
        id: "pr-watch",
        name: "GitHub PR watcher",
        usage: "Add { url } to pr-watches.json.",
        kind: "script",
        intervalMs: 180_000,
        scriptPath: "pr-watch.mjs",
        enabled: true,
      },
      {
        id: "shared-named",
        name: "Named shared trigger",
        kind: "interval",
        intervalMs: 60_000,
        prompt: "ping",
        enabled: true,
      },
      {
        id: "shared-bare",
        kind: "interval",
        intervalMs: 60_000,
        prompt: "ping",
        enabled: true,
      },
      {
        id: "shared-disabled",
        name: "Disabled shared",
        usage: "Should never appear.",
        kind: "interval",
        intervalMs: 60_000,
        prompt: "ping",
        enabled: false,
      },
      {
        id: "overridden-trig",
        name: "Shared version",
        usage: "Shared usage",
        kind: "interval",
        intervalMs: 60_000,
        prompt: "ping",
        enabled: true,
      },
    ]);

    const bot = store.createBot({ id: "ops", name: "Ops", role: "Operations", cwd });
    store.mutateBotConfig("ops", (cfg) => {
      cfg.triggers.push(
        {
          id: "morning-brief",
          name: "Morning brief",
          usage: "Runs 10:00 with catch-up.",
          kind: "cron",
          cron: "0 10 * * 0-4",
          prompt: "Brief.",
          enabled: true,
        },
        {
          id: "overridden-trig",
          name: "Bot override version",
          usage: "Bot-local override usage.",
          kind: "interval",
          intervalMs: 30_000,
          prompt: "local",
          enabled: true,
        },
        {
          id: "bot-disabled",
          name: "Disabled bot trigger",
          usage: "Hidden.",
          kind: "interval",
          intervalMs: 30_000,
          prompt: "hidden",
          enabled: false,
        },
      );
      return { config: cfg, result: undefined };
    });

    const latestCfg = store.requireConfig("ops");
    const snap1 = buildBotPromptSnapshot(store, latestCfg);

    const activeSection = snap1.sectionText.split("### Active Triggers\n")[1]?.split("\n\n### ")[0] ?? "";
    assert.deepEqual(activeSection.split("\n"), [
      "- `morning-brief` (bot): Runs 10:00 with catch-up.",
      "- `overridden-trig` (bot): Bot-local override usage.",
      "- `pr-watch` (shared): Add { url } to pr-watches.json.",
      "- `shared-named` (shared): Named shared trigger",
      "- `shared-bare` (shared)",
    ]);
    assert.doesNotMatch(snap1.sectionText, /shared-disabled|bot-disabled|Shared usage/);

    // Mutate runtime trigger state, error streaks, pause flags, scriptState, lock file, and clock:
    // prompt snapshot MUST remain byte-identical (INV-G5 cache invariant)!
    store.writeTriggerState("ops", "pr-watch", {
      schemaVersion: 1,
      lastRunAt: "2026-12-08T10:05:00.000Z",
      lastHash: "deadbeef",
      errorStreak: 5,
      lastError: "boom timeout",
      pausedForErrors: true,
      scriptState: { cursor: "12345" },
      history: [{ at: "2026-12-08T10:05:00.000Z", outcome: "error", detail: "boom", durationMs: 42 }],
    });
    writeFileSync(store.botPaths("ops").lock, JSON.stringify({ pid: 99999, instanceId: "lock-1" }), "utf8");
    clock += 900_000;

    const snap2 = buildBotPromptSnapshot(store, store.requireConfig("ops"));
    assert.equal(snap2.sectionText, snap1.sectionText, "runtime trigger state, locks, and clock ticks must not alter <pi_bots>");

    // Disabling all triggers omits ### Active Triggers cleanly.
    const quietBot = store.createBot({ id: "quiet", name: "Quiet", role: "No triggers", cwd, inheritSharedTriggers: false });
    store.mutateBotConfig("quiet", (cfg) => {
      cfg.triggers.push({ id: "off-one", kind: "interval", intervalMs: 10_000, prompt: "no", enabled: false });
      return { config: cfg, result: undefined };
    });
    const quietSnap = buildBotPromptSnapshot(store, store.requireConfig(quietBot.id));
    assert.doesNotMatch(quietSnap.sectionText, /### Active Triggers/, "disabled-only bot must omit ### Active Triggers");

    // Malformed _shared/triggers.json fails loud inside buildBotPromptSnapshot (never silently omits shared triggers).
    writeFileSync(store.paths().sharedTriggers, "{broken-json", "utf8");
    assert.throws(() => buildBotPromptSnapshot(store, store.requireConfig("ops")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
