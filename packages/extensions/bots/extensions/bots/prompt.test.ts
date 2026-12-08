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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
