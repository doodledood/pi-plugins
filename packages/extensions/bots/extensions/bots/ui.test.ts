import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { buildPanelSnapshot, executePanelAction, type BotCommandsHandle } from "./commands.ts";
import { BotLockManager } from "./locks.ts";
import { escapeAppleScriptString } from "./notify.ts";
import { createBotHarness } from "./pi-harness.ts";
import { BotStore, getSingleBotPaths, parseTrigger, writeJsonAtomic } from "./store.ts";
import { stripControlChars } from "./types.ts";
import { BotsPanel, type BotsPanelAction, type BotsPanelSnapshot, type Paint } from "./ui.ts";
import { readWorkerRecords } from "./workers.ts";

const plainPaint: Paint = {
  fg: (_c, text) => text,
  bold: (text) => text,
};

/** Real ANSI SGR paint simulating live Pi Theme output so ANSI truncation bugs cannot hide. */
const ansiPaint: Paint = {
  fg: (c, text) => {
    const code = c === "error" ? "31" : c === "success" ? "32" : c === "warning" ? "33" : c === "accent" ? "34" : "90";
    return `\x1b[${code}m${text}\x1b[39m`;
  },
  bold: (text) => `\x1b[1m${text}\x1b[22m`,
};

function makeRichSnapshot(): BotsPanelSnapshot {
  const now = "2026-12-07T12:00:00.000Z";
  return {
    activeBotId: "feature-checkout-orchestrator",
    sharedRules: {
      schemaVersion: 1,
      defaultEffect: "allow",
      allowSelfRuleEdit: false,
      rules: [
        { id: "r1", tool: "bash", match: "*rm -rf*", effect: "deny", note: "Block destructive rm" },
        { id: "r2", tool: "mcp:slack/slack_send_message", effect: "ask", note: "Confirm channel sends" },
      ],
    },
    sharedTriggers: [
      { id: "memory-prune", kind: "cron", enabled: true, cron: "0 18 * * 0", prompt: "Prune memory" },
      { id: "fleet-inbox", kind: "script", enabled: true, intervalMs: 120_000, scriptPath: "inbox.mjs", fleetLease: true },
    ],
    bots: [
      {
        config: {
          schemaVersion: 1,
          id: "feature-checkout-orchestrator",
          name: "Checkout Feature Orchestrator",
          role: "Owns checkout refactor PRs, Slack updates, and child worker sessions",
          cwd: "/workspace/checkout-service",
          model: "anthropic/claude-opus-5-5",
          thinking: "high",
          inheritSharedRules: true,
          inheritSharedTriggers: true,
          triggers: [
            { id: "slack-poll", kind: "script", enabled: true, intervalMs: 60_000, scriptPath: "slack.mjs" },
            { id: "ci-watch", kind: "command", enabled: true, cron: "*/10 * * * *", command: "gh pr checks" },
          ],
          createdAt: now,
          updatedAt: now,
        },
        active: true,
        isCurrent: true,
        lockPid: 123456,
        inboxCount: 2,
        pausedTriggerCount: 1,
        effectiveTriggers: [
          {
            trigger: { id: "slack-poll", kind: "script", enabled: true, intervalMs: 60_000, scriptPath: "slack.mjs" },
            source: "bot",
            overridesShared: false,
          },
          {
            trigger: { id: "ci-watch", kind: "command", enabled: true, cron: "*/10 * * * *", command: "gh pr checks" },
            source: "bot",
            overridesShared: false,
          },
          {
            trigger: { id: "memory-prune", kind: "cron", enabled: true, cron: "0 18 * * 0", prompt: "Prune memory" },
            source: "shared",
            overridesShared: false,
          },
        ],
        triggerStates: {
          "slack-poll": { schemaVersion: 1, errorStreak: 0, history: [] },
          "ci-watch": {
            schemaVersion: 1,
            errorStreak: 5,
            pausedForErrors: true,
            lastError: "gh auth expired; run gh auth login",
            history: [],
          },
          "memory-prune": { schemaVersion: 1, errorStreak: 0, history: [] },
        },
        workers: [
          {
            schemaVersion: 1,
            workerId: "w-a1b2c3d4",
            label: "checkout-refactor",
            cwd: "/workspace/checkout-service",
            sessionFile: "/tmp/w-a1b2c3d4.jsonl",
            status: "waiting_input",
            createdAt: now,
            updatedAt: now,
            lastActivityAt: now,
            pendingDialog: {
              requestId: "dlg-9",
              method: "select",
              title: "Choose migration strategy",
              options: ["Expand/contract", "Single PR"],
              requestedAt: now,
            },
          },
        ],
        botRules: [{ id: "b1", tool: "mcp:slack/slack_read_channel", effect: "allow", note: "Zero-token polling" }],
        effectiveDefaultEffect: "allow",
        effectiveAllowSelfRuleEdit: false,
      },
      {
        config: {
          schemaVersion: 1,
          id: "builder",
          name: "Builder",
          role: "Spins up project bots inheriting shared rules",
          cwd: "/workspace",
          inheritSharedRules: true,
          triggers: [],
          createdAt: now,
          updatedAt: now,
        },
        active: true,
        isCurrent: false,
        lockPid: 99999,
        inboxCount: 0,
        pausedTriggerCount: 0,
        effectiveTriggers: [],
        triggerStates: {},
        workers: [],
        botRules: [],
        effectiveDefaultEffect: "allow",
        effectiveAllowSelfRuleEdit: true,
      },
      {
        config: {
          schemaVersion: 1,
          id: "digest",
          name: "Daily Digest",
          role: "Summarizes overnight PRs and issues",
          cwd: "/workspace",
          inheritSharedRules: true,
          triggers: [],
          createdAt: now,
          updatedAt: now,
        },
        active: false,
        isCurrent: false,
        inboxCount: 1,
        pausedTriggerCount: 0,
        effectiveTriggers: [],
        triggerStates: {},
        workers: [],
        botRules: [],
        effectiveDefaultEffect: "allow",
        effectiveAllowSelfRuleEdit: false,
      },
    ],
  };
}

