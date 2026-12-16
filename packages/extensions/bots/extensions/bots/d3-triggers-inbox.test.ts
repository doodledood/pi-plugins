import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBotHarness, systemText, textOf, waitUntil } from "./pi-harness.ts";
import { MCP_RUNTIME_TOOL_CALL_EVENT, MCP_TOOL_APPROVAL_REQUEST_EVENT } from "./rules.ts";
import { BotStore, getSingleBotPaths } from "./store.ts";
import type { TriggerScheduler } from "./triggers.ts";

test("command triggers (exit & changed SHA-256), cross-session reload, run_now target guard, and sleep-jump skip", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-cmd-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "watcher", name: "Watcher", role: "Polls state", cwd: workspace });
  store.createBot({ id: "other", name: "Other", role: "Peer", cwd: workspace });

  const stateFile = join(workspace, "status.txt");
  writeFileSync(stateFile, "v1\n", "utf8");

  let fakeNow = 1_750_000_000_000;
  let scheduler: TriggerScheduler | undefined;
  let step = 0;

  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "watcher").session,
    overrides: {
      now: () => fakeNow,
      triggerTickMs: 60_000, // drive ticks deterministically via scheduler.tick()
      onScheduler: (s) => {
        scheduler = s;
      },
    },
    replies: () => {
      step++;
      if (step === 1) {
        return {
          kind: "tool",
          name: "bot_trigger",
          args: {
            action: "add",
            id: "check-file",
            kind: "command",
            intervalMs: 1_000,
            mode: "changed",
            command: `cat "${stateFile}"`,
            prompt: "Status file changed:",
          },
        };
      }
      if (step === 2) {
        // Cross-bot run_now must be refused cleanly (cannot hijack calling session).
        return {
          kind: "tool",
          name: "bot_trigger",
          args: { action: "run_now", bot: "other", id: "anything" },
        };
      }
      return { kind: "text", text: "acknowledged" };
    },
  });

  try {
    await h.prompt("Setup trigger");
    assert.ok(scheduler);
    const callsAfterSetup = h.calls.length;

    // First run_now sees "v1" -> wakes bot (+1 model call).
    const r1 = await scheduler!.runNow("check-file");
    assert.equal(r1.outcome, "woke");
    await waitUntil(() => h.calls.length === callsAfterSetup + 1);

    // Second run_now sees unchanged "v1" -> skipped (0 model turns!).
    const r2 = await scheduler!.runNow("check-file");
    assert.equal(r2.outcome, "skipped");
    assert.equal(r2.detail, "unchanged");
    assert.equal(h.calls.length, callsAfterSetup + 1, "unchanged output spends zero model turns");

    // Mutate file to "v2" -> wakes bot (+1 model call).
    writeFileSync(stateFile, "v2\n", "utf8");
    const r3 = await scheduler!.runNow("check-file");
    assert.equal(r3.outcome, "woke");
    await waitUntil(() => h.calls.length === callsAfterSetup + 2);

    // Cross-session bot.json edit (e.g. by builder bot) adds an interval trigger -> picked up on tick.
    const cfg = store.requireConfig("watcher");
    cfg.triggers.push({
      id: "ext-interval",
      kind: "interval",
      enabled: true,
      intervalMs: 2_000,
      prompt: "External interval ping",
    });
    store.saveBotConfig(cfg);
    await scheduler!.tick(); // syncs new trigger
    // Simulate a 2-hour Mac sleep jump (>60s) -> skips missed slots without firing!
    fakeNow += 2 * 60 * 60 * 1000;
    await scheduler!.tick();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.calls.length, callsAfterSetup + 2, "sleep jump must not storm-replay missed slots");

    // Regression CB-5: shortening an existing trigger's interval reschedules immediately!
    const cfg2 = store.requireConfig("watcher");
    const extIdx = cfg2.triggers.findIndex((t) => t.id === "ext-interval");
    cfg2.triggers[extIdx] = { id: "ext-interval", kind: "interval", enabled: true, intervalMs: 500, prompt: "Fast ping" };
    store.saveBotConfig(cfg2);
    scheduler!.reload();
    fakeNow += 600;
    await scheduler!.tick();
    await waitUntil(() => h.calls.length >= callsAfterSetup + 3);

    // Regression CB-6: mode="changed" treats exit 1 as error; mode="exit" treats exit 1 as skipped (0 turns) & exit 0 as woke!
    const cfg3 = store.requireConfig("watcher");
    cfg3.triggers.push(
      { id: "changed-fail", kind: "command", enabled: true, intervalMs: 60_000, mode: "changed", command: "exit 1" },
      { id: "exit-quiet", kind: "command", enabled: true, intervalMs: 60_000, mode: "exit", command: "exit 1" },
      { id: "exit-wake", kind: "command", enabled: true, intervalMs: 60_000, mode: "exit", command: "echo READY" },
    );
    store.saveBotConfig(cfg3);
    const failRes = await scheduler!.runNow("changed-fail");
    assert.equal(failRes.outcome, "error", "mode=changed must treat exit 1 as error, not silent skip");
    const callsBeforeExit = h.calls.length;
    const quietExit = await scheduler!.runNow("exit-quiet");
    assert.equal(quietExit.outcome, "skipped");
    assert.equal(h.calls.length, callsBeforeExit, "mode=exit exit 1 spends 0 model turns");
    const wakeExit = await scheduler!.runNow("exit-wake");
    assert.equal(wakeExit.outcome, "woke");
    await waitUntil(() => h.calls.length === callsBeforeExit + 1);

    // Regression CB-4: corrupt bot.json during tick() warns cleanly instead of crashing with unhandled rejection!
    writeFileSync(getSingleBotPaths(agentDir, "watcher").config, "{broken-json", "utf8");
    await new Promise((r) => setTimeout(r, 15));
    await scheduler!.tick();
    assert.ok(h.notices.some((n) => n.level === "warning" && n.text.includes("Could not reload triggers")));

    // Confirm cross-bot run_now refusal was returned to model.
    const toolTexts = (h.calls[callsAfterSetup - 1]!.context.messages as any[])
      .filter((m) => m.role === "toolResult")
      .map((m) => textOf(m.content));
    assert.ok(toolTexts.some((t) => t.includes("Cannot run_now trigger")));
  } finally {
    await h.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test(".mjs trigger: zero-token MCP call + origin:script policy + spill file + mtime reload + single-flight + 5-error pause", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-mjs-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "poller", name: "Poller", role: "Polls MCP", cwd: workspace });
  store.writeSharedRules({
    schemaVersion: 1,
    defaultEffect: "ask",
    allowSelfRuleEdit: false,
    rules: [{ id: "allow-read", tool: "mcp:tracker/list_issues", effect: "allow" }],
  });

  const spillPath = join(root, "spill-output.txt");
  writeFileSync(spillPath, "SPILL_PAYLOAD_ISSUE_42", "utf8");
  const mcpCalls: string[] = [];

  const fakeAdapter = {
    name: "fake-adapter",
    factory: (pi: ExtensionAPI) => {
      pi.events.on(MCP_RUNTIME_TOOL_CALL_EVENT, (req: any) => {
        if (req.result !== undefined) return;
        if (req.version !== 1) {
          req.result = Promise.resolve({ ok: false, error: new Error(`Unsupported version: ${String(req.version)}`) });
          return;
        }
        const server = req.server ?? "tracker";
        const tool = String(req.tool);
        req.result = (async () => {
          let claimFn: (() => Promise<unknown>) | undefined;
          pi.events.emit(MCP_TOOL_APPROVAL_REQUEST_EVENT, {
            serverName: server,
            originalToolName: tool,
            args: req.args,
            origin: "script",
            supportsDenyReason: true,
            claim: (fn: () => Promise<unknown>) => {
              if (!claimFn) claimFn = fn;
            },
          });
          if (claimFn) {
            const decision = await claimFn();
            if (decision === "deny" || (typeof decision === "object" && decision !== null && (decision as any).decision === "deny")) {
              const reason = typeof decision === "object" && decision !== null ? (decision as any).reason : "denied";
              return { ok: false, error: new Error(`MCP tool call failed: ${reason}`) };
            }
          }
          mcpCalls.push(`${server}/${tool}`);
          if (req.args?.spill) {
            return {
              ok: true,
              result: {
                content: [{ type: "text", text: "truncated preview" }],
                details: { outputGuard: { truncated: true, fullOutputPath: spillPath } },
              },
            };
          }
          return { ok: true, result: { content: [{ type: "text", text: req.args?.empty ? "" : "NEW_EVENT" }], details: {} } };
        })();
      });
    },
  };

  const bp = getSingleBotPaths(agentDir, "poller");
  const scriptPath = join(bp.triggersDir, "poll.mjs");
  // Version 1: calls allowed MCP with empty=true -> does NOT emit (0 model turns).
  writeFileSync(
    scriptPath,
    `export default async function(ctx) {
      const text = await ctx.mcp.call("list_issues", { empty: true }, "tracker");
      ctx.saveState({ runs: (ctx.state.runs ?? 0) + 1 });
      if (text) ctx.emit(text);
    }\n`,
    "utf8",
  );

  // Script 2: tries an unallowed MCP ("ask" under defaultEffect=ask) -> fails closed with actionable error, no UI modal!
  const askScriptPath = join(bp.triggersDir, "ask-fail.mjs");
  writeFileSync(
    askScriptPath,
    `export default async function(ctx) {
      await ctx.mcp.call("delete_issue", {}, "tracker");
      ctx.emit("should never reach");
    }\n`,
    "utf8",
  );

  // Script 3: slow single-flight test.
  const slowScriptPath = join(bp.triggersDir, "slow.mjs");
  writeFileSync(
    slowScriptPath,
    `export default async function(ctx) {
      await new Promise((r) => setTimeout(r, 120));
      ctx.emit("slow done");
    }\n`,
    "utf8",
  );

  const cfg = store.requireConfig("poller");
  cfg.triggers.push(
    { id: "mcp-poll", kind: "script", enabled: true, intervalMs: 60_000, scriptPath: "poll.mjs" },
    { id: "mcp-ask", kind: "script", enabled: true, intervalMs: 60_000, scriptPath: "ask-fail.mjs", pauseAfterErrors: 5 },
    { id: "slow-t", kind: "script", enabled: true, intervalMs: 60_000, scriptPath: "slow.mjs" },
  );
  store.saveBotConfig(cfg);

  let scheduler: TriggerScheduler | undefined;
  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    extraExtensions: [fakeAdapter],
    overrides: {
      triggerTickMs: 60_000,
      onScheduler: (s) => {
        scheduler = s;
      },
    },
  });

  try {
    assert.ok(scheduler);
    // 1. Quiet tick: calls MCP, saves state, emits nothing -> 0 model turns!
    const quiet = await scheduler!.runNow("mcp-poll");
    assert.equal(quiet.outcome, "skipped");
    assert.equal(mcpCalls.length, 1);
    assert.equal(h.calls.length, 0, "quiet .mjs trigger spends zero model turns");
    assert.equal(store.readTriggerState("poller", "mcp-poll").scriptState?.runs, 1);

    // 2. Live-edit poll.mjs (bump mtime) to read truncated spill file and emit -> wakes bot with FULL spill content!
    await new Promise((r) => setTimeout(r, 20));
    writeFileSync(
      scriptPath,
      `export default async function(ctx) {
        const full = await ctx.mcp.call("list_issues", { spill: true }, "tracker");
        ctx.emit("GOT:" + full);
      }\n`,
      "utf8",
    );
    const woke = await scheduler!.runNow("mcp-poll");
    assert.equal(woke.outcome, "woke");
    await waitUntil(() => h.calls.length === 1);
    const lastPrompt = textOf((h.calls[0]!.context.messages as any[]).at(-1)?.content);
    assert.match(lastPrompt, /GOT:SPILL_PAYLOAD_ISSUE_42/, "spill file read whole and mtime edit reloaded live");

    // 3. origin:"script" ask rule fails closed (0 select modals!) and 5 consecutive errors auto-pause with desktop alert.
    const askRes = await scheduler!.runNow("mcp-ask");
    assert.equal(askRes.outcome, "error");
    assert.match(askRes.detail ?? "", /background triggers cannot open approval prompts/i);
    assert.equal(h.selectCalls.length, 0, "origin:script ask must never block on interactive select modal");

    // Drive 5 consecutive errors on a dedicated error bot to assert 5-error auto-pause cleanly.
    store.createBot({ id: "errbot", name: "ErrBot", role: "Tests backoff", cwd: workspace });
    const errBp = getSingleBotPaths(agentDir, "errbot");
    writeFileSync(
      join(errBp.triggersDir, "boom.mjs"),
      `export default async function(ctx) { ctx.emit("unsent"); throw new Error("boom"); }\n`,
      "utf8",
    );
    const errCfg = store.requireConfig("errbot");
    errCfg.triggers.push({ id: "boom", kind: "script", enabled: true, intervalMs: 500, scriptPath: "boom.mjs", pauseAfterErrors: 5 });
    store.saveBotConfig(errCfg);
    let errSched: TriggerScheduler | undefined;
    let errClock = 1_800_000_000_000;
    const h2 = await createBotHarness({
      agentDir,
      workspace,
      sessionFile: errBp.session,
      overrides: {
        now: () => errClock,
        triggerTickMs: 60_000,
        onScheduler: (s) => {
          errSched = s;
        },
      },
    });
    try {
      for (let i = 0; i < 5; i++) {
        errClock += 600;
        await errSched!.tick();
        await waitUntil(() => store.readTriggerState("errbot", "boom").errorStreak >= i + 1);
      }
      const boomState = store.readTriggerState("errbot", "boom");
      assert.equal(boomState.pausedForErrors, true, "pauses after 5 consecutive errors");
      await waitUntil(() => h2.calls.length === 1);
      const errPrompts = () => h2.calls.map((c) => textOf((c.context.messages as any[]).at(-1)?.content));
      assert.ok(
        errPrompts().every((p) => !p.includes("unsent")),
        "throwing script aborts buffered emits",
      );
      assert.match(errPrompts()[0] ?? "", /Trigger "boom" entered error backoff/, "entering pausedForErrors wakes the bot once");
      assert.ok(h2.desktopAlerts.some((a) => a.title.includes("trigger paused")));
      assert.equal(h2.statuses.get("pi-bots"), "bot:ErrBot · 1 paused", "status badge flags paused trigger count");

      // Recover script and verify runNow unpauses AND reschedules subsequent scheduled ticks (OR-4 regression)!
      await new Promise((r) => setTimeout(r, 20));
      writeFileSync(join(errBp.triggersDir, "boom.mjs"), `export default async function(ctx) { ctx.emit("RECOVERED"); }\n`, "utf8");
      const recRes = await errSched!.runNow("boom");
      assert.equal(recRes.outcome, "woke");
      await waitUntil(() => errPrompts().filter((p) => p.includes("RECOVERED")).length === 1);
      errClock += 600;
      await errSched!.tick();
      await waitUntil(() => errPrompts().filter((p) => p.includes("RECOVERED")).length === 2, 3000);
    } finally {
      await h2.dispose();
    }

    // 4. Single-flight: second concurrent runNow while slow-t is in flight skips cleanly.
    const p1 = scheduler!.runNow("slow-t");
    const p2 = scheduler!.runNow("slow-t");
    const [res1, res2] = await Promise.all([p1, p2]);
    assert.equal(res1.outcome, "woke");
    assert.equal(res2.outcome, "skipped");
    assert.equal(res2.detail, "already in flight");
  } finally {
    await h.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("two-way bot_message: uninterrupted >10-turn live ping-pong (INV-G6), offline catch-up, and non-bot sender", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-msg-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "alice", name: "Alice", role: "Bot A", cwd: workspace });
  store.createBot({ id: "bob", name: "Bob", role: "Bot B", cwd: workspace });
  store.createBot({ id: "charlie", name: "Charlie", role: "Offline Bot C", cwd: workspace });

  // Alternating >10 messages between live Alice and live Bob with zero artificial cutoff!
  let exchanged = 0;
  const maxExchanges = 12;

  const alice = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "alice").session,
    overrides: { lockDeps: { instanceId: "alice-inst" }, inboxPollMs: 30, triggerTickMs: 60_000 },
    replies: (ctx) => {
      const last = textOf((ctx.messages as any[]).at(-1)?.content);
      if (last.includes("Start ping-pong") || (last.includes("from Bob") && exchanged < maxExchanges)) {
        exchanged++;
        return { kind: "tool", name: "bot_message", args: { to: "bob", message: `turn-${exchanged}`, replyTo: `r-${exchanged}` } };
      }
      return { kind: "text", text: "alice-done" };
    },
  });

  const bob = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "bob").session,
    overrides: { lockDeps: { instanceId: "bob-inst" }, inboxPollMs: 30, triggerTickMs: 60_000 },
    replies: (ctx) => {
      const last = textOf((ctx.messages as any[]).at(-1)?.content);
      if (last.includes("from Alice") && exchanged < maxExchanges) {
        exchanged++;
        return { kind: "tool", name: "bot_message", args: { to: "alice", message: `turn-${exchanged}`, replyTo: `r-${exchanged}` } };
      }
      return { kind: "text", text: "bob-done" };
    },
  });

  // Non-bot interactive session sends a queued message to offline Charlie.
  let nonBotStep = 0;
  const nonBot = await createBotHarness({
    agentDir,
    workspace,
    overrides: { lockDeps: { instanceId: "nonbot-inst" }, inboxPollMs: 30, triggerTickMs: 60_000 },
    replies: () => {
      nonBotStep++;
      if (nonBotStep === 1) {
        return { kind: "tool", name: "bot_message", args: { to: "charlie", message: "Queued offline note" } };
      }
      return { kind: "text", text: "sent" };
    },
  });

  try {
    await alice.prompt("Start ping-pong");
    await waitUntil(() => exchanged >= maxExchanges, 8000);
    assert.equal(exchanged, maxExchanges, "12 alternating two-way bot messages succeeded with zero artificial cutoff");

    // Non-bot sends to offline Charlie -> queued in inbox -> delivered when Charlie opens via /resume_bot!
    await nonBot.prompt("Message charlie");
    assert.equal(store.countInbox("charlie"), 1);

    await nonBot.prompt("/resume_bot charlie");
    await waitUntil(() => nonBot.calls.some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("Queued offline note")));
    const charlieCall = nonBot.calls.find((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("Queued offline note"))!;
    const delivered = textOf((charlieCall.context.messages as any[]).at(-1)?.content);
    assert.match(delivered, /interactive session; not a bot id/i, "non-bot sender clearly marked non-replyable via bot_message");
    assert.equal(store.countInbox("charlie"), 0, "delivered inbox file removed");
  } finally {
    await alice.dispose();
    await bob.dispose();
    await nonBot.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test(".mjs trigger ctx.sendToBot, ctx.listBots, and fleetLease failover across two open bots", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-lease-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "alpha", name: "Alpha", role: "Coordinator", cwd: workspace });
  store.createBot({ id: "beta", name: "Beta", role: "Specialist", cwd: workspace });

  const sharedScript = join(root, "shared-router.mjs");
  const runLog = join(root, "runs.log");
  writeFileSync(
    sharedScript,
    `import { appendFileSync } from "node:fs";
export async function run(ctx) {
  const bots = ctx.listBots();
  const beta = bots.find((b) => b.id === "beta");
  appendFileSync(${JSON.stringify(runLog)}, ctx.bot.id + ":" + String(beta?.active) + "\\n");
  if (ctx.bot.id === "alpha") {
    ctx.sendToBot("beta", "Routed work from shared trigger");
  } else {
    ctx.emit("Failover took over cleanly");
  }
}
`,
    "utf8",
  );

  for (const id of ["alpha", "beta"]) {
    const cfg = store.requireConfig(id);
    cfg.triggers.push({
      id: "shared-poll",
      kind: "script",
      enabled: true,
      intervalMs: 10_000,
      scriptPath: sharedScript,
      fleetLease: true,
    });
    store.saveBotConfig(cfg);
  }

  let clock = 1_900_000_000_000;
  let schedA: TriggerScheduler | undefined;
  let schedB: TriggerScheduler | undefined;

  const a = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "alpha").session,
    overrides: {
      now: () => clock,
      lockDeps: { instanceId: "lease-a" },
      triggerTickMs: 60_000,
      inboxPollMs: 30,
      onScheduler: (s) => {
        schedA = s;
      },
    },
  });
  const b = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "beta").session,
    overrides: {
      now: () => clock,
      lockDeps: { instanceId: "lease-b" },
      triggerTickMs: 60_000,
      inboxPollMs: 30,
      onScheduler: (s) => {
        schedB = s;
      },
    },
  });

  try {
    // Window 1: Alpha runs, routes via ctx.sendToBot directly to Beta's live inbox, and Beta skips on lease cooldown!
    clock += 10_000;
    await schedA!.tick();
    await waitUntil(() => b.calls.some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("Routed work from shared trigger")), 5000);

    clock += 500;
    await schedB!.tick();
    await new Promise((r) => setTimeout(r, 80));

    const linesAfterWin1 = readFileSync(runLog, "utf8").trim().split("\n");
    assert.deepEqual(linesAfterWin1, ["alpha:true"], "only Alpha ran in window 1 and saw Beta active=true");

    // Alpha closes -> next interval window, Beta seamlessly takes over the fleet lease!
    await a.dispose();
    clock += 10_000;
    await schedB!.tick();
    await waitUntil(() => b.calls.some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("Failover took over cleanly")), 5000);

    const linesAfterFailover = readFileSync(runLog, "utf8").trim().split("\n");
    assert.deepEqual(linesAfterFailover, ["alpha:true", "beta:true"], "Beta took over after Alpha closed");
  } finally {
    await a.dispose();
    await b.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("esm-import.mjs hot-reloads .mjs trigger scripts even when invoked from inside a vm.runInThisContext sandbox (jiti runtime)", async () => {
  const vmMod = await import("node:vm");
  const modMod = await import("node:module");
  const urlMod = await import("node:url");
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-vm-import-"));
  const scriptFile = join(root, "live.mjs");
  writeFileSync(scriptFile, "export const version = 1;\n", "utf8");

  try {
    // Simulate jiti evaluating triggers.ts inside vm.runInThisContext (where `new Function("u", "return import(u)")`
    // throws ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING).
    const helperPath = join(dirname(urlMod.fileURLToPath(import.meta.url)), "esm-import.mjs");
    const sandboxLoader = vmMod.runInThisContext(
      "(createRequire, helperPath) => createRequire(helperPath)('./esm-import.mjs').nativeEsmImport",
    ) as (cr: typeof modMod.createRequire, hp: string) => (u: string) => Promise<{ version: number }>;
    const load = sandboxLoader(modMod.createRequire, helperPath);

    const v1 = await load(`${urlMod.pathToFileURL(scriptFile).href}?t=1`);
    assert.equal(v1.version, 1);

    writeFileSync(scriptFile, "export const version = 2;\n", "utf8");
    const v2 = await load(`${urlMod.pathToFileURL(scriptFile).href}?t=2`);
    assert.equal(v2.version, 2, "edited .mjs script reloaded with cache-busting query string inside vm sandbox");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(".mjs trigger receives ctx.botsRoot/manual/force on tick vs run_now and hot-reloads when only a sibling .mjs helper changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-sibling-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  const sharedScripts = join(root, "shared-scripts");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sharedScripts, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "runner", name: "Runner", role: "Runs modular triggers", cwd: workspace });

  const corePath = join(sharedScripts, "core.mjs");
  const midPath = join(sharedScripts, "mid.mjs");
  const entryPath = join(sharedScripts, "entry.mjs");

  writeFileSync(corePath, `export const version = 1;\n`, "utf8");
  writeFileSync(
    midPath,
    `const bust = new URL(import.meta.url).searchParams.get("t") || "";
const { version } = await import(\`./core.mjs\${bust ? \`?t=\${bust}\` : ""}\`);
export const readVersion = () => version;\n`,
    "utf8",
  );
  writeFileSync(
    entryPath,
    `const bust = new URL(import.meta.url).searchParams.get("t") || "";
const { readVersion } = await import(\`./mid.mjs\${bust ? \`?t=\${bust}\` : ""}\`);
export async function run(ctx) {
  ctx.emit(JSON.stringify({
    version: readVersion(),
    manual: ctx.manual,
    force: ctx.force,
    botsRoot: ctx.botsRoot,
    timeoutMs: ctx.trigger.timeoutMs,
  }));
}\n`,
    "utf8",
  );

  const cfg = store.requireConfig("runner");
  cfg.triggers.push({
    id: "modular",
    kind: "script",
    enabled: true,
    intervalMs: 1_000,
    timeoutMs: 95_000,
    scriptPath: entryPath,
  });
  store.saveBotConfig(cfg);

  let clock = 2_000_000_000_000;
  let scheduler: TriggerScheduler | undefined;
  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "runner").session,
    overrides: {
      now: () => clock,
      triggerTickMs: 60_000,
      onScheduler: (s) => {
        scheduler = s;
      },
    },
  });

  try {
    assert.ok(scheduler);

    // 1. Scheduled tick -> manual=false, force=false, version=1, botsRoot matches store.paths().root
    clock += 1_500;
    await scheduler!.tick();
    await waitUntil(() => h.calls.length === 1);
    const tickText = textOf((h.calls[0]!.context.messages as any[]).at(-1)?.content);
    const tickPayload = JSON.parse(tickText.slice(tickText.indexOf("{")));
    assert.deepEqual(tickPayload, {
      version: 1,
      manual: false,
      force: false,
      botsRoot: store.paths().root,
      timeoutMs: 95_000,
    });

    // 2. Manual runNow -> manual=true, force=true
    await scheduler!.runNow("modular");
    await waitUntil(() => h.calls.length === 2);
    const manualText = textOf((h.calls[1]!.context.messages as any[]).at(-1)?.content);
    const manualPayload = JSON.parse(manualText.slice(manualText.indexOf("{")));
    assert.equal(manualPayload.manual, true);
    assert.equal(manualPayload.force, true);
    assert.equal(manualPayload.version, 1);

    // 3. Edit ONLY core.mjs (entry.mjs and mid.mjs untouched!) -> next run reloads the entire transitive chain!
    await new Promise((r) => setTimeout(r, 25));
    writeFileSync(corePath, `export const version = 2;\n`, "utf8");
    await scheduler!.runNow("modular");
    await waitUntil(() => h.calls.length === 3);
    const reloadedText = textOf((h.calls[2]!.context.messages as any[]).at(-1)?.content);
    const reloadedPayload = JSON.parse(reloadedText.slice(reloadedText.indexOf("{")));
    assert.equal(reloadedPayload.version, 2, "editing only transitive sibling helper core.mjs must hot-reload entry -> mid -> core");
  } finally {
    await h.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("live-inherited _shared/triggers.json: live reload on create/edit/delete, relative _shared scriptPath, bot_trigger scopes/overrides/guards, and run_now on shared triggers", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-shared-triggers-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "fleet-a", name: "Fleet A", role: "Primary", cwd: workspace });
  store.createBot({ id: "fleet-b", name: "Fleet B", role: "Secondary", cwd: workspace, inheritSharedTriggers: false });

  // Place a shared script inside _shared/ to prove relative scriptPath resolves against _shared/ for shared triggers.
  const sharedScriptFile = join(store.paths().sharedDir, "shared-ping.mjs");
  writeFileSync(
    sharedScriptFile,
    `export default async function(ctx) { ctx.emit("SHARED_SCRIPT:" + ctx.bot.id + ":" + String(ctx.manual)); }\n`,
    "utf8",
  );

  // 1. Non-bot session can manage scope:"shared" triggers without an active bot or scheduler.
  let nonBotStep = 0;
  const nonBot = await createBotHarness({
    agentDir,
    workspace,
    overrides: { lockDeps: { instanceId: "nonbot-shared-trig" }, triggerTickMs: 60_000 },
    replies: () => {
      nonBotStep++;
      if (nonBotStep === 1) {
        return {
          kind: "tool",
          name: "bot_trigger",
          args: {
            action: "add",
            scope: "shared",
            id: "shared-ping",
            kind: "script",
            intervalMs: 2_000,
            scriptPath: "shared-ping.mjs",
          },
        };
      }
      if (nonBotStep === 2) {
        return { kind: "tool", name: "bot_trigger", args: { action: "list", scope: "shared" } };
      }
      return { kind: "text", text: "ok" };
    },
  });
  try {
    await nonBot.prompt("Add and list shared trigger without active bot");
    const results = (nonBot.calls.at(-1)!.context.messages as any[])
      .filter((m) => m.role === "toolResult")
      .map((m) => textOf(m.content));
    assert.ok(results.some((r) => r.includes('Added shared trigger "shared-ping"')));
    assert.ok(results.some((r) => r.includes("shared-ping (shared)")));
    assert.equal(store.readSharedTriggers().length, 1);
  } finally {
    await nonBot.dispose();
  }

  // 2. Open both bots: fleet-a inherits shared-ping; fleet-b (inheritSharedTriggers=false) does NOT.
  let clock = 2_100_000_000_000;
  let schedA: TriggerScheduler | undefined;
  let schedB: TriggerScheduler | undefined;
  let botStep = 0;
  const toolOutputs: string[] = [];

  const a = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "fleet-a").session,
    overrides: {
      now: () => clock,
      lockDeps: { instanceId: "shared-a" },
      triggerTickMs: 60_000,
      onScheduler: (s) => {
        schedA = s;
      },
    },
    replies: (ctx) => {
      const lastMsg = (ctx.messages as any[]).at(-1);
      if (lastMsg?.role === "toolResult") {
        toolOutputs.push(textOf(lastMsg.content));
      }
      const lastUser = [...(ctx.messages as any[])].reverse().find((m) => m.role === "user");
      const userTxt = lastUser ? textOf(lastUser.content) : "";
      if (userTxt === "Test bot_trigger scopes") {
        botStep++;
        if (botStep === 1) return { kind: "tool", name: "bot_trigger", args: { action: "list" } };
        if (botStep === 2) return { kind: "tool", name: "bot_trigger", args: { action: "update", id: "shared-ping", enabled: false } };
        if (botStep === 3) return { kind: "tool", name: "bot_trigger", args: { action: "remove", id: "shared-ping" } };
        if (botStep === 4) return { kind: "tool", name: "bot_trigger", args: { action: "run_now", id: "shared-ping" } };
        if (botStep === 5) {
          return {
            kind: "tool",
            name: "bot_trigger",
            args: { action: "add", id: "shared-ping", kind: "interval", intervalMs: 5_000, prompt: "Local override!" },
          };
        }
        if (botStep === 6) {
          return {
            kind: "tool",
            name: "bot_trigger",
            args: { action: "add", id: "local-only", kind: "interval", intervalMs: 9_000, prompt: "Bot-local!" },
          };
        }
        if (botStep === 7) return { kind: "tool", name: "bot_trigger", args: { action: "list" } };
        if (botStep === 8) return { kind: "tool", name: "bot_trigger", args: { action: "remove", id: "shared-ping" } };
        if (botStep === 9) {
          return {
            kind: "tool",
            name: "bot_trigger",
            args: { action: "update", scope: "shared", id: "shared-ping", intervalMs: 1_000 },
          };
        }
      }
      return { kind: "text", text: "done" };
    },
  });

  const b = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "fleet-b").session,
    overrides: {
      now: () => clock,
      lockDeps: { instanceId: "shared-b" },
      triggerTickMs: 60_000,
      onScheduler: (s) => {
        schedB = s;
      },
    },
  });

  try {
    assert.ok(schedA && schedB);

    // Scheduled tick fires shared-ping on fleet-a (using relative _shared/ scriptPath!) and NOT on detached fleet-b!
    clock += 2_500;
    await schedA!.tick();
    await schedB!.tick();
    await waitUntil(() => a.calls.some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("SHARED_SCRIPT:fleet-a:false")));
    assert.equal(b.calls.length, 0, "bot with inheritSharedTriggers=false must not run shared triggers");

    // Exercise bot_trigger list/update-refusal/remove-refusal/run_now/override/shared-update!
    await a.prompt("Test bot_trigger scopes");
    assert.ok(toolOutputs[0]?.includes("shared-ping (shared)"), "initial list marks inherited trigger (shared)");
    assert.match(toolOutputs[1] ?? "", /inherited from _shared\/triggers\.json.*scope: "shared"/i, "bot-scope update on shared trigger gives actionable error");
    assert.match(toolOutputs[2] ?? "", /inherited from _shared\/triggers\.json.*scope: "shared"/i, "bot-scope remove on shared trigger gives actionable error");
    assert.match(toolOutputs[3] ?? "", /Trigger "shared-ping" finished: woke/, "run_now executes inherited shared trigger on active bot");
    assert.match(toolOutputs[4] ?? "", /overrides shared trigger/i);
    assert.ok(toolOutputs[6]?.includes("shared-ping (bot) (override)"), "override labeled (bot) (override)");
    assert.ok(toolOutputs[6]?.includes("local-only (bot)"), "bot-local trigger labeled (bot)");
    assert.match(toolOutputs[7] ?? "", /inherited shared trigger is active again/i);
    assert.match(toolOutputs[8] ?? "", /Updated shared trigger "shared-ping"/);

    // Live reload when _shared/triggers.json is edited externally on disk (without touching bot.json or calling /reload)!
    const callsBeforeLiveAdd = a.calls.length;
    store.writeSharedTriggers([
      ...store.readSharedTriggers(),
      { id: "live-added", kind: "interval", intervalMs: 500, prompt: "LIVE_SHARED_RELOAD", enabled: true },
    ]);
    await schedA!.tick(); // picks up new _shared/triggers.json via stat stamp!
    clock += 600;
    await schedA!.tick();
    await waitUntil(() => a.calls.length > callsBeforeLiveAdd);
    assert.ok(
      a.calls.slice(callsBeforeLiveAdd).some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("LIVE_SHARED_RELOAD")),
      "externally added trigger in _shared/triggers.json live-reloads and fires without /reload",
    );

    // Non-leased shared `once` trigger fires once and does NOT re-fire after reload!
    const onceAt = new Date(clock + 1_000).toISOString();
    store.writeSharedTriggers([
      { id: "shared-once", kind: "once", runAt: onceAt, prompt: "SHARED_ONCE_FIRED", enabled: true },
    ]);
    const callsBeforeOnce = a.calls.length;
    await schedA!.tick();
    clock += 1_100;
    await schedA!.tick();
    await waitUntil(() => a.calls.length > callsBeforeOnce);
    assert.equal(store.readTriggerState("fleet-a", "shared-once").completedRunAt, onceAt);
    schedA!.reload();
    clock += 500;
    await schedA!.tick();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      a.calls.slice(callsBeforeOnce).filter((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("SHARED_ONCE_FIRED")).length,
      1,
      "shared non-leased once trigger must not re-fire on reload",
    );

    // Malformed _shared/triggers.json warns cleanly without crashing scheduler!
    writeFileSync(store.paths().sharedTriggers, "{not-valid-json", "utf8");
    await schedA!.tick();
    assert.ok(a.notices.some((n) => n.level === "warning" && n.text.includes("Could not reload shared triggers")));

    // Deleting _shared/triggers.json live-reloads cleanly and removes shared schedules.
    rmSync(store.paths().sharedTriggers, { force: true });
    await schedA!.tick();
    assert.equal(store.readSharedTriggers().length, 0);
  } finally {
    await a.dispose();
    await b.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("once trigger completion uses compare-and-set so replacing a same-id once trigger in flight is never disabled by stale completion", async () => {
  const { TriggerScheduler } = await import("./triggers.ts");

  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-once-cas-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "cas-bot", name: "CAS Bot", role: "Tests once CAS", cwd: workspace });

  let clock = Date.parse("2026-12-08T10:00:00Z");
  const oldRunAt = "2026-12-08T10:00:05.000Z";
  const newRunAt = "2026-12-08T11:00:00.000Z";

  const cfg = store.requireConfig("cas-bot");
  cfg.triggers.push({ id: "bot-once", kind: "once", enabled: true, runAt: oldRunAt, prompt: "Old bot prompt" });
  store.saveBotConfig(cfg);

  store.writeSharedTriggers([
    { id: "shared-fleet-once", kind: "once", enabled: true, fleetLease: true, runAt: oldRunAt, prompt: "Old shared prompt" },
  ]);

  const scheduler = new TriggerScheduler({
    store,
    botId: "cas-bot",
    events: { emit() {} },
    notifier: { notify() {} },
    now: () => clock,
    tickMs: 60_000,
    onNotify: () => {},
    deliver: (text) => {
      // Simulate operator replacing the same-id trigger with a new runAt right while delivery runs!
      if (text.includes("Old bot prompt")) {
        const fresh = store.requireConfig("cas-bot");
        fresh.triggers[0] = { id: "bot-once", kind: "once", enabled: true, runAt: newRunAt, prompt: "New bot prompt" };
        store.saveBotConfig(fresh);
      }
      if (text.includes("Old shared prompt")) {
        store.writeSharedTriggers([
          { id: "shared-fleet-once", kind: "once", enabled: true, fleetLease: true, runAt: newRunAt, prompt: "New shared prompt" },
        ]);
      }
      return true;
    },
  });

  try {
    scheduler.start();
    clock = Date.parse("2026-12-08T10:00:06Z");
    await scheduler.tick();
    await new Promise((r) => setTimeout(r, 50));

    const botAfter = store.requireConfig("cas-bot").triggers.find((t) => t.id === "bot-once");
    assert.equal(botAfter?.enabled, true, "replaced bot-local once trigger must stay enabled");
    assert.equal(botAfter?.kind === "once" ? botAfter.completedAt : undefined, undefined);
    assert.equal(botAfter?.kind === "once" ? botAfter.runAt : undefined, newRunAt);

    const sharedAfter = store.readSharedTriggers().find((t) => t.id === "shared-fleet-once");
    assert.equal(sharedAfter?.enabled, true, "replaced shared fleetLease once trigger must stay enabled");
    assert.equal(sharedAfter?.kind === "once" ? sharedAfter.completedAt : undefined, undefined);
    assert.equal(sharedAfter?.kind === "once" ? sharedAfter.runAt : undefined, newRunAt);
  } finally {
    scheduler.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("bot_trigger add/update/list manages optional usage on bot and shared scopes and delivers ### Active Triggers live via cache-safe tail delta", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-usage-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "ops", name: "Ops", role: "Operations", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "ops");

  const toolOutputs: string[] = [];
  let step = 0;

  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: { triggerTickMs: 60_000 },
    replies: (ctx) => {
      const lastMsg = (ctx.messages as any[]).at(-1);
      if (lastMsg?.role === "toolResult") toolOutputs.push(textOf(lastMsg.content));
      const lastUser = [...(ctx.messages as any[])].reverse().find((m) => m.role === "user");
      const userTxt = lastUser ? textOf(lastUser.content) : "";
      if (userTxt === "Manage trigger usage") {
        step++;
        if (step === 1) {
          return {
            kind: "tool",
            name: "bot_trigger",
            args: {
              action: "add",
              scope: "shared",
              id: "shared-watch",
              kind: "interval",
              intervalMs: 60_000,
              prompt: "check",
              usage: "  Edit watch.json\n  to subscribe  ",
            },
          };
        }
        if (step === 2) {
          return {
            kind: "tool",
            name: "bot_trigger",
            args: {
              action: "add",
              id: "local-check",
              kind: "interval",
              intervalMs: 60_000,
              prompt: "check",
              usage: "Runs local health check.",
            },
          };
        }
        if (step === 3) return { kind: "tool", name: "bot_trigger", args: { action: "list" } };
        if (step === 4) return { kind: "tool", name: "bot_trigger", args: { action: "list", scope: "shared" } };
        if (step === 5) {
          // Unrelated update must preserve existing usage!
          return { kind: "tool", name: "bot_trigger", args: { action: "update", id: "local-check", intervalMs: 120_000 } };
        }
        if (step === 6) {
          // Explicit update changes shared usage; empty string clears bot usage!
          return {
            kind: "tool",
            name: "bot_trigger",
            args: { action: "update", scope: "shared", id: "shared-watch", usage: "Updated shared usage." },
          };
        }
        if (step === 7) {
          return { kind: "tool", name: "bot_trigger", args: { action: "update", id: "local-check", usage: "" } };
        }
        if (step === 8) return { kind: "tool", name: "bot_trigger", args: { action: "list" } };
      }
      return { kind: "text", text: "ok" };
    },
  });

  try {
    // Turn 1: zero triggers initially -> no ### Active Triggers in <pi_bots>.
    await h.prompt("Initial check");
    const sysTurn1 = systemText(h.calls[0]!.context);
    assert.doesNotMatch(sysTurn1, /### Active Triggers/);

    // Turn 2: add/list/update/clear usage through bot_trigger.
    await h.prompt("Manage trigger usage");
    assert.match(toolOutputs[2] ?? "", /shared-watch \(shared\).*Edit watch\.json to subscribe/);
    assert.match(toolOutputs[2] ?? "", /local-check \(bot\).*Runs local health check\./);
    assert.match(toolOutputs[3] ?? "", /shared-watch \(shared\).*Edit watch\.json to subscribe/);
    assert.equal(store.requireConfig("ops").triggers.find((t) => t.id === "local-check")?.usage, undefined, "empty usage clears field");
    assert.equal(store.readSharedTriggers().find((t) => t.id === "shared-watch")?.usage, "Updated shared usage.");
    assert.doesNotMatch(toolOutputs[7] ?? "", /Runs local health check\./);

    // Turn 3: keeps frozen <pi_bots> byte-identical to Turn 1 while delivering updated ### Active Triggers
    // ONCE at the tail — and Turn 4 stays byte-identical with zero duplicate delta!
    const callIdxTurn3 = h.calls.length;
    await h.prompt("Check prompt 1");
    const callTurn3 = h.calls[callIdxTurn3]!.context;
    assert.equal(systemText(callTurn3), sysTurn1, "mid-session bot_trigger edits keep system prompt byte-identical");
    const deltasTurn3 = (callTurn3.messages as any[])
      .filter((m) => m.role === "user")
      .map((m) => textOf(m.content))
      .filter((t) => t.includes("<pi_bots_update>"));
    assert.equal(deltasTurn3.length, 1);
    assert.match(deltasTurn3[0]!, /### Active Triggers\n- `local-check` \(bot\)\n- `shared-watch` \(shared\): Updated shared usage\./);

    const callIdxTurn4 = h.calls.length;
    await h.prompt("Check prompt 2");
    const callTurn4 = h.calls[callIdxTurn4]!.context;
    assert.equal(systemText(callTurn4), sysTurn1, "consecutive turns keep byte-identical system prompt");
    assert.equal(
      (callTurn4.messages as any[])
        .filter((m) => m.role === "user")
        .map((m) => textOf(m.content))
        .filter((t) => t.includes("<pi_bots_update>")).length,
      1,
      "unchanged turn emits zero duplicate trigger delta",
    );

    // Malformed _shared/triggers.json warns loudly on before_agent_start without crashing, mutating
    // frozen system prompt, or emitting a bogus empty delta!
    writeFileSync(store.paths().sharedTriggers, "{broken", "utf8");
    const callIdxBroken = h.calls.length;
    await h.prompt("Check malformed resilience");
    const callBroken = h.calls[callIdxBroken]!.context;
    assert.ok(h.notices.some((n) => n.level === "warning" && /shared.*trigger|triggers\.json/i.test(n.text)));
    assert.equal(
      systemText(callBroken),
      sysTurn1,
      "malformed _shared/triggers.json warns loudly and keeps prior frozen prompt snapshot",
    );
    assert.equal(
      (callBroken.messages as any[])
        .filter((m) => m.role === "user")
        .map((m) => textOf(m.content))
        .filter((t) => t.includes("<pi_bots_update>")).length,
      1,
      "malformed _shared/triggers.json must not emit a bogus empty delta",
    );
  } finally {
    await h.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

// Enforces docs/adr/20261210-self-healing-trigger-backoff.md
test("self-healing trigger backoff: bounded exponential progression (15m->30m->60m cap, floored by intervalMs) and silent probe escalation", async () => {
  const { DEFAULT_TRIGGER_ERROR_BACKOFF_STEPS_MS } = await import("./types.ts");
  assert.deepEqual(
    DEFAULT_TRIGGER_ERROR_BACKOFF_STEPS_MS,
    [15 * 60_000, 30 * 60_000, 60 * 60_000],
    "default backoff steps must be 15m -> 30m -> 60m cap",
  );

  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-backoff-steps-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "healer", name: "Healer", role: "Self-heals triggers", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "healer");
  writeFileSync(join(bp.triggersDir, "boom.mjs"), `export default async function() { throw new Error("transient VPN drop"); }\n`, "utf8");

  const cfg = store.requireConfig("healer");
  cfg.triggers.push(
    { id: "flaky", kind: "script", enabled: true, intervalMs: 500, scriptPath: "boom.mjs", pauseAfterErrors: 3 },
    { id: "slow-interval", kind: "script", enabled: true, intervalMs: 2_500, scriptPath: "boom.mjs", pauseAfterErrors: 2 },
  );
  store.saveBotConfig(cfg);

  let clock = 2_200_000_000_000;
  let scheduler: TriggerScheduler | undefined;
  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      now: () => clock,
      triggerTickMs: 60_000,
      errorBackoffStepsMs: [1_000, 2_000, 4_000],
      onScheduler: (s) => {
        scheduler = s;
      },
    },
  });

  try {
    assert.ok(scheduler);

    // 3 consecutive errors enter backoff at step 1 (+1_000ms) and notify ONCE.
    for (let i = 1; i <= 3; i++) {
      clock += 500;
      await scheduler!.tick();
      await waitUntil(() => store.readTriggerState("healer", "flaky").errorStreak >= i);
    }
    const st1 = store.readTriggerState("healer", "flaky");
    assert.equal(st1.pausedForErrors, true);
    assert.equal(st1.errorStreak, 3);
    assert.equal(st1.backoffAttempt, 1);
    assert.equal(Date.parse(st1.nextRetryAt ?? ""), clock + 1_000);
    assert.equal(h.notices.filter((n) => n.level === "error" && n.text.includes("flaky")).length, 1);
    assert.equal(h.desktopAlerts.filter((a) => a.body.includes("flaky")).length, 1);

    // Before nextRetryAt (+900ms), ticking must NOT probe early.
    clock += 900;
    await scheduler!.tick();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(store.readTriggerState("healer", "flaky").errorStreak, 3);

    // Step 1 -> step 2 (+2_000ms), step 2 -> step 3 (+4_000ms cap), step 3 -> step 4 (still +4_000ms cap), all silent.
    clock += 100;
    await scheduler!.tick();
    await waitUntil(() => store.readTriggerState("healer", "flaky").errorStreak >= 4);
    assert.equal(store.readTriggerState("healer", "flaky").backoffAttempt, 2);
    assert.equal(Date.parse(store.readTriggerState("healer", "flaky").nextRetryAt ?? ""), clock + 2_000);

    clock += 2_000;
    await scheduler!.tick();
    await waitUntil(() => store.readTriggerState("healer", "flaky").errorStreak >= 5);
    assert.equal(store.readTriggerState("healer", "flaky").backoffAttempt, 3);
    assert.equal(Date.parse(store.readTriggerState("healer", "flaky").nextRetryAt ?? ""), clock + 4_000);

    clock += 4_000;
    await scheduler!.tick();
    await waitUntil(() => store.readTriggerState("healer", "flaky").errorStreak >= 6);
    assert.equal(store.readTriggerState("healer", "flaky").backoffAttempt, 4);
    assert.equal(Date.parse(store.readTriggerState("healer", "flaky").nextRetryAt ?? ""), clock + 4_000);
    assert.equal(h.notices.filter((n) => n.level === "error" && n.text.includes("flaky")).length, 1, "no repeated error notices");
    assert.equal(h.desktopAlerts.filter((a) => a.body.includes("flaky")).length, 1, "no repeated desktop alerts");

    // slow-interval (intervalMs=2_500 > step1=1_000 & step2=2_000) floors backoff by its own intervalMs.
    const slowSt = store.readTriggerState("healer", "slow-interval");
    assert.equal(slowSt.pausedForErrors, true);
    assert.ok(
      slowSt.nextRetryAt && Date.parse(slowSt.nextRetryAt) - Date.parse(slowSt.lastRunAt!) >= 2_500,
      "backoff delay must never be shorter than trigger's own intervalMs",
    );
  } finally {
    await h.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("self-healing trigger backoff: in-flight probe never spin-fires, and first healthy probe recovers with info notice and resumes normal cadence", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-backoff-recover-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "recoverer", name: "Recoverer", role: "Recovers cleanly", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "recoverer");
  const modeFile = join(root, "mode.txt");
  writeFileSync(modeFile, "fail", "utf8");
  writeFileSync(
    join(bp.triggersDir, "flaky.mjs"),
    `import { readFileSync } from "node:fs";
export default async function(ctx) {
  const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
  if (mode === "fail") throw new Error("transient outage");
  if (mode === "slow-fail") {
    await new Promise((r) => setTimeout(r, 80));
    throw new Error("slow outage");
  }
  if (mode === "quiet") {
    ctx.saveState({ quietRecovered: (ctx.state.quietRecovered ?? 0) + 1 });
    return;
  }
  ctx.emit("HEALTHY_AGAIN");
}
`,
    "utf8",
  );

  const cfg = store.requireConfig("recoverer");
  cfg.triggers.push({ id: "flaky", kind: "script", enabled: true, intervalMs: 500, scriptPath: "flaky.mjs", pauseAfterErrors: 2 });
  store.saveBotConfig(cfg);

  let clock = 2_250_000_000_000;
  let scheduler: TriggerScheduler | undefined;
  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      now: () => clock,
      triggerTickMs: 60_000,
      errorBackoffStepsMs: [1_000, 2_000, 4_000],
      onScheduler: (s) => {
        scheduler = s;
      },
    },
  });

  try {
    assert.ok(scheduler);
    for (let i = 1; i <= 2; i++) {
      clock += 500;
      await scheduler!.tick();
      await waitUntil(() => store.readTriggerState("recoverer", "flaky").errorStreak >= i);
    }

    // Tick again while step-1 slow-fail probe is in flight -> must NOT spin-fire twice.
    writeFileSync(modeFile, "slow-fail", "utf8");
    clock += 1_000;
    await scheduler!.tick();
    clock += 10;
    await scheduler!.tick();
    await waitUntil(() => store.readTriggerState("recoverer", "flaky").errorStreak >= 3);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(store.readTriggerState("recoverer", "flaky").errorStreak, 3, "in-flight probe must not spin-fire");
    assert.equal(store.readTriggerState("recoverer", "flaky").backoffAttempt, 2);

    // First healthy probe (quiet skipped outcome with 0 emits) self-heals completely and emits info notice.
    writeFileSync(modeFile, "quiet", "utf8");
    clock += 2_000;
    await scheduler!.tick();
    await waitUntil(() => store.readTriggerState("recoverer", "flaky").pausedForErrors === false);

    const recovered = store.readTriggerState("recoverer", "flaky");
    assert.equal(recovered.errorStreak, 0);
    assert.equal(recovered.pausedForErrors, false);
    assert.equal(recovered.backoffAttempt, undefined);
    assert.equal(recovered.nextRetryAt, undefined);
    assert.equal(recovered.lastError, undefined);
    assert.equal(recovered.scriptState?.quietRecovered, 1);
    assert.equal(
      h.notices.filter((n) => n.level === "info" && n.text.includes("flaky") && /recover/i.test(n.text)).length,
      1,
      "emits one concise info recovery notice on first healthy probe",
    );

    // Normal 500ms cadence resumes immediately on the next tick.
    writeFileSync(modeFile, "wake", "utf8");
    const callsBefore = h.calls.length;
    clock += 500;
    await scheduler!.tick();
    await waitUntil(() => h.calls.length === callsBefore + 1);
    assert.match(textOf((h.calls.at(-1)!.context.messages as any[]).at(-1)?.content), /HEALTHY_AGAIN/);
  } finally {
    await h.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("one-shot triggers stay terminally paused after pauseAfterErrors with zero automatic retries", async () => {
  const { TriggerScheduler } = await import("./triggers.ts");

  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-once-paused-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "oneshot-bot", name: "OneShot", role: "Tests once pause", cwd: workspace });
  const oneClockStart = Date.parse("2026-12-10T10:00:00.000Z");
  let oneClock = oneClockStart;
  const onceCfg = store.requireConfig("oneshot-bot");
  onceCfg.triggers.push({
    id: "one-ping",
    kind: "once",
    enabled: true,
    runAt: new Date(oneClockStart + 1_000).toISOString(),
    prompt: "One-shot prompt",
    pauseAfterErrors: 1,
  });
  store.saveBotConfig(onceCfg);

  let deliverAttempts = 0;
  const onceSched = new TriggerScheduler({
    store,
    botId: "oneshot-bot",
    events: { emit() {} },
    notifier: { notify() {} },
    now: () => oneClock,
    tickMs: 60_000,
    errorBackoffStepsMs: [500, 1_000, 2_000],
    onNotify: () => {},
    deliver: () => {
      deliverAttempts++;
      throw new Error("delivery failure");
    },
  });
  try {
    onceSched.start();
    oneClock += 1_000;
    await onceSched.tick();
    await waitUntil(() => store.readTriggerState("oneshot-bot", "one-ping").pausedForErrors === true);

    const onceSt = store.readTriggerState("oneshot-bot", "one-ping");
    assert.equal(onceSt.pausedForErrors, true);
    assert.equal(onceSt.backoffAttempt, undefined, "one-shot trigger must not enter recurring backoff");
    assert.equal(onceSt.nextRetryAt, undefined, "one-shot trigger must not schedule nextRetryAt");

    // Advance well past backoff steps AND trigger sleep-jump: one-shot must NEVER auto-retry!
    oneClock += 10_000;
    await onceSched.tick();
    oneClock += 2 * 60 * 60 * 1000;
    await onceSched.tick();
    oneClock += 10_000;
    await onceSched.tick();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(deliverAttempts, 1, "paused one-shot trigger must never auto-retry");
  } finally {
    onceSched.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("wake-from-sleep (sleepJumpMs) schedules a prompt recovery probe for backing-off recurring triggers without disturbing healthy triggers", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-sleep-probe-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "sleeper", name: "Sleeper", role: "Wakes from sleep", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "sleeper");

  const flakyModeFile = join(root, "flaky-mode.txt");
  writeFileSync(flakyModeFile, "fail", "utf8");
  writeFileSync(
    join(bp.triggersDir, "flaky.mjs"),
    `import { readFileSync } from "node:fs";
export default async function(ctx) {
  if (readFileSync(${JSON.stringify(flakyModeFile)}, "utf8").trim() === "fail") {
    throw new Error("offline during sleep");
  }
  ctx.emit("WOKE_AFTER_SLEEP_PROBE");
}
`,
    "utf8",
  );
  writeFileSync(
    join(bp.triggersDir, "healthy.mjs"),
    `export default async function(ctx) { ctx.emit("HEALTHY_TICK"); }\n`,
    "utf8",
  );

  const cfg = store.requireConfig("sleeper");
  cfg.triggers.push(
    { id: "flaky", kind: "script", enabled: true, intervalMs: 120_000, scriptPath: "flaky.mjs", pauseAfterErrors: 2 },
    { id: "healthy", kind: "script", enabled: true, intervalMs: 120_000, scriptPath: "healthy.mjs", pauseAfterErrors: 2 },
  );
  store.saveBotConfig(cfg);

  let clock = 2_300_000_000_000;
  let scheduler: TriggerScheduler | undefined;
  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      now: () => clock,
      triggerTickMs: 1_000, // sleepJumpMs threshold = max(60_000, 10_000) = 60_000ms
      errorBackoffStepsMs: [15 * 60_000, 30 * 60_000, 60 * 60_000],
      onScheduler: (s) => {
        scheduler = s;
      },
    },
  });

  try {
    assert.ok(scheduler);
    // Enter backoff on flaky (step 1 = 15m -> nextRetryAt = clock + 15m) while healthy stays healthy.
    // Advance in 30s increments (<60s sleepJumpMs) and await each async trigger execution cleanly.
    for (let errNum = 1; errNum <= 2; errNum++) {
      for (let sub = 0; sub < 4; sub++) {
        clock += 30_000;
        await scheduler!.tick();
      }
      await waitUntil(() => store.readTriggerState("sleeper", "flaky").errorStreak >= errNum);
    }
    const entered = store.readTriggerState("sleeper", "flaky");
    assert.equal(entered.backoffAttempt, 1);
    assert.ok(Date.parse(entered.nextRetryAt!) - clock >= 14 * 60_000, "waiting ~15m before sleep");
    // Wait for the one-time backoff wake turn to settle before sampling callsBeforeSleep.
    await waitUntil(() =>
      h.calls.some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes('Trigger "flaky" entered error backoff')),
    );
    await h.session().waitForIdle();

    const callsBeforeSleep = h.calls.length;
    // Laptop sleeps 2 minutes (> 60s sleepJumpMs), STILL 13 minutes before the 15m nextRetryAt!
    clock += 2 * 60_000;
    await scheduler!.tick();
    const firstWakeRetryAt = store.readTriggerState("sleeper", "flaky").nextRetryAt;
    assert.ok(
      firstWakeRetryAt && Date.parse(firstWakeRetryAt) === clock + 5_000,
      `expected first wake probe at clock+5s, got ${firstWakeRetryAt}`,
    );
    // Repeated sleep-jump tick right after must NOT postpone the already-armed prompt probe!
    clock += 2 * 60_000;
    await scheduler!.tick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.calls.length, callsBeforeSleep, "sleep-jump must not immediately storm-replay healthy triggers");
    assert.equal(store.readTriggerState("sleeper", "healthy").pausedForErrors ?? false, false);
    assert.equal(
      store.readTriggerState("sleeper", "flaky").nextRetryAt,
      firstWakeRetryAt,
      "repeated sleep-jump tick must preserve earliest armed prompt probe instead of postponing it",
    );

    // Case 1: next normal tick fires immediately (probe is already due) while network is STILL down -> advances backoff silently (attempt 1 -> 2, 30m)!
    clock += 1_000;
    await scheduler!.tick();
    await waitUntil(() => store.readTriggerState("sleeper", "flaky").errorStreak >= 3);
    const failedProbeSt = store.readTriggerState("sleeper", "flaky");
    assert.equal(failedProbeSt.backoffAttempt, 2, "failed wake probe advances backoff cleanly");
    assert.equal(Date.parse(failedProbeSt.nextRetryAt!), clock + 30 * 60_000);
    assert.equal(h.notices.filter((n) => n.level === "error" && n.text.includes("flaky")).length, 1, "no duplicate error spam");

    // Case 2: network recovers, laptop wakes again -> prompt probe at +5s self-heals immediately!
    writeFileSync(flakyModeFile, "ok", "utf8");
    clock += 2 * 60_000;
    await scheduler!.tick();
    clock += 5_000;
    await scheduler!.tick();
    await waitUntil(() => store.readTriggerState("sleeper", "flaky").pausedForErrors === false);
    await waitUntil(() => h.calls.some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("WOKE_AFTER_SLEEP_PROBE")));
    const healed = store.readTriggerState("sleeper", "flaky");
    assert.equal(healed.errorStreak, 0);
    assert.equal(healed.backoffAttempt, undefined);
    assert.equal(healed.nextRetryAt, undefined);
  } finally {
    await h.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("honest bot_trigger list status (bot & shared mixed states + one-shot), bot_trigger update live backoff reset, and on-disk state reset re-arming", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-status-reset-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "ops", name: "Ops", role: "Primary", cwd: workspace });
  store.createBot({ id: "peer", name: "Peer", role: "Sibling", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "ops");

  const shouldFailFile = join(root, "fail.flag");
  writeFileSync(shouldFailFile, "1", "utf8");
  writeFileSync(
    join(bp.triggersDir, "local-poll.mjs"),
    `import { existsSync } from "node:fs";
export default async function(ctx) {
  if (existsSync(${JSON.stringify(shouldFailFile)})) throw new Error("local outage");
  ctx.emit("LOCAL_REARMED");
}
`,
    "utf8",
  );
  writeFileSync(
    join(store.paths().sharedDir, "shared-poll.mjs"),
    `import { existsSync } from "node:fs";
export default async function(ctx) {
  if (existsSync(${JSON.stringify(shouldFailFile)})) throw new Error("shared outage");
  ctx.emit("SHARED_REARMED");
}
`,
    "utf8",
  );

  store.writeSharedTriggers([
    { id: "shared-poll", kind: "script", enabled: true, intervalMs: 1_000, scriptPath: "shared-poll.mjs", pauseAfterErrors: 2 },
  ]);
  const opsCfg = store.requireConfig("ops");
  opsCfg.triggers.push(
    { id: "local-poll", kind: "script", enabled: true, intervalMs: 1_000, scriptPath: "local-poll.mjs", pauseAfterErrors: 2 },
    { id: "one-shot", kind: "once", enabled: true, runAt: "2026-12-10T10:00:00.000Z", prompt: "Once" },
  );
  store.saveBotConfig(opsCfg);

  let clock = Date.parse("2026-12-10T12:00:00.000Z");
  // Pre-seed one-shot paused state and peer healthy state (mixed shared trigger state!).
  store.writeTriggerState("ops", "one-shot", {
    schemaVersion: 1,
    errorStreak: 5,
    pausedForErrors: true,
    lastError: "one-shot failed",
    history: [],
  });
  store.writeTriggerState("peer", "shared-poll", {
    schemaVersion: 1,
    lastRunAt: new Date(clock).toISOString(),
    errorStreak: 0,
    pausedForErrors: false,
    history: [],
  });

  let scheduler: TriggerScheduler | undefined;
  const toolOutputs: string[] = [];
  let listStep = 0;
  let updateStep = 0;

  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      now: () => clock,
      triggerTickMs: 60_000,
      errorBackoffStepsMs: [15 * 60_000, 30 * 60_000, 60 * 60_000],
      onScheduler: (s) => {
        scheduler = s;
      },
    },
    replies: (ctx) => {
      const lastMsg = (ctx.messages as any[]).at(-1);
      if (lastMsg?.role === "toolResult") toolOutputs.push(textOf(lastMsg.content));
      const lastUser = [...(ctx.messages as any[])].reverse().find((m) => m.role === "user");
      const userTxt = lastUser ? textOf(lastUser.content) : "";
      if (userTxt === "List triggers") {
        listStep++;
        if (listStep === 1) return { kind: "tool", name: "bot_trigger", args: { action: "list" } };
        if (listStep === 2) return { kind: "tool", name: "bot_trigger", args: { action: "list", scope: "shared" } };
      }
      if (userTxt === "Update triggers to reset backoff") {
        updateStep++;
        if (updateStep === 1) {
          // Touch/change intervalMs WITHOUT passing enabled:true -> must STILL clear backoff & re-arm!
          return { kind: "tool", name: "bot_trigger", args: { action: "update", id: "local-poll", intervalMs: 800 } };
        }
        if (updateStep === 2) {
          return { kind: "tool", name: "bot_trigger", args: { action: "update", scope: "shared", id: "shared-poll", pauseAfterErrors: 4 } };
        }
        if (updateStep === 3) return { kind: "tool", name: "bot_trigger", args: { action: "list" } };
        if (updateStep === 4) return { kind: "tool", name: "bot_trigger", args: { action: "list", scope: "shared" } };
      }
      return { kind: "text", text: "ok" };
    },
  });

  try {
    assert.ok(scheduler);

    // Drive both local-poll and shared-poll into 15m backoff.
    for (let i = 1; i <= 2; i++) {
      clock += 1_000;
      await scheduler!.tick();
      await waitUntil(
        () =>
          store.readTriggerState("ops", "local-poll").errorStreak >= i &&
          store.readTriggerState("ops", "shared-poll").errorStreak >= i,
      );
    }
    await h.session().waitForIdle();

    // 1. bot_trigger list (both bot AND shared scopes!) MUST honestly show [backoff: ...] / [paused: ...] — NEVER plain [enabled]!
    await h.prompt("List triggers");
    const botList = toolOutputs[0] ?? "";
    const sharedList = toolOutputs[1] ?? "";
    assert.match(botList, /local-poll \(bot\).*\[backoff: 2 errors, retry in 15m\]/, `bot list must show backoff for local-poll, got:\n${botList}`);
    assert.match(botList, /shared-poll \(shared\).*\[backoff: 2 errors, retry in 15m\]/, `bot list must show backoff for shared-poll, got:\n${botList}`);
    assert.match(botList, /one-shot \(bot\).*\[paused: 5 errors\]/, `bot list must show paused for one-shot, got:\n${botList}`);
    assert.doesNotMatch(botList, /local-poll.*\[enabled\]/);
    assert.doesNotMatch(botList, /shared-poll.*\[enabled\]/);
    assert.match(sharedList, /shared-poll \(shared\).*\[backoff: 2 errors, retry in 15m\]/, `shared list must not falsely display [enabled], got:\n${sharedList}`);
    assert.doesNotMatch(sharedList, /shared-poll.*\[enabled\]/);

    // Also verify shared list from a NON-BOT session (mixed per-bot state: peer healthy, ops backing off)!
    let nonBotListOut = "";
    let nbStep = 0;
    const nonBot = await createBotHarness({
      agentDir,
      workspace,
      overrides: { now: () => clock, lockDeps: { instanceId: "nb-shared-list" }, triggerTickMs: 60_000 },
      replies: (ctx) => {
        const lastMsg = (ctx.messages as any[]).at(-1);
        if (lastMsg?.role === "toolResult") nonBotListOut = textOf(lastMsg.content);
        nbStep++;
        if (nbStep === 1) return { kind: "tool", name: "bot_trigger", args: { action: "list", scope: "shared" } };
        return { kind: "text", text: "done" };
      },
    });
    try {
      await nonBot.prompt("Check shared status from non-bot session");
      assert.match(nonBotListOut, /shared-poll \(shared\).*\[backoff: 2 errors, retry in 15m on ops\]/, `non-bot shared list must surface backing-off bot, got:\n${nonBotListOut}`);
      assert.doesNotMatch(nonBotListOut, /\[enabled\]/);
    } finally {
      await nonBot.dispose();
    }

    // 2. Fix underlying scripts, call bot_trigger update (bot & shared) -> clears backoff AND re-arms immediately!
    rmSync(shouldFailFile, { force: true });
    await h.prompt("Update triggers to reset backoff");
    assert.equal(store.readTriggerState("ops", "local-poll").pausedForErrors, false);
    assert.equal(store.readTriggerState("ops", "local-poll").errorStreak, 0);
    assert.equal(store.readTriggerState("ops", "local-poll").backoffAttempt, undefined);
    assert.equal(store.readTriggerState("ops", "local-poll").nextRetryAt, undefined);
    assert.equal(store.readTriggerState("ops", "shared-poll").pausedForErrors, false);
    assert.equal(store.readTriggerState("ops", "shared-poll").nextRetryAt, undefined);
    assert.match(toolOutputs[4] ?? "", /local-poll \(bot\).*\[enabled\]/);
    assert.match(toolOutputs[5] ?? "", /shared-poll \(shared\).*\[enabled\]/);

    // Both triggers fire on their normal short interval (NOT waiting 15m!)
    clock += 1_000;
    await scheduler!.tick();
    await waitUntil(
      () =>
        h.calls.some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("LOCAL_REARMED")) &&
        h.calls.some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("SHARED_REARMED")),
    );

    // 3. Put local-poll back into 15m backoff, then reset state/trigger-local-poll.json directly on disk -> re-arms on next tick!
    writeFileSync(shouldFailFile, "1", "utf8");
    for (let i = 1; i <= 2; i++) {
      clock += 800;
      await scheduler!.tick();
      await waitUntil(() => store.readTriggerState("ops", "local-poll").errorStreak >= i);
    }
    assert.equal(store.readTriggerState("ops", "local-poll").pausedForErrors, true);

    rmSync(shouldFailFile, { force: true });
    const callsBeforeDiskReset = h.calls.length;
    // Manually reset trigger state file directly on disk (without calling bot_trigger or reload()).
    await new Promise((r) => setTimeout(r, 15));
    store.resetTriggerErrorState("ops", "local-poll");
    clock += 100;
    await scheduler!.tick(); // detects disk reset and re-arms active slot!
    clock += 800;
    await scheduler!.tick(); // fires on normal 800ms interval (not waiting 15m)!
    await waitUntil(() =>
      h.calls.slice(callsBeforeDiskReset).some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("LOCAL_REARMED")),
    );
  } finally {
    await h.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("in-flight failing backoff probe cannot overwrite a concurrent manual reset (bot_trigger update or on-disk reset)", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-inflight-reset-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "racer", name: "Racer", role: "Tests concurrent reset", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "racer");

  const modeFile = join(root, "mode.txt");
  const startedFile = join(root, "started.txt");
  writeFileSync(modeFile, "fast-fail", "utf8");
  writeFileSync(
    join(bp.triggersDir, "racy.mjs"),
    `import { readFileSync, writeFileSync } from "node:fs";
export default async function(ctx) {
  const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
  if (mode === "fast-fail") throw new Error("initial failure");
  if (mode === "slow-fail") {
    writeFileSync(${JSON.stringify(startedFile)}, "1", "utf8");
    await new Promise((r) => setTimeout(r, 120));
    throw new Error("stale probe failure");
  }
  ctx.emit("CLEAN_AFTER_RESET");
}
`,
    "utf8",
  );

  const cfg = store.requireConfig("racer");
  cfg.triggers.push({ id: "racy", kind: "script", enabled: true, intervalMs: 500, scriptPath: "racy.mjs", pauseAfterErrors: 1 });
  store.saveBotConfig(cfg);

  let clock = 2_400_000_000_000;
  let scheduler: TriggerScheduler | undefined;
  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      now: () => clock,
      triggerTickMs: 60_000,
      errorBackoffStepsMs: [1_000, 2_000, 4_000],
      onScheduler: (s) => {
        scheduler = s;
      },
    },
  });

  try {
    assert.ok(scheduler);
    // Enter step-1 backoff (1_000ms) on first error (pauseAfterErrors=1).
    clock += 500;
    await scheduler!.tick();
    await waitUntil(() => store.readTriggerState("racer", "racy").pausedForErrors === true);

    // Trigger step-1 backoff probe as slow-fail (120ms in flight) and confirm it actually started!
    writeFileSync(modeFile, "slow-fail", "utf8");
    clock += 1_000;
    await scheduler!.tick();
    const { existsSync } = await import("node:fs");
    await waitUntil(() => existsSync(startedFile));

    // While the stale probe is STILL in flight, fix the underlying issue and manually reset error state + reload!
    writeFileSync(modeFile, "ok", "utf8");
    store.resetTriggerErrorState("racer", "racy");
    scheduler!.reload();

    // Wait for the stale in-flight probe to finish failing (120ms + buffer).
    await new Promise((r) => setTimeout(r, 180));

    // Stale probe failure MUST NOT undo the manual reset or re-enter backoff!
    const afterStaleFinish = store.readTriggerState("racer", "racy");
    assert.equal(afterStaleFinish.pausedForErrors, false, "stale in-flight failure must not re-pause after concurrent reset");
    assert.equal(afterStaleFinish.errorStreak, 0, "stale in-flight failure must not increment errorStreak after concurrent reset");
    assert.equal(afterStaleFinish.nextRetryAt, undefined);

    // Normal 500ms cadence runs immediately without waiting 30m!
    clock += 500;
    await scheduler!.tick();
    await waitUntil(() => h.calls.some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("CLEAN_AFTER_RESET")));
  } finally {
    await h.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("pausedForErrors false->true wakes the bot once with trigger id, error count, last error, and backoff schedule; stays quiet on failed probes; wakes fresh after recovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-backoff-wake-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "selfhealer", name: "SelfHealer", role: "Diagnoses broken triggers", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "selfhealer");

  const modeFile = join(root, "mode.txt");
  writeFileSync(modeFile, "fail:bad schema payload", "utf8");
  writeFileSync(
    join(bp.triggersDir, "flaky-wake.mjs"),
    `import { readFileSync } from "node:fs";
export default async function() {
  const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
  if (mode.startsWith("fail:")) throw new Error(mode.slice(5));
}
`,
    "utf8",
  );

  const cfg = store.requireConfig("selfhealer");
  cfg.triggers.push({
    id: "flaky-wake",
    kind: "script",
    enabled: true,
    intervalMs: 500,
    scriptPath: "flaky-wake.mjs",
    pauseAfterErrors: 2,
  });
  store.saveBotConfig(cfg);

  let clock = 2_500_000_000_000;
  let scheduler: TriggerScheduler | undefined;
  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      now: () => clock,
      triggerTickMs: 60_000,
      triggerSleepJumpMs: 24 * 60 * 60_000,
      errorBackoffStepsMs: [15 * 60_000, 30 * 60_000, 60 * 60_000],
      onScheduler: (s) => {
        scheduler = s;
      },
    },
  });

  const backoffWakes = () =>
    h.calls
      .map((c) => textOf((c.context.messages as any[]).at(-1)?.content))
      .filter((t) => t.includes('Trigger "flaky-wake"') && /backoff|pausedForErrors/i.test(t));

  try {
    assert.ok(scheduler);

    // Error #1 (below pauseAfterErrors=2): no wake yet.
    clock += 500;
    await scheduler!.tick();
    await waitUntil(() => store.readTriggerState("selfhealer", "flaky-wake").errorStreak === 1);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(backoffWakes().length, 0, "single error below pauseAfterErrors must not wake the bot");

    // Error #2 (pausedForErrors: false -> true): wakes the bot ONCE with full diagnostic context!
    clock += 500;
    await scheduler!.tick();
    await waitUntil(() => store.readTriggerState("selfhealer", "flaky-wake").pausedForErrors === true);
    await waitUntil(() => backoffWakes().length === 1, 2000);
    const wake1 = backoffWakes()[0]!;
    assert.match(wake1, /flaky-wake/);
    assert.match(wake1, /2 consecutive error/);
    assert.match(wake1, /bad schema payload/);
    assert.match(wake1, /15m -> 30m -> 60m/);

    // Subsequent failed backoff probes (attempt 2 & 3) MUST NOT repeat wakes!
    clock += 15 * 60_000;
    await scheduler!.tick();
    await waitUntil(() => store.readTriggerState("selfhealer", "flaky-wake").errorStreak === 3);
    clock += 30 * 60_000;
    await scheduler!.tick();
    await waitUntil(() => store.readTriggerState("selfhealer", "flaky-wake").errorStreak === 4);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(backoffWakes().length, 1, "subsequent failed backoff probes must not spam repeat wakes");

    // Healthy probe recovers (pausedForErrors: true -> false) without waking.
    writeFileSync(modeFile, "ok", "utf8");
    clock += 60 * 60_000;
    await scheduler!.tick();
    await waitUntil(() => store.readTriggerState("selfhealer", "flaky-wake").pausedForErrors === false);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(backoffWakes().length, 1);

    // Fresh failure streak after recovery wakes ONCE again with the new error!
    writeFileSync(modeFile, "fail:second outage reason", "utf8");
    clock += 500;
    await scheduler!.tick();
    await waitUntil(() => store.readTriggerState("selfhealer", "flaky-wake").errorStreak === 1);
    clock += 500;
    await scheduler!.tick();
    await waitUntil(() => store.readTriggerState("selfhealer", "flaky-wake").pausedForErrors === true);
    await waitUntil(() => backoffWakes().length === 2, 2000);
    assert.match(backoffWakes()[1]!, /second outage reason/);
  } finally {
    await h.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("fleetLease outage-episode wake deduplication: at most 1 LLM wake per unrecovered episode across bots, preserves lease meta fields, and resets on healthy recovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-fleet-wake-dedup-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "alpha", name: "Alpha", role: "Primary", cwd: workspace });
  store.createBot({ id: "beta", name: "Beta", role: "Secondary", cwd: workspace });

  const modeFile = join(root, "mode.txt");
  writeFileSync(modeFile, "ok", "utf8");
  writeFileSync(
    join(store.paths().sharedDir, "fleet-poller.mjs"),
    `import { readFileSync } from "node:fs";
export default async function() {
  const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
  if (mode.startsWith("fail:")) throw new Error(mode.slice(5));
}
`,
    "utf8",
  );

  store.writeSharedTriggers([
    {
      id: "fleet-poller",
      kind: "script",
      enabled: true,
      intervalMs: 1_000,
      scriptPath: "fleet-poller.mjs",
      pauseAfterErrors: 2,
      fleetLease: true,
    },
  ]);

  let clock = 2_600_000_000_000;
  let schedA: TriggerScheduler | undefined;
  let schedB: TriggerScheduler | undefined;

  const a = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "alpha").session,
    overrides: {
      now: () => clock,
      lockDeps: { instanceId: "dedup-a" },
      triggerTickMs: 60_000,
      triggerSleepJumpMs: 24 * 60 * 60_000,
      errorBackoffStepsMs: [15 * 60_000, 30 * 60_000, 60 * 60_000],
      onScheduler: (s) => {
        schedA = s;
      },
    },
  });
  const b = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "beta").session,
    overrides: {
      now: () => clock,
      lockDeps: { instanceId: "dedup-b" },
      triggerTickMs: 60_000,
      triggerSleepJumpMs: 24 * 60 * 60_000,
      errorBackoffStepsMs: [15 * 60_000, 30 * 60_000, 60 * 60_000],
      onScheduler: (s) => {
        schedB = s;
      },
    },
  });

  const leaseMetaPath = join(store.paths().sharedStateDir, "lease-fleet-poller.meta.json");
  const readLeaseMeta = () => JSON.parse(readFileSync(leaseMetaPath, "utf8")) as Record<string, unknown>;
  const backoffWakes = (h: typeof a) =>
    h.calls
      .map((c) => textOf((c.context.messages as any[]).at(-1)?.content))
      .filter((t) => t.includes('Trigger "fleet-poller" entered error backoff'));

  try {
    assert.ok(schedA && schedB);

    // 1. Healthy baseline run on Alpha records lastHealthyAt.
    clock += 1_000;
    await schedA!.tick();
    await waitUntil(() => store.readTriggerState("alpha", "fleet-poller").lastRunAt !== undefined);
    const healthyAt1 = clock;
    const metaHealthy1 = readLeaseMeta();
    assert.equal(metaHealthy1.holderBotId, "alpha");
    assert.equal(metaHealthy1.lastStartedAt, healthyAt1);
    assert.equal(metaHealthy1.lastCompletedAt, healthyAt1);
    assert.equal(metaHealthy1.lastHealthyAt, healthyAt1);
    assert.equal(metaHealthy1.lastBackoffAlertAt, undefined);
    assert.equal(metaHealthy1.lastBackoffAlertBotId, undefined);

    // 2. Outage Episode #1: Alpha fails twice -> enters pausedForErrors and wakes ONCE.
    writeFileSync(modeFile, "fail:upstream MCP call_failed", "utf8");
    for (let i = 1; i <= 2; i++) {
      clock += 1_000;
      await schedA!.tick();
      await waitUntil(() => store.readTriggerState("alpha", "fleet-poller").errorStreak >= i);
    }
    assert.equal(store.readTriggerState("alpha", "fleet-poller").pausedForErrors, true);
    await waitUntil(() => backoffWakes(a).length === 1, 2000);
    assert.match(backoffWakes(a)[0]!, /upstream MCP call_failed/);

    const alertAt1 = clock;
    const metaAfterAlert1 = readLeaseMeta();
    assert.equal(metaAfterAlert1.lastHealthyAt, healthyAt1, "lastCompletedAt write must preserve lastHealthyAt");
    assert.equal(metaAfterAlert1.lastBackoffAlertAt, alertAt1, "lastCompletedAt write must preserve lastBackoffAlertAt");
    assert.equal(metaAfterAlert1.lastBackoffAlertBotId, "alpha", "lastCompletedAt write must preserve lastBackoffAlertBotId");
    assert.equal(metaAfterAlert1.lastStartedAt, alertAt1);
    assert.equal(metaAfterAlert1.lastCompletedAt, alertAt1);

    // 3. Failover to Beta during the SAME unrecovered outage: Beta picks up lease, fails twice,
    // enters local backoff + UI/desktop notifications, and MUST NOT fire a second LLM wake!
    for (let i = 1; i <= 2; i++) {
      clock += 1_000;
      await schedB!.tick();
      await waitUntil(() => store.readTriggerState("beta", "fleet-poller").errorStreak >= i);
    }
    const betaSt = store.readTriggerState("beta", "fleet-poller");
    assert.equal(betaSt.pausedForErrors, true, "Beta must still back off locally");
    assert.equal(betaSt.backoffAttempt, 1);
    assert.ok(betaSt.nextRetryAt, "Beta must schedule local backoff nextRetryAt");
    assert.ok(
      b.notices.some((n) => n.level === "error" && n.text.includes("fleet-poller")),
      "Beta local UI error notice still fires on backoff entry",
    );
    assert.ok(
      b.desktopAlerts.some((al) => al.body.includes("fleet-poller")),
      "Beta local desktop alert still fires on backoff entry",
    );

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(backoffWakes(b).length, 0, "Beta must skip LLM wake when Alpha already alerted for this outage episode");
    assert.equal(backoffWakes(a).length, 1, "Alpha must still have exactly 1 LLM wake");

    // Beta's lastStartedAt/lastCompletedAt writes MUST preserve Alpha's alert and prior lastHealthyAt!
    const metaAfterBetaFail = readLeaseMeta();
    assert.equal(metaAfterBetaFail.holderBotId, "beta");
    assert.equal(metaAfterBetaFail.lastStartedAt, clock);
    assert.equal(metaAfterBetaFail.lastCompletedAt, clock);
    assert.equal(metaAfterBetaFail.lastHealthyAt, healthyAt1, "Beta start/complete writes must preserve lastHealthyAt");
    assert.equal(metaAfterBetaFail.lastBackoffAlertAt, alertAt1, "Beta start/complete writes must preserve lastBackoffAlertAt");
    assert.equal(metaAfterBetaFail.lastBackoffAlertBotId, "alpha", "Beta start/complete writes must preserve lastBackoffAlertBotId");

    // 4. Manual reset on Beta while upstream is STILL failing must not re-fire a duplicate wake.
    store.resetTriggerErrorState("beta", "fleet-poller");
    schedB!.reload();
    for (let i = 1; i <= 2; i++) {
      clock += 1_000;
      await schedB!.tick();
      await waitUntil(() => store.readTriggerState("beta", "fleet-poller").errorStreak >= i);
    }
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(backoffWakes(b).length, 0, "resetting while still unrecovered must not fire a duplicate fleet wake");

    // 5. Healthy recovery on EITHER bot (Beta via runNow, then Alpha via backoff probe) advances lastHealthyAt
    // past lastBackoffAlertAt and preserves historical alert metadata across subsequent ticks.
    writeFileSync(modeFile, "ok", "utf8");
    clock += 1_000;
    const recB = await schedB!.runNow("fleet-poller");
    assert.equal(recB.outcome, "skipped");
    assert.equal(store.readTriggerState("beta", "fleet-poller").pausedForErrors, false);
    const healthyAt2 = clock;
    const metaAfterRecovery = readLeaseMeta();
    assert.equal(metaAfterRecovery.lastHealthyAt, healthyAt2, "healthy run advances lastHealthyAt past lastBackoffAlertAt");
    assert.ok((metaAfterRecovery.lastHealthyAt as number) > alertAt1);
    assert.equal(metaAfterRecovery.lastBackoffAlertAt, alertAt1, "healthy run preserves lastBackoffAlertAt");
    assert.equal(metaAfterRecovery.lastBackoffAlertBotId, "alpha", "healthy run preserves lastBackoffAlertBotId");

    // Let Alpha recover on its 15m backoff probe too so both bots are healthy before Outage Episode #2.
    clock += 15 * 60_000;
    await schedA!.tick();
    await waitUntil(() => store.readTriggerState("alpha", "fleet-poller").pausedForErrors === false);
    const healthyAt3 = clock;
    const metaAfterAlphaRecovery = readLeaseMeta();
    assert.equal(metaAfterAlphaRecovery.lastHealthyAt, healthyAt3);
    assert.equal(metaAfterAlphaRecovery.lastBackoffAlertAt, alertAt1, "subsequent healthy tick preserves lastBackoffAlertAt");
    assert.equal(metaAfterAlphaRecovery.lastBackoffAlertBotId, "alpha", "subsequent healthy tick preserves lastBackoffAlertBotId");

    // 6. Outage Episode #2 (genuinely new outage after recovery): Beta enters backoff -> wakes ONCE;
    // Alpha takes over -> backs off locally with ZERO second wake!
    writeFileSync(modeFile, "fail:second distinct outage", "utf8");
    for (let i = 1; i <= 2; i++) {
      clock += 1_000;
      await schedB!.tick();
      await waitUntil(() => store.readTriggerState("beta", "fleet-poller").errorStreak >= i);
    }
    await waitUntil(() => backoffWakes(b).length === 1, 2000);
    assert.match(backoffWakes(b)[0]!, /second distinct outage/);
    const alertAt2 = clock;
    const metaAfterAlert2 = readLeaseMeta();
    assert.equal(metaAfterAlert2.lastBackoffAlertAt, alertAt2);
    assert.equal(metaAfterAlert2.lastBackoffAlertBotId, "beta");
    assert.equal(metaAfterAlert2.lastHealthyAt, healthyAt3);

    for (let i = 1; i <= 2; i++) {
      clock += 1_000;
      await schedA!.tick();
      await waitUntil(() => store.readTriggerState("alpha", "fleet-poller").errorStreak >= i);
    }
    assert.equal(store.readTriggerState("alpha", "fleet-poller").pausedForErrors, true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(backoffWakes(a).length, 1, "Alpha must NOT fire a second wake for Episode #2 after Beta already alerted");
    assert.equal(backoffWakes(b).length, 1);
  } finally {
    await a.dispose();
    await b.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("fleetLease wake dedup edge cases: never-healthy initial outage, lease-cooldown skip never forges lastHealthyAt, and undelivered wake allows peer failover alert", async () => {
  const { TriggerScheduler } = await import("./triggers.ts");
  const { BotLockManager } = await import("./locks.ts");

  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-fleet-wake-edges-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "alpha", name: "Alpha", role: "Primary", cwd: workspace });
  store.createBot({ id: "beta", name: "Beta", role: "Secondary", cwd: workspace });
  store.createBot({ id: "gamma", name: "Gamma", role: "Tertiary", cwd: workspace });

  writeFileSync(
    join(store.paths().sharedDir, "always-fail.mjs"),
    `export default async function() { throw new Error("initial boot outage"); }\n`,
    "utf8",
  );
  store.writeSharedTriggers([
    {
      id: "always-fail",
      kind: "script",
      enabled: true,
      intervalMs: 1_000,
      scriptPath: "always-fail.mjs",
      pauseAfterErrors: 1,
      fleetLease: true,
    },
  ]);

  let clock = 2_700_000_000_000;
  const wakes: Array<{ bot: string; text: string }> = [];
  const makeScheduler = (botId: string, deliverReturn: boolean) =>
    new TriggerScheduler({
      store,
      botId,
      locks: new BotLockManager({ instanceId: `edge-${botId}`, now: () => clock }),
      events: { emit() {} },
      notifier: { notify() {} },
      now: () => clock,
      tickMs: 60_000,
      sleepJumpMs: 24 * 60 * 60_000,
      errorBackoffStepsMs: [15 * 60_000, 30 * 60_000, 60 * 60_000],
      onNotify: () => {},
      deliver: (text) => {
        if (deliverReturn) wakes.push({ bot: botId, text });
        return deliverReturn;
      },
    });

  // Alpha fails to deliver (returns false, e.g. session closing), Beta & Gamma are live.
  const schedA = makeScheduler("alpha", false);
  const schedB = makeScheduler("beta", true);
  const schedC = makeScheduler("gamma", true);
  const leaseMetaPath = join(store.paths().sharedStateDir, "lease-always-fail.meta.json");

  try {
    schedA.start();
    schedB.start();
    schedC.start();

    // 1. Alpha fails on a never-healthy trigger, but deliver() returns false -> MUST NOT record lastBackoffAlertAt!
    clock += 1_000;
    await schedA.tick();
    await waitUntil(() => store.readTriggerState("alpha", "always-fail").pausedForErrors === true);
    const metaAfterUndelivered = JSON.parse(readFileSync(leaseMetaPath, "utf8")) as Record<string, unknown>;
    assert.equal(metaAfterUndelivered.lastHealthyAt, undefined, "failed run must not set lastHealthyAt");
    assert.equal(metaAfterUndelivered.lastBackoffAlertAt, undefined, "undelivered wake must not record lastBackoffAlertAt");
    assert.equal(wakes.length, 0);

    // 2. Beta ticks within lease cooldown (+200ms < 800ms) -> skipped as "fleet lease recent", must NOT set lastHealthyAt!
    clock += 200;
    await schedB.tick();
    await new Promise((r) => setTimeout(r, 30));
    const metaAfterSkip = JSON.parse(readFileSync(leaseMetaPath, "utf8")) as Record<string, unknown>;
    assert.equal(metaAfterSkip.lastHealthyAt, undefined, "fleet-lease cooldown skip must never set lastHealthyAt");
    assert.equal(store.readTriggerState("beta", "always-fail").errorStreak, 0);

    // 3. Beta runs after cooldown on never-healthy trigger -> delivers the single fleet wake & records alert!
    clock += 1_000;
    await schedB.tick();
    await waitUntil(() => store.readTriggerState("beta", "always-fail").pausedForErrors === true);
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0]!.bot, "beta");
    const metaAfterBetaAlert = JSON.parse(readFileSync(leaseMetaPath, "utf8")) as Record<string, unknown>;
    assert.equal(metaAfterBetaAlert.lastHealthyAt, undefined);
    assert.equal(metaAfterBetaAlert.lastBackoffAlertAt, clock);
    assert.equal(metaAfterBetaAlert.lastBackoffAlertBotId, "beta");

    // 4. Gamma runs after cooldown on the same never-healthy episode -> backs off locally, ZERO second wake!
    clock += 1_000;
    await schedC.tick();
    await waitUntil(() => store.readTriggerState("gamma", "always-fail").pausedForErrors === true);
    assert.equal(wakes.length, 1, "Gamma must be deduplicated on never-healthy outage episode after Beta alerted");
  } finally {
    schedA.stop();
    schedB.stop();
    schedC.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

// Enforces docs/adr/20261215-adaptive-fast-poller-trigger-backoff.md
test("adaptive fast-poller error backoff: 25s poller uses 2m->5m->15m->60m cap while slow/cron triggers keep 15m->30m->60m", async () => {
  const { TriggerScheduler, resolveTriggerErrorBackoffStepsMs } = await import("./triggers.ts");
  const { FAST_TRIGGER_ERROR_BACKOFF_STEPS_MS, DEFAULT_TRIGGER_ERROR_BACKOFF_STEPS_MS } = await import("./types.ts");

  const M = 60_000;
  assert.deepEqual(FAST_TRIGGER_ERROR_BACKOFF_STEPS_MS, [2 * M, 5 * M, 15 * M, 60 * M]);
  assert.deepEqual(DEFAULT_TRIGGER_ERROR_BACKOFF_STEPS_MS, [15 * M, 30 * M, 60 * M]);

  // Pure ladder resolution across fast, medium, boundary, slow, cron, and explicit override triggers.
  assert.deepEqual(resolveTriggerErrorBackoffStepsMs({ kind: "script", intervalMs: 10_000 }), [2 * M, 5 * M, 15 * M, 60 * M]);
  assert.deepEqual(resolveTriggerErrorBackoffStepsMs({ kind: "script", intervalMs: 25_000 }), [2 * M, 5 * M, 15 * M, 60 * M]);
  assert.deepEqual(resolveTriggerErrorBackoffStepsMs({ kind: "script", intervalMs: 30_000 }), [2 * M, 5 * M, 15 * M, 60 * M]);
  assert.deepEqual(resolveTriggerErrorBackoffStepsMs({ kind: "script", intervalMs: 60_000 }), [4 * M, 5 * M, 15 * M, 60 * M]);
  assert.deepEqual(resolveTriggerErrorBackoffStepsMs({ kind: "script", intervalMs: 120_000 }), [8 * M, 15 * M, 60 * M]);
  assert.deepEqual(resolveTriggerErrorBackoffStepsMs({ kind: "script", intervalMs: 180_000 }), [12 * M, 15 * M, 60 * M]);
  assert.deepEqual(resolveTriggerErrorBackoffStepsMs({ kind: "script", intervalMs: 225_000 }), [15 * M, 30 * M, 60 * M]);
  assert.deepEqual(resolveTriggerErrorBackoffStepsMs({ kind: "script", intervalMs: 300_000 }), [15 * M, 30 * M, 60 * M]);
  assert.deepEqual(resolveTriggerErrorBackoffStepsMs({ kind: "script", intervalMs: 30 * M }), [30 * M, 30 * M, 60 * M]);
  assert.deepEqual(resolveTriggerErrorBackoffStepsMs({ kind: "cron" }), [15 * M, 30 * M, 60 * M]);
  assert.deepEqual(
    resolveTriggerErrorBackoffStepsMs({ kind: "script", intervalMs: 2_500 }, [1_000, 2_000, 4_000]),
    [2_500, 2_500, 4_000],
  );

  const root = mkdtempSync(join(tmpdir(), "pi-bots-d3-adaptive-backoff-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "adaptive", name: "Adaptive", role: "Tests adaptive backoff", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "adaptive");
  const failFlag = join(root, "fail.flag");
  writeFileSync(failFlag, "1", "utf8");
  writeFileSync(
    join(bp.triggersDir, "boom.mjs"),
    `import { existsSync } from "node:fs";
export default async function() {
  if (existsSync(${JSON.stringify(failFlag)})) throw new Error("blip");
}
`,
    "utf8",
  );

  const cfg = store.requireConfig("adaptive");
  cfg.triggers.push(
    { id: "fast-25s", kind: "script", enabled: true, intervalMs: 25_000, scriptPath: "boom.mjs", pauseAfterErrors: 2 },
    { id: "mid-2m", kind: "script", enabled: true, intervalMs: 120_000, scriptPath: "boom.mjs", pauseAfterErrors: 2 },
    { id: "slow-5m", kind: "script", enabled: true, intervalMs: 300_000, scriptPath: "boom.mjs", pauseAfterErrors: 2 },
    { id: "cron-job", kind: "script", enabled: true, cron: "*/5 * * * *", scriptPath: "boom.mjs", pauseAfterErrors: 2 },
  );
  store.saveBotConfig(cfg);

  // Align start to an exact 5-minute boundary so cron */5 schedules cleanly.
  let clock = Date.parse("2026-12-15T10:00:00.000Z");
  const wakes: string[] = [];
  const sched = new TriggerScheduler({
    store,
    botId: "adaptive",
    events: { emit() {} },
    notifier: { notify() {} },
    now: () => clock,
    tickMs: 60_000,
    sleepJumpMs: 24 * 60 * 60_000,
    onNotify: () => {},
    deliver: (text) => {
      wakes.push(text);
      return true;
    },
  });

  try {
    sched.start();

    // Drive fast-25s into backoff (2 errors at +25s, +50s) -> step 1 MUST be 2m (NOT 15m!).
    for (let i = 1; i <= 2; i++) {
      clock += 25_000;
      await sched.tick();
      await waitUntil(() => store.readTriggerState("adaptive", "fast-25s").errorStreak >= i);
    }
    const fast1 = store.readTriggerState("adaptive", "fast-25s");
    assert.equal(fast1.pausedForErrors, true);
    assert.equal(fast1.backoffAttempt, 1);
    assert.equal(Date.parse(fast1.nextRetryAt ?? ""), clock + 2 * M, "25s fast poller must start backoff at 2m");
    const fastWake = wakes.find((w) => w.includes('Trigger "fast-25s" entered error backoff')) ?? "";
    assert.match(fastWake, /2m -> 5m -> 15m -> 60m cap \(next probe in 2m/);

    // Advance fast-25s through 2m -> 5m -> 15m -> 60m -> 60m cap.
    clock += 2 * M;
    await sched.tick();
    await waitUntil(() => store.readTriggerState("adaptive", "fast-25s").errorStreak >= 3);
    assert.equal(Date.parse(store.readTriggerState("adaptive", "fast-25s").nextRetryAt ?? ""), clock + 5 * M);

    clock += 5 * M;
    await sched.tick();
    await waitUntil(() => store.readTriggerState("adaptive", "fast-25s").errorStreak >= 4);
    assert.equal(Date.parse(store.readTriggerState("adaptive", "fast-25s").nextRetryAt ?? ""), clock + 15 * M);

    clock += 15 * M;
    await sched.tick();
    await waitUntil(() => store.readTriggerState("adaptive", "fast-25s").errorStreak >= 5);
    assert.equal(Date.parse(store.readTriggerState("adaptive", "fast-25s").nextRetryAt ?? ""), clock + 60 * M);

    clock += 60 * M;
    await sched.tick();
    await waitUntil(() => store.readTriggerState("adaptive", "fast-25s").errorStreak >= 6);
    assert.equal(Date.parse(store.readTriggerState("adaptive", "fast-25s").nextRetryAt ?? ""), clock + 60 * M, "fast poller caps at 60m");

    // Check mid-2m (120s * 4 = 8m -> 15m -> 60m), slow-5m (15m -> 30m -> 60m), and cron-job (15m -> 30m -> 60m)!
    const midWake = wakes.find((w) => w.includes('Trigger "mid-2m" entered error backoff')) ?? "";
    assert.match(midWake, /8m -> 15m -> 60m cap \(next probe in 8m/);
    const slowWake = wakes.find((w) => w.includes('Trigger "slow-5m" entered error backoff')) ?? "";
    assert.match(slowWake, /15m -> 30m -> 60m cap \(next probe in 15m/);
    const cronWake = wakes.find((w) => w.includes('Trigger "cron-job" entered error backoff')) ?? "";
    assert.match(cronWake, /15m -> 30m -> 60m cap \(next probe in 15m/);

    // Verify fast-25s self-heals on first healthy probe and returns to normal cadence.
    rmSync(failFlag, { force: true });
    clock += 60 * M;
    await sched.tick();
    await waitUntil(() => store.readTriggerState("adaptive", "fast-25s").pausedForErrors === false);
    assert.equal(store.readTriggerState("adaptive", "fast-25s").errorStreak, 0);
    assert.equal(store.readTriggerState("adaptive", "fast-25s").backoffAttempt, undefined);
  } finally {
    sched.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
