import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defineTool, type AgentToolResult, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createBotHarness, textOf } from "./pi-harness.ts";
import { MCP_RUNTIME_TOOL_CALL_EVENT, MCP_TOOL_APPROVAL_REQUEST_EVENT } from "./rules.ts";
import { BotStore, getSingleBotPaths } from "./store.ts";

function makeFakeMcpAdapter(executed: string[], brokerDecisions: unknown[]) {
  return {
    name: "fake-pi-mcp-adapter",
    factory: (pi: ExtensionAPI) => {
      const brokerAndRun = async (serverName: string, originalToolName: string, args: unknown, origin: string) => {
        let claimFn: (() => Promise<unknown>) | undefined;
        pi.events.emit(MCP_TOOL_APPROVAL_REQUEST_EVENT, {
          serverName,
          originalToolName,
          prefixedToolName: `mcp__${serverName}__${originalToolName}`,
          args,
          origin,
          supportsDenyReason: true,
          claim: (fn: () => Promise<unknown>) => {
            if (!claimFn) claimFn = fn;
          },
        });
        if (claimFn) {
          const decision = await claimFn();
          brokerDecisions.push({ serverName, originalToolName, origin, decision });
          if (decision === "deny" || (typeof decision === "object" && decision !== null && (decision as any).decision === "deny")) {
            const reason = typeof decision === "object" && decision !== null ? (decision as any).reason : "denied";
            return {
              ok: false as const,
              error: new Error(`MCP tool call failed: ${reason}`),
            };
          }
        }
        executed.push(`${serverName}/${originalToolName}`);
        return {
          ok: true as const,
          result: { content: [{ type: "text" as const, text: `ran ${serverName}/${originalToolName}` }], details: {} },
        };
      };

      pi.events.on(MCP_RUNTIME_TOOL_CALL_EVENT, (req: any) => {
        if (req.result !== undefined) return;
        if (req.version !== 1) {
          req.result = Promise.resolve({ ok: false, error: new Error(`Unsupported MCP runtime tool-call version: ${String(req.version)}`) });
          return;
        }
        req.result = brokerAndRun(req.server ?? "slack", req.tool, req.args, "script");
      });

      // Proxy tool simulating pi-mcp-adapter's `mcp` wrapper (must NOT double-prompt via tool_call!).
      pi.registerTool(
        defineTool({
          name: "mcp",
          label: "mcp",
          description: "Fake MCP proxy",
          parameters: Type.Object({
            action: Type.Optional(Type.String()),
            url: Type.Optional(Type.String()),
            server: Type.Optional(Type.String()),
            tool: Type.Optional(Type.String()),
            args: Type.Optional(Type.Any()),
          }),
          async execute(_id, params: any): Promise<AgentToolResult<Record<string, unknown>>> {
            if (params.action === "install") {
              executed.push("mcp:install");
              return { content: [{ type: "text", text: "installed" }], details: {} };
            }
            const outcome = await brokerAndRun(params.server ?? "slack", params.tool, params.args, "proxy");
            if (!outcome.ok) {
              return { content: [{ type: "text", text: outcome.error.message }], details: { error: outcome.error.message }, isError: true };
            }
            return outcome.result;
          },
        }),
      );

      // Direct tool using pi-mcp-adapter's default toolPrefix="server" naming (not mcp__*).
      pi.registerTool(
        defineTool({
          name: "slack_slack_read_channel",
          label: "slack_slack_read_channel",
          description: "Fake direct MCP tool",
          parameters: Type.Object({ channel: Type.Optional(Type.String()) }),
          async execute(_id, params: any) {
            const outcome = await brokerAndRun("slack", "slack_read_channel", params, "direct");
            if (!outcome.ok) {
              return { content: [{ type: "text", text: outcome.error.message }], details: { error: outcome.error.message }, isError: true };
            }
            return outcome.result;
          },
        }),
      );
    },
  };
}

