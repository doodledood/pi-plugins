import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBotHarness, textOf, waitUntil } from "./pi-harness.ts";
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
      assert.equal(h2.calls.length, 0, "throwing script aborts buffered emits");
      assert.ok(h2.desktopAlerts.some((a) => a.title.includes("trigger paused")));
      assert.equal(h2.statuses.get("pi-bots"), "bot:ErrBot · 1 paused", "status badge flags paused trigger count");

      // Recover script and verify runNow unpauses AND reschedules subsequent scheduled ticks (OR-4 regression)!
      await new Promise((r) => setTimeout(r, 20));
      writeFileSync(join(errBp.triggersDir, "boom.mjs"), `export default async function(ctx) { ctx.emit("RECOVERED"); }\n`, "utf8");
      const recRes = await errSched!.runNow("boom");
      assert.equal(recRes.outcome, "woke");
      await waitUntil(() => h2.calls.length >= 1);
      errClock += 600;
      await errSched!.tick();
      await waitUntil(() => h2.calls.length >= 2, 3000);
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
