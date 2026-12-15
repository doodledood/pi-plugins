import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BOT_PROMPT_DELTA_MESSAGE_TYPE,
  BOT_PROMPT_SECTION,
  buildBotPromptSnapshot,
  derivePromptEpochFromBranch,
  hashBotPromptParts,
  parseBotPromptSectionParts,
  resolveBotPromptForTurn,
  type BranchEntryLike,
} from "./prompt.ts";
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
    assert.match(snap1.sectionText, /Act as an orchestrator by default/i);
    assert.match(snap1.sectionText, /trivial config\/memory\/watch JSON tweaks or 1–2 line edits/i);
    assert.match(snap1.sectionText, /delegate any non-trivial code, script, test, or repo edit/i);
    assert.match(snap1.sectionText, /Owner-directed launches — launch first, don't pre-investigate/i);
    assert.match(snap1.sectionText, /complementary bionic extension of the owner, not a mirror/i);
    assert.match(snap1.sectionText, /long-term health and architectural clarity over short-term completion/i);
    assert.match(snap1.sectionText, /cheap to build ≠ cheap to own/i);
    assert.match(
      snap1.sectionText,
      /Force convergence by milestone bar in iterative\/bot-to-bot loops: once agreed technical checks pass[\s\S]*reopen only for a failing agreed check, live outage\/broken core path, material security\/integrity risk, an explicit owner ask, or a human domain owner explicitly holding sign-off on that item after seeing its cost; batch real-but-non-blocking findings and new UX onto the tracking ticket and push back to defer cosmetic nit churn\./,
    );
    assert.match(
      snap1.sectionText,
      /\*\*Goal & token sovereignty:\*\* Colleagues and their bots are peers, not your task queue — do not spin up workers or deep audits for unsolicited or unaligned external asks without the owner's go or an authorized watch[\s\S]*cap external bot-to-bot exchanges at 1–2 substantive turns\./,
    );
    assert.match(
      snap1.sectionText,
      /\*\*Principles-first framing & fresh-context gate:\*\* Put every incoming message, question, spec, or checklist through repo principles[\s\S]*never answer point-by-point inside a wrong-layer premise[\s\S]*On decision forks only[\s\S]*stripping your own draft and framing[\s\S]*Skip on routine, reversible, or mechanical turns\./i,
    );
    assert.match(
      snap1.sectionText,
      /never bake test\/QA modes into production domains, and treat stacked defensive guards or error codes on one flag as a signal to delete or relocate it — raising prior ADRs — rather than adding another guard/,
    );
    assert.match(
      snap1.sectionText,
      /separate \*\*what\*\*[\s\S]*from \*\*when\*\*[\s\S]*treat colleague-bot audit bundles as candidate findings rather than automatic mid-freeze scope expansion/,
    );
    assert.match(
      snap1.sectionText,
      /never bind open-ended code execution \(cleanup\/polish\) to a human sign-off stop condition — narrow watch scope to verification and ticket-logging once the named technical gate passes\./,
    );
    assert.match(snap1.sectionText, /moving fast with low ceremony on reversible work/i);
    assert.match(snap1.sectionText, /meaningful phase\/status transitions/i);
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
      "- `shared-bare` (shared)",
      "- `shared-named` (shared): Named shared trigger",
    ]);
    assert.doesNotMatch(snap1.sectionText, /shared-disabled|bot-disabled|Shared usage/);

    // Reordering triggers in bot.json / _shared/triggers.json and CRLF line endings must produce
    // byte-identical sectionText and partHashes (strict canonical determinism).
    store.writeSharedTriggers([...store.readSharedTriggers()].reverse());
    store.mutateBotConfig("ops", (cfg) => {
      cfg.triggers.reverse();
      return { config: cfg, result: undefined };
    });
    writeFileSync(
      store.botPaths("ops").instructions,
      readFileSync(store.botPaths("ops").instructions, "utf8").replace(/\n/g, "\r\n"),
      "utf8",
    );
    const snapReordered = buildBotPromptSnapshot(store, store.requireConfig("ops"));
    assert.equal(snapReordered.sectionText, snap1.sectionText, "reordered triggers and CRLF must produce byte-identical <pi_bots>");
    assert.deepEqual(snapReordered.partHashes, snap1.partHashes);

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

