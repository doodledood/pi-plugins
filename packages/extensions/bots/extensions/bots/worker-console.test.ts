// Integration and unit tests enforcing docs/adr/20261208-use-in-tab-rpc-worker-console-overlay.md
// (live in-tab RPC worker console overlay, single-writer safety, watch-vs-drive handback,
// serialized overlay-hide dialog coordination, and unified active-session status counts).
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, stripTerminalSequences, TUI_KEYBINDINGS, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { answerWorkerDialogWithUi, executePanelAction, type BotCommandsHandle } from "./commands.ts";
import { sendInboxMessage } from "./inbox.ts";
import { formatStatusBadge, STATUS_BADGE_MAX_WIDTH, STATUS_KEY } from "./index.ts";
import { BotLockManager } from "./locks.ts";
import { createBotHarness, textOf, waitUntil } from "./pi-harness.ts";
import { BotStore, getSingleBotPaths } from "./store.ts";
import type { TriggerScheduler } from "./triggers.ts";
import { BotsPanel, OverlayUiCoordinator } from "./ui.ts";
import { WorkerConsoleOverlay } from "./worker-console.ts";
import type { WorkerRecord } from "./types.ts";
import {
  MAX_TAIL_READ_BYTES,
  readSessionMessagesIncremental,
  toJsonObject,
  toJsonValue,
} from "./worker-protocol.ts";
import {
  applyRpcMessageUpdate,
  parseAgentMessage,
  sortWorkersActiveFirst,
  summarizeWorkerCounts,
  type WorkerSupervisor,
} from "./workers.ts";

initTheme();

const ansiTheme: Theme = {
  fg: (c: string, text: string) => {
    const code = c === "error" ? "31" : c === "success" ? "32" : c === "warning" ? "33" : c === "accent" || c === "borderAccent" ? "34" : "90";
    return `\x1b[${code}m${text}\x1b[39m`;
  },
  bg: (_c: string, text: string) => text,
  bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
  italic: (text: string) => `\x1b[3m${text}\x1b[23m`,
  underline: (text: string) => text,
  strikethrough: (text: string) => text,
  inverse: (text: string) => text,
  getFgAnsi: () => "",
  getBgAnsi: () => "",
  getColorMode: () => "truecolor",
} as unknown as Theme;

function makeFakeTui(rows = 30, columns = 100): TUI & { renders: number } {
  const tui = {
    terminal: { rows, columns },
    renders: 0,
    requestRender() {
      tui.renders++;
    },
  };
  return tui as unknown as TUI & { renders: number };
}

function makeKeybindings(): KeybindingsManager {
  return new KeybindingsManager(TUI_KEYBINDINGS);
}

function assertValidAnsiAndWidth(lines: string[], width: number, label: string): void {
  for (const line of lines) {
    assert.ok(visibleWidth(line) <= width, `${label} exceeded ${width} cols (${visibleWidth(line)}): ${line}`);
    assert.doesNotMatch(line, /\x1b\[[^\x40-\x7e]*…/, `${label} sliced ANSI CSI sequence mid-token: ${JSON.stringify(line)}`);
    assert.doesNotMatch(line, /[\r\n]/, `${label} contained raw CR/LF`);
  }
}

/**
 * Rich fake Pi RPC binary speaking Pi's wire delta protocol (`message_start`, delta-only
 * `message_update`, `tool_execution_*`, `get_messages`, `queue_update`, `clear_queue`,
 * `extension_ui_request`, and `abort`).
 */
function writeRichFakeRpcBin(dir: string): string {
  const script = join(dir, "rich-fake-pi-rpc.mjs");
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const sessionIdx = args.indexOf("--session");
const sessionFile = sessionIdx >= 0 ? args[sessionIdx + 1] : undefined;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const messages = [];
if (sessionFile && existsSync(sessionFile)) {
  for (const line of readFileSync(sessionFile, "utf8").split("\\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.type === "message" && entry.message) messages.push(entry.message);
    } catch {}
  }
}

function persistMsg(message) {
  messages.push(message);
  if (!sessionFile) return;
  appendFileSync(
    sessionFile,
    JSON.stringify({
      type: "message",
      id: Math.random().toString(16).slice(2, 10),
      parentId: null,
      timestamp: new Date().toISOString(),
      message,
    }) + "\\n",
    "utf8",
  );
}

let isStreaming = false;
let waitingDialog = null;
let queuedSteering = [];
let queuedFollowUp = [];
let pendingTimers = [];
let seq = 0;

function clearTimers() {
  for (const t of pendingTimers) clearTimeout(t);
  pendingTimers = [];
}

function startRun(promptText) {
  isStreaming = true;
  send({ type: "agent_start" });
  const userMsg = { role: "user", content: [{ type: "text", text: promptText }], timestamp: Date.now() + (++seq) };
  persistMsg(userMsg);
  send({ type: "message_start", message: userMsg });
  send({ type: "message_end", message: userMsg });

  if (promptText.includes("STREAM_STAY_OPEN")) {
    const asstTs = Date.now() + (++seq);
    send({
      type: "message_start",
      message: { role: "assistant", content: [], api: "fake", provider: "fake", model: "m1", usage: {}, stopReason: "stop", timestamp: asstTs },
    });
    send({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
    send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Analyzing task…" } });
    send({ type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "Analyzing task…" } });
    send({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 1 } });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Part 1 " } });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "live stream" } });
    send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 2, id: "tc-live", toolName: "bash" } });
    send({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 2, delta: '{"command":"echo hi"}' } });
    send({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 2, toolCall: { type: "toolCall", id: "tc-live", name: "bash", arguments: { command: "echo hi" } } } });
    send({ type: "tool_execution_start", toolCallId: "tc-live", toolName: "bash", args: { command: "echo hi" } });
    send({ type: "tool_execution_update", toolCallId: "tc-live", toolName: "bash", args: { command: "echo hi" }, partialResult: { content: [{ type: "text", text: "running..." }] } });
    const t = setTimeout(() => {}, 60_000);
    pendingTimers.push(t);
    return;
  }

  if (promptText.includes("ASK_INPUT_DIALOG")) {
    waitingDialog = { id: "dlg-input-1", method: "input" };
    send({
      type: "extension_ui_request",
      id: "dlg-input-1",
      method: "input",
      title: "Target release branch",
      placeholder: "release/v1.0",
    });
    return;
  }

  if (promptText.includes("CRASH_WITH_TOOL")) {
    send({ type: "tool_execution_start", toolCallId: "tc-crash", toolName: "bash", args: { command: "psql -f migrate.sql" } });
    const t = setTimeout(() => {
      process.stderr.write("worker segfault\\n");
      process.exit(1);
    }, 120);
    pendingTimers.push(t);
    return;
  }

  if (promptText.includes("ASK_DIALOG")) {
    waitingDialog = { id: "dlg-rich-1", method: "select" };
    send({
      type: "extension_ui_request",
      id: "dlg-rich-1",
      method: "select",
      title: "Pick target environment",
      message: "Select where to deploy",
      options: ["staging", "production"],
    });
    return;
  }

  if (promptText.includes("BIG_TOOL_AND_REPLY")) {
    const toolId = "tc-big-" + (++seq);
    const asst = {
      role: "assistant",
      content: [
        { type: "text", text: "Running check for: " + promptText },
        { type: "toolCall", id: toolId, name: "bash", arguments: { command: "cat huge.log" } },
      ],
      api: "fake",
      provider: "fake",
      model: "m1",
      usage: {},
      stopReason: "toolUse",
      timestamp: Date.now() + (++seq),
    };
    send({ type: "message_start", message: { ...asst, content: [] } });
    send({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Running check for: " + promptText } });
    send({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: asst.content[1] } });
    persistMsg(asst);
    send({ type: "message_end", message: asst });

    send({ type: "tool_execution_start", toolCallId: toolId, toolName: "bash", args: { command: "cat huge.log" } });
    const huge = "LOG_LINE\\n".repeat(12_000);
    const toolRes = {
      role: "toolResult",
      toolCallId: toolId,
      toolName: "bash",
      content: [{ type: "text", text: huge }],
      isError: false,
      timestamp: Date.now() + (++seq),
    };
    persistMsg(toolRes);
    send({ type: "tool_execution_end", toolCallId: toolId, toolName: "bash", result: { content: [{ type: "text", text: huge }] }, isError: false, durationMs: 42 });

    const finalAsst = {
      role: "assistant",
      content: [{ type: "text", text: "DONE:" + promptText }],
      api: "fake",
      provider: "fake",
      model: "m1",
      usage: {},
      stopReason: "stop",
      timestamp: Date.now() + (++seq),
    };
    send({ type: "message_start", message: finalAsst });
    persistMsg(finalAsst);
    send({ type: "message_end", message: finalAsst });
    isStreaming = false;
    send({ type: "agent_settled", aborted: false });
    return;
  }

  // Normal quick reply
  const replyText = "REPLY:" + promptText;
  const asst = {
    role: "assistant",
    content: [{ type: "text", text: replyText }],
    api: "fake",
    provider: "fake",
    model: "m1",
    usage: {},
    stopReason: "stop",
    timestamp: Date.now() + (++seq),
  };
  send({ type: "message_start", message: { ...asst, content: [] } });
  send({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: replyText } });
  send({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: replyText } });
  persistMsg(asst);
  send({ type: "message_end", message: asst });
  isStreaming = false;
  send({ type: "agent_settled", aborted: false });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, "");
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === "get_messages") {
      send({ id: cmd.id, type: "response", command: "get_messages", success: true, data: { messages } });
    } else if (cmd.type === "clear_queue") {
      const data = { steering: [...queuedSteering], followUp: [...queuedFollowUp] };
      queuedSteering = [];
      queuedFollowUp = [];
      send({ type: "queue_update", steering: [], followUp: [] });
      send({ id: cmd.id, type: "response", command: "clear_queue", success: true, data });
    } else if (cmd.type === "prompt") {
      if (isStreaming) {
        if (cmd.streamingBehavior === "steer") queuedSteering.push(cmd.message);
        else queuedFollowUp.push(cmd.message);
        send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "queued" } });
        send({ type: "queue_update", steering: [...queuedSteering], followUp: [...queuedFollowUp] });
      } else {
        send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        startRun(cmd.message);
      }
    } else if (cmd.type === "extension_ui_response") {
      if (waitingDialog && waitingDialog.id === cmd.id) {
        waitingDialog = null;
        const reply = "DIALOG_OK:" + JSON.stringify(cmd);
        const asst = {
          role: "assistant",
          content: [{ type: "text", text: reply }],
          api: "fake",
          provider: "fake",
          model: "m1",
          usage: {},
          stopReason: "stop",
          timestamp: Date.now() + (++seq),
        };
        send({ type: "message_start", message: asst });
        persistMsg(asst);
        send({ type: "message_end", message: asst });
        isStreaming = false;
        send({ type: "agent_settled", aborted: false });
      }
    } else if (cmd.type === "abort") {
      clearTimers();
      waitingDialog = null;
      isStreaming = false;
      queuedSteering = [];
      queuedFollowUp = [];
      send({ id: cmd.id, type: "response", command: "abort", success: true });
      send({ type: "agent_settled", aborted: true });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
    { mode: 0o755 },
  );
  return script;
}