function assertValidAnsiAndWidth(lines: string[], width: number, label: string): void {
  for (const line of lines) {
    assert.ok(visibleWidth(line) <= width, `${label} exceeded ${width} cols (${visibleWidth(line)}): ${line}`);
    // Verify no split/unterminated CSI escape sequences (e.g. `\x1b[…`).
    assert.doesNotMatch(line, /\x1b\[[^\x40-\x7e]*…/, `${label} sliced ANSI CSI sequence mid-token: ${JSON.stringify(line)}`);
  }
}

test("BotsPanel renders strictly within width with real ANSI paint at 60/100/140 cols, wraps key hints, guards tabs, and requires explicit y on delete", async () => {
  const widths = [60, 100, 140];

  const emptySnap: BotsPanelSnapshot = {
    bots: [],
    sharedRules: { schemaVersion: 1, defaultEffect: "allow", allowSelfRuleEdit: false, rules: [] },
    sharedTriggers: [],
  };
  for (const paint of [plainPaint, ansiPaint]) {
    for (const w of widths) {
      const panel = new BotsPanel(() => emptySnap, async () => {}, () => {}, paint, () => {});
      const lines = panel.render(w);
      assertValidAnsiAndWidth(lines, w, `empty@${w}`);
      const text = lines.join("\n");
      assert.match(text, /No local bots configured yet/);
      assert.match(text, /esc close/);
      assert.doesNotMatch(text, /Triggers|Workers/);
    }
  }

  const snap = makeRichSnapshot();
  const fired: BotsPanelAction[] = [];
  for (const paint of [plainPaint, ansiPaint]) {
    for (const w of widths) {
      fired.length = 0;
      const panel = new BotsPanel(
        () => snap,
        async (a) => {
          fired.push(a);
        },
        () => {},
        paint,
        () => {},
      );

      // List view: bot names, offline row, needs input, and esc close all visible even at 60 cols!
      const listLines = panel.render(w);
      assertValidAnsiAndWidth(listLines, w, `list@${w}`);
      assert.match(listLines.join("\n"), /Checkout Feature Orchestrator/);
      assert.match(listLines.join("\n"), /Daily Digest/);
      assert.match(listLines.join("\n"), /offline/);
      assert.match(listLines.join("\n"), /needs input/);
      assert.match(listLines.join("\n"), /esc close/);

      // Detail: triggers — pressing p/a/+ on triggers MUST NOT mutate rules; pressing t on paused trigger sends enabled:true!
      panel.handleInput("i");
      panel.handleInput("p");
      panel.handleInput("a");
      panel.handleInput("+");
      assert.equal(fired.length, 0, "rule hotkeys must not fire on triggers tab");
      panel.handleInput("j"); // select paused ci-watch
      const trigLines = panel.render(w);
      assertValidAnsiAndWidth(trigLines, w, `detail:triggers@${w}`);
      assert.match(trigLines.join("\n"), /t unpause/);
      assert.match(trigLines.join("\n"), /esc back/);
      panel.handleInput("t");
      assert.deepEqual(fired[0], { kind: "toggle_trigger", botId: "feature-checkout-orchestrator", triggerId: "ci-watch", enabled: true });
      await new Promise((r) => setImmediate(r));

      // Detail: workers
      panel.handleInput("\t");
      const workerLines = panel.render(w);
      assertValidAnsiAndWidth(workerLines, w, `detail:workers@${w}`);
      assert.match(workerLines.join("\n"), /checkout-refactor/);
      assert.match(workerLines.join("\n"), /needs input/);

      // Detail: rules — shows bot rule note + inherited shared rules!
      panel.handleInput("\t");
      const ruleLines = panel.render(w);
      assertValidAnsiAndWidth(ruleLines, w, `detail:rules@${w}`);
      assert.match(ruleLines.join("\n"), w >= 100 ? /Zero-token polling/ : /Zero-token/);
      assert.match(ruleLines.join("\n"), /Inherited shared rules/);

      // Confirm delete from detail: reflexive Enter must NOT delete; Escape returns to detail!
      fired.length = 0;
      panel.handleInput("d");
      const delLines = panel.render(w);
      assertValidAnsiAndWidth(delLines, w, `confirm-delete@${w}`);
      assert.match(delLines.join("\n"), /Checkout Feature Orchestrator/);
      assert.match(delLines.join("\n"), /feature-checkout-orchestrator/);
      assert.match(delLines.join("\n"), /y delete/);
      panel.handleInput("\r"); // Enter ignored
      assert.equal(fired.length, 0, "reflexive Enter must not confirm permanent deletion");
      panel.handleInput("n");
      assert.equal(panel.mode, "detail", "cancelling confirm-delete returns to detail view");

      // Back to list, select locked Builder (PID 99999), press d -> refuses with PID!
      panel.handleInput("\x1b");
      panel.handleInput("j");
      panel.handleInput("d");
      const lockedLines = panel.render(w);
      assertValidAnsiAndWidth(lockedLines, w, `locked-delete@${w}`);
      assert.match(lockedLines.join("\n"), /Cannot delete online bot/);
      assert.match(lockedLines.join("\n"), /PID 99999/);
      panel.handleInput("y");
      assert.equal(fired.length, 0, "locked bot cannot be deleted");

      // Shared rules & shared triggers views (Tab switches between them!)
      panel.handleInput("n");
      panel.handleInput("s");
      const sharedLines = panel.render(w);
      assertValidAnsiAndWidth(sharedLines, w, `shared-rules@${w}`);
      assert.match(sharedLines.join("\n"), /Shared rules/);
      assert.match(sharedLines.join("\n"), /esc back/);

      panel.handleInput("\t");
      const sharedTrigLines = panel.render(w);
      assertValidAnsiAndWidth(sharedTrigLines, w, `shared-triggers@${w}`);
      assert.match(sharedTrigLines.join("\n"), /Shared triggers/);
      assert.match(sharedTrigLines.join("\n"), /memory-prune/);
      assert.match(sharedTrigLines.join("\n"), /fleet/);
      assert.match(sharedTrigLines.join("\n"), /esc back/);
    }
  }
});

test("BotsPanel scrolls long bot lists keeping selection and footer visible, and clamps cursor after rule deletion", () => {
  const now = "2026-12-07T12:00:00.000Z";
  const sharedRules = {
    schemaVersion: 1 as const,
    defaultEffect: "allow" as const,
    allowSelfRuleEdit: false,
    rules: [
      { id: "r1", tool: "bash", effect: "ask" as const },
      { id: "r2", tool: "write", effect: "deny" as const },
    ],
  };
  const snap: BotsPanelSnapshot = {
    sharedRules,
    sharedTriggers: [],
    bots: Array.from({ length: 12 }, (_, i) => ({
      config: {
        schemaVersion: 1 as const,
        id: `bot-${String(i).padStart(2, "0")}`,
        name: `Bot ${i}`,
        role: `Role for bot ${i}`,
        cwd: "/tmp",
        inheritSharedRules: true,
        triggers: [],
        createdAt: now,
        updatedAt: now,
      },
      active: false,
      isCurrent: false,
      inboxCount: 0,
      pausedTriggerCount: 0,
      effectiveTriggers: [],
      triggerStates: {},
      workers: [],
      botRules: [],
      effectiveDefaultEffect: "allow" as const,
      effectiveAllowSelfRuleEdit: false,
    })),
  };

  const panel = new BotsPanel(() => snap, async () => {}, () => {}, plainPaint, () => {}, () => 16);
  for (let i = 0; i < 10; i++) panel.handleInput("j");
  const lines = panel.render(80);
  const text = lines.join("\n");
  assert.match(text, /Bot 10/, "selected item near end of long list stays scrolled into view");
  assert.match(text, /↑ \d+ more/, "top overflow marker shown");
  assert.match(text, /esc close/, "footer stays pinned on screen");

  // Shared rule cursor clamping after deleting last rule.
  panel.handleInput("s");
  panel.handleInput("j"); // index 1 (last rule)
  sharedRules.rules.pop();
  panel.refresh();
  assert.equal(panel.sharedRuleIdx, 0, "sharedRuleIdx clamped after deleting last rule");

  // Tight terminal height + wrapped multi-line error feedback still keeps BOTH selected item AND pinned footer (`esc back`) visible and adds truncation ellipsis!
  const tightSnap: BotsPanelSnapshot = {
    ...makeRichSnapshot(),
    notice: {
      level: "error",
      text: "Very long multi-line error message explaining why a rule or config file failed to load cleanly across narrow viewports so feedback wraps onto multiple rows without pushing the footer off screen.",
    },
  };
  const tightPanel = new BotsPanel(() => tightSnap, async () => {}, () => {}, plainPaint, () => {}, () => 17);
  tightPanel.handleInput("i");
  tightPanel.handleInput("\t");
  tightPanel.handleInput("\t"); // detail:rules
  const tightLines = tightPanel.render(60);
  const tightText = tightLines.join("\n");
  assert.ok(tightLines.length <= 17);
  assert.match(tightText, /mcp:slack\/slack_read_channel/, "selected rule must never be displaced by ↑ marker under tight height");
  assert.match(tightText, /esc back/, "pinned footer never sliced off under tight height + wrapped feedback");

  // Inherited shared rules are scrollable with j/k when exceeding viewport!
  const manySharedSnap = makeRichSnapshot();
  manySharedSnap.sharedRules.rules = Array.from({ length: 8 }, (_, idx) => ({
    id: `sr-${idx}`,
    tool: `mcp:svc/tool_${idx}`,
    effect: "ask" as const,
  }));
  const scrollRulesPanel = new BotsPanel(() => manySharedSnap, async () => {}, () => {}, plainPaint, () => {}, () => 19);
  scrollRulesPanel.handleInput("i");
  scrollRulesPanel.handleInput("\t");
  scrollRulesPanel.handleInput("\t");
  for (let i = 0; i < 8; i++) scrollRulesPanel.handleInput("j");
  assert.match(scrollRulesPanel.render(100).join("\n"), /mcp:svc\/tool_7/, "j scrolls into inherited shared rules");

  // Long worker label at 51/60 cols never clips "needs input", and errored worker shows lastError!
  const workerEdgeSnap = makeRichSnapshot();
  workerEdgeSnap.bots[0]!.workers = [
    {
      ...workerEdgeSnap.bots[0]!.workers[0]!,
      label: "checkout-refactor-payment-migration-long-name",
    },
    {
      schemaVersion: 1,
      workerId: "w-deadbeef",
      label: "nightly-audit",
      cwd: "/workspace",
      sessionFile: "/tmp/w-deadbeef.jsonl",
      status: "error",
      createdAt: "2026-12-07T12:00:00.000Z",
      updatedAt: "2026-12-07T12:00:00.000Z",
      lastActivityAt: "2026-12-07T12:00:00.000Z",
      lastError: "Process exited with code 1:\n401 unauthorized\rdetail",
    },
  ];
  const workerEdgePanel = new BotsPanel(() => workerEdgeSnap, async () => {}, () => {}, ansiPaint, () => {});
  workerEdgePanel.handleInput("i");
  workerEdgePanel.handleInput("\t"); // detail:workers
  for (const w of [51, 60]) {
    const rendered = workerEdgePanel.render(w);
    assertValidAnsiAndWidth(rendered, w, `workerEdge@${w}`);
    for (const row of rendered) {
      assert.doesNotMatch(row, /[\r\n]/, "rendered TUI row must never contain embedded CR/LF");
    }
    const txt = rendered.join("\n");
    assert.match(txt, /needs input/, `worker status must not clip at ${w} cols`);
    assert.match(txt, w >= 60 ? /401 unauthorized/ : /401 unauth/, `errored worker must show lastError at ${w} cols`);
  }

  // AppleScript escaping slices BEFORE escaping and normalizes bare CR so trailing quotes never produce a dangling backslash.
  const tricky = `${"a".repeat(239)}"tail\rbare`;
  const escaped = escapeAppleScriptString(tricky);
  assert.equal(escaped.endsWith('\\"'), true, "quote at char 240 stays properly escaped, never dangling backslash");
  assert.doesNotMatch(escaped, /[\r\n]/);

  // inheritSharedRules=false without bot overrides displays `(default)`, never `(shared)`!
  const detachedSnap = makeRichSnapshot();
  detachedSnap.bots[0]!.config.inheritSharedRules = false;
  const detachedPanel = new BotsPanel(() => detachedSnap, async () => {}, () => {}, plainPaint, () => {});
  detachedPanel.handleInput("i");
  detachedPanel.handleInput("\t");
  detachedPanel.handleInput("\t");
  const detachedText = detachedPanel.render(100).join("\n");
  assert.match(detachedText, /Default: allow \(default\) · Self-edit: off \(default\) · Inherit shared: no/);
  assert.doesNotMatch(detachedText, /\(shared\)/);
});

test("executePanelAction supports create_bot, edit_bot (incl. thinking + Escape cancel), rules/policy toggles, and trigger toggle", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-actions-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  const locks = new BotLockManager({ instanceId: "act-1" });
  const handle: BotCommandsHandle = {
    store,
    locks,
    now: Date.now,
    getActiveBotId: () => undefined,
    getTriggerScheduler: () => undefined,
    getWorkerSupervisor: () => undefined,
    notify: () => {},
    refreshStatusBadge: () => {},
  };

  let hiddenCalls = 0;
  const withHidden = async <T,>(fn: () => Promise<T>): Promise<T> => {
    hiddenCalls++;
    return await fn();
  };

  // 1. Create bot cancelled on step 2 (Escape returns undefined) creates nothing!
  const cancelCtx = {
    cwd: workspace,
    hasUI: true,
    ui: {
      input: async (title: string) => (title.includes("New bot id") ? "aborted" : undefined),
      select: async () => undefined,
    },
  } as any;
  const cancelRes = await executePanelAction(handle, { kind: "create_bot" }, cancelCtx, withHidden);
  assert.match(cancelRes.feedback?.text ?? "", /cancelled/i);
  assert.equal(store.getConfig("aborted"), undefined);
  assert.equal(hiddenCalls, 1);

  // 2. Create bot cleanly, then edit role + model + thinking!
  const createAnswers = ["ops", "Ops", "Monitors prod", workspace];
  const createCtx = {
    cwd: workspace,
    hasUI: true,
    ui: { input: async () => createAnswers.shift() },
  } as any;
  await executePanelAction(handle, { kind: "create_bot" }, createCtx, withHidden);
  assert.ok(store.getConfig("ops"));

  // Colliding display name via /bots create_bot throws actionable ValidationError naming existing bot.
  const dupAnswers = ["ops-two", "OPS", "Duplicate", workspace];
  const dupCtx = {
    cwd: workspace,
    hasUI: true,
    ui: { input: async () => dupAnswers.shift() },
  } as any;
  await assert.rejects(
    () => executePanelAction(handle, { kind: "create_bot" }, dupCtx, withHidden),
    /Ops.*\(ops\)/,
  );
  assert.equal(store.getConfig("ops-two"), undefined);

  const editInputs = ["Incident owner", "anthropic/claude-opus-5-5"];
  const editCtx = {
    cwd: workspace,
    hasUI: true,
    ui: {
      input: async () => editInputs.shift(),
      select: async () => "high",
    },
  } as any;
  await executePanelAction(handle, { kind: "edit_bot", botId: "ops" }, editCtx, withHidden);
  const afterEdit = store.requireConfig("ops");
  assert.equal(afterEdit.role, "Incident owner");
  assert.equal(afterEdit.model, "anthropic/claude-opus-5-5");
  assert.equal(afterEdit.thinking, "high");

  // 3. Cycle defaultEffect & toggle allowSelfRuleEdit & add/remove rule.
  await executePanelAction(handle, { kind: "cycle_default_effect", scope: "bot", botId: "ops" }, editCtx, withHidden);
  assert.equal(store.readBotRules("ops").defaultEffect, "ask");
  await executePanelAction(handle, { kind: "toggle_self_rule_edit", scope: "bot", botId: "ops" }, editCtx, withHidden);
  assert.equal(store.readBotRules("ops").allowSelfRuleEdit, true);

  const ruleInputs = ["bash", "*git*"];
  const ruleCtx = {
    cwd: workspace,
    hasUI: true,
    ui: { input: async () => ruleInputs.shift(), select: async () => "allow" },
  } as any;
  await executePanelAction(handle, { kind: "add_rule", scope: "bot", botId: "ops" }, ruleCtx, withHidden);
  const addedRule = store.readBotRules("ops").rules[0]!;
  assert.equal(addedRule.tool, "bash");
  await executePanelAction(handle, { kind: "remove_rule", scope: "bot", botId: "ops", ruleId: addedRule.id }, ruleCtx, withHidden);
  assert.equal(store.readBotRules("ops").rules.length, 0);

  rmSync(root, { recursive: true, force: true });
});

