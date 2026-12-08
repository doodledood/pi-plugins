import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { STATUS_KEY } from "./index.ts";
import { createBotHarness, systemText, TEST_PROVIDER, TEST_MODEL, ALT_MODEL } from "./pi-harness.ts";
import { BotStore, getBotPaths, getSingleBotPaths } from "./store.ts";

test("standalone Pi session: non-bot sessions get no bot prompt or statusline badge, and bot_manage CRUD works end-to-end", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d1-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  const botCwd = join(root, "bot-work");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(botCwd, { recursive: true });

  let step = 0;
  const h = await createBotHarness({
    agentDir,
    workspace,
    replies: (ctx) => {
      step++;
      if (step === 1) {
        return {
          kind: "tool",
          name: "bot_manage",
          args: {
            action: "create",
            id: "alpha",
            name: "Alpha",
            role: "Feature orchestrator",
            cwd: botCwd,
            model: `${TEST_PROVIDER}/${ALT_MODEL.id}`,
            thinking: "high",
            instructions: "Own feature delivery.",
          },
        };
      }
      const lastMsg = ctx.messages[ctx.messages.length - 1];
      const lastText =
        lastMsg?.role === "user"
          ? typeof lastMsg.content === "string"
            ? lastMsg.content
            : Array.isArray(lastMsg.content)
              ? lastMsg.content.map((b) => (b.type === "text" ? b.text : "")).join("")
              : ""
          : "";
      if (lastText.includes("Turn 8 self-edit")) {
        return {
          kind: "tool",
          name: "bot_manage",
          args: {
            action: "update",
            id: "alpha",
            name: "Alpha Self",
            model: `${TEST_PROVIDER}/${ALT_MODEL.id}`,
            thinking: "high",
            instructions: "Self-updated rule 42.",
          },
        };
      }
      return { kind: "text", text: "Done." };
    },
  });

  try {
    // Non-bot session: no status badge, no bot prompt section.
    assert.equal(h.statuses.get(STATUS_KEY), undefined);
    await h.prompt("Create alpha bot");
    assert.equal(h.calls.length, 2);
    assert.doesNotMatch(systemText(h.calls[0]!.context), /persistent Pi bot/);

    const store = new BotStore(agentDir);
    const created = store.getConfig("alpha");
    assert.ok(created);
    assert.equal(created.name, "Alpha");
    assert.equal(created.cwd, botCwd);

    // /resume_bot by name switches into alpha's ongoing session, sets cwd, model, thinking, badge, and prompt.
    await h.prompt("/resume_bot Alpha");
    const bp = getSingleBotPaths(agentDir, "alpha");
    assert.equal(h.session().sessionFile, bp.session);
    assert.equal(h.session().sessionManager.getCwd(), botCwd);
    assert.equal(h.session().model?.id, ALT_MODEL.id);
    assert.equal(h.session().thinkingLevel, "high");
    assert.equal(h.statuses.get(STATUS_KEY), "bot:Alpha");

    // Re-running /resume_bot alpha while already inside alpha is a clean no-op.
    const noticesBefore = h.notices.length;
    await h.prompt("/resume_bot alpha");
    assert.equal(h.session().sessionFile, bp.session);
    assert.ok(h.notices.slice(noticesBefore).some((n) => n.text.includes("Already in bot")));

    // Two consecutive turns inside alpha receive byte-identical system prompts (cache-safe).
    const beforeCalls = h.calls.length;
    await h.prompt("Turn 1");
    await h.prompt("Turn 2");
    const sys1 = systemText(h.calls[beforeCalls]!.context);
    const sys2 = systemText(h.calls[beforeCalls + 1]!.context);
    assert.match(sys1, /persistent Pi bot \*\*Alpha\*\*/);
    assert.match(sys1, /Own feature delivery\./);
    assert.equal(sys1, sys2, "consecutive turns must emit byte-identical system prompt");

    // Updating MEMORY.md, INSTRUCTIONS.md, _shared/INSTRUCTIONS.md, or peer bots on disk
    // is picked up IMMEDIATELY on the very next turn without /reload — and consecutive unchanged
    // turns right after stay byte-identical again (cache-safe).
    writeFileSync(bp.memory, "# Alpha Memory\n\nRemembered fact XYZ.\n", "utf8");
    await h.prompt("Turn 3 after memory edit");
    const sys3 = systemText(h.calls[beforeCalls + 2]!.context);
    assert.match(sys3, /Remembered fact XYZ\./);

    await h.prompt("Turn 4 unchanged after edit");
    const sys4 = systemText(h.calls[beforeCalls + 3]!.context);
    assert.equal(sys4, sys3, "unchanged turns after an edit stay byte-identical");

    // Editing _shared/INSTRUCTIONS.md and adding a peer bot are also picked up immediately.
    const sharedPaths = getBotPaths(agentDir);
    writeFileSync(sharedPaths.sharedInstructions, "# Shared\n\nAlways cite sources.\n", "utf8");
    store.createBot({ id: "beta", name: "Beta", role: "Helper peer", cwd: workspace });
    await h.prompt("Turn 5 after shared + peer edit");
    const sys5 = systemText(h.calls[beforeCalls + 4]!.context);
    assert.match(sys5, /Always cite sources\./);
    assert.match(sys5, /`beta` \(Beta\): Helper peer/);

    // Updating bot.json (name, thinking, instructions) applies immediately without /reload.
    store.updateBot("alpha", {
      name: "Alpha Prime",
      thinking: "low",
      instructions: "Own end-to-end delivery.",
    });
    await h.prompt("Turn 6 after config edit");
    const sys6 = systemText(h.calls[beforeCalls + 5]!.context);
    assert.match(sys6, /persistent Pi bot \*\*Alpha Prime\*\*/);
    assert.match(sys6, /Own end-to-end delivery\./);
    assert.equal(h.session().thinkingLevel, "low");
    assert.equal(h.statuses.get(STATUS_KEY), "bot:Alpha Prime");

    // Updating bot.json model switches live model immediately without /reload.
    store.updateBot("alpha", { model: `${TEST_PROVIDER}/${TEST_MODEL.id}` });
    await h.prompt("Turn 6b after model edit");
    assert.equal(h.session().model?.id, TEST_MODEL.id);

    // Manual model/thinking changes by the user (without editing bot.json) are NOT clobbered.
    await h.session().setModel(ALT_MODEL);
    h.session().setThinkingLevel("medium");
    await h.prompt("Turn 7 keeps manual overrides");
    assert.equal(h.session().model?.id, ALT_MODEL.id);
    assert.equal(h.session().thinkingLevel, "medium");

    // Bot editing itself via bot_manage update applies immediately without /reload.
    await h.prompt("Turn 8 self-edit via tool");
    assert.equal(h.statuses.get(STATUS_KEY), "bot:Alpha Self");
    assert.equal(h.session().model?.id, ALT_MODEL.id);
    assert.equal(h.session().thinkingLevel, "high");
    await h.prompt("Turn 9 observes self-edited instructions");
    assert.match(systemText(h.calls[h.calls.length - 1]!.context), /Self-updated rule 42\./);
  } finally {
    await h.dispose();
  }

  // Closing and reopening in a brand-new Pi session resumes the exact same continuous session.jsonl.
  const h2 = await createBotHarness({ agentDir, workspace });
  try {
    await h2.prompt("/resume_bot alpha");
    const bp = getSingleBotPaths(agentDir, "alpha");
    assert.equal(h2.session().sessionFile, bp.session);
    const persisted = readFileSync(bp.session, "utf8");
    assert.match(persisted, /Turn 1/);
    assert.match(persisted, /Turn 9 observes self-edited instructions/);
    assert.ok(h2.session().messages.length > 0, "resumed session must load prior continuous conversation history");
  } finally {
    await h2.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("/resume_bot picker, live-lock refusal across two sessions, and safe deferred self-deletion", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d1-lock-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "one", name: "One", role: "First bot", cwd: workspace });
  store.createBot({ id: "two", name: "Two", role: "Second bot", cwd: workspace });

  // Session A picks "Two" from empty-arg /resume_bot picker.
  const a = await createBotHarness({
    agentDir,
    workspace,
    overrides: { lockDeps: { instanceId: "session-a" } },
    ui: {
      onSelect: (_title, options) => options.find((o) => o.startsWith("Two")),
    },
  });

  // Session B tries to open "two" while Session A holds it -> refused cleanly.
  const b = await createBotHarness({
    agentDir,
    workspace,
    overrides: { lockDeps: { instanceId: "session-b" } },
    replies: (_ctx, idx) =>
      idx === 0
        ? { kind: "tool", name: "bot_manage", args: { action: "delete", id: "one" } }
        : { kind: "text", text: "Deleted myself." },
  });

  try {
    await a.prompt("/resume_bot");
    assert.equal(a.selectCalls.length, 1);
    assert.equal(a.session().sessionFile, getSingleBotPaths(agentDir, "two").session);

    const bInitialFile = b.session().sessionFile;
    await b.prompt("/resume_bot two");
    assert.equal(b.session().sessionFile, bInitialFile, "must not switch into locked bot");
    assert.ok(b.notices.some((n) => n.level === "error" && n.text.includes("already open")));

    // Session B switches into "one", deletes itself via bot_manage, executes ANOTHER tool call
    // in the same session (must NOT throw "Bot does not exist"!), then runs /new + prompts cleanly!
    await b.prompt("/resume_bot one");
    const oneDir = getSingleBotPaths(agentDir, "one").dir;
    assert.equal(b.session().sessionFile, getSingleBotPaths(agentDir, "one").session);

    await b.prompt("Delete yourself");
    assert.equal(existsSync(oneDir), true);
    assert.equal(b.statuses.get(STATUS_KEY), undefined, "status badge cleared immediately on self-delete");

    // Follow-up prompt with tool call inside tombstoned session works cleanly (CB-3 regression test).
    await b.prompt("Follow-up turn after self-delete");

    // Running /new after deferred self-delete removes bot files while letting new session persist cleanly (INV-G15 regression test).
    await b.runtime.newSession();
    assert.equal(store.getConfig("one"), undefined, "bot config removed on /new");
    assert.equal(existsSync(getSingleBotPaths(agentDir, "one").config), false);
    await b.prompt("Prompt inside fresh /new session must not throw ENOENT");

    await b.dispose();

    // Closing session A releases lock on "two" so another session can inspect it as unlocked.
    const twoLock = getSingleBotPaths(agentDir, "two").lock;
    assert.equal(existsSync(twoLock), true);
    await a.dispose();
    assert.equal(existsSync(twoLock), false);
    // Verify package.json has zero cross-package dependencies on sibling pi-plugins packages.
    const pkg = JSON.parse(readFileSync(join(resolve(import.meta.dirname, "../.."), "package.json"), "utf8")) as Record<string, any>;
    assert.equal(pkg.dependencies, undefined);
  } finally {
    await a.dispose().catch(() => {});
    await b.dispose().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test("bot_manage rejects colliding bot create/update names/ids and allows self-rename case changes and inheritSharedTriggers updates", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d1-unique-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const toolResults: Array<{ text: string; isError?: boolean }> = [];
  let step = 0;
  const h = await createBotHarness({
    agentDir,
    workspace,
    replies: (ctx) => {
      const last = (ctx.messages as any[]).at(-1);
      if (last?.role === "toolResult") {
        const text =
          typeof last.content === "string"
            ? last.content
            : Array.isArray(last.content)
              ? last.content.map((b: any) => (b.type === "text" ? b.text : "")).join("")
              : "";
        toolResults.push({ text, isError: last.isError });
      }
      step++;
      if (step === 1) {
        return {
          kind: "tool",
          name: "bot_manage",
          args: { action: "create", id: "payments", name: "Payments", role: "Billing", cwd: workspace, inheritSharedTriggers: false },
        };
      }
      if (step === 2) {
        return {
          kind: "tool",
          name: "bot_manage",
          args: { action: "create", id: "billing", name: "  PAYMENTS ", role: "Dup name", cwd: workspace },
        };
      }
      if (step === 3) {
        return {
          kind: "tool",
          name: "bot_manage",
          args: { action: "create", id: "billing", name: "Billing Service", role: "Billing API", cwd: workspace },
        };
      }
      if (step === 4) {
        return {
          kind: "tool",
          name: "bot_manage",
          args: { action: "update", id: "billing", name: "payments" },
        };
      }
      if (step === 5) {
        return {
          kind: "tool",
          name: "bot_manage",
          args: { action: "update", id: "payments", name: "PAYMENTS", inheritSharedTriggers: true },
        };
      }
      return { kind: "text", text: "done" };
    },
  });

  try {
    await h.prompt("Exercise bot_manage uniqueness");
    assert.equal(toolResults[0]?.isError, false);
    assert.equal(toolResults[1]?.isError, true, "duplicate name rejected via bot_manage");
    assert.match(toolResults[1]?.text ?? "", /Payments.*\(payments\)/);
    assert.equal(toolResults[2]?.isError, false);
    assert.equal(toolResults[3]?.isError, true, "rename colliding with another bot rejected via bot_manage");
    assert.match(toolResults[3]?.text ?? "", /Payments.*\(payments\)/);
    assert.equal(toolResults[4]?.isError, false, "self-rename case change + inheritSharedTriggers update succeeded");

    const store = new BotStore(agentDir);
    const payments = store.requireConfig("payments");
    assert.equal(payments.name, "PAYMENTS");
    assert.equal(payments.inheritSharedTriggers, true);
  } finally {
    await h.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