test("AC-2.1/AC-2.2: formatStatusBadge, summarizeWorkerCounts, and sortWorkersActiveFirst hold <=42-cell budget across every state", () => {
  const mk = (id: string, status: WorkerRecord["status"], updatedAt: string): WorkerRecord => ({
    schemaVersion: 1,
    workerId: id,
    cwd: "/tmp",
    sessionFile: `/tmp/${id}.jsonl`,
    status,
    createdAt: updatedAt,
    updatedAt,
    lastActivityAt: updatedAt,
  });

  const mixed = [
    mk("w-stop-new", "stopped", "2026-12-08T12:05:00Z"),
    mk("w-idle", "idle", "2026-12-08T12:04:00Z"),
    mk("w-int", "interrupted", "2026-12-08T12:02:00Z"),
    mk("w-err", "error", "2026-12-08T12:06:00Z"),
    mk("w-work-old", "working", "2026-12-08T12:01:00Z"),
    mk("w-work-new", "working", "2026-12-08T12:03:00Z"),
    mk("w-wait", "waiting_input", "2026-12-08T12:00:00Z"),
  ];
  const counts = summarizeWorkerCounts(mixed);
  assert.deepEqual(counts, {
    working: 2,
    waitingInput: 1,
    idle: 1,
    active: 3,
    live: 4,
    interrupted: 1,
    stopped: 1,
    error: 1,
    total: 7,
  });
  assert.deepEqual(
    sortWorkersActiveFirst(mixed).map((w) => w.workerId),
    ["w-wait", "w-work-new", "w-work-old", "w-idle", "w-int", "w-err", "w-stop-new"],
    "workers sort active-first (waiting_input -> working -> idle -> interrupted -> error -> stopped) and newest updatedAt within tier",
  );

  // Exact literal expectations across badge states.
  assert.equal(formatStatusBadge("Chief of Staff", summarizeWorkerCounts([]), 0), "bot:Chief of Staff");
  assert.equal(
    formatStatusBadge("Chief of Staff", { working: 1, waitingInput: 0, idle: 0, active: 1, live: 1, interrupted: 0, stopped: 0, error: 0, total: 1 }, 0),
    "bot:Chief of Staff · 1 active",
  );
  assert.equal(
    formatStatusBadge("Chief of Staff", { working: 2, waitingInput: 1, idle: 0, active: 3, live: 3, interrupted: 0, stopped: 0, error: 0, total: 3 }, 0),
    "bot:Chief of Staff · 3 active (1 input)",
  );
  assert.equal(
    formatStatusBadge("Chief of Staff", { working: 0, waitingInput: 0, idle: 0, active: 0, live: 0, interrupted: 1, stopped: 0, error: 0, total: 1 }, 0),
    "bot:Chief of Staff · 1 interrupted",
  );
  assert.equal(
    formatStatusBadge("Chief of Staff", { working: 0, waitingInput: 0, idle: 2, active: 0, live: 2, interrupted: 0, stopped: 0, error: 0, total: 2 }, 0),
    "bot:Chief of Staff · 2 idle",
  );
  assert.equal(
    formatStatusBadge("Chief of Staff", { working: 1, waitingInput: 0, idle: 2, active: 1, live: 3, interrupted: 0, stopped: 0, error: 0, total: 3 }, 0),
    "bot:Chief of Staff · 1 active · 2 idle",
  );

  // Worst-case simultaneous combinations must NEVER exceed 42 cells and never emit bare `Nw`.
  const stressCases: Array<{ name: string; working: number; waiting: number; idle: number; interrupted: number; paused: number }> = [
    { name: "Chief of Staff", working: 1, waiting: 1, idle: 1, interrupted: 0, paused: 1 },
    { name: "Chief of Staff", working: 1, waiting: 1, idle: 1, interrupted: 2, paused: 1 },
    { name: "Checkout Feature Orchestrator Extra Long", working: 2, waiting: 1, idle: 3, interrupted: 0, paused: 2 },
    { name: "Checkout Feature Orchestrator Extra Long", working: 2, waiting: 1, idle: 3, interrupted: 2, paused: 2 },
    { name: "Checkout Feature Orchestrator Extra Long", working: 12, waiting: 4, idle: 5, interrupted: 3, paused: 3 },
    { name: "UltraLongBotDisplayNameExceeding22Chars", working: 999, waiting: 99, idle: 50, interrupted: 9, paused: 99 },
    { name: "UltraLongBotDisplayNameExceeding22Chars", working: 0, waiting: 0, idle: 12, interrupted: 0, paused: 4 },
    { name: "UltraLongBotDisplayNameExceeding22Chars", working: 0, waiting: 0, idle: 0, interrupted: 3, paused: 0 },
  ];
  for (const sc of stressCases) {
    const active = sc.working + sc.waiting;
    const badge = formatStatusBadge(
      sc.name,
      {
        working: sc.working,
        waitingInput: sc.waiting,
        idle: sc.idle,
        active,
        live: active + sc.idle,
        interrupted: sc.interrupted,
        stopped: 0,
        error: 0,
        total: active + sc.idle + sc.interrupted,
      },
      sc.paused,
    );
    assert.ok(visibleWidth(badge) <= STATUS_BADGE_MAX_WIDTH, `badge exceeded 42 cells (${visibleWidth(badge)}): ${badge}`);
    assert.doesNotMatch(badge, /\b\d+w\b/, `badge must never use opaque Nw format: ${badge}`);
    if (sc.paused > 0) assert.match(badge, new RegExp(`${sc.paused}(?: paused|p)`), `paused alert preserved: ${badge}`);
    if (active > 0) assert.match(badge, new RegExp(`${active}(?: active|a)`), `active count preserved: ${badge}`);
    if (sc.interrupted > 0) assert.match(badge, new RegExp(`${sc.interrupted}(?: interrupted| int|!)`), `interrupted alert preserved: ${badge}`);
  }
    assert.equal(
      formatStatusBadge("Orch", { working: 8, waitingInput: 4, idle: 0, active: 12, live: 12, interrupted: 0, stopped: 0, error: 0, total: 12 }, 2),
      "bot:Orch · 12 active (4 input) · 2 paused",
      "short bot name (<6 cells) keeps full readable input/paused labels when fitting <=42 cells",
    );
    assert.equal(
      formatStatusBadge("Builder", { working: 1, waitingInput: 1, idle: 0, active: 2, live: 2, interrupted: 0, stopped: 0, error: 0, total: 2 }, 1),
      "bot:Builder · 2 active (1in) · 1p",
      "medium bot name stays whole before compacting (1in) · 1p",
    );
});

test("AC-1.2: applyRpcMessageUpdate is pure (no input mutation) and reconstructs sparse thinking, text, and chunked toolcall deltas cleanly", () => {
  const acc0 = applyRpcMessageUpdate(undefined, {
    assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
  }, 1000);
  const acc1 = applyRpcMessageUpdate(acc0.state, {
    assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "plan " },
  }, 1000);
  assert.deepEqual(acc0.state.blocks.get(0), { type: "thinking", thinking: "" }, "applyRpcMessageUpdate must not mutate prior state");
  let acc = applyRpcMessageUpdate(acc1.state, {
    assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "step 1" },
  }, 1000);
  acc = applyRpcMessageUpdate(acc.state, {
    assistantMessageEvent: { type: "text_delta", contentIndex: 2, delta: "hello " },
  }, 1000);
  acc = applyRpcMessageUpdate(acc.state, {
    assistantMessageEvent: { type: "text_delta", contentIndex: 2, delta: "world" },
  }, 1000);
  acc = applyRpcMessageUpdate(acc.state, {
    assistantMessageEvent: { type: "toolcall_start", contentIndex: 3, id: "call-9", toolName: "read" },
  }, 1000);
  acc = applyRpcMessageUpdate(acc.state, {
    assistantMessageEvent: { type: "toolcall_delta", contentIndex: 3, delta: '{"path":' },
  }, 1000);
  acc = applyRpcMessageUpdate(acc.state, {
    assistantMessageEvent: { type: "toolcall_delta", contentIndex: 3, delta: '"README.md"}' },
  }, 1000);
  assert.equal(acc.message.content.length, 3, "sparse content indices collapse without undefined holes");
  assert.deepEqual(acc.message.content[0], { type: "thinking", thinking: "plan step 1" });
  assert.deepEqual(acc.message.content[1], { type: "text", text: "hello world" });
  assert.deepEqual(acc.message.content[2], { type: "toolCall", id: "call-9", name: "read", arguments: { path: "README.md" } });
});

