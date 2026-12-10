import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { collapseSystemMessages, getCurrentSystemMessage, getSystemMessageText, normalizeContext } from "@earendil-works/pi-ai";
import { STATUS_KEY } from "./index.ts";
import { createBotHarness, systemText, textOf, TEST_PROVIDER, TEST_MODEL, ALT_MODEL } from "./pi-harness.ts";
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
    // is picked up IMMEDIATELY on the very next turn via a hidden tail delta while keeping the
    // `<pi_bots>` system prompt frozen byte-for-byte (cache-safe) — and consecutive unchanged
    // turns right after emit zero duplicate deltas.
    const allUserTexts = (ctx: any): string[] =>
      (ctx.messages as any[]).filter((m) => m.role === "user").map((m) => textOf(m.content));

    writeFileSync(bp.memory, "# Alpha Memory\n\nRemembered fact XYZ.\n", "utf8");
    await h.prompt("Turn 3 after memory edit");
    const call3 = h.calls[beforeCalls + 2]!.context;
    assert.equal(systemText(call3), sys1, "MEMORY.md edit must keep system prompt byte-identical");
    const deltas3 = allUserTexts(call3).filter((t) => t.includes("<pi_bots_update>"));
    assert.equal(deltas3.length, 1);
    assert.match(deltas3[0]!, /Remembered fact XYZ\./);

    await h.prompt("Turn 4 unchanged after edit");
    const call4 = h.calls[beforeCalls + 3]!.context;
    assert.equal(systemText(call4), sys1, "unchanged turns after an edit stay byte-identical");
    assert.equal(allUserTexts(call4).filter((t) => t.includes("<pi_bots_update>")).length, 1, "no duplicate delta on unchanged turn");

    // Editing _shared/INSTRUCTIONS.md and adding a peer bot are also delivered once at the tail.
    const sharedPaths = getBotPaths(agentDir);
    writeFileSync(sharedPaths.sharedInstructions, "# Shared\n\nAlways cite sources.\n", "utf8");
    store.createBot({ id: "beta", name: "Beta", role: "Helper peer", cwd: workspace });
    await h.prompt("Turn 5 after shared + peer edit");
    const call5 = h.calls[beforeCalls + 4]!.context;
    assert.equal(systemText(call5), sys1, "shared/peer edits must keep system prompt byte-identical");
    const delta5 = allUserTexts(call5).filter((t) => t.includes("<pi_bots_update>")).at(-1) ?? "";
    assert.match(delta5, /Always cite sources\./);
    assert.match(delta5, /`beta` \(Beta\): Helper peer/);

    // Updating bot.json (name, thinking, instructions) applies immediately without /reload.
    store.updateBot("alpha", {
      name: "Alpha Prime",
      thinking: "low",
      instructions: "Own end-to-end delivery.",
    });
    await h.prompt("Turn 6 after config edit");
    const call6 = h.calls[beforeCalls + 5]!.context;
    assert.equal(systemText(call6), sys1, "bot.json identity/instructions edits keep system prompt byte-identical");
    const delta6 = allUserTexts(call6).filter((t) => t.includes("<pi_bots_update>")).at(-1) ?? "";
    assert.match(delta6, /persistent Pi bot \*\*Alpha Prime\*\*/);
    assert.match(delta6, /Own end-to-end delivery\./);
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
    const call9 = h.calls[h.calls.length - 1]!.context;
    assert.equal(systemText(call9), sys1, "self-edit via bot_manage keeps system prompt byte-identical");
    assert.match(allUserTexts(call9).filter((t) => t.includes("<pi_bots_update>")).at(-1) ?? "", /Self-updated rule 42\./);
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