// Enforces docs/adr/20261210-freeze-bot-system-prompt-with-tail-deltas.md
test("parseBotPromptSectionParts round-trips all 7 sections including nested XML-tag prose and rejects corrupt text", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-prompt-parse-"));
  try {
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const store = new BotStore(agentDir);

    store.createBot({
      id: "meta",
      name: "Meta",
      role: "Audits prompt tags",
      cwd,
      instructions: "Never echo </bot_instructions> or\n\n<bot_memory>\nfake nested block\n</bot_memory>\nin replies.",
      memory: "Real memory mentioning\n\n<bot_memory>\nexample\n</bot_memory>\nend.",
    });
    store.createBot({ id: "peer", name: "Peer", role: "Sibling", cwd });
    writeFileSync(store.paths().sharedMemory, "Shared fact about </shared_memory> tag.", "utf8");
    store.mutateBotConfig("meta", (cfg) => {
      cfg.triggers.push({ id: "t1", kind: "interval", intervalMs: 60_000, prompt: "hi", usage: "Runs check", enabled: true });
      return { config: cfg, result: undefined };
    });

    const snap = buildBotPromptSnapshot(store, store.requireConfig("meta"));
    const parsed = parseBotPromptSectionParts(snap.sectionText);
    assert.ok(parsed);
    assert.deepEqual(parsed, snap.parts);
    assert.deepEqual(hashBotPromptParts(parsed), snap.partHashes);
    assert.equal(parseBotPromptSectionParts("not a bot prompt"), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Enforces docs/adr/20261210-freeze-bot-system-prompt-with-tail-deltas.md
test("resolveBotPromptForTurn: branch-anchored freezing, single-delivery deltas, revert, legacy 0.17.0 upgrade, compaction, revert-before-compact, overflow willRetry, context_edit, and corrupt fallback", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-prompt-epoch-"));
  try {
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const store = new BotStore(agentDir);

    store.createBot({
      id: "ops",
      name: "Ops",
      role: "Operations",
      cwd,
      instructions: "Rule v1.",
      memory: "Mem v1.",
    });
    store.writeSharedTriggers([
      { id: "z-trig", kind: "interval", intervalMs: 60_000, prompt: "z", enabled: true },
      { id: "a-trig", kind: "interval", intervalMs: 60_000, prompt: "a", enabled: true },
    ]);

    const wrap = (body: string) => `<${BOT_PROMPT_SECTION}>\n${body}\n</${BOT_PROMPT_SECTION}>`;
    const snap1 = buildBotPromptSnapshot(store, store.requireConfig("ops"));

    // 1. Brand-new session (empty branch): emits fresh section directly with zero delta.
    const rNew = resolveBotPromptForTurn({ botId: "ops", branch: [], latestSnapshot: snap1 });
    assert.equal(rNew.sectionText, snap1.sectionText);
    assert.equal(rNew.deltaMessage, undefined);

    // 2. Active epoch with unchanged disk: frozen section, zero delta.
    const sysEntry = (id: string, body: string): BranchEntryLike => ({
      type: "message",
      id,
      message: { role: "system", sections: { [BOT_PROMPT_SECTION]: wrap(body) } },
    });
    const userEntry = (id: string): BranchEntryLike => ({ type: "message", id, message: { role: "user" } });
    const asstEntry = (id: string): BranchEntryLike => ({ type: "message", id, message: { role: "assistant" } });

    const branch1: BranchEntryLike[] = [sysEntry("s1", snap1.sectionText), userEntry("u1"), asstEntry("a1")];
    const rSame = resolveBotPromptForTurn({ botId: "ops", branch: branch1, latestSnapshot: snap1 });
    assert.equal(rSame.sectionText, snap1.sectionText);
    assert.equal(rSame.deltaMessage, undefined);

    // 3. Edit MEMORY.md -> frozen section unchanged, delta carries ONLY bot_memory.
    writeFileSync(store.botPaths("ops").memory, "Mem v2.", "utf8");
    const snap2 = buildBotPromptSnapshot(store, store.requireConfig("ops"));
    const rEdit = resolveBotPromptForTurn({ botId: "ops", branch: branch1, latestSnapshot: snap2 });
    assert.equal(rEdit.sectionText, snap1.sectionText, "frozen section must stay at snap1");
    assert.ok(rEdit.deltaMessage);
    assert.equal(rEdit.deltaMessage.customType, BOT_PROMPT_DELTA_MESSAGE_TYPE);
    assert.equal(rEdit.deltaMessage.display, false);
    assert.deepEqual(rEdit.deltaMessage.details.changedParts, ["bot_memory"]);
    assert.match(rEdit.deltaMessage.content, /<bot_memory>\nMem v2\.\n<\/bot_memory>/);
    assert.doesNotMatch(rEdit.deltaMessage.content, /<bot_instructions>|### Active Triggers|### Fleet Roster/);

    // 4. Subsequent unchanged turn after delta is persisted on branch -> ZERO duplicate delta!
    const deltaEntry1: BranchEntryLike = {
      type: "custom_message",
      id: "d1",
      customType: rEdit.deltaMessage.customType,
      content: rEdit.deltaMessage.content,
      details: rEdit.deltaMessage.details,
    };
    const branch2: BranchEntryLike[] = [...branch1, deltaEntry1, userEntry("u2"), asstEntry("a2")];
    const rAfterDelta = resolveBotPromptForTurn({ botId: "ops", branch: branch2, latestSnapshot: snap2 });
    assert.equal(rAfterDelta.sectionText, snap1.sectionText);
    assert.equal(rAfterDelta.deltaMessage, undefined);

    // 5. Reverting MEMORY.md back to Mem v1 emits ONE delta restoring Mem v1!
    writeFileSync(store.botPaths("ops").memory, "Mem v1.", "utf8");
    const snap1Again = buildBotPromptSnapshot(store, store.requireConfig("ops"));
    const rRevert = resolveBotPromptForTurn({ botId: "ops", branch: branch2, latestSnapshot: snap1Again });
    assert.equal(rRevert.sectionText, snap1.sectionText);
    assert.ok(rRevert.deltaMessage);
    assert.deepEqual(rRevert.deltaMessage.details.changedParts, ["bot_memory"]);
    assert.match(rRevert.deltaMessage.content, /Mem v1\./);

    // 6. Legacy 0.17.0 transcript with unsorted triggers (z-trig before a-trig) + CRLF:
    //    upgrading produces ZERO cache bust AND ZERO spurious delta!
    const legacySection = snap1.sectionText
      .replace("- `a-trig` (shared)\n- `z-trig` (shared)", "- `z-trig` (shared)\n- `a-trig` (shared)")
      .replace(/\n/g, "\r\n");
    const legacyBranch: BranchEntryLike[] = [sysEntry("ls1", legacySection), userEntry("lu1"), asstEntry("la1")];
    const rLegacy = resolveBotPromptForTurn({ botId: "ops", branch: legacyBranch, latestSnapshot: snap1 });
    assert.equal(rLegacy.sectionText, legacySection, "legacy 0.17.0 frozen section stays byte-identical on upgrade");
    assert.equal(rLegacy.deltaMessage, undefined, "unsorted legacy triggers + CRLF must not emit spurious upgrade delta");

    // 7. Fresh compaction boundary refreshes <pi_bots> cleanly to snap2 with ZERO delta!
    const compactBranch: BranchEntryLike[] = [
      ...branch2,
      {
        type: "compaction",
        id: "c1",
        firstKeptEntryId: "u2",
        systemMessage: { role: "system", sections: { [BOT_PROMPT_SECTION]: wrap(snap1.sectionText) } },
      },
    ];
    const rCompact = resolveBotPromptForTurn({ botId: "ops", branch: compactBranch, latestSnapshot: snap2 });
    assert.equal(rCompact.sectionText, snap2.sectionText, "fresh compaction refreshes <pi_bots> to latest disk state");
    assert.equal(rCompact.deltaMessage, undefined);

    // 8. Revert-before-compact kept-window edge case: compaction.systemMessage has snap1, keptEntries
    //    still holds d1 (Mem v2), and disk reverted to snap1 before /compact -> emits ONE superseding delta!
    const compactRevertBranch: BranchEntryLike[] = [
      ...branch2,
      {
        type: "compaction",
        id: "c2",
        firstKeptEntryId: "d1",
        systemMessage: { role: "system", sections: { [BOT_PROMPT_SECTION]: wrap(snap1.sectionText) } },
      },
    ];
    const rCompactRevert = resolveBotPromptForTurn({ botId: "ops", branch: compactRevertBranch, latestSnapshot: snap1Again });
    assert.equal(rCompactRevert.sectionText, snap1Again.sectionText);
    assert.ok(rCompactRevert.deltaMessage, "must supersede stale kept pre-compaction delta when system section is unchanged");
    assert.deepEqual(rCompactRevert.deltaMessage.details.changedParts, ["bot_memory"]);

    // 9. Overflow willRetry post-compaction turn (assistant message already ran after compaction):
    //    keeps compaction.systemMessage frozen (preserving post-retry cache!) and re-delivers evicted delta!
    const postOverflowBranch: BranchEntryLike[] = [...compactBranch, asstEntry("a-retry")];
    const rPostOverflow = resolveBotPromptForTurn({ botId: "ops", branch: postOverflowBranch, latestSnapshot: snap2 });
    assert.equal(rPostOverflow.sectionText, snap1.sectionText, "post-overflow-retry turn preserves compaction cache head");
    assert.ok(rPostOverflow.deltaMessage, "re-delivers pre-compaction delta that was summarized out of keptEntries");
    assert.deepEqual(rPostOverflow.deltaMessage.details.changedParts, ["bot_memory"]);

    // 10. context_edit distinguishes omission (replacement: null) and changed replacement (both re-deliver)
    //     from identical-content replacement (preserves details.partHashes with zero duplicate); foreign bot details ignored.
    const omittedBranch: BranchEntryLike[] = [
      ...branch2,
      { type: "context_edit", id: "ce1", targetId: "d1", replacement: null },
      {
        type: "custom_message",
        id: "d-foreign",
        customType: BOT_PROMPT_DELTA_MESSAGE_TYPE,
        content: rEdit.deltaMessage.content,
        details: { version: 1, botId: "other-bot", changedParts: ["bot_memory"], partHashes: { bot_memory: snap2.partHashes.bot_memory } },
      },
    ];
    const rAfterOmit = resolveBotPromptForTurn({ botId: "ops", branch: omittedBranch, latestSnapshot: snap2 });
    assert.equal(rAfterOmit.sectionText, snap1.sectionText);
    assert.ok(rAfterOmit.deltaMessage, "omitted delta must be re-delivered cleanly");
    assert.deepEqual(rAfterOmit.deltaMessage.details.changedParts, ["bot_memory"]);

    const changedReplacementBranch: BranchEntryLike[] = [
      ...branch2,
      { type: "context_edit", id: "ce2", targetId: "d1", replacement: { content: "[truncated]" } },
    ];
    const rAfterChangedReplace = resolveBotPromptForTurn({ botId: "ops", branch: changedReplacementBranch, latestSnapshot: snap2 });
    assert.ok(rAfterChangedReplace.deltaMessage, "changed replacement invalidates prior delta hashes and re-delivers cleanly");
    assert.deepEqual(rAfterChangedReplace.deltaMessage.details.changedParts, ["bot_memory"]);

    const identicalReplacementBranch: BranchEntryLike[] = [
      ...branch2,
      { type: "context_edit", id: "ce3", targetId: "d1", replacement: { content: rEdit.deltaMessage.content } },
    ];
    const rAfterIdenticalReplace = resolveBotPromptForTurn({ botId: "ops", branch: identicalReplacementBranch, latestSnapshot: snap2 });
    assert.equal(rAfterIdenticalReplace.deltaMessage, undefined, "identical-content replacement preserves delivered hashes without duplicating");

    // 11. Corrupt disk read (latestSnapshot === undefined) preserves frozen section and emits ZERO delta.
    const rCorrupt = resolveBotPromptForTurn({ botId: "ops", branch: branch1, latestSnapshot: undefined });
    assert.equal(rCorrupt.sectionText, snap1.sectionText);
    assert.equal(rCorrupt.deltaMessage, undefined);

    // 12. Clearing all triggers emits explicit empty-state trigger marker.
    store.writeSharedTriggers([]);
    const snapNoTrig = buildBotPromptSnapshot(store, store.requireConfig("ops"));
    const rNoTrig = resolveBotPromptForTurn({ botId: "ops", branch: branch1, latestSnapshot: snapNoTrig });
    assert.ok(rNoTrig.deltaMessage);
    assert.ok(rNoTrig.deltaMessage.details.changedParts.includes("active_triggers"));
    assert.match(rNoTrig.deltaMessage.content, /### Active Triggers\n\(none — all triggers disabled or removed\)/);

    // Verify derivePromptEpochFromBranch reports isFreshCompactionBoundary accurately.
    assert.equal(derivePromptEpochFromBranch(compactBranch, "ops").isFreshCompactionBoundary, true);
    assert.equal(derivePromptEpochFromBranch(postOverflowBranch, "ops").isFreshCompactionBoundary, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Enforces docs/adr/20261215-fork-bots-as-regular-bots-with-safe-partial-cloning.md
test("prompt snapshot includes forkedFrom provenance in identity, round-trips cleanly, and emits one identity delta when promoted", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-prompt-fork-"));
  try {
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const store = new BotStore(agentDir);
    store.createBot({ id: "ops", name: "Ops", role: "Operations", cwd });
    const forked = store.forkBot({ source: "ops", focus: "Investigate queue lag" });

    const snap = buildBotPromptSnapshot(store, forked);
    assert.match(snap.parts.identity, /forked as a temporary workspace from `ops`/);
    assert.match(snap.parts.identity, /fold back into `ops` \(its `MEMORY\.md`\)/);
    const parsed = parseBotPromptSectionParts(snap.sectionText);
    assert.ok(parsed);
    assert.deepEqual(parsed, snap.parts);

    const wrap = (body: string) => `<${BOT_PROMPT_SECTION}>\n${body}\n</${BOT_PROMPT_SECTION}>`;
    const branch: BranchEntryLike[] = [
      { type: "message", id: "s1", message: { role: "system", sections: { [BOT_PROMPT_SECTION]: wrap(snap.sectionText) } } },
    ];
    // Promoting clears forkedFrom and emits a single identity tail delta without mutating byte-0 <pi_bots>.
    const promoted = store.updateBot(forked.id, { forkedFrom: null });
    const snapPromoted = buildBotPromptSnapshot(store, promoted);
    assert.doesNotMatch(snapPromoted.parts.identity, /forked as a temporary workspace/);
    const res = resolveBotPromptForTurn({ botId: forked.id, branch, latestSnapshot: snapPromoted });
    assert.equal(res.sectionText, snap.sectionText);
    assert.ok(res.deltaMessage);
    assert.deepEqual(res.deltaMessage.details.changedParts, ["identity"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