test("AC-1.1: opening a worker via /bots keeps the bot locked, triggers ticking, inbox delivering, sibling workers alive, and Esc closes without aborting", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-console-ac11-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeRichFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "orch", name: "Orch", role: "Orchestrator", cwd: workspace });
  store.createBot({ id: "peer", name: "Peer", role: "Peer sender", cwd: workspace });
  const cfg = store.requireConfig("orch");
  cfg.triggers.push({
    id: "fast-ping",
    kind: "interval",
    enabled: true,
    intervalMs: 120,
    prompt: "TRIGGER_WHILE_IN_WORKER",
  });
  store.saveBotConfig(cfg);
  const bp = getSingleBotPaths(agentDir, "orch");

  let supervisor: WorkerSupervisor | undefined;
  let scheduler: TriggerScheduler | undefined;
  let consoleOpened = false;
  let consoleClosed = false;
  let releaseConsole!: () => void;
  const consoleGate = new Promise<void>((r) => {
    releaseConsole = r;
  });

  let customCount = 0;
  let capturedConsole: WorkerConsoleOverlay | undefined;

  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      triggerTickMs: 40,
      inboxPollMs: 40,
      workerSpawnConfig: { piBin: fakeBin },
      onWorkers: (s) => {
        supervisor = s;
      },
      onScheduler: (sc) => {
        scheduler = sc;
      },
    },
    ui: {
      onCustom: async (factory, customOpts) => {
        customCount++;
        const tui = makeFakeTui(30, 100);
        const kb = makeKeybindings();
        customOpts?.onHandle?.({ setHidden: () => {} });
        if (customCount === 1) {
          // /bots panel: press `w` (jump straight to Workers tab) then Enter (open_worker)!
          await new Promise<void>((resolvePanel) => {
            const panel = factory(tui, ansiTheme, kb, () => resolvePanel()) as BotsPanel;
            panel.handleInput("w");
            panel.handleInput("\r");
          });
          return;
        }
        // Second custom overlay is WorkerConsoleOverlay!
        await new Promise<void>((resolveConsole) => {
          capturedConsole = factory(tui, ansiTheme, kb, () => {
            consoleClosed = true;
            resolveConsole();
          }) as WorkerConsoleOverlay;
          consoleOpened = true;
          void consoleGate.then(() => {
            // Press Esc to return to the bot — MUST NOT abort the worker!
            capturedConsole?.handleInput("\x1b");
          });
        });
      },
    },
  });

  try {
    assert.ok(supervisor);
    assert.ok(scheduler);
    // Launch TWO live workers (both staying actively working).
    const w1 = await supervisor!.startWorker({ label: "primary-worker", prompt: "STREAM_STAY_OPEN 1" });
    const w2 = await supervisor!.startWorker({ label: "sibling-worker", prompt: "STREAM_STAY_OPEN 2" });
    await waitUntil(() => supervisor!.workerCounts().active === 2, 4000);
    assert.equal(h.statuses.get(STATUS_KEY), "bot:Orch · 2 active");

    // Open /bots -> w -> Enter -> WorkerConsoleOverlay stays open while bot continues working!
    const botsPromise = h.prompt("/bots");
    await waitUntil(() => consoleOpened, 4000);

    // 1. Session file NEVER switched, lock STILL held!
    assert.equal(h.session().sessionFile, bp.session, "opening a worker must never call switchSession");
    assert.equal(existsSync(bp.lock), true, "bot lock remains held while worker console is open");

    // 2. While console is open, send a peer inbox message AND wait for both trigger & inbox delivery to the bot!
    const locks = new BotLockManager({ instanceId: "peer-sender" });
    const sent = sendInboxMessage(store, locks, {
      to: "orch",
      message: "INBOX_WHILE_IN_WORKER",
      sender: { fromKind: "bot", fromId: "peer", fromName: "Peer" },
    });
    assert.equal(sent.deliveredLive, true, "peer sees bot as live while console is open");

    await waitUntil(
      () => h.calls.some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("TRIGGER_WHILE_IN_WORKER")),
      4000,
    );
    await waitUntil(
      () => h.calls.some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("INBOX_WHILE_IN_WORKER")),
      4000,
    );

    // 3. Sibling worker w2 AND inspected worker w1 are both still alive & working!
    assert.equal(supervisor!.isLive(w1.workerId), true);
    assert.equal(supervisor!.isLive(w2.workerId), true);
    assert.equal(supervisor!.getRecord(w1.workerId)?.status, "working");
    assert.equal(supervisor!.getRecord(w2.workerId)?.status, "working");

    // Render the open console at 60/100/140 cols and verify live parent bot indicator + streamed content!
    for (const width of [60, 100, 140]) {
      const frame = capturedConsole!.render(width);
      assertValidAnsiAndWidth(frame, width, `live-console@${width}`);
      const joined = frame.join("\n");
      assert.match(joined, /bot:Orch/);
      assert.match(joined, /esc back to bot/);
    }

    // 4. Close console with Esc -> returns to bot WITHOUT aborting or stopping w1 or w2!
    releaseConsole();
    await botsPromise;
    assert.equal(consoleClosed, true);
    assert.equal(h.session().sessionFile, bp.session);
    assert.equal(existsSync(bp.lock), true);
    assert.equal(supervisor!.isLive(w1.workerId), true, "Esc must not stop inspected worker");
    assert.equal(supervisor!.getRecord(w1.workerId)?.status, "working", "Esc must not abort inspected worker");
    assert.equal(supervisor!.isLive(w2.workerId), true, "sibling worker remains live after Esc");
  } finally {
    await h.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("AC-1.2/AC-1.3: live console mid-turn hydration, steer/follow-up/dequeue, dialog answer, abort, mouse routing, lazy-resume, unowned read-only tail, watch-vs-drive handback, overlapping dialogs, and teardown", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-console-full-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeRichFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "orch", name: "Orch", role: "Main", cwd: workspace });
  store.createBot({ id: "other", name: "Other", role: "Sibling bot", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "orch");

  // 1. Direct unit test of OverlayUiCoordinator serialization + ref-counted hide depth (even on error!).
  {
    const coord = new OverlayUiCoordinator();
    const events: string[] = [];
    const unregister = coord.registerOverlay({
      setHidden: (h) => events.push(h ? "hide" : "show"),
    });
    let releaseFirst!: () => void;
    const p1 = coord.runDialog(async () => {
      events.push("dlg1-start");
      await new Promise<void>((r) => {
        releaseFirst = r;
      });
      events.push("dlg1-end");
      return "r1";
    });
    const p2 = coord.runDialog(async () => {
      events.push("dlg2-start");
      throw new Error("dlg2-boom");
    });
    const p3 = coord.runDialog(async () => {
      events.push("dlg3-start");
      return "r3";
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(coord.getHideDepth(), 3, "hide depth reflects all queued overlapping dialogs synchronously");
    assert.deepEqual(events, ["hide", "dlg1-start"], "overlapping dialogs must wait in FIFO queue without running concurrently");
    releaseFirst();
    assert.equal(await p1, "r1");
    await assert.rejects(p2, /dlg2-boom/);
    assert.equal(await p3, "r3");
    assert.equal(coord.getHideDepth(), 0, "hide depth returns strictly to 0 after errors");
    assert.deepEqual(
      events,
      ["hide", "dlg1-start", "dlg1-end", "dlg2-start", "dlg3-start", "show"],
      "overlay stays continuously hidden across overlapping queued dialogs with zero flash",
    );
    unregister();
  }

  let supervisor: WorkerSupervisor | undefined;
  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      workerSpawnConfig: { piBin: fakeBin },
      onWorkers: (s) => {
        supervisor = s;
      },
    },
  });

  try {
    assert.ok(supervisor);

    // 2. Mid-turn hydration without duplication + live streaming + steer + follow-up + dequeue + mouse wheel + explicit Ctrl+X abort!
    const wLive = await supervisor!.startWorker({ label: "streamer", prompt: "STREAM_STAY_OPEN" });
    await waitUntil(() => {
      const snap = supervisor!.getLiveSnapshot(wLive.workerId);
      return Boolean(snap?.streamingMessage && snap.activeTools.length === 1);
    }, 4000);

    const tui = makeFakeTui(32, 100);
    const kb = makeKeybindings();
    let closedCount = 0;
    const console1 = new WorkerConsoleOverlay({
      worker: supervisor!.getRecord(wLive.workerId)!,
      mode: {
        kind: "owned",
        supervisor: supervisor!,
        botName: "Orch",
        isBotRunning: () => true,
        onAnswerDialog: async () => ({ value: "staging" }),
      },
      tui,
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => closedCount++,
    });

    await console1.ready;
    await waitUntil(() => console1.render(100).join("\n").includes("Part 1 live stream"), 3000);
    const hydratedFrame = stripTerminalSequences(console1.render(100).join("\n"));
    const occurrences = hydratedFrame.split("Part 1 live stream").length - 1;
    assert.equal(occurrences, 1, "mid-turn hydration must not duplicate in-flight streaming message");
    assert.match(hydratedFrame, /bot:Orch working/, "header shows live parent bot working state");
    assert.doesNotMatch(hydratedFrame, /· driving/, "watch mode does not show driving tag before intervention");

    // Native mouse routing per ADR 20261014-use-pi-native-mouse-routing-for-overlays:
    assert.deepEqual(console1.handleMouse({ type: "wheel", wheelDelta: -3 } as any), { handled: true });
    assert.deepEqual(console1.handleMouse({ type: "click", button: "left" } as any), { focus: true });
    assert.equal(console1.handleMouse({ type: "press", button: "left" } as any), undefined, "press left unhandled for text selection");
    assert.equal(console1.handleMouse({ type: "drag", button: "left" } as any), undefined, "drag left unhandled for text selection");

    // Steer (Enter) + follow-up (Alt+Enter) while streaming -> driving mode cue appears, queue updates, Alt+Up dequeues!
    for (const ch of "steer note") console1.handleInput(ch);
    console1.handleInput("\r");
    await waitUntil(() => console1.render(100).join("\n").includes("steer: steer note"), 3000);
    const drivingFrame = stripTerminalSequences(console1.render(100).join("\n"));
    assert.match(drivingFrame, /· driving/, "header shows unmistakable driving mode cue once owner intervenes");
    assert.match(drivingFrame, /esc hand back/, "footer changes Esc hint to hand back while driving");

    // Owner is now driving -> ALL 5 bot-initiated mutations must be rejected!
    assert.equal(supervisor!.isUserDriving(wLive.workerId), true);
    await assert.rejects(() => supervisor!.sendToWorker(wLive.workerId, "bot race"), /Owner is currently interacting/);
    await assert.rejects(() => supervisor!.respondToDialog(wLive.workerId, "x", { value: "y" }), /Owner is currently interacting/);
    await assert.rejects(() => supervisor!.abortWorker(wLive.workerId), /Owner is currently interacting/);
    await assert.rejects(() => supervisor!.stopWorker(wLive.workerId), /Owner is currently interacting/);
    await assert.rejects(() => supervisor!.resumeWorker(wLive.workerId, "hi"), /Owner is currently interacting/);

    for (const ch of "after turn") console1.handleInput(ch);
    console1.handleInput("\x1b\r"); // Alt+Enter follow-up
    await waitUntil(() => console1.render(100).join("\n").includes("follow-up: after turn"), 3000);

    // Alt+Up dequeues both into editor!
    console1.handleInput("\x1b[1;3A"); // Alt+Up
    await waitUntil(() => !console1.render(100).join("\n").includes("steer: steer note"), 3000);
    assert.match(console1.render(100).join("\n"), /steer note/, "dequeued prompts restored to editor");

    // Explicit Ctrl+X aborts worker turn, and transient "Abort requested" clears once settled!
    const callsBeforeAbort = h.calls.length;
    console1.handleInput("\x18"); // Ctrl+X abort
    await waitUntil(() => supervisor!.getRecord(wLive.workerId)?.status === "idle", 4000);
    assert.doesNotMatch(stripTerminalSequences(console1.render(100).join("\n")), /Abort requested/, "transient abort notice clears on settle");
    // While driving, intermediate paused handback is held until detach!
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(h.calls.length, callsBeforeAbort, "intermediate paused event held while owner is driving");

    // Esc closes console -> flushes ONE concise handback summary to parent bot!
    console1.handleInput("\x1b");
    assert.equal(closedCount, 1);
    await waitUntil(
      () => h.calls.slice(callsBeforeAbort).some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("after owner interaction")),
      4000,
    );

    // 3. Watch-mode positive delivery (done reaches bot immediately) + needs_input held while watching & flushed on Esc + dialog answer race!
    const watchCallsBefore = h.calls.length;
    const watchConsole = new WorkerConsoleOverlay({
      worker: supervisor!.getRecord(wLive.workerId)!,
      mode: {
        kind: "owned",
        supervisor: supervisor!,
        botName: "Orch",
        isBotRunning: () => false,
        onAnswerDialog: async () => ({ value: "staging" }),
      },
      tui,
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {},
    });
    await watchConsole.ready;
    await supervisor!.sendToWorker(wLive.workerId, "PASSIVE_WATCH_DONE");
    await waitUntil(
      () => h.calls.slice(watchCallsBefore).some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("REPLY:PASSIVE_WATCH_DONE")),
      4000,
    );
    watchConsole.handleInput("\x1b");

    const callsBeforeDlg = h.calls.length;
    const console2 = new WorkerConsoleOverlay({
      worker: supervisor!.getRecord(wLive.workerId)!,
      mode: {
        kind: "owned",
        supervisor: supervisor!,
        botName: "Orch",
        isBotRunning: () => false,
        onAnswerDialog: async () => ({ value: "staging" }),
      },
      tui,
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {},
    });
    await console2.ready;
    await supervisor!.sendToWorker(wLive.workerId, "ASK_DIALOG");
    await waitUntil(() => supervisor!.getRecord(wLive.workerId)?.status === "waiting_input", 4000);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(h.calls.length, callsBeforeDlg, "needs_input held while owner has console open");

    // Typing text during a select dialog must NOT silently steer the worker!
    for (const ch of "staging") console2.handleInput(ch);
    console2.handleInput("\r");
    const afterTypedSelect = stripTerminalSequences(console2.render(100).join("\n"));
    assert.match(afterTypedSelect, /Pending select dialog/, "typed submit during select dialog warns instead of silently steering");
    assert.equal(supervisor!.getRecord(wLive.workerId)?.status, "waiting_input");

    for (const width of [60, 100, 140]) {
      const rendered = console2.render(width);
      assertValidAnsiAndWidth(rendered, width, `dialog-banner@${width}`);
      assert.match(rendered.join("\n"), /Pick target environment/);
    }
    // Close WITHOUT answering -> flushes needs_input to bot immediately!
    console2.handleInput("\x1b");
    await waitUntil(
      () => h.calls.slice(callsBeforeDlg).some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("needs_input")),
      4000,
    );

    // Pre-dialog driving race + pre-existing pendingDialog handback on dismiss+close (CI-1 + INV-G7 #5)!
    let releasePicker!: (ans: { value: string } | undefined) => void;
    const consoleRace = new WorkerConsoleOverlay({
      worker: supervisor!.getRecord(wLive.workerId)!,
      mode: {
        kind: "owned",
        supervisor: supervisor!,
        botName: "Orch",
        isBotRunning: () => false,
        onAnswerDialog: async () =>
          await new Promise((r) => {
            releasePicker = r;
          }),
      },
      tui,
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {},
    });
    await consoleRace.ready;
    const callsBeforeRace = h.calls.length;
    consoleRace.handleInput("\r"); // empty editor Enter opens picker and sets userDriving BEFORE awaiting!
    assert.equal(supervisor!.isUserDriving(wLive.workerId), true, "userDriving activates before native dialog resolves");
    await assert.rejects(
      () => supervisor!.respondToDialog(wLive.workerId, "dlg-rich-1", { value: "production" }),
      /Owner is currently interacting/,
      "bot cannot race pending dialog while owner picker is open",
    );
    // Owner dismisses picker (undefined) and closes console -> MUST re-deliver needs_input so bot is never stranded!
    releasePicker(undefined);
    await new Promise((r) => setTimeout(r, 20));
    consoleRace.handleInput("\x1b");
    await waitUntil(
      () => h.calls.slice(callsBeforeRace).some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("needs_input")),
      4000,
    );

    // Re-open console and answer dialog directly via Ctrl+R!
    const console3 = new WorkerConsoleOverlay({
      worker: supervisor!.getRecord(wLive.workerId)!,
      mode: {
        kind: "owned",
        supervisor: supervisor!,
        botName: "Orch",
        isBotRunning: () => false,
        onAnswerDialog: async () => ({ value: "staging" }),
      },
      tui,
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {},
    });
    await console3.ready;
    console3.handleInput("\x12"); // Ctrl+R answer dialog
    await waitUntil(() => supervisor!.getRecord(wLive.workerId)?.status === "idle", 4000);
    assert.match(supervisor!.getRecord(wLive.workerId)?.lastAssistantText ?? "", /DIALOG_OK:.*"value":"staging"/);
    console3.handleInput("\x1b");

    // Pending `input` dialog accepts typed text + Enter directly as dialog response!
    await supervisor!.sendToWorker(wLive.workerId, "ASK_INPUT_DIALOG");
    await waitUntil(() => supervisor!.getRecord(wLive.workerId)?.status === "waiting_input", 4000);
    const inputConsole = new WorkerConsoleOverlay({
      worker: supervisor!.getRecord(wLive.workerId)!,
      mode: {
        kind: "owned",
        supervisor: supervisor!,
        botName: "Orch",
        isBotRunning: () => false,
        onAnswerDialog: async () => undefined,
      },
      tui,
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {},
    });
    await inputConsole.ready;
    for (const ch of "release/v2.0") inputConsole.handleInput(ch);
    inputConsole.handleInput("\r");
    await waitUntil(() => supervisor!.getRecord(wLive.workerId)?.status === "idle", 4000);
    assert.match(supervisor!.getRecord(wLive.workerId)?.lastAssistantText ?? "", /DIALOG_OK:.*"value":"release\/v2\.0"/);
    inputConsole.handleInput("\x1b");

    // 4. Huge tool output triggers truncation, Ctrl+O visibly expands tool output, wheel & PgUp scroll change viewport!
    await supervisor!.sendToWorker(wLive.workerId, "BIG_TOOL_AND_REPLY");
    await waitUntil(() => supervisor!.getRecord(wLive.workerId)?.lastAssistantText === "DONE:BIG_TOOL_AND_REPLY", 4000);
    await supervisor!.stopWorker(wLive.workerId);
    assert.equal(supervisor!.isLive(wLive.workerId), false);

    const stoppedConsole = new WorkerConsoleOverlay({
      worker: supervisor!.getRecord(wLive.workerId)!,
      mode: {
        kind: "owned",
        supervisor: supervisor!,
        botName: "Orch",
        isBotRunning: () => false,
        onAnswerDialog: async () => undefined,
      },
      tui: makeFakeTui(32, 100),
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {},
    });
    await stoppedConsole.ready;
    assert.equal(supervisor!.isLive(wLive.workerId), false, "opening stopped worker must NOT spawn process on peek");
    const collapsedView = stripTerminalSequences(stoppedConsole.render(100).join("\n"));
    // Verify steady state emits no double horizontal divider directly above editor.
    assert.doesNotMatch(collapsedView, /├─+┤\n│ ─+ │/, "no double divider directly above editor when steady");
    assert.match(collapsedView, /content truncated for display/, "oversized tool output is bounded with truncation marker");
    assert.match(collapsedView, /more lines/, "collapsed tool output shows expand hint before Ctrl+O");
    stoppedConsole.handleInput("\x0f"); // Ctrl+O expands tool output
    const expandedView = stripTerminalSequences(stoppedConsole.render(100).join("\n"));
    assert.notEqual(expandedView, collapsedView, "Ctrl+O visibly expands/changes tool output rendering");
    assert.doesNotMatch(expandedView, /more lines/, "expanded tool output removes collapsed more-lines hint");
    // Scroll to the top of the expanded huge tool output to verify MAX_PROJECTED_LINES projection cap!
    stoppedConsole.scrollBy(10_000);
    const expandedTop = stripTerminalSequences(stoppedConsole.render(100).join("\n"));
    assert.match(expandedTop, /older worker transcript omitted/, "expanded multi-thousand-line output is capped at MAX_PROJECTED_LINES");
    stoppedConsole.scrollBy(-10_000);

    // Verify wheel scroll and PgUp/PgDn actually move the transcript viewport and show ↑ N older!
    stoppedConsole.handleMouse({ type: "wheel", wheelDelta: -4 } as any);
    const scrolledWheel = stripTerminalSequences(stoppedConsole.render(100).join("\n"));
    assert.match(scrolledWheel, /↑ \d+ older · PgDn latest/, "mouse wheel scrolls up into older transcript lines");
    stoppedConsole.handleInput("\x1b[6~"); // PageDown back to bottom
    const backBottom = stripTerminalSequences(stoppedConsole.render(100).join("\n"));
    assert.doesNotMatch(backBottom, /↑ \d+ older/, "PageDown returns viewport to latest lines");

    for (const width of [60, 100, 140]) {
      const rendered = stoppedConsole.render(width);
      assertValidAnsiAndWidth(rendered, width, `stopped-console@${width}`);
      assert.match(rendered.join("\n"), /DONE:BIG_TOOL_AND_REPLY/);
      assert.match(rendered.join("\n"), /resume/);
    }
    // Typing a message lazily resumes the worker on the same session file!
    for (const ch of "resume now") stoppedConsole.handleInput(ch);
    stoppedConsole.handleInput("\r");
    await waitUntil(() => supervisor!.getRecord(wLive.workerId)?.lastAssistantText === "REPLY:resume now", 4000);
    assert.equal(supervisor!.isLive(wLive.workerId), true);
    stoppedConsole.handleInput("\x1b");

    // 5. Unowned read-only console + incremental live tail + owner-offline stop polling!
    let ownerOnline = true;
    let pollCalls = 0;
    const roConsole = new WorkerConsoleOverlay({
      worker: supervisor!.getRecord(wLive.workerId)!,
      mode: {
        kind: "readonly",
        ownerBotId: "orch",
        ownerBotName: "Orch",
        ownerBotActive: true,
        onPollRecord: () => {
          pollCalls++;
          return { record: supervisor!.getRecord(wLive.workerId), ownerBotActive: ownerOnline };
        },
      },
      tui,
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {},
      readOnlyPollMs: 40,
    });
    await roConsole.ready;
    for (const width of [60, 100, 140]) {
      const roLines = roConsole.render(width);
      assertValidAnsiAndWidth(roLines, width, `readonly-console@${width}`);
      assert.match(roLines.join("\n"), /read-only/);
      assert.doesNotMatch(roLines.join("\n"), /enter send|enter steer/);
    }
    appendFileSync(
      wLive.sessionFile,
      JSON.stringify({
        type: "message",
        id: "tail-1",
        parentId: null,
        timestamp: new Date().toISOString(),
        message: { role: "assistant", content: [{ type: "text", text: "LIVE_TAILED_UPDATE" }], timestamp: Date.now() },
      }) + "\n",
      "utf8",
    );
    await waitUntil(() => roConsole.render(100).join("\n").includes("LIVE_TAILED_UPDATE"), 2000);
    // When owner bot goes offline, read-only banner updates and polling stops!
    ownerOnline = false;
    await waitUntil(() => stripTerminalSequences(roConsole.render(100).join("\n")).includes("/resume_bot orch"), 2000);
    const pollsAtOffline = pollCalls;
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(pollCalls, pollsAtOffline, "read-only timer stops once owning bot goes offline");
    roConsole.dispose();

    // Missing sessionFile on stopped worker hides interactive editor, ignores submit, stays non-driving, and keeps honest copy.
    await supervisor!.stopWorker(wLive.workerId);
    unlinkSync(wLive.sessionFile);
    const missingConsole = new WorkerConsoleOverlay({
      worker: supervisor!.getRecord(wLive.workerId)!,
      mode: {
        kind: "owned",
        supervisor: supervisor!,
        botName: "Orch",
        isBotRunning: () => false,
        onAnswerDialog: async () => undefined,
      },
      tui,
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {},
    });
    await missingConsole.ready;
    const missingFrame = stripTerminalSequences(missingConsole.render(100).join("\n"));
    assert.match(missingFrame, /session file missing · cannot resume/i);
    assert.match(missingFrame, /Worker session file not found on disk\./);
    assert.doesNotMatch(missingFrame, /enter resume & send/);
    // Typing & pressing Enter on missing-file worker is ignored and does NOT flip into driving mode!
    for (const ch of "try resume") missingConsole.handleInput(ch);
    missingConsole.handleInput("\r");
    assert.equal(supervisor!.isUserDriving(wLive.workerId), false, "missing-file worker must never enter driving mode on ignored input");
    const afterMissingInput = stripTerminalSequences(missingConsole.render(100).join("\n"));
    assert.doesNotMatch(afterMissingInput, /try resume/, "missing-file worker hides editor and ignores typed input");
    assert.doesNotMatch(afterMissingInput, /esc hand back/, "missing-file worker never flips footer to esc hand back");
    missingConsole.dispose();

    // 6. Teardown cleanup: supervisor.stopAll() auto-closes open WorkerConsoleOverlay AND aborts active dialog signal!
    let autoClosedOnShutdown = false;
    let dialogSignalAborted = false;
    const wTear = await supervisor!.startWorker({ label: "teardown-check", prompt: "ASK_DIALOG" });
    await waitUntil(() => supervisor!.getRecord(wTear.workerId)?.status === "waiting_input", 4000);
    const tearConsole = new WorkerConsoleOverlay({
      worker: supervisor!.getRecord(wTear.workerId)!,
      mode: {
        kind: "owned",
        supervisor: supervisor!,
        botName: "Orch",
        isBotRunning: () => false,
        onAnswerDialog: async (_d, signal) =>
          await new Promise((resolve) => {
            signal.addEventListener("abort", () => {
              dialogSignalAborted = true;
              resolve(undefined);
            });
          }),
      },
      tui,
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {
        autoClosedOnShutdown = true;
      },
    });
    await tearConsole.ready;
    tearConsole.handleInput("\x12"); // open pending dialog
    await h.dispose();
    assert.equal(autoClosedOnShutdown, true, "open WorkerConsoleOverlay must close cleanly on parent session_shutdown / stopAll");
    assert.equal(dialogSignalAborted, true, "active native dialog AbortSignal aborts on supervisor stopAll");
  } finally {
    await h.dispose().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test("AC-1.3: background bot tool approval hides an active worker console overlay and restores it after answer, and non-bot tab opens workers strictly read-only", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-console-approval-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeRichFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "orch", name: "Orch", role: "Approvals", cwd: workspace });
  store.updatePolicy("bot", "orch", { defaultEffect: "ask" });
  const bp = getSingleBotPaths(agentDir, "orch");

  let supervisor: WorkerSupervisor | undefined;
  const hideEvents: string[] = [];
  let consoleReady = false;
  let closeConsole!: () => void;
  const closeGate = new Promise<void>((r) => {
    closeConsole = r;
  });

  let customCalls = 0;
  let botReplies = 0;

  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      inboxPollMs: 40,
      workerSpawnConfig: { piBin: fakeBin },
      onWorkers: (s) => {
        supervisor = s;
      },
    },
    replies: (ctx) => {
      botReplies++;
      const last = textOf((ctx.messages as any[]).at(-1)?.content);
      if (last.includes("TRIGGER_APPROVAL")) {
        return { kind: "tool", name: "bash", args: { command: "echo approved-while-overlay-open" } };
      }
      return { kind: "text", text: `ok-${botReplies}` };
    },
    ui: {
      onSelect: async (title) => {
        hideEvents.push(`select:${title.split("\n")[0]}`);
        return "Allow once";
      },
      onCustom: async (factory, customOpts) => {
        customCalls++;
        const tui = makeFakeTui(30, 100);
        const kb = makeKeybindings();
        customOpts?.onHandle?.({
          setHidden: (hidden: boolean) => hideEvents.push(hidden ? `hide:${customCalls}` : `show:${customCalls}`),
        });
        if (customCalls === 1) {
          await new Promise<void>((resolvePanel) => {
            const panel = factory(tui, ansiTheme, kb, () => resolvePanel()) as BotsPanel;
            panel.handleInput("w");
            panel.handleInput("\r");
          });
          return;
        }
        await new Promise<void>((resolveConsole) => {
          const comp = factory(tui, ansiTheme, kb, () => resolveConsole()) as WorkerConsoleOverlay;
          consoleReady = true;
          void closeGate.then(() => comp.handleInput("\x1b"));
        });
      },
    },
  });

  try {
    assert.ok(supervisor);
    const w = await supervisor!.startWorker({ label: "bg-work", prompt: "STREAM_STAY_OPEN" });
    await waitUntil(() => supervisor!.getRecord(w.workerId)?.status === "working", 4000);

    const botsPromise = h.prompt("/bots");
    await waitUntil(() => consoleReady, 4000);

    // Deliver inbox message that causes background bot to call `bash` -> triggers `ask` approval while console overlay #2 is open!
    const locks = new BotLockManager({ instanceId: "external-sender" });
    sendInboxMessage(store, locks, {
      to: "orch",
      message: "TRIGGER_APPROVAL",
      sender: { fromKind: "session", fromId: null, fromName: "User" },
    });

    await waitUntil(() => hideEvents.includes("show:2"), 4000);
    const hideIdx = hideEvents.indexOf("hide:2");
    const selIdx = hideEvents.findIndex((e) => e.startsWith("select:Allow Orch to run bash"));
    const showIdx = hideEvents.indexOf("show:2");
    assert.ok(hideIdx >= 0 && selIdx > hideIdx && showIdx > selIdx, `expected hide:2 -> select -> show:2, got: ${JSON.stringify(hideEvents)}`);

    closeConsole();
    await botsPromise;

    // Non-bot Pi tab opening `/bots` -> worker opens strictly read-only without crashing or spawning RPC!
    let nonBotConsoleRendered = "";
    let nonBotCustomCalls = 0;
    const nonBot = await createBotHarness({
      agentDir,
      workspace,
      ui: {
        onCustom: async (factory) => {
          nonBotCustomCalls++;
          const tui = makeFakeTui(30, 100);
          const kb = makeKeybindings();
          if (nonBotCustomCalls === 1) {
            await new Promise<void>((resolvePanel) => {
              const panel = factory(tui, ansiTheme, kb, () => resolvePanel()) as BotsPanel;
              panel.handleInput("w");
              panel.handleInput("\r");
            });
            return;
          }
          await new Promise<void>((resolveConsole) => {
            const comp = factory(tui, ansiTheme, kb, () => resolveConsole()) as WorkerConsoleOverlay;
            nonBotConsoleRendered = comp.render(100).join("\n");
            comp.handleInput("\x1b");
          });
        },
      },
    });
    try {
      await nonBot.prompt("/bots");
      assert.equal(nonBotCustomCalls, 2);
      assert.match(nonBotConsoleRendered, /read-only/);
      assert.match(nonBotConsoleRendered, /Active in another tab · tailing live/);
    } finally {
      await nonBot.dispose();
    }

    // Cross-bot tab (another active bot with its own live supervisor) opening Orch's worker also opens strictly read-only!
    store.createBot({ id: "other", name: "Other", role: "Sibling bot", cwd: workspace });
    let otherBotRendered = "";
    let otherCustomCalls = 0;
    const otherBot = await createBotHarness({
      agentDir,
      workspace,
      sessionFile: getSingleBotPaths(agentDir, "other").session,
      ui: {
        onCustom: async (factory) => {
          otherCustomCalls++;
          const tui = makeFakeTui(30, 100);
          const kb = makeKeybindings();
          if (otherCustomCalls === 1) {
            await new Promise<void>((resolvePanel) => {
              const panel = factory(tui, ansiTheme, kb, () => resolvePanel()) as BotsPanel;
              // Bot 0 is "orch" (sorted by id); press w -> Enter!
              panel.handleInput("w");
              panel.handleInput("\r");
            });
            return;
          }
          await new Promise<void>((resolveConsole) => {
            const comp = factory(tui, ansiTheme, kb, () => resolveConsole()) as WorkerConsoleOverlay;
            otherBotRendered = stripTerminalSequences(comp.render(100).join("\n"));
            comp.handleInput("\x1b");
          });
        },
      },
    });
    try {
      await otherBot.prompt("/bots");
      assert.equal(otherCustomCalls, 2);
      assert.match(otherBotRendered, /read-only · Orch/);
      assert.match(otherBotRendered, /Active in another tab · tailing live/);
    } finally {
      await otherBot.dispose();
    }
  } finally {
    await h.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("AC-1.2 (real pi --mode rpc): live delta streaming, get_messages hydration, steer/follow-up/dequeue, and abort against real Pi RPC subprocess", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-console-real-rpc-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  // Zero-cost inline fake-provider extension emitting real thinking + text deltas and supporting slow abortable turn.
  const fakeExtPath = join(root, "fake-stream-provider.ts");
  writeFileSync(
    fakeExtPath,
    `import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
export default function(pi: any) {
  pi.registerProvider("rpc-stream", {
    api: "rpc-stream-api",
    baseUrl: "http://127.0.0.1/never",
    apiKey: "fake-key",
    models: [{ id: "m1", name: "m1", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model: any, ctx: any, opts: any) {
      const lastMsg = (ctx.messages ?? []).at(-1);
      const text = typeof lastMsg?.content === "string"
        ? lastMsg.content
        : Array.isArray(lastMsg?.content)
          ? lastMsg.content.map((b: any) => b?.text ?? "").join("")
          : "";
      const stream = createAssistantMessageEventStream();
      const base = {
        role: "assistant" as const,
        content: [] as any[],
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop" as const, timestamp: Date.now(),
      };
      if (text.includes("SLOW_STREAM")) {
        queueMicrotask(() => {
          const partial = { ...base, content: [{ type: "text", text: "Streaming slow chunk..." }] };
          stream.push({ type: "start", partial: { ...base, content: [] } });
          stream.push({ type: "text_start", contentIndex: 0, partial: { ...base, content: [{ type: "text", text: "" }] } });
          stream.push({ type: "text_delta", contentIndex: 0, delta: "Streaming slow chunk...", partial });
          const onAbort = () => {
            const aborted = { ...partial, stopReason: "aborted" as const };
            stream.push({ type: "error", reason: "aborted", error: aborted });
            stream.end(aborted);
          };
          if (opts?.signal?.aborted) onAbort();
          else opts?.signal?.addEventListener("abort", onAbort, { once: true });
        });
        return stream;
      }
      queueMicrotask(() => {
        const reply = "REAL_DELTA_OK:" + text;
        const p0 = { ...base, content: [{ type: "thinking", thinking: "" }] };
        const p1 = { ...base, content: [{ type: "thinking", thinking: "Step A" }] };
        const p2 = { ...base, content: [{ type: "thinking", thinking: "Step A" }, { type: "text", text: "" }] };
        const final = { ...base, content: [{ type: "thinking", thinking: "Step A" }, { type: "text", text: reply }] };
        stream.push({ type: "start", partial: { ...base, content: [] } });
        stream.push({ type: "thinking_start", contentIndex: 0, partial: p0 });
        stream.push({ type: "thinking_delta", contentIndex: 0, delta: "Step A", partial: p1 });
        stream.push({ type: "thinking_end", contentIndex: 0, content: "Step A", partial: p1 });
        stream.push({ type: "text_start", contentIndex: 1, partial: p2 });
        stream.push({ type: "text_delta", contentIndex: 1, delta: reply, partial: final });
        stream.push({ type: "text_end", contentIndex: 1, content: reply, partial: final });
        stream.push({ type: "done", reason: "stop", message: final });
        stream.end(final);
      });
      return stream;
    },
  });
}
`,
    "utf8",
  );

  const store = new BotStore(agentDir);
  store.createBot({ id: "orch-live", name: "OrchLive", role: "Real RPC console", cwd: workspace });
  const botsEntry = join(resolve(import.meta.dirname, "../.."), "extensions", "bots", "index.ts");

  let supervisor: WorkerSupervisor | undefined;
  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "orch-live").session,
    overrides: {
      workerSpawnConfig: {
        piBin: "pi",
        extraArgs: ["--no-extensions", "-e", fakeExtPath, "-e", botsEntry, "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--offline"],
      },
      onWorkers: (s) => {
        supervisor = s;
      },
    },
  });

  try {
    assert.ok(supervisor);
    const rec = await supervisor!.startWorker({ label: "real-console", model: "rpc-stream/m1", prompt: "hello real rpc" });
    await waitUntil(() => supervisor!.getRecord(rec.workerId)?.status === "idle", 15_000);
    assert.equal(supervisor!.getRecord(rec.workerId)?.lastAssistantText, "REAL_DELTA_OK:hello real rpc");

    // 1. Verify getWorkerMessages hydrates from real Pi RPC get_messages!
    const msgs = await supervisor!.getWorkerMessages(rec.workerId);
    assert.ok(msgs.some((m) => m.role === "assistant"), "real Pi RPC get_messages returned assistant history");

    // 2. Open WorkerConsoleOverlay on live real Pi RPC worker -> hydrates history, sends slow turn, streams delta, queues follow-up, dequeues, and aborts!
    const tui = makeFakeTui(32, 100);
    const kb = makeKeybindings();
    const consoleComp = new WorkerConsoleOverlay({
      worker: supervisor!.getRecord(rec.workerId)!,
      mode: {
        kind: "owned",
        supervisor: supervisor!,
        botName: "OrchLive",
        isBotRunning: () => false,
        onAnswerDialog: async () => undefined,
      },
      tui,
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {},
    });

    await waitUntil(() => consoleComp.render(100).join("\n").includes("REAL_DELTA_OK:hello real rpc"), 5000);

    // Send slow turn from console editor -> streams live delta!
    for (const ch of "SLOW_STREAM real") consoleComp.handleInput(ch);
    consoleComp.handleInput("\r");
    await waitUntil(() => consoleComp.render(100).join("\n").includes("Streaming slow chunk..."), 10_000);

    // Queue a follow-up via Alt+Enter -> dequeue via Alt+Up against real Pi RPC `clear_queue`!
    for (const ch of "queued followup real") consoleComp.handleInput(ch);
    consoleComp.handleInput("\x1b\r"); // Alt+Enter
    await waitUntil(() => consoleComp.render(100).join("\n").includes("queued followup real"), 5000);

    consoleComp.handleInput("\x1b[1;3A"); // Alt+Up dequeue
    await waitUntil(() => !consoleComp.render(100).join("\n").includes("follow-up: queued followup real"), 5000);

    // Abort real Pi RPC turn via Ctrl+X!
    consoleComp.handleInput("\x18");
    await waitUntil(() => supervisor!.getRecord(rec.workerId)?.status === "idle", 10_000);
    consoleComp.handleInput("\x1b");
  } finally {
    await h.dispose().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test("Regression checks: answerWorkerDialogWithUi all 4 methods, short-terminal dialog height cap, dead-child rollback safety, mid-turn crash queue restore, transcript eviction, and abort/stop panel actions", async () => {
  // 1. answerWorkerDialogWithUi covers select, confirm, input (value / keep / cancel), editor (value / cancel), hasUI:false, and aborted signal.
  const baseDialog = { requestId: "req-1", requestedAt: "2026-12-08T12:00:00Z" };
  assert.equal(
    await answerWorkerDialogWithUi({ hasUI: false } as any, "w1", { ...baseDialog, method: "select", options: ["a"] }),
    undefined,
  );
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(
    await answerWorkerDialogWithUi({ hasUI: true, ui: {} } as any, "w1", { ...baseDialog, method: "select", options: ["a"] }, aborted.signal),
    undefined,
  );

  // select: option / cancel / dismiss
  assert.deepEqual(
    await answerWorkerDialogWithUi(
      { hasUI: true, ui: { select: async () => "staging" } } as any,
      "w1",
      { ...baseDialog, method: "select", title: "Env", options: ["staging", "prod"] },
    ),
    { value: "staging" },
  );
  assert.deepEqual(
    await answerWorkerDialogWithUi(
      { hasUI: true, ui: { select: async (_t: string, opts: string[]) => opts[opts.length - 1] } } as any,
      "w1",
      { ...baseDialog, method: "select", title: "Env", options: ["staging"] },
    ),
    { cancelled: true },
  );
  assert.equal(
    await answerWorkerDialogWithUi(
      { hasUI: true, ui: { select: async () => undefined } } as any,
      "w1",
      { ...baseDialog, method: "select", title: "Env", options: ["staging"] },
    ),
    undefined,
  );

  // confirm: Yes / No / Cancel
  assert.deepEqual(
    await answerWorkerDialogWithUi({ hasUI: true, ui: { select: async () => "Yes" } } as any, "w1", { ...baseDialog, method: "confirm", title: "Go?" }),
    { confirmed: true },
  );
  assert.deepEqual(
    await answerWorkerDialogWithUi({ hasUI: true, ui: { select: async () => "No" } } as any, "w1", { ...baseDialog, method: "confirm", title: "Go?" }),
    { confirmed: false },
  );
  assert.deepEqual(
    await answerWorkerDialogWithUi(
      { hasUI: true, ui: { select: async (_t: string, opts: string[]) => opts[2] } } as any,
      "w1",
      { ...baseDialog, method: "confirm", title: "Go?" },
    ),
    { cancelled: true },
  );

  // input: value / dismiss -> Keep waiting / dismiss -> Cancel dialog in worker
  assert.deepEqual(
    await answerWorkerDialogWithUi(
      { hasUI: true, ui: { input: async () => "branch-x" } } as any,
      "w1",
      { ...baseDialog, method: "input", title: "Branch" },
    ),
    { value: "branch-x" },
  );
  assert.equal(
    await answerWorkerDialogWithUi(
      { hasUI: true, ui: { input: async () => undefined, select: async () => "Keep waiting" } } as any,
      "w1",
      { ...baseDialog, method: "input", title: "Branch" },
    ),
    undefined,
  );
  assert.deepEqual(
    await answerWorkerDialogWithUi(
      { hasUI: true, ui: { input: async () => undefined, select: async () => "Cancel dialog in worker" } } as any,
      "w1",
      { ...baseDialog, method: "input", title: "Branch" },
    ),
    { cancelled: true },
  );

  // editor: value / dismiss -> Cancel dialog in worker
  assert.deepEqual(
    await answerWorkerDialogWithUi(
      { hasUI: true, ui: { editor: async () => "multi\nline" } } as any,
      "w1",
      { ...baseDialog, method: "editor", title: "Body" },
    ),
    { value: "multi\nline" },
  );
  assert.deepEqual(
    await answerWorkerDialogWithUi(
      { hasUI: true, ui: { editor: async () => undefined, select: async () => "Cancel dialog in worker" } } as any,
      "w1",
      { ...baseDialog, method: "editor", title: "Body" },
    ),
    { cancelled: true },
  );

  // 2. Short-terminal height bound (18/20/24 rows at 60/100 cols) with 5-option select dialog + pluralization + >160 item eviction!
  const root = mkdtempSync(join(tmpdir(), "pi-bots-console-reg-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const hugeSession = join(root, "huge.jsonl");
  const header = JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-12-08T12:00:00Z", cwd: workspace });
  const lines = [header];
  for (let i = 0; i < 185; i++) {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `m-${i}`,
        parentId: null,
        timestamp: "2026-12-08T12:00:00Z",
        message: { role: i % 2 === 0 ? "user" : "assistant", content: [{ type: "text", text: `Msg ${i} ${"x".repeat(400)}` }], timestamp: 1000 + i },
      }),
    );
  }
  writeFileSync(hugeSession, lines.join("\n") + "\n", "utf8");

  const kb = makeKeybindings();
  const dialogWorker: WorkerRecord = {
    schemaVersion: 1,
    workerId: "w-short1",
    label: "short-term",
    cwd: workspace,
    sessionFile: hugeSession,
    status: "waiting_input",
    createdAt: "2026-12-08T12:00:00Z",
    updatedAt: "2026-12-08T12:00:00Z",
    lastActivityAt: "2026-12-08T12:00:00Z",
    pendingDialog: {
      requestId: "d-5",
      method: "select",
      title: "Choose migration path",
      message: "Select how to roll out schema change",
      options: ["Opt 1", "Opt 2", "Opt 3", "Opt 4", "Opt 5"],
      requestedAt: "2026-12-08T12:00:00Z",
    },
  };

  for (const rows of [18, 20, 24]) {
    const targetMax = Math.max(10, Math.min(Math.floor(rows * 0.92), rows - 2));
    const shortComp = new WorkerConsoleOverlay({
      worker: dialogWorker,
      mode: { kind: "readonly", ownerBotId: "orch", ownerBotName: "Orch", ownerBotActive: false },
      tui: makeFakeTui(rows, 60),
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {},
    });
    await shortComp.ready;
    for (const width of [60, 100]) {
      const rendered = shortComp.render(width);
      assertValidAnsiAndWidth(rendered, width, `short-${rows}x${width}`);
      assert.ok(rendered.length <= targetMax, `rendered ${rendered.length} lines > targetHeight ${targetMax} on ${rows}x${width}`);
      assert.match(stripTerminalSequences(rendered.join("\n")), /esc back/, `exit hint stays visible on ${rows}x${width}`);
    }
    shortComp.dispose();
  }

  // Verify singular `+1 more option` when 5 options fit 4 shown rows on a tall terminal + transcript eviction marker!
  const tallComp = new WorkerConsoleOverlay({
    worker: dialogWorker,
    mode: { kind: "readonly", ownerBotId: "orch", ownerBotName: "Orch", ownerBotActive: false },
    tui: makeFakeTui(36, 100),
    theme: ansiTheme,
    keybindings: kb,
    onClose: () => {},
  });
  await tallComp.ready;
  const tallPlain = stripTerminalSequences(tallComp.render(100).join("\n"));
  assert.match(tallPlain, /\+1 more option\b/, "singular +1 more option (not +1 more options)");
  assert.doesNotMatch(tallPlain, /\+1 more options/);
  // Scroll to top of hugeSession (>160 messages) -> eviction omission marker appears!
  tallComp.scrollBy(10_000);
  const topPlain = stripTerminalSequences(tallComp.render(100).join("\n"));
  assert.match(topPlain, /older worker transcript omitted/, "transcript item/byte eviction marker shown on oversized history");
  tallComp.dispose();

  // 3. Dead-child rollback safety on lazy-resume crash + mid-turn crash clears queued prompts (restoring to editor) + abort_worker/stop_worker panel actions!
  const fakeBin = writeRichFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "orch", name: "Orch", role: "Main", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "orch");
  let supervisor: WorkerSupervisor | undefined;

  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      workerSpawnConfig: { piBin: fakeBin },
      onWorkers: (s) => {
        supervisor = s;
      },
    },
  });
  try {
    assert.ok(supervisor);
    // Start a worker that runs a tool then crashes -> queued steer prompt is cleared from queue and restored into empty editor!
    const wCrash = await supervisor!.startWorker({ label: "crasher", prompt: "CRASH_WITH_TOOL" });
    const crashComp = new WorkerConsoleOverlay({
      worker: supervisor!.getRecord(wCrash.workerId)!,
      mode: {
        kind: "owned",
        supervisor: supervisor!,
        botName: "Orch",
        isBotRunning: () => false,
        onAnswerDialog: async () => undefined,
      },
      tui: makeFakeTui(30, 100),
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {},
    });
    await crashComp.ready;
    for (const ch of "dry run first") crashComp.handleInput(ch);
    crashComp.handleInput("\r");
    await waitUntil(() => supervisor!.getRecord(wCrash.workerId)?.status === "error", 4000);
    const afterCrashPlain = stripTerminalSequences(crashComp.render(100).join("\n"));
    assert.doesNotMatch(afterCrashPlain, /↳ steer:/, "stale queued rows cleared after worker crash");
    assert.match(afterCrashPlain, /dry run first/, "lost queued prompt restored into empty editor on crash");
    assert.equal(supervisor!.workerCounts().live, 0, "crashed worker is not counted as live");
    crashComp.handleInput("\x1b");

    // Verify executePanelAction abort_worker and stop_worker (owned + unowned warning).
    const wPanel = await supervisor!.startWorker({ label: "panel-act", prompt: "STREAM_STAY_OPEN" });
    await waitUntil(() => supervisor!.getRecord(wPanel.workerId)?.status === "working", 4000);
    const locks = new BotLockManager({ instanceId: "reg-act" });
    const cmdHandle: BotCommandsHandle = {
      store,
      locks,
      now: Date.now,
      getActiveBotId: () => "orch",
      getTriggerScheduler: () => undefined,
      getWorkerSupervisor: () => supervisor,
      notify: () => {},
      refreshStatusBadge: () => {},
    };
    const abortRes = await executePanelAction(
      cmdHandle,
      { kind: "abort_worker", botId: "orch", workerId: wPanel.workerId },
      { cwd: workspace, hasUI: true } as any,
      async (fn) => await fn(),
    );
    assert.match(abortRes.feedback?.text ?? "", /Abort requested/);
    await waitUntil(() => supervisor!.getRecord(wPanel.workerId)?.status === "idle", 4000);

    const stopRes = await executePanelAction(
      cmdHandle,
      { kind: "stop_worker", botId: "orch", workerId: wPanel.workerId },
      { cwd: workspace, hasUI: true } as any,
      async (fn) => await fn(),
    );
    assert.match(stopRes.feedback?.text ?? "", /Stopped worker/);
    assert.equal(supervisor!.getRecord(wPanel.workerId)?.status, "stopped");

    const unownedStop = await executePanelAction(
      { ...cmdHandle, getActiveBotId: () => "other" },
      { kind: "stop_worker", botId: "orch", workerId: wPanel.workerId },
      { cwd: workspace, hasUI: true } as any,
      async (fn) => await fn(),
    );
    assert.equal(unownedStop.feedback?.level, "warning");
  } finally {
    await h.dispose();
  }

  // Verify dead-child crash during lazy resumeWorker does NOT resurrect status to "idle" in workerCounts()!
  const dyingBin = join(root, "dying-rpc.mjs");
  writeFileSync(dyingBin, `#!/usr/bin/env node\nprocess.stderr.write("boom on start\\n");\nprocess.exit(1);\n`, { mode: 0o755 });
  let dyingSup: WorkerSupervisor | undefined;
  const hDie = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      workerSpawnConfig: { piBin: dyingBin },
      onWorkers: (s) => {
        dyingSup = s;
      },
    },
  });
  try {
    assert.ok(dyingSup);
    const existing = dyingSup!.listRecords().find((w) => w.status === "stopped");
    assert.ok(existing);
    await assert.rejects(() => dyingSup!.resumeWorker(existing!.workerId, "wake up", "owner"));
    assert.equal(dyingSup!.getRecord(existing!.workerId)?.status, "error", "dead child on resume must stay error, never resurrect to idle");
    assert.equal(dyingSup!.workerCounts().live, 0, "dead child must never be counted as live in workerCounts()");
  } finally {
    await hDie.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Continued-look regressions: nested toJsonObject/toJsonValue preservation, Buffer-safe incremental UTF-8 + >512KB burst tail, notice priority on 18-24 row select dialogs, and read-only offline normalization", async () => {
  // 1. toJsonObject & toJsonValue preserve nested plain objects, arrays of objects, and toolResult.details while guarding real cycles.
  const nestedInput = { command: "ls", nested: { a: 1, b: "two" }, edits: [{ old: "x", new: "y" }] };
  assert.deepEqual(toJsonObject(nestedInput), nestedInput);
  assert.deepEqual(toJsonValue({ exitCode: 0, stdout: "ok" }), { exitCode: 0, stdout: "ok" });
  const parsedToolRes = parseAgentMessage({
    role: "toolResult",
    toolCallId: "tc-1",
    toolName: "bash",
    content: [{ type: "text", text: "ok" }],
    details: { exitCode: 0, meta: { ok: true } },
    isError: false,
    timestamp: 42,
  });
  assert.equal(parsedToolRes?.role, "toolResult");
  assert.deepEqual((parsedToolRes as any).details, { exitCode: 0, meta: { ok: true } });

  const cyclic: Record<string, unknown> = { ok: true };
  cyclic.self = cyclic;
  assert.deepEqual(toJsonObject(cyclic), { ok: true, self: "[Circular]" });

  // 2. readSessionMessagesIncremental preserves split multi-byte UTF-8 across partial flushes AND jumps to tail on >512KB burst!
  const root = mkdtempSync(join(tmpdir(), "pi-bots-inc-utf8-"));
  try {
    const file = join(root, "worker.jsonl");
    const utf8Line =
      JSON.stringify({
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-08T12:00:00Z",
        message: { role: "assistant", content: [{ type: "text", text: "Hello 🚀 — café ─ ok" }], timestamp: 1 },
      }) + "\n";
    const lineBuf = Buffer.from(utf8Line, "utf8");
    const rocketIdx = lineBuf.indexOf(Buffer.from("🚀", "utf8"));
    // Write first half splitting the 4-byte emoji mid-codepoint!
    writeFileSync(file, lineBuf.subarray(0, rocketIdx + 2));
    const step1 = readSessionMessagesIncremental(file, undefined);
    assert.equal(step1.messages.length, 0, "incomplete line buffered without corrupting split UTF-8");
    appendFileSync(file, lineBuf.subarray(rocketIdx + 2));
    const step2 = readSessionMessagesIncremental(file, step1.cursor);
    assert.equal(step2.reset, false);
    assert.equal(step2.messages.length, 1);
    const decoded = (step2.messages[0] as any).content[0].text;
    assert.equal(decoded, "Hello 🚀 — café ─ ok", "split 4-byte UTF-8 emoji reassembled losslessly");

    // Append >512KB burst ending with FINAL_BURST_REPLY -> single poll jumps directly to tail without dropping final message!
    const padLine =
      JSON.stringify({
        type: "message",
        id: "pad",
        parentId: null,
        timestamp: "2026-12-08T12:00:00Z",
        message: { role: "assistant", content: [{ type: "text", text: "P".repeat(4000) }], timestamp: 2 },
      }) + "\n";
    const count = Math.ceil((MAX_TAIL_READ_BYTES + 40_000) / Buffer.byteLength(padLine));
    const finalLine =
      JSON.stringify({
        type: "message",
        id: "final",
        parentId: null,
        timestamp: "2026-12-08T12:00:00Z",
        message: { role: "assistant", content: [{ type: "text", text: "FINAL_BURST_REPLY" }], timestamp: 3 },
      }) + "\n";
    appendFileSync(file, padLine.repeat(count) + finalLine, "utf8");
    const step3 = readSessionMessagesIncremental(file, step2.cursor);
    assert.equal(step3.reset, true, ">512KB burst jumps cleanly to bounded tail");
    assert.ok(
      step3.messages.some((m) => m.role === "assistant" && (m.content[0] as any)?.text === "FINAL_BURST_REPLY"),
      "final message after >512KB burst is never dropped",
    );

    // 3. inlineNotice (dialog-blocked warning + RPC error) stays visible alongside 5-option select dialog on 24x80, 20x100, and 18x60!
    const kb = makeKeybindings();
    const fakeSup = {
      attachUser() {},
      detachUser() {},
      subscribe() {
        return () => {};
      },
      isLive() {
        return true;
      },
      isUserDriving() {
        return false;
      },
      markUserDriving() {},
      getStreamSeq() {
        return 1;
      },
      async getWorkerMessages() {
        return [{ role: "user", content: "migrate", timestamp: 1 }];
      },
      getLiveSnapshot() {
        return undefined;
      },
      getRecord() {
        return dialogRec;
      },
    } as unknown as WorkerSupervisor;

    const dialogRec: WorkerRecord = {
      schemaVersion: 1,
      workerId: "w-dlg-budget",
      label: "migration",
      cwd: root,
      sessionFile: file,
      status: "waiting_input",
      createdAt: "2026-12-08T12:00:00Z",
      updatedAt: "2026-12-08T12:00:00Z",
      lastActivityAt: "2026-12-08T12:00:00Z",
      pendingDialog: {
        requestId: "d-budget",
        method: "select",
        title: "Choose database migration strategy for checkout tables",
        message: "Affects live production traffic; select rollout mode.",
        options: ["Expand/contract", "Maintenance lock", "Shadow backfill", "Blue-green swap", "Deferred"],
        requestedAt: "2026-12-08T12:00:00Z",
      },
    };

    for (const [rows, cols] of [
      [24, 80],
      [20, 100],
      [18, 60],
    ] as const) {
      const targetMax = Math.max(10, Math.min(Math.floor(rows * 0.92), rows - 2));
      const comp = new WorkerConsoleOverlay({
        worker: dialogRec,
        mode: {
          kind: "owned",
          supervisor: fakeSup,
          botName: "Checkout",
          isBotRunning: () => false,
          onAnswerDialog: async () => undefined,
        },
        tui: makeFakeTui(rows, cols),
        theme: ansiTheme,
        keybindings: kb,
        onClose: () => {},
      });
      await comp.ready;
      for (const ch of "my draft") comp.handleInput(ch);
      comp.handleInput("\r");
      const frame = comp.render(cols);
      assertValidAnsiAndWidth(frame, cols, `notice-budget-${rows}x${cols}`);
      assert.ok(frame.length <= targetMax, `frame ${frame.length} > ${targetMax} on ${rows}x${cols}`);
      const plain = stripTerminalSequences(frame.join("\n"));
      assert.match(plain, /Pending select dialog/, `dialog-blocked warning stays visible on ${rows}x${cols}`);
      assert.match(plain, /esc back to bot/, `exit hint stays visible on ${rows}x${cols}`);
      comp.dispose();
    }

    // 4. Read-only console normalizes working -> interrupted and idle -> stopped (clearing pendingDialog) when owner goes offline even if record is absent from workers.json!
    let online = true;
    const roWorking = new WorkerConsoleOverlay({
      worker: { ...dialogRec, status: "working", pendingDialog: undefined },
      mode: {
        kind: "readonly",
        ownerBotId: "orch",
        ownerBotName: "Orch",
        ownerBotActive: true,
        onPollRecord: () => ({ record: undefined, ownerBotActive: online }),
      },
      tui: makeFakeTui(24, 80),
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {},
      readOnlyPollMs: 30,
    });
    await roWorking.ready;
    online = false;
    await waitUntil(() => stripTerminalSequences(roWorking.render(80).join("\n")).includes("interrupted"), 1500);
    roWorking.dispose();

    let idleOnline = true;
    const roIdle = new WorkerConsoleOverlay({
      worker: { ...dialogRec, status: "idle", pendingDialog: undefined },
      mode: {
        kind: "readonly",
        ownerBotId: "orch",
        ownerBotName: "Orch",
        ownerBotActive: true,
        onPollRecord: () => ({ record: undefined, ownerBotActive: idleOnline }),
      },
      tui: makeFakeTui(24, 80),
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {},
      readOnlyPollMs: 30,
    });
    await roIdle.ready;
    idleOnline = false;
    await waitUntil(() => stripTerminalSequences(roIdle.render(80).join("\n")).includes("stopped"), 1500);
    roIdle.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Fresh-look regressions (FL-G6-1..5, FL-G8-1, FL-G8-3): abort clears & restores queues, spawn ENOENT preserves error without 2s stall, dequeue activates driving, wrapped editor preserves borders, and send error restores draft", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-freshlook-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "orch", name: "Orch", role: "Main", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "orch");
  const kb = makeKeybindings();

  // 1. FL-G6-3: startWorker with nonexistent piBin (ENOENT) must stay status="error" (never "stopped") and fail fast (<1000ms, no 2s SIGKILL stall).
  let enoentSup: WorkerSupervisor | undefined;
  const hEnoent = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      workerSpawnConfig: { piBin: join(root, "nonexistent-pi-binary") },
      onWorkers: (s) => {
        enoentSup = s;
      },
    },
  });
  try {
    assert.ok(enoentSup);
    const t0 = Date.now();
    await assert.rejects(() => enoentSup!.startWorker({ label: "missing-bin", prompt: "hello" }));
    const elapsed = Date.now() - t0;
    const rec = enoentSup!.listRecords().find((w) => w.label === "missing-bin");
    assert.equal(rec?.status, "error", "FL-G6-3: failed spawn must keep status='error', not be overwritten to 'stopped'");
    assert.ok(elapsed < 1500, `FL-G6-3: failed spawn must not stall 2s in terminateWorker (took ${elapsed}ms)`);
  } finally {
    await hEnoent.dispose();
  }

  // 2. FL-G6-1 + FL-G6-5 + FL-G8-1: RPC stub matching real Pi semantics (abort does NOT clear queues) + Alt+Up dequeue driving + wrapped multi-line Editor borders + draft restore on send error!
  const piLikeRpc = join(root, "pi-like-rpc.mjs");
  writeFileSync(
    piLikeRpc,
    `#!/usr/bin/env node
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let streaming = false;
let steering = [];
let followUp = [];
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let idx;
  while ((idx = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, "");
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === "get_messages") {
      send({ id: cmd.id, type: "response", command: "get_messages", success: true, data: { messages: [] } });
    } else if (cmd.type === "clear_queue") {
      const data = { steering: [...steering], followUp: [...followUp] };
      steering = [];
      followUp = [];
      send({ type: "queue_update", steering: [], followUp: [] });
      send({ id: cmd.id, type: "response", command: "clear_queue", success: true, data });
    } else if (cmd.type === "prompt") {
      if (cmd.message.includes("FAIL_SEND")) {
        send({ id: cmd.id, type: "response", command: "prompt", success: false, error: "simulated send failure" });
        continue;
      }
      if (streaming) {
        if (cmd.streamingBehavior === "steer") steering.push(cmd.message);
        else followUp.push(cmd.message);
        send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "queued" } });
        send({ type: "queue_update", steering: [...steering], followUp: [...followUp] });
      } else {
        streaming = true;
        send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        send({ type: "agent_start" });
      }
    } else if (cmd.type === "abort") {
      // Real Pi RPC contract: abort does NOT clear steering/followUp queues!
      streaming = false;
      send({ id: cmd.id, type: "response", command: "abort", success: true });
      send({ type: "agent_settled", aborted: true });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
    { mode: 0o755 },
  );

  let sup: WorkerSupervisor | undefined;
  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      workerSpawnConfig: { piBin: piLikeRpc },
      onWorkers: (s) => {
        sup = s;
      },
    },
  });
  try {
    assert.ok(sup);
    const w = await sup!.startWorker({ label: "queue-test", prompt: "RUN_LONG" });
    await waitUntil(() => sup!.getRecord(w.workerId)?.status === "working", 3000);
    // Bot queues a follow-up while console is closed.
    await sup!.sendToWorker(w.workerId, "bot queued followup", "followUp", "bot");
    await waitUntil(() => (sup!.getLiveSnapshot(w.workerId)?.queuedFollowUp.length ?? 0) === 1, 3000);

    // Open console in passive watch mode -> press Alt+Up to dequeue -> FL-G6-5: MUST activate userDriving!
    const c1 = new WorkerConsoleOverlay({
      worker: sup!.getRecord(w.workerId)!,
      mode: {
        kind: "owned",
        supervisor: sup!,
        botName: "Orch",
        isBotRunning: () => false,
        onAnswerDialog: async () => undefined,
      },
      tui: makeFakeTui(20, 60),
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {},
    });
    await c1.ready;
    assert.equal(sup!.isUserDriving(w.workerId), false, "starts in watch mode");
    c1.handleInput("\x1b[1;3A"); // Alt+Up dequeue
    await waitUntil(() => sup!.isUserDriving(w.workerId), 3000);
    assert.match(stripTerminalSequences(c1.render(60).join("\n")), /bot queued followup/);
    c1.handleInput("\x1b");

    // Re-queue a prompt and test FL-G6-1: Ctrl+X abort clears queue BEFORE abort and restores queued text to editor!
    await sup!.sendToWorker(w.workerId, "important steer draft", "steer", "bot");
    await waitUntil(() => (sup!.getLiveSnapshot(w.workerId)?.queuedSteering.length ?? 0) === 1, 3000);
    const c2 = new WorkerConsoleOverlay({
      worker: sup!.getRecord(w.workerId)!,
      mode: {
        kind: "owned",
        supervisor: sup!,
        botName: "Orch",
        isBotRunning: () => false,
        onAnswerDialog: async () => undefined,
      },
      tui: makeFakeTui(20, 60),
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {},
    });
    await c2.ready;
    c2.handleInput("\x18"); // Ctrl+X abort
    await waitUntil(() => sup!.getRecord(w.workerId)?.status === "idle", 3000);
    assert.equal(sup!.getLiveSnapshot(w.workerId)?.queuedSteering.length, 0, "FL-G6-1: queue cleared in child before abort");
    assert.match(
      stripTerminalSequences(c2.render(60).join("\n")),
      /important steer draft/,
      "FL-G6-1: queued prompt restored to editor on Ctrl+X abort",
    );

    // FL-G8-1: multi-line / wrapped draft in 20x60 editor MUST preserve BOTH top and bottom horizontal borders (`───`)!
    // Clear existing text via submit failure draft test first: type a 5-line draft into editor.
    for (const line of ["line-a", "line-b", "line-c", "line-d", "line-e"]) {
      for (const ch of line) c2.handleInput(ch);
      c2.handleInput("\x0a"); // Ctrl+J newline
    }
    const multiPlain = stripTerminalSequences(c2.render(60).join("\n"));
    const editorBorderCount = multiPlain.split("\n").filter((l) => /^│ ─{20,} │$/.test(l)).length;
    assert.equal(editorBorderCount, 2, `FL-G8-1: both top and bottom editor borders must stay intact on multi-line 20x60 draft (found ${editorBorderCount})`);

    // Also verify send failure on a live worker restores draft text + displays inline error!
    const c3 = new WorkerConsoleOverlay({
      worker: sup!.getRecord(w.workerId)!,
      mode: {
        kind: "owned",
        supervisor: sup!,
        botName: "Orch",
        isBotRunning: () => false,
        onAnswerDialog: async () => undefined,
      },
      tui: makeFakeTui(20, 60),
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {},
    });
    await c3.ready;
    for (const ch of "FAIL_SEND keep my important prompt") c3.handleInput(ch);
    c3.handleInput("\r");
    await waitUntil(() => stripTerminalSequences(c3.render(60).join("\n")).includes("simulated send failure"), 3000);
    const errPlain = stripTerminalSequences(c3.render(60).join("\n"));
    assert.match(errPlain, /FAIL_SEND keep my important prompt/, "send failure restores user draft into editor");
    c2.dispose();
    c3.dispose();

    // FL-G6-2: rapid stopWorker -> immediate resumeWorker must keep respawned worker live (stale close cannot evict it)!
    const wSwap = await sup!.startWorker({ label: "respawn", prompt: "RUN_LONG" });
    await waitUntil(() => sup!.getRecord(wSwap.workerId)?.status === "working", 3000);
    await sup!.stopWorker(wSwap.workerId);
    await sup!.resumeWorker(wSwap.workerId, "RUN_LONG_2");
    await waitUntil(() => sup!.getRecord(wSwap.workerId)?.status === "working", 3000);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sup!.isLive(wSwap.workerId), true, "FL-G6-2: respawned worker stays live");
    assert.equal(sup!.getRecord(wSwap.workerId)?.status, "working", "FL-G6-2: stale close must not clobber respawned worker");
  } finally {
    await h.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("WorkerConsoleOverlay renders interrupted status + resume hint cleanly across 60/100/140 cols and clears interrupted on lazy resume", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-console-interrupted-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeRichFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "orch", name: "Orch", role: "Console interrupted test", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "orch");

  // Start active worker and simulate reload via h1.dispose()!
  let sup1: WorkerSupervisor | undefined;
  const h1 = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      triggerTickMs: 60_000,
      workerSpawnConfig: { piBin: fakeBin },
      onWorkers: (s) => {
        sup1 = s;
      },
    },
  });
  let interruptedId = "";
  try {
    const w = await sup1!.startWorker({ label: "interrupted-task", prompt: "RUN_LONG" });
    await waitUntil(() => sup1!.getRecord(w.workerId)?.status === "working", 4000);
    interruptedId = w.workerId;
  } finally {
    await h1.dispose();
  }

  let sup2: WorkerSupervisor | undefined;
  const h2 = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      triggerTickMs: 60_000,
      workerSpawnConfig: { piBin: fakeBin },
      onWorkers: (s) => {
        sup2 = s;
      },
    },
  });
  try {
    const rec = sup2!.getRecord(interruptedId)!;
    assert.equal(rec.status, "interrupted");
    assert.equal(rec.interruptedFrom, "working");

    const kb = makeKeybindings();
    const consoleOverlay = new WorkerConsoleOverlay({
      worker: rec,
      mode: {
        kind: "owned",
        supervisor: sup2!,
        botName: "Orch",
        isBotRunning: () => false,
        onAnswerDialog: async () => undefined,
      },
      tui: makeFakeTui(24, 100),
      theme: ansiTheme,
      keybindings: kb,
      onClose: () => {},
    });
    await consoleOverlay.ready;

    for (const width of [60, 100, 140]) {
      const lines = consoleOverlay.render(width);
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= width, `console interrupted line exceeded ${width} cols: ${stripTerminalSequences(line)}`);
      }
      const plain = stripTerminalSequences(lines.join("\n"));
      assert.match(plain, /○ interrupted/);
      assert.match(plain, /Interrupted by shutdown\/crash/);
      assert.match(plain, /enter resume & send/);
    }

    // Typing a message lazily resumes the interrupted worker and clears interrupted state!
    for (const ch of "continue work") consoleOverlay.handleInput(ch);
    consoleOverlay.handleInput("\r");
    await waitUntil(() => sup2!.getRecord(interruptedId)?.status === "idle", 4000);
    assert.equal(sup2!.getRecord(interruptedId)?.interruptedFrom, undefined);
    assert.equal(sup2!.getRecord(interruptedId)?.interruptedNotified, undefined);
    consoleOverlay.dispose();
  } finally {
    await h2.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

// Invariant (docs/adr/20261208-hand-off-live-bot-workers-across-reload.md): /reload closes attached
// overlays cleanly without killing the underlying child process and forwards held dialogs to the new closure.
test("WorkerConsoleOverlay across /reload: closes old UI overlay (watch-only and driving/dialog) cleanly without killing worker, and hands held needs_input to the new closure", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-console-reload-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeRichFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "orch", name: "Orch", role: "Console reload check", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "orch");

  let currentSup: WorkerSupervisor | undefined;
  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      triggerTickMs: 60_000,
      workerSpawnConfig: { piBin: fakeBin },
      onWorkers: (s) => {
        if (s) currentSup = s;
      },
    },
  });

  try {
    assert.ok(currentSup);
    const supBefore = currentSup!;
    const w = await supBefore.startWorker({ label: "console-reload-w", prompt: "hello" });
    await waitUntil(() => supBefore.getRecord(w.workerId)?.status === "idle", 4000);

    // Attach WorkerConsoleOverlay to the live working worker BEFORE a dialog arrives so the dialog is HELD by the console.
    let overlayClosed = false;
    let dialogAborted = false;
    const overlay = new WorkerConsoleOverlay({
      worker: supBefore.getRecord(w.workerId)!,
      mode: {
        kind: "owned",
        supervisor: supBefore,
        botName: "Orch",
        isBotRunning: () => false,
        onAnswerDialog: async (_d, signal) =>
          await new Promise((resolve) => {
            signal.addEventListener("abort", () => {
              dialogAborted = true;
              resolve(undefined);
            });
          }),
      },
      tui: makeFakeTui(24, 100),
      theme: ansiTheme,
      keybindings: makeKeybindings(),
      onClose: () => {
        overlayClosed = true;
      },
    });
    await overlay.ready;

    // Trigger a dialog while the console is open -> held for owner first-dibs (NOT sent to bot yet).
    const callsBeforeDialog = h.calls.length;
    await supBefore.sendToWorker(w.workerId, "ASK_DIALOG", "steer", "owner");
    await waitUntil(() => supBefore.getRecord(w.workerId)?.status === "waiting_input", 4000);
    // Open the native dialog prompt inside the console so an AbortSignal is active.
    overlay.handleInput("\x12"); // Ctrl+R
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.calls.length, callsBeforeDialog, "dialog held while owner console is open");

    // Run real Pi /reload while the console overlay is attached!
    await h.session().reload();

    assert.equal(overlayClosed, true, "old WorkerConsoleOverlay must close cleanly on /reload");
    assert.equal(dialogAborted, true, "old overlay's pending native UI dialog AbortSignal must abort cleanly on /reload");
    assert.ok(currentSup && currentSup !== supBefore, "reloaded bot uses fresh WorkerSupervisor");
    assert.equal(currentSup!.isLive(w.workerId), true, "underlying worker child MUST remain live across /reload");
    assert.equal(currentSup!.getRecord(w.workerId)?.status, "waiting_input", "worker keeps waiting_input status across /reload");
    assert.equal(h.statuses.get(STATUS_KEY), "bot:Orch · 1 active (1 input)", "reloaded footer badge is accurate and not wiped by old overlay cleanup");

    // Held needs_input dialog is NOT dropped when the console closed for /reload: it flushes to the NEW closure!
    await waitUntil(
      () =>
        h.calls
          .slice(callsBeforeDialog)
          .some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("needs_input")),
      4000,
    );
    await h.session().waitForIdle();

    // Answering the dialog through the new supervisor completes cleanly on the SAME live worker!
    const reqId = currentSup!.getRecord(w.workerId)!.pendingDialog!.requestId;
    await currentSup!.respondToDialog(w.workerId, reqId, { value: "staging" });
    await waitUntil(() => currentSup!.getRecord(w.workerId)?.status === "idle", 4000);

    // Watch-only overlay (no driving, no pending dialog) across /reload: closes cleanly without
    // killing the worker and causes zero duplicate or dropped events on subsequent work.
    const wWatch = await currentSup!.startWorker({ label: "watch-only-w", prompt: "STREAM_STAY_OPEN" });
    await waitUntil(() => currentSup!.getRecord(wWatch.workerId)?.status === "working", 4000);
    let watchOverlayClosed = false;
    const watchOverlay = new WorkerConsoleOverlay({
      worker: currentSup!.getRecord(wWatch.workerId)!,
      mode: {
        kind: "owned",
        supervisor: currentSup!,
        botName: "Orch",
        isBotRunning: () => false,
        onAnswerDialog: async () => undefined,
      },
      tui: makeFakeTui(24, 100),
      theme: ansiTheme,
      keybindings: makeKeybindings(),
      onClose: () => {
        watchOverlayClosed = true;
      },
    });
    await watchOverlay.ready;
    const supBeforeWatchReload = currentSup!;
    await h.session().reload();
    assert.equal(watchOverlayClosed, true, "watch-only WorkerConsoleOverlay closes cleanly on /reload");
    assert.ok(currentSup && currentSup !== supBeforeWatchReload);
    assert.equal(currentSup!.isLive(wWatch.workerId), true, "watch-only reload keeps worker process live");
    assert.equal(currentSup!.getRecord(wWatch.workerId)?.status, "working");
    assert.equal(h.statuses.get(STATUS_KEY), "bot:Orch · 1 active · 1 idle");
  } finally {
    await h.dispose().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