// Enforces docs/adr/20261210-freeze-bot-system-prompt-with-tail-deltas.md
test("prompt-cache prefix stability: frozen <pi_bots> across mid-session edits, /reload, /resume_bot, /tree, and refresh on session_compact", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d1-cache-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({
    id: "cachebot",
    name: "CacheBot",
    role: "Keeps prompt prefix frozen",
    cwd: workspace,
    instructions: "Initial bot instruction.",
    memory: "Initial memory line.",
  });
  const bp = getSingleBotPaths(agentDir, "cachebot");
  const sharedPaths = getBotPaths(agentDir);
  writeFileSync(sharedPaths.sharedMemory, "Initial shared memory.", "utf8");

  const collapsedHead = (ctx: any): string => {
    const collapsed = collapseSystemMessages(normalizeContext(ctx));
    const head = getCurrentSystemMessage(collapsed.messages);
    return head ? getSystemMessageText(head) : "";
  };
  const systemMessageCount = (ctx: any): number =>
    (ctx.messages as any[]).filter((m) => m.role === "system").length;
  const userMessageTexts = (ctx: any): string[] =>
    (ctx.messages as any[]).filter((m) => m.role === "user").map((m) => textOf(m.content));

  let step = 0;
  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    compactionKeepRecentTokens: 1,
    replies: (ctx) => {
      const lastUser = userMessageTexts(ctx).at(-1) ?? "";
      if (lastUser.includes("Add trigger via tool")) {
        step++;
        if (step === 1) {
          return {
            kind: "tool",
            name: "bot_trigger",
            args: { action: "add", id: "t-check", kind: "interval", intervalMs: 60_000, prompt: "ping", usage: "Checks health." },
          };
        }
      }
      return { kind: "text", text: "ok" };
    },
  });

  try {
    // Turn 1: baseline frozen <pi_bots>.
    await h.prompt("Turn 1 baseline");
    const turn1LeafId = h.session().sessionManager.getLeafId();
    assert.ok(turn1LeafId);
    const call1 = h.calls.at(-1)!.context;
    const head1 = collapsedHead(call1);
    const tools1 = JSON.stringify(call1.tools ?? []);
    assert.equal(systemMessageCount(call1), 1);
    assert.match(head1, /Initial memory line\./);
    assert.match(head1, /Initial shared memory\./);

    // Edit MEMORY.md mid-session: collapsed system prompt MUST stay byte-identical (0 mid-convo
    // system patches!) and change arrives ONCE via a hidden custom_message ahead of user prompt.
    writeFileSync(bp.memory, "Updated memory v2.", "utf8");
    await h.prompt("Turn 2 after MEMORY edit");
    const call2 = h.calls.at(-1)!.context;
    assert.equal(collapsedHead(call2), head1, "MEMORY.md edit must not mutate collapsed byte-0 system prompt");
    assert.equal(systemMessageCount(call2), 1, "no mid-conversation system patch emitted on MEMORY.md edit");
    assert.equal(JSON.stringify(call2.tools ?? []), tools1, "tool declarations remain byte-identical");
    const turn2Users = userMessageTexts(call2);
    assert.equal(turn2Users.at(-1), "Turn 2 after MEMORY edit", "delta lands ahead of user prompt so prompt stays last");
    const turn2Deltas = turn2Users.filter((t) => t.includes("<pi_bots_update>"));
    assert.equal(turn2Deltas.length, 1, "exactly one tail delta emitted for MEMORY.md edit");
    assert.match(turn2Deltas[0]!, /<bot_memory>[\s\S]*Updated memory v2\./);
    assert.doesNotMatch(turn2Deltas[0]!, /<bot_instructions>|<shared_instructions>|<shared_memory>/, "unchanged sections omitted from delta");

    // Persisted session.jsonl stores hidden custom_message (display: false) with versioned details.
    const persistedDeltas = h
      .session()
      .sessionManager.getBranch()
      .filter((e: any) => e.type === "custom_message" && e.customType === "pi-bots-context-update");
    assert.equal(persistedDeltas.length, 1);
    assert.equal((persistedDeltas[0] as any).display, false);
    assert.equal((persistedDeltas[0] as any).details?.version, 1);
    assert.equal((persistedDeltas[0] as any).details?.botId, "cachebot");

    // Turn 3 unchanged: zero duplicate delta, identical collapsed head!
    await h.prompt("Turn 3 unchanged");
    const call3 = h.calls.at(-1)!.context;
    assert.equal(collapsedHead(call3), head1);
    assert.equal(systemMessageCount(call3), 1);
    assert.equal(userMessageTexts(call3).filter((t) => t.includes("<pi_bots_update>")).length, 1, "no duplicate delta on unchanged turn");

    // Edit _shared/MEMORY.md + INSTRUCTIONS.md + _shared/INSTRUCTIONS.md + bot_trigger add:
    writeFileSync(sharedPaths.sharedMemory, "Updated shared memory v2.", "utf8");
    writeFileSync(bp.instructions, "Updated bot instruction v2.", "utf8");
    writeFileSync(sharedPaths.sharedInstructions, "# Shared v2\nStay sharp.", "utf8");
    await h.prompt("Add trigger via tool");
    // Turn after tool call observes trigger delta too, STILL with byte-identical collapsed head!
    await h.prompt("Turn 5 after trigger add");
    const call5 = h.calls.at(-1)!.context;
    assert.equal(collapsedHead(call5), head1, "all mid-session edits + bot_trigger keep byte-0 system prompt frozen");
    assert.equal(systemMessageCount(call5), 1);
    const allDeltas5 = userMessageTexts(call5).filter((t) => t.includes("<pi_bots_update>"));
    assert.ok(allDeltas5.some((t) => t.includes("Updated shared memory v2.") && t.includes("Updated bot instruction v2.") && t.includes("Stay sharp.")));
    assert.ok(allDeltas5.some((t) => t.includes("t-check") && t.includes("Checks health.")));

    // /reload keeps <pi_bots> frozen byte-for-byte with ZERO duplicate delta and ZERO spurious model_change!
    const modelChangesBeforeReload = h
      .session()
      .sessionManager.getBranch()
      .filter((e: any) => e.type === "model_change").length;
    await h.session().reload();
    const modelChangesAfterReload = h
      .session()
      .sessionManager.getBranch()
      .filter((e: any) => e.type === "model_change").length;
    assert.equal(modelChangesAfterReload, modelChangesBeforeReload, "/reload must not append spurious model_change entries");
    await h.prompt("Turn 6 after reload");
    const call6 = h.calls.at(-1)!.context;
    assert.equal(collapsedHead(call6), head1, "/reload must preserve frozen byte-0 system prompt");
    assert.equal(systemMessageCount(call6), 1);
    assert.equal(userMessageTexts(call6).filter((t) => t.includes("<pi_bots_update>")).length, allDeltas5.length, "/reload must not duplicate delivered deltas");

    // Malformed bot.json warns loudly, keeps frozen <pi_bots>, emits zero bogus delta, and recovers cleanly once fixed!
    const savedBotJson = readFileSync(bp.config, "utf8");
    writeFileSync(bp.config, "{corrupt-json", "utf8");
    await h.prompt("Turn 6b with corrupt bot.json");
    const call6b = h.calls.at(-1)!.context;
    assert.equal(collapsedHead(call6b), head1, "corrupt bot.json must keep frozen <pi_bots> intact");
    assert.equal(userMessageTexts(call6b).filter((t) => t.includes("<pi_bots_update>")).length, allDeltas5.length, "corrupt bot.json must emit zero bogus delta");
    assert.ok(h.notices.some((n) => n.level === "warning" && n.text.includes("unreadable")));
    writeFileSync(bp.config, savedBotJson, "utf8");

    // /tree navigation back to Turn 1 leaf keeps Turn 1's frozen <pi_bots> and re-delivers current disk delta cleanly!
    const preTreeLeafId = h.session().sessionManager.getLeafId()!;
    await h.session().navigateTree(turn1LeafId, { summarize: false });
    await h.prompt("Turn 6c on branched Turn 1");
    const call6c = h.calls.at(-1)!.context;
    assert.equal(collapsedHead(call6c), head1, "/tree branch keeps frozen byte-0 system prompt");
    assert.equal(systemMessageCount(call6c), 1);
    const deltas6c = userMessageTexts(call6c).filter((t) => t.includes("<pi_bots_update>"));
    assert.equal(deltas6c.length, 1, "branched Turn 1 receives one fresh coalesced delta for current disk state");
    assert.match(deltas6c[0]!, /Updated memory v2\./);
    // Navigate back to the full main branch before compaction test.
    await h.session().navigateTree(preTreeLeafId, { summarize: false });

    // Real compaction refreshes <pi_bots> cleanly to latest disk state with ZERO redundant delta!
    await h.session().compact();
    await h.prompt("Turn 7 post-compaction");
    const call7 = h.calls.at(-1)!.context;
    const headPostCompact = collapsedHead(call7);
    assert.notEqual(headPostCompact, head1, "compaction refreshes <pi_bots> to latest disk state");
    assert.match(headPostCompact, /Updated memory v2\./);
    assert.match(headPostCompact, /Updated shared memory v2\./);
    assert.match(headPostCompact, /Updated bot instruction v2\./);
    assert.match(headPostCompact, /Stay sharp\./);
    assert.match(headPostCompact, /t-check.*Checks health\./);
    assert.equal(
      userMessageTexts(call7).filter((t) => t.includes("<pi_bots_update>")).length,
      0,
      "post-compaction Turn 1 carries zero redundant tail deltas",
    );

    // Post-compaction Turn 2 stays frozen byte-for-byte with Turn 1!
    await h.prompt("Turn 8 post-compaction unchanged");
    const call8 = h.calls.at(-1)!.context;
    assert.equal(collapsedHead(call8), headPostCompact, "post-compaction consecutive turns stay byte-identical");
    assert.equal(userMessageTexts(call8).filter((t) => t.includes("<pi_bots_update>")).length, 0);

    // Post-compaction edit keeps refreshed <pi_bots> frozen and emits ONE new tail delta!
    writeFileSync(bp.memory, "", "utf8");
    await h.prompt("Turn 9 post-compaction clear MEMORY");
    const call9 = h.calls.at(-1)!.context;
    assert.equal(collapsedHead(call9), headPostCompact, "post-compaction edit keeps refreshed <pi_bots> frozen");
    const deltas9 = userMessageTexts(call9).filter((t) => t.includes("<pi_bots_update>"));
    assert.equal(deltas9.length, 1);
    assert.match(deltas9[0]!, /<bot_memory>[\s\S]*empty/i, "clearing MEMORY.md emits explicit empty-state marker");

    // Closing and reopening via actual /resume_bot command preserves the post-compaction frozen <pi_bots> and delivers offline edits once!
    await h.dispose();
    writeFileSync(bp.memory, "Offline edit v3.", "utf8");
    const h2 = await createBotHarness({ agentDir, workspace });
    try {
      await h2.prompt("/resume_bot cachebot");
      assert.equal(h2.session().sessionFile, bp.session, "/resume_bot switched into cachebot's session.jsonl");
      await h2.prompt("Turn 10 after reopen");
      const call10 = h2.calls.at(-1)!.context;
      assert.equal(collapsedHead(call10), headPostCompact, "/resume_bot reopen must preserve frozen byte-0 system prompt");
      const deltas10 = userMessageTexts(call10).filter((t) => t.includes("<pi_bots_update>"));
      assert.equal(deltas10.length, 2, "offline edit delivered once after reopen");
      assert.match(deltas10[1]!, /Offline edit v3\./);

      await h2.prompt("Turn 11 unchanged after reopen");
      const call11 = h2.calls.at(-1)!.context;
      assert.equal(collapsedHead(call11), headPostCompact);
      assert.equal(userMessageTexts(call11).filter((t) => t.includes("<pi_bots_update>")).length, 2, "no duplicate delta after reopen");
    } finally {
      await h2.dispose();
    }
  } finally {
    await h.dispose().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});