test("/bots active-bot self-deletion switches to a detached session outside the deleted bot dir so subsequent prompts never throw ENOENT", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d5-ui-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "selfdel", name: "SelfDel", role: "To be deleted via /bots", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "selfdel");

  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    ui: {
      onCustom: async (factory) => {
        const tui = { terminal: { rows: 30, columns: 100 }, requestRender() {} };
        const theme = { fg: (_c: any, t: string) => t, bold: (t: string) => t };
        await new Promise<void>((resolve) => {
          const comp = factory(tui, theme, {}, () => resolve()) as BotsPanel;
          comp.handleInput("d");
          comp.handleInput("y");
        });
      },
    },
  });

  try {
    assert.equal(h.session().sessionFile, bp.session);
    await h.prompt("/bots");
    assert.notEqual(h.session().sessionFile, bp.session);
    assert.equal(existsSync(bp.dir), false, "active bot directory deleted cleanly");
    assert.ok(h.notices.some((n) => n.text.includes('Deleted bot "selfdel"')), "post-switch confirmation delivered via nextCtx");
    // Prompting in the replacement session must persist cleanly with zero ENOENT.
    await h.prompt("Continue working in fresh session after deleting active bot");
    assert.equal(h.calls.length, 1);
  } finally {
    await h.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildPanelSnapshot filters expired rules and BotsPanel renders active expiresAt TTLs and fleet badges cleanly", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-ui-expiry-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const nowMs = Date.parse("2026-12-08T12:00:00Z");
  const store = new BotStore(agentDir, () => nowMs);
  const locks = new BotLockManager({ instanceId: "exp-ui", now: () => nowMs });
  store.createBot({ id: "ops", name: "Ops", role: "Watches fleet", cwd: workspace });
  const cfg = store.requireConfig("ops");
  cfg.triggers.push({
    id: "shared-inbox",
    kind: "script",
    enabled: true,
    intervalMs: 120_000,
    scriptPath: "inbox.mjs",
    fleetLease: true,
  });
  store.saveBotConfig(cfg);

  store.writeSharedRules({
    schemaVersion: 1,
    defaultEffect: "allow",
    allowSelfRuleEdit: false,
    rules: [
      { id: "shared-expired", tool: "mcp:slack/old_tool", effect: "allow", expiresAt: "2026-12-07T00:00:00Z" },
      { id: "shared-active", tool: "mcp:slack/slack_send_message", effect: "allow", expiresAt: "2026-12-09T09:30:00Z", note: "Temp shared window" },
    ],
  });
  store.writeBotRules("ops", {
    schemaVersion: 1,
    rules: [
      { id: "bot-expired", tool: "mcp:slack/expired_bot_tool", effect: "allow", expiresAt: "2026-12-08T11:59:59Z" },
      { id: "bot-active", tool: "*slack_send_message", match: '*"thread_ts":"1.2"*', effect: "allow", expiresAt: "2026-12-08T20:00:00Z", note: "24h thread opt-in" },
    ],
  });

  const handle: BotCommandsHandle = {
    store,
    locks,
    now: () => nowMs,
    getActiveBotId: () => undefined,
    getTriggerScheduler: () => undefined,
    getWorkerSupervisor: () => undefined,
    notify: () => {},
    refreshStatusBadge: () => {},
  };

  try {
    const snap = buildPanelSnapshot(handle);
    assert.deepEqual(
      snap.sharedRules.rules.map((r) => r.id),
      ["shared-active"],
      "expired shared rules must be filtered out of /bots snapshot",
    );
    assert.deepEqual(
      snap.bots[0]!.botRules.map((r) => r.id),
      ["bot-active"],
      "expired bot rules must be filtered out of /bots snapshot",
    );

    for (const width of [60, 100, 140]) {
      const panel = new BotsPanel(() => snap, async () => {}, () => {}, ansiPaint, () => {});
      panel.handleInput("i"); // detail:triggers
      const trigLines = panel.render(width);
      assertValidAnsiAndWidth(trigLines, width, `fleet-trigger@${width}`);
      assert.match(trigLines.join("\n"), /fleet/, `fleetLease trigger must show fleet badge at ${width} cols`);

      panel.handleInput("\t");
      panel.handleInput("\t"); // detail:rules
      const ruleLines = panel.render(width);
      assertValidAnsiAndWidth(ruleLines, width, `expiry-bot-rules@${width}`);
      const ruleText = ruleLines.join("\n");
      assert.doesNotMatch(ruleText, /expired_bot_tool|old_tool/);
      assert.match(ruleText, /exp 2026-12-08 20:00Z/, `active bot rule expiry must show at ${width} cols`);
      assert.match(ruleText, /exp 2026-12-09 09:30Z/, `inherited shared rule expiry must show at ${width} cols`);

      panel.handleInput("\x1b");
      panel.handleInput("s"); // shared rules
      const sharedLines = panel.render(width);
      assertValidAnsiAndWidth(sharedLines, width, `expiry-shared-rules@${width}`);
      const sharedText = sharedLines.join("\n");
      assert.doesNotMatch(sharedText, /old_tool/);
      assert.match(sharedText, /exp 2026-12-09 09:30Z/, `shared rule expiry must show at ${width} cols`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("/bots displays (bot)/(shared)/(override) trigger tags, scopes t on shared triggers, and manages _shared/triggers.json cleanly", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-ui-shared-triggers-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  const locks = new BotLockManager({ instanceId: "ui-shared-trigs" });
  store.writeSharedTriggers([
    { id: "fleet-inbox", kind: "script", enabled: true, intervalMs: 120_000, scriptPath: "inbox.mjs", fleetLease: true },
    { id: "pr-watch", kind: "script", enabled: true, intervalMs: 180_000, scriptPath: "pr-watch.mjs" },
  ]);
  store.createBot({ id: "ops", name: "Ops", role: "Watches fleet", cwd: workspace });
  const cfg = store.requireConfig("ops");
  cfg.triggers.push(
    { id: "morning-check", kind: "cron", enabled: true, cron: "0 9 * * 1-5", prompt: "Check status" },
    { id: "pr-watch", kind: "script", enabled: true, intervalMs: 60_000, scriptPath: "custom-pr.mjs" },
  );
  store.saveBotConfig(cfg);

  const handle: BotCommandsHandle = {
    store,
    locks,
    now: Date.now,
    getActiveBotId: () => undefined,
    getTriggerScheduler: () => undefined,
    getWorkerSupervisor: () => undefined,
    notify: () => {},
    refreshStatusBadge: () => {},
  };

  try {
    const snap = buildPanelSnapshot(handle);
    assert.equal(snap.sharedTriggers.length, 2);
    assert.deepEqual(
      snap.bots[0]!.effectiveTriggers.map((e) => ({ id: e.trigger.id, source: e.source, overridesShared: e.overridesShared })),
      [
        { id: "morning-check", source: "bot", overridesShared: false },
        { id: "pr-watch", source: "bot", overridesShared: true },
        { id: "fleet-inbox", source: "shared", overridesShared: false },
      ],
    );

    const actions: BotsPanelAction[] = [];
    for (const width of [60, 100, 140]) {
      actions.length = 0;
      const panel = new BotsPanel(
        () => buildPanelSnapshot(handle),
        async (a) => {
          actions.push(a);
          const res = await executePanelAction(handle, a, { cwd: workspace, hasUI: true } as any, async (fn) => await fn());
          return res;
        },
        () => {},
        ansiPaint,
        () => {},
      );
      panel.handleInput("i"); // detail:triggers
      const lines = panel.render(width);
      assertValidAnsiAndWidth(lines, width, `effective-triggers@${width}`);
      const txt = lines.join("\n");
      assert.match(txt, /Triggers \(3\)/);
      assert.match(txt, /Inherit shared triggers: yes/);
      assert.match(txt, /\(bot\)/);
      assert.match(txt, /\(override\)/);
      assert.match(txt, /\(shared\)/);

      // Select shared trigger fleet-inbox (idx 2) and press t -> shows guidance instead of mutating _shared/triggers.json!
      panel.handleInput("j");
      panel.handleInput("j");
      panel.handleInput("t");
      assert.equal(actions.length, 0, "t on non-paused shared trigger inside bot detail must not mutate shared file");
      const feedbackRendered = panel.render(width);
      assertValidAnsiAndWidth(feedbackRendered, width, `shared-trigger-guidance@${width}`);
      assert.match(feedbackRendered.join(" "), /Press s to manage shared[\s\S]*triggers\./);

      // Press s from detail:triggers -> jumps to Shared triggers, esc returns to detail!
      panel.handleInput("s");
      assert.equal(panel.mode, "shared");
      assert.equal(panel.sharedSection, "triggers");
      const sharedView = panel.render(width);
      assertValidAnsiAndWidth(sharedView, width, `shared-triggers-from-detail@${width}`);
      assert.match(sharedView.join("\n"), /Shared triggers/);
      assert.match(sharedView.join("\n"), /fleet-inbox/);
      panel.handleInput("\x1b");
      assert.equal(panel.mode, "detail", "esc from detail-opened shared triggers returns to bot detail");
    }

    // Exercise executePanelAction: toggle_shared_trigger, toggle_inherit_shared_triggers, unpause_trigger, remove_shared_trigger!
    await executePanelAction(
      handle,
      { kind: "toggle_shared_trigger", triggerId: "fleet-inbox", enabled: false },
      { cwd: workspace, hasUI: true } as any,
      async (fn) => await fn(),
    );
    assert.equal(store.readSharedTriggers().find((t) => t.id === "fleet-inbox")?.enabled, false);

    store.writeTriggerState("ops", "fleet-inbox", {
      schemaVersion: 1,
      errorStreak: 5,
      pausedForErrors: true,
      lastError: "boom",
      history: [],
    });
    await executePanelAction(
      handle,
      { kind: "unpause_trigger", botId: "ops", triggerId: "fleet-inbox" },
      { cwd: workspace, hasUI: true } as any,
      async (fn) => await fn(),
    );
    assert.equal(store.readTriggerState("ops", "fleet-inbox").pausedForErrors, false);

    await executePanelAction(
      handle,
      { kind: "toggle_inherit_shared_triggers", botId: "ops", enabled: false },
      { cwd: workspace, hasUI: true } as any,
      async (fn) => await fn(),
    );
    assert.equal(store.requireConfig("ops").inheritSharedTriggers, false);
    assert.equal(buildPanelSnapshot(handle).bots[0]!.effectiveTriggers.length, 2);

    await executePanelAction(
      handle,
      { kind: "remove_shared_trigger", triggerId: "fleet-inbox" },
      { cwd: workspace, hasUI: true } as any,
      async (fn) => await fn(),
    );
    assert.deepEqual(
      store.readSharedTriggers().map((t) => t.id),
      ["pr-watch"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("AC-2.3/AC-2.4: /bots counts active/needs-input/idle workers consistently across list header, bot row, Workers tab, and delete confirm, sorts active-first, and supports w/a/x without s collision", async () => {
  const mkWorker = (
    id: string,
    label: string,
    status: BotsPanelSnapshot["bots"][number]["workers"][number]["status"],
    updatedAt: string,
  ) => ({
    schemaVersion: 1 as const,
    workerId: id,
    label,
    cwd: "/workspace/service",
    sessionFile: `/tmp/${id}.jsonl`,
    status,
    createdAt: updatedAt,
    updatedAt,
    lastActivityAt: updatedAt,
    ...(status === "waiting_input"
      ? {
          pendingDialog: {
            requestId: `dlg-${id}`,
            method: "select" as const,
            title: "Choose rollout step",
            options: ["Canary", "Full"],
            requestedAt: updatedAt,
          },
        }
      : {}),
  });

  const snap = makeRichSnapshot();
  snap.bots[0]!.workers = [
    mkWorker("w-stop-1", "old-stopped-task", "stopped", "2026-12-08T12:09:00Z"),
    mkWorker("w-idle-1", "warm-idle-worker", "idle", "2026-12-08T12:08:00Z"),
    mkWorker("w-err-1", "crashed-worker", "error", "2026-12-08T12:07:00Z"),
    mkWorker("w-work-old", "worker-older", "working", "2026-12-08T12:01:00Z"),
    mkWorker("w-work-new", "worker-newer", "working", "2026-12-08T12:05:00Z"),
    mkWorker("w-wait-1", "blocked-dialog", "waiting_input", "2026-12-08T12:02:00Z"),
  ];
  // Second bot has ONLY idle workers (verify delete confirmation never calls idle workers "active"!).
  snap.bots[1]!.isCurrent = true;
  snap.bots[1]!.workers = [
    mkWorker("w-b-idle-1", "idle-one", "idle", "2026-12-08T11:00:00Z"),
    mkWorker("w-b-idle-2", "idle-two", "idle", "2026-12-08T11:01:00Z"),
  ];

  const fired: BotsPanelAction[] = [];
  for (const width of [60, 100, 140]) {
    fired.length = 0;
    const panel = new BotsPanel(
      () => snap,
      async (a) => {
        fired.push(a);
      },
      () => {},
      ansiPaint,
      () => {},
    );

    // 1. List header distinguishes online bots from active/idle worker sessions, and list row shows BOTH active AND needs input AND idle!
    const listLines = panel.render(width);
    assertValidAnsiAndWidth(listLines, width, `status-list@${width}`);
    const listText = listLines.join("\n");
    assert.match(listText, /3 bots · 2 online · sessions: 3 active, 3 idle/, `list header matches fleet counts at ${width} cols`);
    assert.match(listText, /3 active/, `bot row shows 3 active alongside needs input at ${width} cols`);
    assert.match(listText, /1 needs input/, `bot row shows 1 needs input at ${width} cols`);
    assert.match(listText, /1 idle/, `bot row shows 1 idle at ${width} cols`);
    assert.match(listText, /1 err/, `bot row wraps cleanly so trailing 1 err alert is never clipped even at ${width} cols`);
    assert.match(listText, /w workers/, `list footer advertises w shortcut at ${width} cols`);

    // 2. Pressing `w` on list jumps directly to detail -> Workers tab!
    panel.handleInput("w");
    assert.equal(panel.mode, "detail");
    assert.equal(panel.detailSection, "workers");
    const workerLines = panel.render(width);
    assertValidAnsiAndWidth(workerLines, width, `status-workers@${width}`);
    const workerText = workerLines.join("\n");
    assert.match(workerText, /Workers \(3 active \/ 6\)/, `tab label separates active from total at ${width} cols`);
    assert.match(workerText, /Active: 2 working, 1 needs input/, `summary line shows exact active breakdown at ${width} cols`);
    assert.match(workerText, /1 stopped/, `wrapped Workers summary preserves trailing stopped count even at ${width} cols`);
    assert.doesNotMatch(workerText, /o resume/, `o resume hint omitted when already inside bot (isCurrent) at ${width} cols`);

    // Active-first ordering: waiting_input (blocked-dialog) precedes working (worker-newer > worker-older) > idle > error > stopped!
    const idxWait = workerText.indexOf("blocked-dialog");
    const idxWorkNew = workerText.indexOf("worker-newer");
    const idxWorkOld = workerText.indexOf("worker-older");
    const idxIdle = workerText.indexOf("warm-idle-worker");
    assert.ok(idxWait >= 0 && idxWorkNew > idxWait && idxWorkOld > idxWorkNew && idxIdle > idxWorkOld, "workers render active-first");

    // 3. Pressing `s` on Workers tab MUST NOT stop/kill any worker (s belongs to Shared; zero collision)!
    panel.handleInput("s");
    assert.equal(fired.length, 0, "pressing s on detail:workers must never stop or kill a worker");

    // 4. Pressing `a` aborts active worker, `x` stops live worker, Enter opens worker console!
    panel.handleInput("a");
    assert.deepEqual(fired[0], { kind: "abort_worker", botId: "feature-checkout-orchestrator", workerId: "w-wait-1" });
    await new Promise((r) => setImmediate(r));

    panel.handleInput("x");
    assert.deepEqual(fired[1], { kind: "stop_worker", botId: "feature-checkout-orchestrator", workerId: "w-wait-1" });
    await new Promise((r) => setImmediate(r));

    panel.handleInput("\r");
    assert.deepEqual(fired[2], { kind: "open_worker", botId: "feature-checkout-orchestrator", workerId: "w-wait-1" });
    await new Promise((r) => setImmediate(r));

    // 5. Delete confirmation separates active vs idle live worker sessions accurately!
    panel.handleInput("d");
    const delMixed = panel.render(width);
    assertValidAnsiAndWidth(delMixed, width, `del-mixed@${width}`);
    assert.match(delMixed.join(" "), /Stops 4 live worker sessions \(3 active, 1 idle\)/);

    // Back to list, select bot 1 (2 idle workers, 0 active) -> delete confirm must NOT call idle workers "active"!
    panel.handleInput("n");
    panel.handleInput("\x1b");
    panel.handleInput("j");
    panel.handleInput("d");
    const delIdleOnly = panel.render(width);
    assertValidAnsiAndWidth(delIdleOnly, width, `del-idle-only@${width}`);
    assert.match(delIdleOnly.join(" "), /Stops 2 live worker sessions \(2 idle\)/);
    assert.doesNotMatch(delIdleOnly.join(" "), /active worker/, "delete confirm must never label idle workers as active");
  }

  // Short split-pane heights (18x60 & 20x60) must keep selected worker row, complete worker summary counts, AND pinned `esc back` visible!
  for (const termRows of [18, 20]) {
    const maxRows = Math.max(8, Math.floor((termRows * 80) / 100));
    const shortPanel = new BotsPanel(() => snap, async () => {}, () => {}, ansiPaint, () => {}, () => maxRows);
    shortPanel.handleInput("w");
    const lines = shortPanel.render(60);
    assertValidAnsiAndWidth(lines, 60, `short-detail-workers-${termRows}x60`);
    assert.ok(lines.length <= maxRows, `short panel ${lines.length} > maxRows ${maxRows} at ${termRows}x60`);
    const plain = lines.join("\n");
    assert.match(plain, /blocked-dialog/, `selected worker stays visible on ${termRows}x60`);
    assert.match(plain, /1 stopped/, `wrapped Workers summary preserves trailing stopped count on ${termRows}x60`);
    assert.match(plain, /esc back/, `pinned esc back footer stays visible on ${termRows}x60`);
  }

  // Detail -> Rules with feedback on tight heights (18x60, 20x60, 24x80) must keep the selected inherited shared rule visible!
  const inheritedRuleSnap: BotsPanelSnapshot = {
    ...makeRichSnapshot(),
    notice: { level: "info", text: "Bot default policy set to ask." },
  };
  inheritedRuleSnap.bots[0]!.botRules = [];
  for (const [termRows, cols] of [
    [18, 60],
    [20, 60],
    [24, 80],
  ] as const) {
    const maxRows = Math.max(8, Math.floor((termRows * 80) / 100));
    const rulesPanel = new BotsPanel(() => inheritedRuleSnap, async () => {}, () => {}, ansiPaint, () => {}, () => maxRows);
    rulesPanel.handleInput("i");
    rulesPanel.handleInput("\t");
    rulesPanel.handleInput("\t"); // detail -> rules, cursor on first inherited shared rule (bash [*rm -rf*])
    const lines = rulesPanel.render(cols);
    assertValidAnsiAndWidth(lines, cols, `short-detail-rules-${termRows}x${cols}`);
    assert.ok(lines.length <= maxRows);
    const plain = lines.join("\n");
    assert.match(plain, /bash \[\*rm -rf\*\]/, `selected inherited rule stays visible with feedback on ${termRows}x${cols}`);
    assert.match(plain, /\(shared\)/, `FL-G8-4: inherited rule carries (shared) marker on ${termRows}x${cols}`);
    assert.match(plain, /esc back/, `pinned esc back stays visible on ${termRows}x${cols}`);
  }

  // FL-G8-4: 18x60 detail -> Rules with 0 bot rules + 1 inherited rule must NOT display an unreachable `↑ N more` indicator!
  const singleSharedSnap: BotsPanelSnapshot = {
    ...makeRichSnapshot(),
    sharedRules: {
      schemaVersion: 1,
      defaultEffect: "allow",
      allowSelfRuleEdit: false,
      rules: [{ id: "sr1", tool: "bash", match: "*rm -rf*", effect: "deny", note: "No rm -rf" }],
    },
  };
  singleSharedSnap.bots[0]!.botRules = [];
  const pRules18 = new BotsPanel(() => singleSharedSnap, async () => {}, () => {}, ansiPaint, () => {}, () => 14);
  pRules18.handleInput("i");
  pRules18.handleInput("\t");
  pRules18.handleInput("\t");
  const rules18Plain = pRules18.render(60).join("\n");
  assert.doesNotMatch(rules18Plain, /↑ \d+ more/, "FL-G8-4: non-selectable placeholder/heading blocks must not create unreachable ↑ N more");
  assert.match(rules18Plain, /\(shared\)/, "FL-G8-4: inherited rule shows (shared) tag on 18x60");

  // FL-G8-2: pressing a/x on a live worker of an unowned ONLINE bot tells user to switch to that tab/PID (never tells them to press `o`!).
  const otherOnlineSnap = makeRichSnapshot();
  otherOnlineSnap.bots[1]!.isCurrent = false;
  otherOnlineSnap.bots[1]!.active = true;
  otherOnlineSnap.bots[1]!.lockPid = 44444;
  otherOnlineSnap.bots[1]!.workers = [
    mkWorker("w-other-1", "other-active", "working", "2026-12-08T12:00:00Z"),
  ];
  const pOther = new BotsPanel(() => otherOnlineSnap, async () => {}, () => {}, ansiPaint, () => {});
  pOther.handleInput("j");
  pOther.handleInput("w");
  pOther.handleInput("a");
  const abortMsg = pOther.render(100).join(" ");
  assert.match(abortMsg, /PID 44444|another session/, "FL-G8-2: a on online unowned bot points to the other session/PID");
  assert.doesNotMatch(abortMsg, /with o first/, "FL-G8-2: must not tell user to press o on a bot locked in another tab");
  pOther.handleInput("x");
  const stopMsg = pOther.render(100).join(" ");
  assert.match(stopMsg, /PID 44444|another session/, "FL-G8-2: x on online unowned bot points to the other session/PID");
  assert.doesNotMatch(stopMsg, /with o first/);
});

test("/bots Workers tab filters stale >3d workers, supports u unlink with target-named confirmation (preserving a/x shortcuts), guards active/locked workers, and preserves .jsonl", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-ui-worker-unlink-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const DAY = 24 * 60 * 60 * 1000;
  const nowMs = Date.parse("2026-12-08T12:00:00.000Z");
  const store = new BotStore(agentDir, () => nowMs);
  const locks = new BotLockManager({ instanceId: "ui-worker-unlink", now: () => nowMs });
  store.createBot({ id: "ops", name: "Ops", role: "Worker UI test", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "ops");
  mkdirSync(bp.workersDir, { recursive: true });

  const freshPath = join(bp.workersDir, "w-fresh001.jsonl");
  const stalePath = join(bp.workersDir, "w-stale001.jsonl");
  const errPath = join(bp.workersDir, "w-error001.jsonl");
  const freshContent = `{"type":"session","version":3,"id":"fresh"}\n{"keep":"fresh"}\n`;
  const staleContent = `{"type":"session","version":3,"id":"stale"}\n{"keep":"stale"}\n`;
  const errContent = `{"type":"session","version":3,"id":"err"}\n{"keep":"err"}\n`;
  writeFileSync(freshPath, freshContent, "utf8");
  writeFileSync(stalePath, staleContent, "utf8");
  writeFileSync(errPath, errContent, "utf8");

  writeJsonAtomic(bp.workersRegistry, {
    schemaVersion: 1,
    workers: [
      {
        schemaVersion: 1,
        workerId: "w-fresh001",
        label: "finished-deploy-audit",
        cwd: workspace,
        sessionFile: freshPath,
        status: "stopped",
        createdAt: new Date(nowMs - 2 * DAY).toISOString(),
        updatedAt: new Date(nowMs - 2 * 60 * 60 * 1000).toISOString(),
        lastActivityAt: new Date(nowMs - 2 * 60 * 60 * 1000).toISOString(),
      },
      {
        schemaVersion: 1,
        workerId: "w-error001",
        label: "failed-check",
        cwd: workspace,
        sessionFile: errPath,
        status: "error",
        lastError: "rate limit",
        createdAt: new Date(nowMs - 2 * DAY).toISOString(),
        updatedAt: new Date(nowMs - 1 * DAY).toISOString(),
        lastActivityAt: new Date(nowMs - 1 * DAY).toISOString(),
      },
      {
        schemaVersion: 1,
        workerId: "w-stale001",
        label: "ancient-stopped",
        cwd: workspace,
        sessionFile: stalePath,
        status: "stopped",
        createdAt: new Date(nowMs - 6 * DAY).toISOString(),
        updatedAt: new Date(nowMs - 4 * DAY).toISOString(),
        lastActivityAt: new Date(nowMs - 4 * DAY).toISOString(),
      },
    ],
  });

  const handle: BotCommandsHandle = {
    store,
    locks,
    now: () => nowMs,
    getActiveBotId: () => undefined,
    getTriggerScheduler: () => undefined,
    getWorkerSupervisor: () => undefined,
    notify: () => {},
    refreshStatusBadge: () => {},
  };

  try {
    // 1. buildPanelSnapshot hides >=3d stale stopped workers while keeping fresh error & stopped records (sorted active-first: error before stopped).
    const snap = buildPanelSnapshot(handle);
    assert.deepEqual(
      snap.bots[0]!.workers.map((w) => w.workerId),
      ["w-error001", "w-fresh001"],
      "buildPanelSnapshot must hide >=3d stale stopped workers",
    );
    assert.equal(readFileSync(stalePath, "utf8"), staleContent, "stale .jsonl preserved");

    // 2. Render Workers tab and target-named confirm-unlink-worker across 60/100/140 cols with real ANSI paint!
    for (const width of [60, 100, 140]) {
      const fired: BotsPanelAction[] = [];
      const panel = new BotsPanel(
        () => buildPanelSnapshot(handle),
        async (a) => {
          fired.push(a);
        },
        () => {},
        ansiPaint,
        () => {},
      );
      panel.handleInput("w"); // jump directly to detail:workers
      panel.handleInput("j"); // move to w-fresh001 (index 1, after w-error001)

      const workerLines = panel.render(width);
      assertValidAnsiAndWidth(workerLines, width, `workers-unlink-hint@${width}`);
      assert.match(workerLines.join("\n"), /u unlink/, `footer must show u unlink for stopped worker at ${width} cols`);

      // Press u -> opens target-named confirm screen; reflexive Enter does NOT unlink; n/esc returns to detail:workers.
      panel.handleInput("u");
      assert.equal(panel.mode, "confirm-unlink-worker", "u on stopped worker opens confirm-unlink-worker mode");
      const confirmLines = panel.render(width);
      assertValidAnsiAndWidth(confirmLines, width, `confirm-unlink-worker@${width}`);
      const confirmText = confirmLines.join("\n");
      assert.match(confirmText, /Confirm worker unlink/);
      assert.match(confirmText, /finished-deploy-audit/);
      assert.match(confirmText, /w-fresh001/);
      assert.match(confirmText, /w-fresh001\.jsonl/, `preserved .jsonl filename must be visible even at ${width} cols`);
      assert.match(confirmText, /y unlink/);
      assert.match(confirmText, /n\/esc cancel/);

      panel.handleInput("\r");
      assert.equal(fired.length, 0, "reflexive Enter must not confirm worker unlink");
      panel.handleInput("n");
      assert.equal(panel.mode, "detail", "n returns to detail:workers");
      assert.equal(panel.detailSection, "workers");

      // Re-open confirm and press y -> dispatches unlink_worker action!
      panel.handleInput("u");
      panel.handleInput("y");
      assert.equal(panel.mode, "detail");
      assert.deepEqual(fired, [{ kind: "unlink_worker", botId: "ops", workerId: "w-fresh001" }]);
      await new Promise((r) => setImmediate(r));
    }

    // 3. Guarding working/waiting_input workers in BotsPanel: footer keeps a abort & x stop, hides u unlink, and pressing u shows inline guidance.
    const richSnap = makeRichSnapshot(); // bots[0].workers[0] is waiting_input
    const guardFired: BotsPanelAction[] = [];
    const guardPanel = new BotsPanel(
      () => richSnap,
      async (a) => {
        guardFired.push(a);
      },
      () => {},
      ansiPaint,
      () => {},
    );
    guardPanel.handleInput("w"); // detail:workers (selected worker is waiting_input)
    const waitingView = guardPanel.render(100);
    assertValidAnsiAndWidth(waitingView, 100, "waiting-worker-no-unlink");
    assert.match(waitingView.join("\n"), /a abort/);
    assert.match(waitingView.join("\n"), /x stop/);
    assert.doesNotMatch(waitingView.join("\n"), /u unlink/, "footer hides u unlink for waiting_input worker");
    guardPanel.handleInput("u");
    assert.equal(guardPanel.mode, "detail", "u on waiting_input stays in detail mode");
    assert.equal(guardFired.length, 0);
    assert.match(guardPanel.render(100).join(" "), /stop it first/i);

    // Bot online in ANOTHER tab: footer omits u unlink, pressing u warns inline pointing to PID without opening confirm.
    const otherLiveSnap = makeRichSnapshot();
    otherLiveSnap.bots[1]!.workers = [
      {
        schemaVersion: 1,
        workerId: "w-remote01",
        label: "remote-idle",
        cwd: "/workspace",
        sessionFile: "/tmp/w-remote01.jsonl",
        status: "idle",
        createdAt: "2026-12-08T10:00:00.000Z",
        updatedAt: "2026-12-08T10:00:00.000Z",
        lastActivityAt: "2026-12-08T10:00:00.000Z",
      },
    ];
    const remotePanel = new BotsPanel(() => otherLiveSnap, async () => {}, () => {}, ansiPaint, () => {});
    remotePanel.handleInput("j"); // Builder (active: true, isCurrent: false, lockPid: 99999)
    remotePanel.handleInput("w"); // detail:workers
    assert.doesNotMatch(remotePanel.render(100).join("\n"), /u unlink/);
    remotePanel.handleInput("u");
    assert.equal(remotePanel.mode, "detail");
    assert.match(remotePanel.render(100).join(" "), /PID 99999|another session/i);

    // 4. executePanelAction("unlink_worker"): active-bot path delegates to workerSupervisor.deleteWorker("owner"),
    //    live-locked other tab refuses, and offline bot unlinks cleanly while preserving .jsonl!
    const deletedCalls: Array<{ id: string; caller?: string }> = [];
    const activeHandle: BotCommandsHandle = {
      ...handle,
      getActiveBotId: () => "ops",
      getWorkerSupervisor: () =>
        ({
          deleteWorker: async (workerId: string, caller?: string) => {
            deletedCalls.push({ id: workerId, caller });
            return {
              schemaVersion: 1 as const,
              workerId,
              cwd: workspace,
              sessionFile: freshPath,
              status: "idle" as const,
              createdAt: new Date(nowMs).toISOString(),
              updatedAt: new Date(nowMs).toISOString(),
              lastActivityAt: new Date(nowMs).toISOString(),
            };
          },
        }) as any,
    };
    const activeRes = await executePanelAction(
      activeHandle,
      { kind: "unlink_worker", botId: "ops", workerId: "w-fresh001" },
      { cwd: workspace, hasUI: true } as any,
      async (fn) => await fn(),
    );
    assert.deepEqual(deletedCalls, [{ id: "w-fresh001", caller: "owner" }]);
    assert.ok((activeRes.feedback?.text ?? "").includes(freshPath));

    const otherLocks = new BotLockManager({ instanceId: "other-ui-tab", now: () => nowMs });
    assert.equal(otherLocks.acquire(bp.lock).ok, true);
    try {
      await assert.rejects(
        () =>
          executePanelAction(
            handle,
            { kind: "unlink_worker", botId: "ops", workerId: "w-fresh001" },
            { cwd: workspace, hasUI: true } as any,
            async (fn) => await fn(),
          ),
        /open in|another|active/i,
      );
    } finally {
      otherLocks.release(bp.lock);
    }

    const res = await executePanelAction(
      handle,
      { kind: "unlink_worker", botId: "ops", workerId: "w-fresh001" },
      { cwd: workspace, hasUI: true } as any,
      async (fn) => await fn(),
    );
    assert.match(res.feedback?.text ?? "", /w-fresh001/);
    assert.ok((res.feedback?.text ?? "").includes(freshPath), "inline feedback reports preserved .jsonl path");
    assert.equal(existsSync(freshPath), true, ".jsonl must stay on disk after /bots unlink");
    assert.equal(readFileSync(freshPath, "utf8"), freshContent);

    // Remaining snapshot only holds w-error001 (stale w-stale001 was pruned on write too!).
    assert.deepEqual(
      buildPanelSnapshot(handle).bots[0]!.workers.map((w) => w.workerId),
      ["w-error001"],
    );
    const persistedAfter = JSON.parse(readFileSync(bp.workersRegistry, "utf8")) as { workers: Array<{ workerId: string }> };
    assert.deepEqual(
      persistedAfter.workers.map((w) => w.workerId),
      ["w-error001"],
    );
    assert.equal(readFileSync(stalePath, "utf8"), staleContent, "stale .jsonl still preserved on disk");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("/bots renders trigger usage cleanly in bot detail Triggers and Shared triggers tabs at 60/100/140 cols and short panes, and bundled triggers.example.json has valid usage strings", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-ui-usage-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  const locks = new BotLockManager({ instanceId: "ui-usage" });
  store.writeSharedTriggers([
    {
      id: "pr-watch",
      name: "GitHub PR watcher",
      usage: "Watch GitHub PRs at zero tokens by adding { url, on?, requiredChecks? } entries to <bot>/pr-watches.json.",
      kind: "script",
      intervalMs: 180_000,
      scriptPath: "pr-watch.mjs",
      enabled: true,
    },
  ]);
  store.createBot({ id: "ops", name: "Ops", role: "Operations", cwd: workspace });
  store.mutateBotConfig("ops", (cfg) => {
    cfg.triggers.push({
      id: "morning-brief",
      name: "Morning brief",
      usage: "Daily morning brief with catch-up window.",
      kind: "cron",
      cron: "0 10 * * 1-5",
      prompt: "Brief.",
      enabled: true,
    });
    return { config: cfg, result: undefined };
  });

  const handle: BotCommandsHandle = {
    store,
    locks,
    now: Date.now,
    getActiveBotId: () => "ops",
    getTriggerScheduler: () => undefined,
    getWorkerSupervisor: () => undefined,
    notify: () => {},
    refreshStatusBadge: () => {},
  };

  try {
    for (const width of [60, 100, 140]) {
      const panel = new BotsPanel(() => buildPanelSnapshot(handle), async () => {}, () => {}, ansiPaint, () => {}, 24);
      panel.handleInput("i"); // detail -> triggers
      const detailLines = panel.render(width);
      assertValidAnsiAndWidth(detailLines, width, `triggers-usage-detail@${width}`);
      const detailPlain = stripControlChars(detailLines.join("\n"));
      assert.match(detailPlain, /Daily morning brief with catch-up/, `bot trigger usage visible at ${width}`);
      assert.match(detailPlain, /Watch GitHub PRs/, `shared trigger usage visible in detail at ${width}`);

      panel.handleInput("s"); // shared -> triggers
      const sharedLines = panel.render(width);
      assertValidAnsiAndWidth(sharedLines, width, `triggers-usage-shared@${width}`);
      assert.match(stripControlChars(sharedLines.join("\n")), /Watch GitHub PRs/, `shared trigger usage visible in shared view at ${width}`);
    }

    // Tight 14-row split pane keeps selected trigger, usage, and footer intact.
    const shortPanel = new BotsPanel(() => buildPanelSnapshot(handle), async () => {}, () => {}, ansiPaint, () => {}, 14);
    shortPanel.handleInput("i");
    const shortLines = shortPanel.render(60);
    assertValidAnsiAndWidth(shortLines, 60, "triggers-usage-short@60x14");
    assert.ok(shortLines.length <= 14, `short triggers panel exceeded 14 rows: ${shortLines.length}`);
    assert.match(stripControlChars(shortLines.join("\n")), /esc back/);

    // Bundled templates/triggers.example.json must carry crisp 1-line usage on every trigger and parse cleanly!
    const tplPath = join(import.meta.dirname, "../../templates/triggers.example.json");
    const rawTpl = JSON.parse(readFileSync(tplPath, "utf8")) as Array<Record<string, unknown>>;
    assert.ok(rawTpl.length >= 5);
    for (const entry of rawTpl) {
      const parsed = parseTrigger(entry);
      assert.equal(typeof parsed.usage, "string", `templates/triggers.example.json trigger ${parsed.id} must define valid usage`);
      assert.ok((parsed.usage ?? "").length > 10, `trigger ${parsed.id} usage must be non-trivial`);
      assert.doesNotMatch(entry.usage as string, /[\r\n]/, `trigger ${parsed.id} usage must be single-line`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("/bots highlights interrupted workers distinctly from stopped across list, Workers tab, x dismiss, and u unlink at 60/100/140 cols and short panes", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-ui-interrupted-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const nowMs = Date.parse("2026-12-08T12:00:00.000Z");
  const isoNow = new Date(nowMs).toISOString();
  const store = new BotStore(agentDir, () => nowMs);
  const locks = new BotLockManager({ instanceId: "ui-int", now: () => nowMs });
  store.createBot({ id: "ops", name: "Ops", role: "Operations", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "ops");
  mkdirSync(bp.workersDir, { recursive: true });
  const intFile = join(bp.workersDir, "w-int001.jsonl");
  const stopFile = join(bp.workersDir, "w-stp001.jsonl");
  writeFileSync(intFile, `{"type":"session","version":3,"id":"int"}\n`, "utf8");
  writeFileSync(stopFile, `{"type":"session","version":3,"id":"stp"}\n`, "utf8");

  writeJsonAtomic(bp.workersRegistry, {
    schemaVersion: 1,
    workers: [
      {
        schemaVersion: 1,
        workerId: "w-stp001",
        label: "planned-stop",
        cwd: workspace,
        sessionFile: stopFile,
        status: "stopped",
        createdAt: isoNow,
        updatedAt: isoNow,
        lastActivityAt: isoNow,
      },
      {
        schemaVersion: 1,
        workerId: "w-int001",
        label: "interrupted-build",
        cwd: workspace,
        sessionFile: intFile,
        status: "interrupted",
        interruptedFrom: "working",
        createdAt: isoNow,
        updatedAt: isoNow,
        lastActivityAt: isoNow,
      },
    ],
  });

  const stoppedCalls: string[] = [];
  const handle: BotCommandsHandle = {
    store,
    locks,
    now: () => nowMs,
    getActiveBotId: () => "ops",
    getTriggerScheduler: () => undefined,
    getWorkerSupervisor: () =>
      ({
        listRecords: () => readWorkerRecords(store, "ops", { isBotLive: true, now: () => nowMs }),
        stopWorker: async (workerId: string) => {
          stoppedCalls.push(workerId);
          return {
            schemaVersion: 1 as const,
            workerId,
            cwd: workspace,
            sessionFile: intFile,
            status: "stopped" as const,
            createdAt: isoNow,
            updatedAt: isoNow,
            lastActivityAt: isoNow,
          };
        },
      }) as any,
    notify: () => {},
    refreshStatusBadge: () => {},
  };

  try {
    for (const width of [60, 100, 140]) {
      const fired: BotsPanelAction[] = [];
      const panel = new BotsPanel(
        () => buildPanelSnapshot(handle),
        async (a) => {
          fired.push(a);
        },
        () => {},
        ansiPaint,
        () => {},
        24,
      );

      // List view highlights interrupted count cleanly in header and bot row.
      const listLines = panel.render(width);
      assertValidAnsiAndWidth(listLines, width, `interrupted-list@${width}`);
      assert.match(stripControlChars(listLines.join("\n")), /1 interrupted/);

      // Workers tab ranks interrupted ahead of stopped, renders warning status + reason, and offers x + u.
      panel.handleInput("w");
      const workersLines = panel.render(width);
      assertValidAnsiAndWidth(workersLines, width, `interrupted-workers@${width}`);
      const workersPlain = stripControlChars(workersLines.join("\n"));
      assert.match(workersPlain, /Workers \(1 interrupted \/ 2\)/);
      assert.match(workersPlain, /interrupted-build \(w-int001\).*interrupted/);
      assert.match(workersPlain, /was working/);
      assert.ok(workersPlain.indexOf("w-int001") < workersPlain.indexOf("w-stp001"), "interrupted sorts ahead of stopped");
      assert.match(workersPlain, /x mark stopped|x stop/);
      assert.match(workersPlain, /u unlink/);

      // Pressing x on interrupted worker dispatches stop_worker to dismiss it to stopped!
      panel.handleInput("x");
      assert.deepEqual(fired, [{ kind: "stop_worker", botId: "ops", workerId: "w-int001" }]);
      await new Promise((r) => setImmediate(r));

      // Pressing u on interrupted worker opens target-named confirm-unlink-worker preserving .jsonl!
      panel.handleInput("u");
      assert.equal(panel.mode, "confirm-unlink-worker");
      const confirmLines = panel.render(width);
      assertValidAnsiAndWidth(confirmLines, width, `interrupted-unlink@${width}`);
      assert.match(stripControlChars(confirmLines.join("\n")), /w-int001\.jsonl/);
      panel.handleInput("n");
    }

    // Tight 14-row split pane keeps interrupted worker + footer visible, AND renders `1 interrupted` in warning ANSI color in Workers summary!
    const shortPanel = new BotsPanel(() => buildPanelSnapshot(handle), async () => {}, () => {}, ansiPaint, () => {}, 14);
    shortPanel.handleInput("w");
    const shortLines = shortPanel.render(60);
    assertValidAnsiAndWidth(shortLines, 60, "interrupted-short@60x14");
    assert.ok(shortLines.length <= 14);
    assert.match(shortLines.join("\n"), /\x1b\[33m1 interrupted\x1b\[39m/, "Workers summary highlights interrupted count in warning color");
    assert.match(stripControlChars(shortLines.join("\n")), /interrupted/);
    assert.match(stripControlChars(shortLines.join("\n")), /esc back/);

    // executePanelAction("stop_worker") delegates to stopWorker on interrupted worker.
    const stopRes = await executePanelAction(
      handle,
      { kind: "stop_worker", botId: "ops", workerId: "w-int001" },
      { cwd: workspace, hasUI: true } as any,
      async (fn) => await fn(),
    );
    assert.deepEqual(stoppedCalls, ["w-int001"]);
    assert.match(stopRes.feedback?.text ?? "", /w-int001/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Enforces docs/adr/20261210-self-healing-trigger-backoff.md
test("/bots renders honest [backoff: N errors, retry in Xm] and [paused: N errors] across Detail and Shared Triggers tabs at 56/60/100/140 cols, short panes, disabled guards, and u unpause", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-ui-backoff-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const nowMs = Date.parse("2026-12-10T12:00:00.000Z");
  const store = new BotStore(agentDir, () => nowMs);
  const locks = new BotLockManager({ instanceId: "ui-backoff", now: () => nowMs });
  store.writeSharedTriggers([
    { id: "slack-watch", kind: "script", enabled: true, intervalMs: 120_000, scriptPath: "slack-watch.mjs" },
    { id: "disabled-shared", kind: "script", enabled: false, intervalMs: 60_000, scriptPath: "disabled.mjs" },
  ]);
  store.createBot({ id: "ops", name: "Ops", role: "Primary", cwd: workspace });
  store.createBot({ id: "feature-checkout-orchestrator", name: "Checkout", role: "Long-ID sibling", cwd: workspace });

  store.mutateBotConfig("ops", (cfg) => {
    cfg.triggers.push(
      { id: "one-shot", kind: "once", enabled: true, runAt: "2026-12-10T11:00:00.000Z", prompt: "Once" },
      { id: "off-trig", kind: "interval", enabled: false, intervalMs: 60_000, prompt: "Disabled" },
      { id: "github-pr-merge-readiness", kind: "script", enabled: true, intervalMs: 90 * 60_000, scriptPath: "pr.mjs" },
    );
    return { config: cfg, result: undefined };
  });

  store.writeTriggerState("ops", "slack-watch", {
    schemaVersion: 1,
    errorStreak: 5,
    pausedForErrors: true,
    backoffAttempt: 1,
    nextRetryAt: new Date(nowMs + 15 * 60_000).toISOString(),
    lastError: "VPN timeout",
    history: [],
  });
  store.writeTriggerState("ops", "one-shot", {
    schemaVersion: 1,
    errorStreak: 3,
    pausedForErrors: true,
    lastError: "delivery failed",
    history: [],
  });
  store.writeTriggerState("ops", "off-trig", {
    schemaVersion: 1,
    errorStreak: 5,
    pausedForErrors: true,
    nextRetryAt: new Date(nowMs + 15 * 60_000).toISOString(),
    lastError: "stale error must hide on disabled trigger",
    history: [],
  });
  store.writeTriggerState("ops", "disabled-shared", {
    schemaVersion: 1,
    errorStreak: 5,
    pausedForErrors: true,
    lastError: "stale shared error must hide",
    history: [],
  });
  store.writeTriggerState("ops", "github-pr-merge-readiness", {
    schemaVersion: 1,
    errorStreak: 12,
    pausedForErrors: true,
    backoffAttempt: 3,
    nextRetryAt: new Date(nowMs + 90 * 60_000).toISOString(),
    history: [],
  });
  store.writeTriggerState("feature-checkout-orchestrator", "slack-watch", {
    schemaVersion: 1,
    errorStreak: 6,
    pausedForErrors: true,
    backoffAttempt: 2,
    nextRetryAt: new Date(nowMs + 12 * 60_000).toISOString(),
    history: [],
  });

  let activeBot: string | undefined = "ops";
  let reloaded = 0;
  const handle: BotCommandsHandle = {
    store,
    locks,
    now: () => nowMs,
    getActiveBotId: () => activeBot,
    getTriggerScheduler: () => ({ reload: () => { reloaded++; } }) as any,
    getWorkerSupervisor: () => undefined,
    notify: () => {},
    refreshStatusBadge: () => {},
  };

  try {
    const snap = buildPanelSnapshot(handle);
    // Disabled off-trig and disabled-shared must NOT inflate pausedTriggerCount (only 3 enabled triggers are paused/backing off).
    assert.equal(snap.bots.find((b) => b.config.id === "ops")?.pausedTriggerCount, 3);

    for (const width of [56, 60, 100, 140]) {
      const fired: BotsPanelAction[] = [];
      const panel = new BotsPanel(
        () => buildPanelSnapshot(handle),
        async (a) => {
          fired.push(a);
        },
        () => {},
        ansiPaint,
        () => {},
        32,
      );
      // Select ops (index 1 alphabetically after feature-checkout-orchestrator)
      panel.handleInput("j");
      panel.handleInput("i"); // detail -> triggers
      const detailLines = panel.render(width);
      assertValidAnsiAndWidth(detailLines, width, `backoff-detail@${width}`);
      const detailPlain = stripControlChars(detailLines.join("\n"));
      assert.match(detailPlain, /\[backoff: 5 errors, retry in 15m\]/, `detail triggers must show full unclipped backoff badge at ${width} cols`);
      assert.match(detailPlain, /\[backoff: 12 errors, retry in 1h30m\]/, `long duration badge must never clip at ${width} cols`);
      assert.match(detailPlain, /\[paused: 3 errors\]/, `detail triggers must show paused for one-shot at ${width} cols`);
      assert.match(detailPlain, /off-trig.*off/, `disabled trigger must show off even with stale pausedForErrors at ${width} cols`);
      assert.doesNotMatch(detailPlain, /stale error must hide|stale shared error must hide/, `disabled triggers must not show red err: lines at ${width} cols`);
      assert.doesNotMatch(detailPlain, /script ·…|script · ev…|script…/, `must not render truncated metadata stubs at ${width} cols`);
      assert.match(detailLines.join("\n"), /\x1b\[31m\[backoff: 5 errors, retry in 15m\]\x1b\[39m/, "backoff badge renders in error ANSI color");

      // Pressing t on disabled shared trigger with stale pausedForErrors must NOT dispatch unpause_trigger!
      panel.handleInput("j"); // off-trig
      panel.handleInput("j"); // github-pr-merge-readiness
      panel.handleInput("j"); // slack-watch
      panel.handleInput("j"); // disabled-shared
      panel.handleInput("t");
      assert.equal(fired.length, 0, "t on disabled shared trigger with stale error state must show guidance instead of unpause_trigger");

      // Shared triggers tab surfaces backoff state across mixed/multi-bot consumers AND offers u unpause!
      panel.handleInput("s");
      const sharedLines = panel.render(width);
      assertValidAnsiAndWidth(sharedLines, width, `backoff-shared@${width}`);
      const sharedPlain = stripControlChars(sharedLines.join("\n"));
      assert.match(sharedPlain, /\[backoff: 5 errors, retry in 15m \(\+1 other\)\]/, `shared triggers tab must show full badge at ${width} cols`);
      assert.match(sharedPlain, /u unpause/, `shared triggers footer must offer u unpause at ${width} cols`);
      panel.handleInput("u");
      assert.deepEqual(fired, [{ kind: "unpause_shared_trigger", triggerId: "slack-watch" }]);
      await new Promise((r) => setImmediate(r));
    }

    // Non-bot observer view with long bot ID at 56/60 cols AND tight 14-row split pane with 3-line wrapped error notice:
    // badge must wrap cleanly (keeping `(+1 other)]` intact) and NEVER vanish under tight height!
    activeBot = undefined;
    for (const width of [56, 60]) {
      const tightPanel = new BotsPanel(
        () => ({
          ...buildPanelSnapshot(handle),
          notice: {
            level: "error" as const,
            text: "Invalid bot.json for broken-bot: Unexpected token } in JSON at position 42 while reading configuration file",
          },
        }),
        async () => {},
        () => {},
        ansiPaint,
        () => {},
        14,
      );
      tightPanel.handleInput("s");
      tightPanel.handleInput("\t"); // shared -> triggers
      const tightLines = tightPanel.render(width);
      assertValidAnsiAndWidth(tightLines, width, `backoff-shared-tight@${width}x14`);
      assert.ok(tightLines.length <= 14);
      const tightPlain = stripControlChars(tightLines.join(" "));
      assert.match(tightPlain, /slack-watch/, `selected trigger visible at ${width}x14`);
      assert.match(tightPlain, /\[backoff: 6 errors, retry in 12m/, `backoff badge must never be starved out at ${width}x14`);
      assert.match(tightPlain, /feature-checkout-orchestrator.*\(\+1 other\)\]/, `full wrapped multi-bot badge stays intact at ${width}x14`);
      assert.match(tightPlain, /esc back/, `pinned footer stays visible at ${width}x14`);

      // Shared -> Rules in compact 14-row height must still show Default/Self-edit policy state!
      tightPanel.handleInput("\t");
      const compactRulesPlain = stripControlChars(tightPanel.render(width).join("\n"));
      assert.match(compactRulesPlain, /Default: allow · Self-edit: off/, `compact Shared -> Rules must preserve live policy line at ${width}x14`);

      // Boundary split heights (maxRows=12 on Detail -> Triggers, maxRows=11 on Shared -> Triggers) with 1-line feedback
      // must drop the blank spacer above footer rather than hiding or slicing the selected trigger's backoff badge!
      const boundaryDetail = new BotsPanel(
        () => ({
          ...buildPanelSnapshot(handle),
          notice: { level: "info" as const, text: "ops: inherit shared triggers -> yes." },
        }),
        async () => {},
        () => {},
        ansiPaint,
        () => {},
        12,
      );
      boundaryDetail.handleInput("j"); // ops
      boundaryDetail.handleInput("i"); // detail -> triggers
      boundaryDetail.handleInput("j"); // off-trig
      boundaryDetail.handleInput("j"); // github-pr-merge-readiness (stacked badge at 56/60 cols)
      const boundaryDetailLines = boundaryDetail.render(width);
      assertValidAnsiAndWidth(boundaryDetailLines, width, `boundary-detail@${width}x12`);
      assert.ok(boundaryDetailLines.length <= 12);
      const boundaryDetailPlain = stripControlChars(boundaryDetailLines.join(" "));
      assert.match(boundaryDetailPlain, /github-pr-merge-readiness/, `selected trigger visible at ${width}x12`);
      assert.match(boundaryDetailPlain, /\[backoff: 12 errors, retry in 1h30m\]/, `backoff badge must not be starved by footer blank at ${width}x12`);
      assert.match(boundaryDetailPlain, /esc back/, `footer pinned at ${width}x12`);

      const boundaryShared = new BotsPanel(
        () => ({
          ...buildPanelSnapshot(handle),
          notice: { level: "info" as const, text: "ops: inherit shared triggers -> yes." },
        }),
        async () => {},
        () => {},
        ansiPaint,
        () => {},
        11,
      );
      boundaryShared.handleInput("s");
      boundaryShared.handleInput("\t"); // shared -> triggers
      const boundarySharedLines = boundaryShared.render(width);
      assertValidAnsiAndWidth(boundarySharedLines, width, `boundary-shared@${width}x11`);
      assert.ok(boundarySharedLines.length <= 11);
      const boundarySharedPlain = stripControlChars(boundarySharedLines.join(" "));
      assert.match(boundarySharedPlain, /feature-checkout-orchestrator.*\(\+1 other\)\]/, `2-line wrapped badge stays intact at ${width}x11`);
      assert.match(boundarySharedPlain, /esc back/, `footer pinned at ${width}x11`);
    }

    // Full height non-bot observer at 60 cols keeps `(+1 other)]` unclipped across wrapped lines!
    const fullObserver = new BotsPanel(() => buildPanelSnapshot(handle), async () => {}, () => {}, ansiPaint, () => {}, 24);
    fullObserver.handleInput("s");
    fullObserver.handleInput("\t");
    const obsPlain = stripControlChars(fullObserver.render(60).join(" "));
    assert.match(obsPlain, /\(\+1 other\)\]/, "long multi-bot badge must wrap instead of clipping (+1 other)]");

    // executePanelAction("unpause_shared_trigger") resets backoff across ALL inheriting bots without disabling the trigger!
    activeBot = "ops";
    const unpauseRes = await executePanelAction(
      handle,
      { kind: "unpause_shared_trigger", triggerId: "slack-watch" },
      { cwd: workspace, hasUI: true } as any,
      async (fn) => await fn(),
    );
    assert.match(unpauseRes.feedback?.text ?? "", /Unpaused shared trigger "slack-watch" across 2 bots/);
    assert.equal(store.readSharedTriggers().find((t) => t.id === "slack-watch")?.enabled, true, "unpause_shared_trigger must not disable trigger");
    assert.equal(store.readTriggerState("ops", "slack-watch").pausedForErrors, false);
    assert.equal(store.readTriggerState("feature-checkout-orchestrator", "slack-watch").pausedForErrors, false);
    assert.equal(reloaded, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Enforces docs/adr/20261215-fork-bots-as-regular-bots-with-safe-partial-cloning.md
test("/bots renders fork:<source> provenance and f fork hint at 60/100/140 cols, dispatches fork_bot, and handles active vs non-bot panel forks", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-ui-fork-"));
  try {
    const agentDir = join(root, "agent");
    const workspace = join(root, "proj");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const store = new BotStore(agentDir);
    const locks = new BotLockManager({ pid: process.pid, instanceId: "ui-fork" });
    store.createBot({ id: "ops", name: "Ops", role: "Operations", cwd: workspace });
    const forked = store.forkBot({ source: "ops", id: "ops-audit", focus: "Billing audit" });

    let activeBot: string | undefined;
    const handle: BotCommandsHandle = {
      store,
      locks,
      now: Date.now,
      getActiveBotId: () => activeBot,
      getTriggerScheduler: () => undefined,
      getWorkerSupervisor: () => undefined,
      notify: () => {},
      refreshStatusBadge: () => {},
    };

    const actions: BotsPanelAction[] = [];
    const panel = new BotsPanel(
      () => buildPanelSnapshot(handle),
      async (a) => {
        actions.push(a);
        return {};
      },
      () => {},
      ansiPaint,
      () => {},
      24,
    );

    // List view shows `fork:ops` and `f fork` cleanly across 60/100/140 cols.
    for (const width of [60, 100, 140]) {
      const listLines = panel.render(width);
      assertValidAnsiAndWidth(listLines, width, `fork-list@${width}`);
      const plain = stripControlChars(listLines.join("\n"));
      assert.match(plain, /fork:ops/, `list view shows fork:ops at ${width}`);
      assert.match(plain, /f fork/, `list view shows f fork hint at ${width}`);
    }

    // Pressing `f` on list dispatches fork_bot for selected bot (`ops`).
    panel.handleInput("f");
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(actions, [{ kind: "fork_bot", botId: "ops" }]);

    // Detail view for `ops-audit` shows `fork:ops` in header and dispatches fork_bot on `f`.
    panel.handleInput("j"); // select ops-audit
    panel.handleInput("i"); // detail view
    for (const width of [56, 60, 100, 140]) {
      const detailLines = panel.render(width);
      assertValidAnsiAndWidth(detailLines, width, `fork-detail@${width}`);
      const plain = stripControlChars(detailLines.join("\n"));
      assert.match(plain, /fork:ops/, `detail view shows fork:ops at ${width}`);
      assert.match(plain, /f fork/, `detail view shows f fork hint at ${width}`);
    }
    panel.handleInput("f");
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(actions, [
      { kind: "fork_bot", botId: "ops" },
      { kind: "fork_bot", botId: forked.id },
    ]);

    // Worst-case long source id + long fork display name stay strictly within 56/60/100/140 cols.
    store.createBot({
      id: "very-long-production-orchestrator-bot",
      name: "Very Long Production Orchestrator Bot",
      role: "Coordinates multi-service production deploys",
      cwd: workspace,
    });
    store.forkBot({
      source: "very-long-production-orchestrator-bot",
      focus: "Investigate high latency checkout retry migration rollback",
    });
    const worstPanel = new BotsPanel(() => buildPanelSnapshot(handle), async () => ({}), () => {}, ansiPaint, () => {}, 14);
    for (const width of [56, 60, 100, 140]) {
      const lines = worstPanel.render(width);
      assertValidAnsiAndWidth(lines, width, `worst-fork-list@${width}x14`);
      assert.ok(lines.length <= 14);
    }

    // executePanelAction("fork_bot") inside an ACTIVE bot tab keeps panel open (no switch) and returns /resume_bot hint.
    activeBot = "ops";
    const inputsActive = ["ops-panel-active", "Track migration"];
    let inputIdx = 0;
    const activeRes = await executePanelAction(
      handle,
      { kind: "fork_bot", botId: "ops" },
      {
        cwd: workspace,
        hasUI: true,
        ui: { input: async () => inputsActive[inputIdx++] },
      } as any,
      async (fn) => await fn(),
    );
    assert.equal(activeRes.close, undefined, "active-bot fork must not close & switch away from active bot");
    assert.match(activeRes.feedback?.text ?? "", /\/resume_bot ops-panel-active/);
    assert.equal(store.requireConfig("ops-panel-active").forkedFrom, "ops");

    // executePanelAction("fork_bot") from a NON-BOT tab closes panel and switches straight into new fork via postClose.
    activeBot = undefined;
    const inputsNonBot = ["ops-panel-direct", "Investigate latency"];
    inputIdx = 0;
    let switchedPath: string | undefined;
    let sentKickoff: string | undefined;
    const nonBotRes = await executePanelAction(
      handle,
      { kind: "fork_bot", botId: "ops" },
      {
        cwd: workspace,
        hasUI: true,
        ui: { input: async () => inputsNonBot[inputIdx++] },
        switchSession: async (p: string, opts?: any) => {
          switchedPath = p;
          await opts?.withSession?.({
            hasUI: true,
            ui: { notify: () => {} },
            sendUserMessage: async (msg: string) => {
              sentKickoff = msg;
            },
          });
          return { cancelled: false };
        },
      } as any,
      async (fn) => await fn(),
    );
    assert.equal(nonBotRes.close, true, "non-bot fork closes panel to switch into new fork");
    assert.ok(nonBotRes.postClose);
    await nonBotRes.postClose!();
    assert.equal(switchedPath, getSingleBotPaths(agentDir, "ops-panel-direct").session);
    assert.match(sentKickoff ?? "", /Investigate latency/);

    // Escape in input prompt cancels cleanly without creating a bot.
    const cancelRes = await executePanelAction(
      handle,
      { kind: "fork_bot", botId: "ops" },
      { cwd: workspace, hasUI: true, ui: { input: async () => undefined } } as any,
      async (fn) => await fn(),
    );
    assert.equal(cancelRes.feedback?.text, "Fork cancelled.");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