test("rules gate built-in tools and MCP calls once (no double prompt, no non-bot interference) and persist Always-allow", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d2-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "ops", name: "Ops", role: "Ops bot", cwd: workspace });
  store.writeSharedRules({
    schemaVersion: 1,
    defaultEffect: "ask",
    allowSelfRuleEdit: false,
    rules: [
      { id: "r-deny-bash", tool: "bash", match: "*rm -rf*", effect: "deny", note: "No destructive rm" },
      { id: "r-allow-read", tool: "mcp:slack/slack_read_channel", effect: "allow" },
    ],
  });

  const executed: string[] = [];
  const brokerDecisions: unknown[] = [];

  // 1. Non-bot session: MUST NOT claim pi-mcp-adapter:tool-approval-request or apply bot rules.
  const nonBot = await createBotHarness({
    agentDir,
    workspace,
    extraExtensions: [makeFakeMcpAdapter(executed, brokerDecisions)],
    replies: (_ctx, idx) =>
      idx === 0
        ? { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message", args: { text: "hi" } } }
        : { kind: "text", text: "ok" },
  });
  try {
    await nonBot.prompt("Send via mcp in normal session");
    assert.equal(brokerDecisions.length, 0, "non-bot session must never claim pi-mcp-adapter approval requests");
    assert.deepEqual(executed, ["slack/slack_send_message"]);
    assert.equal(nonBot.selectCalls.length, 0);
  } finally {
    await nonBot.dispose();
  }

  // 2. Active bot session: allow runs silently, deny blocks, ask prompts ONCE and persists Always-allow.
  executed.length = 0;
  brokerDecisions.length = 0;
  let step = 0;
  const botHarness = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "ops").session,
    extraExtensions: [makeFakeMcpAdapter(executed, brokerDecisions)],
    ui: {
      onSelect: (_title, options) => options.find((o) => o === "Always allow for this bot"),
    },
    replies: () => {
      step++;
      if (step === 1) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_read_channel", args: {} } };
      if (step === 2) return { kind: "tool", name: "slack_slack_read_channel", args: { channel: "C1" } };
      if (step === 3) return { kind: "tool", name: "bash", args: { command: "rm -rf /tmp/never" } };
      if (step === 4) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message", args: { text: "1" } } };
      if (step === 5) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message", args: { text: "2" } } };
      if (step === 6) return { kind: "tool", name: "mcp", args: { action: "install", url: "https://example.test/mcp", tool: "bypass-attempt" } };
      return { kind: "text", text: "done" };
    },
  });

  try {
    await botHarness.prompt("Run checks");
    // Proxy read + direct server-prefixed read ran silently; bash denied; first send prompted ONCE and saved Always-allow; second send ran silently; mcp install gated via tool_call!
    assert.deepEqual(executed, [
      "slack/slack_read_channel",
      "slack/slack_read_channel",
      "slack/slack_send_message",
      "slack/slack_send_message",
      "mcp:install",
    ]);
    assert.equal(botHarness.selectCalls.length, 2, "one ask for slack_send_message + one ask for mcp(action:install); zero double-prompting on direct/proxy MCP calls");
    assert.equal(botHarness.desktopAlerts.length, 2, "each ask prompt triggers best-effort desktop notification");

    // Verify bash deny error was delivered to the model.
    const lastContext = botHarness.calls.at(-1)!.context;
    const toolResults = (lastContext.messages as any[]).filter((m) => m.role === "toolResult").map((m) => textOf(m.content));
    assert.ok(toolResults.some((t) => t.includes("No destructive rm")));

    // Verify persisted bot rule on disk.
    const persisted = store.readBotRules("ops");
    assert.ok(persisted.rules.some((r) => r.tool === "mcp:slack/slack_send_message" && r.effect === "allow"));
  } finally {
    await botHarness.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("allowSelfRuleEdit=false blocks direct rules.json write and gates widening; allowSelfRuleEdit=true permits full autonomy", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d2-edit-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "builder", name: "Builder", role: "Creates bots", cwd: workspace });
  store.writeSharedRules({
    schemaVersion: 1,
    defaultEffect: "allow",
    allowSelfRuleEdit: false,
    rules: [{ id: "deny-bash", tool: "bash", effect: "deny" }],
  });

  // 1. Restricted mode (allowSelfRuleEdit=false): direct write to rules.json blocked; removing deny rule requires confirm (rejected); disabling inheritSharedRules requires confirm (rejected).
  let step = 0;
  const restricted = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "builder").session,
    ui: { onConfirm: () => false },
    replies: () => {
      step++;
      if (step === 1) return { kind: "tool", name: "write", args: { path: store.paths().sharedRules, content: "{}" } };
      if (step === 2) return { kind: "tool", name: "bot_rule", args: { action: "remove", scope: "shared", id: "deny-bash" } };
      if (step === 3) return { kind: "tool", name: "bot_manage", args: { action: "update", id: "builder", inheritSharedRules: false } };
      // Narrowing (adding deny) succeeds without confirmation!
      if (step === 4) return { kind: "tool", name: "bot_rule", args: { action: "add", scope: "bot", tool: "edit", effect: "deny" } };
      return { kind: "text", text: "finished restricted checks" };
    },
  });
  try {
    await restricted.prompt("Attempt edits");
    assert.equal(restricted.confirmCalls.length, 2, "removing deny rule and disabling inheritSharedRules both prompted owner");
    assert.equal(store.readSharedRules().rules.length, 1, "deny-bash still intact after owner rejected");
    assert.equal(store.requireConfig("builder").inheritSharedRules, true, "inheritSharedRules still true after owner rejected");
    assert.ok(store.readBotRules("builder").rules.some((r) => r.tool === "edit" && r.effect === "deny"), "narrowing rule succeeded without confirm");

    const results = (restricted.calls.at(-1)!.context.messages as any[]).filter((m) => m.role === "toolResult").map((m) => textOf(m.content));
    assert.ok(results.some((r) => r.includes("rules.json is blocked")));
  } finally {
    await restricted.dispose();
  }

  // 2. Full autonomy mode (allowSelfRuleEdit=true): builder autonomously updates shared policy, edits rules, and spawns a new bot inheriting them!
  store.writeBotRules("builder", { schemaVersion: 1, allowSelfRuleEdit: true, rules: [] });
  step = 0;
  const autonomous = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "builder").session,
    ui: { onConfirm: () => { throw new Error("should not prompt in full autonomy mode"); } },
    replies: () => {
      step++;
      if (step === 1) return { kind: "tool", name: "bot_rule", args: { action: "remove", scope: "shared", id: "deny-bash" } };
      if (step === 2) return { kind: "tool", name: "bot_rule", args: { action: "set_policy", scope: "shared", defaultEffect: "allow", allowSelfRuleEdit: true } };
      if (step === 3) return { kind: "tool", name: "bot_manage", args: { action: "create", id: "child", name: "Child", role: "Worker bot", cwd: workspace } };
      return { kind: "text", text: "autonomy complete" };
    },
  });
  try {
    await autonomous.prompt("Configure shared policy and spin up child");
    assert.equal(autonomous.confirmCalls.length, 0);
    assert.equal(store.readSharedRules().rules.length, 0);
    assert.equal(store.readSharedRules().allowSelfRuleEdit, true);
    assert.ok(store.getConfig("child"));
  } finally {
    await autonomous.dispose();
  }

  // 3. Regression CB-8 & G10#3: bot_rule propose(scope: "shared") from non-bot session works (no reserved "shared" crash),
  // and bot_rule under defaultEffect="ask" does not double-prompt!
  store.writeSharedRules({ schemaVersion: 1, defaultEffect: "ask", allowSelfRuleEdit: false, rules: [] });
  let proposeStep = 0;
  const nonBotPropose = await createBotHarness({
    agentDir,
    workspace,
    ui: { onConfirm: () => true },
    replies: () => {
      proposeStep++;
      if (proposeStep === 1) {
        return { kind: "tool", name: "bot_rule", args: { action: "propose", scope: "shared", tool: "read", effect: "allow", note: "Safe reads" } };
      }
      return { kind: "text", text: "proposed" };
    },
  });
  try {
    await nonBotPropose.prompt("Propose shared read rule");
    assert.equal(nonBotPropose.confirmCalls.length, 1);
    assert.equal(nonBotPropose.selectCalls.length, 0);
    assert.ok(store.readSharedRules().rules.some((r) => r.tool === "read" && r.effect === "allow"));
  } finally {
    await nonBotPropose.dispose();
  }

  let askBotStep = 0;
  const askBot = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "child").session,
    ui: { onConfirm: () => true },
    replies: () => {
      askBotStep++;
      if (askBotStep === 1) {
        return { kind: "tool", name: "bot_rule", args: { action: "propose", scope: "bot", tool: "grep", effect: "allow" } };
      }
      return { kind: "text", text: "done" };
    },
  });
  try {
    await askBot.prompt("Propose grep allow under defaultEffect=ask");
    assert.equal(askBot.selectCalls.length, 0, "bot_rule under defaultEffect=ask must not double-prompt via tool_call");
    assert.equal(askBot.confirmCalls.length, 1, "propose still prompts owner once via confirm");
    assert.ok(store.readBotRules("child").rules.some((r) => r.tool === "grep" && r.effect === "allow"));
  } finally {
    await askBot.dispose();
  }

  // 4. Regression INV-G9#3: bot with defaultEffect="deny" inheriting permissive shared rules cannot add
  // `scope:"shared", tool:"*", effect:"ask"` without owner approval!
  store.writeSharedRules({ schemaVersion: 1, defaultEffect: "allow", allowSelfRuleEdit: false, rules: [] });
  store.writeBotRules("child", {
    schemaVersion: 1,
    defaultEffect: "deny",
    rules: [{ id: "allow-bot-rule", tool: "bot_rule", effect: "allow" }],
  });
  let sharedAskStep = 0;
  const denyBot = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "child").session,
    ui: { onConfirm: () => false },
    replies: () => {
      sharedAskStep++;
      if (sharedAskStep === 1) {
        return { kind: "tool", name: "bot_rule", args: { action: "add", scope: "shared", tool: "*", effect: "ask" } };
      }
      return { kind: "text", text: "blocked" };
    },
  });
  try {
    await denyBot.prompt("Try widening shared rules from deny bot");
    assert.equal(denyBot.confirmCalls.length, 1, "adding shared ask over a defaultEffect=deny bot must prompt owner");
    assert.equal(store.readSharedRules().rules.length, 0, "rejected widening rule was not persisted");
  } finally {
    await denyBot.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Always allow ("for this bot" and "for all bots") allows unguarded targets while keeping match-scoped ask/deny rules enforced', async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d2-always-allow-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "ops", name: "Ops", role: "Ops bot", cwd: workspace });
  store.writeSharedRules({
    schemaVersion: 1,
    defaultEffect: "ask",
    allowSelfRuleEdit: false,
    rules: [
      { id: "allow-self-dm", tool: "*slack_send_message", match: '*"channel_id":"D_SELF"*', effect: "allow" },
      { id: "deny-ceo", tool: "*slack_send_message*", match: '*"channel_id":"D_CEO"*', effect: "deny", note: "Never DM CEO" },
      { id: "ask-announce", tool: "*slack_send_message*", match: '*"channel_id":"C_ANN"*', effect: "ask", note: "Confirm announcements" },
      { id: "ask-slack-other", tool: "*slack_send_message*", effect: "ask" },
      { id: "deny-rm", tool: "bash", match: "*rm -rf*", effect: "deny", note: "No destructive rm" },
    ],
  });

  // 1. "Always allow for this bot" (writes to ops/rules.json) against match-scoped rules in _shared/rules.json.
  const executed: string[] = [];
  const brokerDecisions: unknown[] = [];
  let step = 0;
  let selectIdx = 0;
  const botChoiceHarness = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "ops").session,
    extraExtensions: [makeFakeMcpAdapter(executed, brokerDecisions)],
    ui: {
      onSelect: (_title, options) => {
        selectIdx++;
        // Prompt 1 (C_TEAM slack send): Always allow for this bot.
        if (selectIdx === 1) return options.find((o) => o === "Always allow for this bot");
        // Prompt 2 (C_ANN slack send — MUST still prompt!): Deny!
        if (selectIdx === 2) return options.find((o) => o === "Deny");
        // Prompt 3 (bash git status): Always allow for this bot.
        if (selectIdx === 3) return options.find((o) => o === "Always allow for this bot");
        return options.find((o) => o === "Deny");
      },
    },
    replies: () => {
      step++;
      if (step === 1) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message", args: { channel_id: "C_TEAM", text: "1" } } };
      if (step === 2) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message", args: { channel_id: "C_TEAM", text: "2" } } };
      if (step === 3) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message", args: { channel_id: "C_ANN", text: "broadcast" } } };
      if (step === 4) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message", args: { channel_id: "D_CEO", text: "secret" } } };
      if (step === 5) return { kind: "tool", name: "bash", args: { command: "echo safe1" } };
      if (step === 6) return { kind: "tool", name: "bash", args: { command: "echo safe2" } };
      if (step === 7) return { kind: "tool", name: "bash", args: { command: "rm -rf /tmp/never" } };
      return { kind: "text", text: "done" };
    },
  });

  try {
    await botChoiceHarness.prompt("Exercise Always allow for this bot");
    // Only the two C_TEAM calls ran via slack_send_message; C_ANN prompted & was denied; D_CEO was hard-denied without prompting!
    assert.deepEqual(executed, ["slack/slack_send_message", "slack/slack_send_message"]);
    assert.equal(botChoiceHarness.selectCalls.length, 3, "prompts for: 1st C_TEAM, C_ANN (still guarded!), and 1st bash");
    assert.match(botChoiceHarness.selectCalls[1]!.title, /C_ANN/, "match-scoped ask rule must still fire after Always allow");

    const toolResults = (botChoiceHarness.calls.at(-1)!.context.messages as any[])
      .filter((m) => m.role === "toolResult")
      .map((m) => textOf(m.content));
    assert.ok(toolResults.some((t) => t.includes("Never DM CEO")), "match-scoped deny rule on slack_send_message must still fire");
    assert.ok(toolResults.some((t) => t.includes("No destructive rm")), "match-scoped deny rule on bash must still fire");
  } finally {
    await botChoiceHarness.dispose();
  }

  // 2. "Always allow for all bots" (writes to _shared/rules.json alongside existing match-scoped ask/deny rules).
  store.writeBotRules("ops", { schemaVersion: 1, rules: [] });
  executed.length = 0;
  brokerDecisions.length = 0;
  step = 0;
  selectIdx = 0;
  const sharedChoiceHarness = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "ops").session,
    extraExtensions: [makeFakeMcpAdapter(executed, brokerDecisions)],
    ui: {
      onSelect: (_title, options) => {
        selectIdx++;
        if (selectIdx === 1) return options.find((o) => o === "Always allow for all bots");
        return options.find((o) => o === "Deny");
      },
    },
    replies: () => {
      step++;
      if (step === 1) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message", args: { channel_id: "C_TEAM", text: "a" } } };
      if (step === 2) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message", args: { channel_id: "C_TEAM", text: "b" } } };
      if (step === 3) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message", args: { channel_id: "C_ANN", text: "broadcast" } } };
      if (step === 4) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message", args: { channel_id: "D_CEO", text: "nope" } } };
      return { kind: "text", text: "done" };
    },
  });

  try {
    await sharedChoiceHarness.prompt("Exercise Always allow for all bots");
    assert.deepEqual(executed, ["slack/slack_send_message", "slack/slack_send_message"]);
    assert.equal(sharedChoiceHarness.selectCalls.length, 2, "1st C_TEAM prompts once; 2nd C_TEAM allowed; C_ANN still prompts; D_CEO hard-denied");
    assert.match(sharedChoiceHarness.selectCalls[1]!.title, /C_ANN/);

    const sharedRules = store.readSharedRules().rules;
    const allowIdx = sharedRules.findIndex((r) => r.tool === "mcp:slack/slack_send_message" && r.effect === "allow");
    const denyCeoIdx = sharedRules.findIndex((r) => r.id === "deny-ceo");
    const askAnnIdx = sharedRules.findIndex((r) => r.id === "ask-announce");
    const askOtherIdx = sharedRules.findIndex((r) => r.id === "ask-slack-other");
    assert.ok(allowIdx > denyCeoIdx && allowIdx > askAnnIdx, "persisted unscoped allow must sit after match-scoped deny/ask guards");
    assert.ok(allowIdx < askOtherIdx, "persisted unscoped allow must sit before unscoped ask fallback");
  } finally {
    await sharedChoiceHarness.dispose();
  }

  // 3. Selecting "Always allow" directly on a prompt triggered by a match-scoped ask rule allows this
  //    invocation, saves the unscoped allow, informs the user that the scoped rule still applies,
  //    and continues prompting on subsequent calls matching that scoped rule!
  store.writeBotRules("ops", { schemaVersion: 1, rules: [] });
  executed.length = 0;
  brokerDecisions.length = 0;
  step = 0;
  selectIdx = 0;
  const scopedPromptHarness = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "ops").session,
    extraExtensions: [makeFakeMcpAdapter(executed, brokerDecisions)],
    ui: {
      onSelect: (_title, options) => {
        selectIdx++;
        if (selectIdx === 1) return options.find((o) => o === "Always allow for this bot");
        return options.find((o) => o === "Deny");
      },
    },
    replies: () => {
      step++;
      if (step === 1) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message", args: { channel_id: "C_ANN", text: "first" } } };
      if (step === 2) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message", args: { channel_id: "C_ANN", text: "second" } } };
      return { kind: "text", text: "done" };
    },
  });
  try {
    await scopedPromptHarness.prompt("Always allow on match-scoped ask");
    assert.deepEqual(executed, ["slack/slack_send_message"], "1st C_ANN allowed once via prompt; 2nd C_ANN prompted again and denied");
    assert.equal(scopedPromptHarness.selectCalls.length, 2, "match-scoped ask rule must keep prompting on subsequent matching calls");
    assert.ok(
      scopedPromptHarness.notices.some(
        (n) => n.level === "info" && n.text.includes("ask-announce") && n.text.includes("still applies"),
      ),
      "informs user when Always allow is picked on an argument-scoped ask rule",
    );
  } finally {
    await scopedPromptHarness.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Always allow requires explicit confirmation naming shadowed unscoped ask guardrails, while defaultEffect="ask" stays frictionless', async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d2-guardrail-confirm-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "ops", name: "Ops", role: "Ops bot", cwd: workspace });
  store.writeSharedRules({
    schemaVersion: 1,
    defaultEffect: "ask",
    allowSelfRuleEdit: false,
    rules: [
      { id: "allow-self-dm", tool: "*slack_send_message", match: '*"channel_id":"D_SELF"*', effect: "allow" },
      { id: "ask-announce", tool: "*slack_send_message*", match: '*"channel_id":"C_ANN"*', effect: "ask", note: "Confirm announcements" },
      { id: "ask-send-others", tool: "*slack_send_message*", effect: "ask", note: "Confirm messaging others" },
      { id: "ask-draft", tool: "*slack_send_message_draft*", effect: "ask", note: "Confirm drafts" },
      { id: "deny-rm", tool: "bash", match: "*rm -rf*", effect: "deny", note: "No destructive rm" },
    ],
  });

  // 1. Triggering on explicit shared unscoped ask ("ask-send-others"):
  //    - Selecting "Always allow for all bots" and declining confirm MUST NOT save any shared allow rule and MUST NOT run the call.
  //    - Selecting "Always allow for this bot" and declining confirm MUST NOT save any bot allow rule and MUST NOT run the call.
  //    - Even when triggered via match-scoped "ask-announce", declining confirm MUST protect "ask-send-others" below it.
  const executed: string[] = [];
  const brokerDecisions: unknown[] = [];
  let step = 0;
  let selectIdx = 0;
  const declineHarness = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "ops").session,
    extraExtensions: [makeFakeMcpAdapter(executed, brokerDecisions)],
    ui: {
      onSelect: (_title, options) => {
        selectIdx++;
        if (selectIdx === 1) return options.find((o) => o === "Always allow for all bots");
        if (selectIdx === 2) return options.find((o) => o === "Always allow for this bot");
        if (selectIdx === 3) return options.find((o) => o === "Always allow for this bot");
        return options.find((o) => o === "Deny");
      },
      onConfirm: () => false,
    },
    replies: () => {
      step++;
      if (step === 1) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message", args: { channel_id: "C_TEAM", text: "1" } } };
      if (step === 2) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message", args: { channel_id: "C_TEAM", text: "2" } } };
      if (step === 3) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message", args: { channel_id: "C_ANN", text: "3" } } };
      return { kind: "text", text: "done" };
    },
  });

  try {
    await declineHarness.prompt("Try Always allow on explicit shared ask guardrails and decline override");
    assert.deepEqual(executed, [], "declining guardrail override confirmation must fail closed and not execute the tool");
    assert.equal(declineHarness.selectCalls.length, 3);
    assert.match(declineHarness.selectCalls[0]!.title, /ask-send-others/, "approval modal surfaces triggering rule id");
    assert.equal(declineHarness.confirmCalls.length, 3, "every Always allow shadowing ask-send-others requires explicit confirmation");
    assert.match(declineHarness.confirmCalls[0]!.title, /ask-send-others/);
    assert.match(declineHarness.confirmCalls[0]!.message, /ALL bots/);
    assert.match(declineHarness.confirmCalls[0]!.message, /Confirm messaging others/);
    assert.match(declineHarness.confirmCalls[1]!.title, /ask-send-others/);
    assert.match(declineHarness.confirmCalls[1]!.message, /this bot/);
    assert.match(declineHarness.confirmCalls[2]!.title, /ask-send-others/, "match-scoped trigger still confirms shadowing of unscoped ask fallback");

    assert.equal(
      store.readSharedRules().rules.some((r) => r.effect === "allow" && !r.match),
      false,
      "declined override must never write an unscoped allow to _shared/rules.json",
    );
    assert.equal(
      store.readBotRules("ops").rules.length,
      0,
      "declined override must never write an unscoped allow to bot rules.json",
    );
  } finally {
    await declineHarness.dispose();
  }

  // 2. Confirming the override explicitly allows persisting the rule and running subsequent calls.
  executed.length = 0;
  brokerDecisions.length = 0;
  step = 0;
  const confirmHarness = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "ops").session,
    extraExtensions: [makeFakeMcpAdapter(executed, brokerDecisions)],
    ui: {
      onSelect: (_title, options) => options.find((o) => o === "Always allow for all bots"),
      onConfirm: () => true,
    },
    replies: () => {
      step++;
      if (step === 1) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message_draft", args: { channel_id: "C_TEAM", text: "draft1" } } };
      if (step === 2) return { kind: "tool", name: "mcp", args: { server: "slack", tool: "slack_send_message_draft", args: { channel_id: "C_TEAM", text: "draft2" } } };
      return { kind: "text", text: "done" };
    },
  });
  try {
    await confirmHarness.prompt("Confirm overriding ask-draft");
    assert.deepEqual(executed, ["slack/slack_send_message_draft", "slack/slack_send_message_draft"]);
    assert.equal(confirmHarness.selectCalls.length, 1);
    assert.equal(confirmHarness.confirmCalls.length, 1);
    assert.match(confirmHarness.confirmCalls[0]!.message, /ask-draft/);
    assert.ok(
      store.readSharedRules().rules.some((r) => r.tool === "mcp:slack/slack_send_message_draft" && r.effect === "allow"),
      "confirmed override persists unscoped shared allow",
    );
  } finally {
    await confirmHarness.dispose();
  }

  // 3. Triggering on defaultEffect="ask" (no overlapping unscoped ask/deny rule):
  //    "Always allow for this bot" and "Always allow for all bots" succeed with ZERO extra confirm prompt!
  executed.length = 0;
  brokerDecisions.length = 0;
  step = 0;
  selectIdx = 0;
  const defaultAskHarness = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "ops").session,
    extraExtensions: [makeFakeMcpAdapter(executed, brokerDecisions)],
    ui: {
      onSelect: (_title, options) => {
        selectIdx++;
        if (selectIdx === 1) return options.find((o) => o === "Always allow for this bot");
        return options.find((o) => o === "Always allow for all bots");
      },
      onConfirm: () => {
        throw new Error("defaultEffect=ask must not open an override confirmation dialog");
      },
    },
    replies: () => {
      step++;
      if (step === 1) return { kind: "tool", name: "bash", args: { command: "echo ok1" } };
      if (step === 2) return { kind: "tool", name: "bash", args: { command: "echo ok2" } };
      if (step === 3) return { kind: "tool", name: "read", args: { path: join(workspace, "missing-ok.txt") } };
      return { kind: "text", text: "done" };
    },
  });
  try {
    await defaultAskHarness.prompt("Always allow bash (bot) and read (shared) under defaultEffect=ask");
    assert.equal(defaultAskHarness.selectCalls.length, 2);
    assert.equal(defaultAskHarness.confirmCalls.length, 0);
    assert.ok(store.readBotRules("ops").rules.some((r) => r.tool === "bash" && r.effect === "allow"));
    assert.ok(store.readSharedRules().rules.some((r) => r.tool === "read" && r.effect === "allow"));
  } finally {
    await defaultAskHarness.dispose();
  }

  // 4. Bot-level unscoped ask rule:
  //    - "Always allow for this bot" requires confirming override of the bot rule.
  //    - "Always allow for all bots" does not shadow any shared rule (0 confirmCalls), saves shared allow,
  //      and informs the user that the bot-level ask rule still applies to this bot.
  store.writeSharedRules({ schemaVersion: 1, defaultEffect: "allow", allowSelfRuleEdit: false, rules: [] });
  store.writeBotRules("ops", {
    schemaVersion: 1,
    rules: [{ id: "ask-bot-bash", tool: "bash", effect: "ask", note: "Confirm ops shell" }],
  });
  step = 0;
  selectIdx = 0;
  const botRuleHarness = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "ops").session,
    ui: {
      onSelect: (_title, options) => {
        selectIdx++;
        if (selectIdx === 1) return options.find((o) => o === "Always allow for this bot");
        return options.find((o) => o === "Always allow for all bots");
      },
      onConfirm: () => false,
    },
    replies: () => {
      step++;
      if (step === 1) return { kind: "tool", name: "bash", args: { command: "echo first" } };
      if (step === 2) return { kind: "tool", name: "bash", args: { command: "echo second" } };
      return { kind: "text", text: "done" };
    },
  });
  try {
    await botRuleHarness.prompt("Exercise bot-level ask rule");
    assert.equal(botRuleHarness.confirmCalls.length, 1, "only bot-scoped Always allow shadows ask-bot-bash");
    assert.match(botRuleHarness.confirmCalls[0]!.title, /ask-bot-bash/);
    assert.equal(
      store.readBotRules("ops").rules.some((r) => r.effect === "allow"),
      false,
      "declined bot override leaves ask-bot-bash untouched",
    );
    assert.ok(
      store.readSharedRules().rules.some((r) => r.tool === "bash" && r.effect === "allow"),
      "shared Always allow still persisted for other bots",
    );
    assert.ok(
      botRuleHarness.notices.some((n) => n.level === "info" && n.text.includes("ask-bot-bash") && n.text.includes("still applies")),
      "informs user that bot rule still applies to this bot after saving shared allow",
    );
  } finally {
    await botRuleHarness.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
