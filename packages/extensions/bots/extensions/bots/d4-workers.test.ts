import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { activate, STATUS_KEY, type BotsOverrides } from "./index.ts";
import { BotLockManager } from "./locks.ts";
import { createBotHarness, textOf, waitUntil } from "./pi-harness.ts";
import { BotStore, getSingleBotPaths, writeJsonAtomic } from "./store.ts";
import {
  attachLfLineReader,
  createReloadHandoffKey,
  getReloadHandoffRegistry,
  readWorkerRecords,
  RELOAD_HANDOFF_SYMBOL,
  runReloadExitCleanupSync,
  unlinkOfflineWorkerRecord,
  WorkerSupervisor,
} from "./workers.ts";
import type { BotsPanel } from "./ui.ts";

/** Writes a standalone fake Pi RPC binary speaking Pi's LF-delimited JSONL protocol. */
function writeFakeRpcBin(dir: string): string {
  const script = join(dir, "fake-pi-rpc.mjs");
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const sessionIdx = args.indexOf("--session");
const sessionFile = sessionIdx >= 0 ? args[sessionIdx + 1] : undefined;
if (process.env.PI_BOT_WORKER !== "1") {
  process.stderr.write("missing PI_BOT_WORKER=1\\n");
  process.exit(2);
}
if (process.env.FAKE_RPC_WRITE_PID === "1" && sessionFile) {
  appendFileSync(sessionFile + ".pids", String(process.pid) + "\\n", "utf8");
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let waitingDialog = null;
let workingTimer = null;
let pendingSplitTail = null;

function appendMsg(role, text) {
  if (!sessionFile) return;
  const entry = {
    type: "message",
    id: Math.random().toString(16).slice(2, 10),
    parentId: null,
    timestamp: new Date().toISOString(),
    message: { role, content: [{ type: "text", text }], timestamp: Date.now() },
  };
  appendFileSync(sessionFile, JSON.stringify(entry) + "\\n", "utf8");
}

// Deterministic control-file hook so reload tests can inject worker events precisely
// during the parked gap between session_shutdown and session_start without timing races.
if (sessionFile && process.env.FAKE_RPC_CTRL === "1") {
  const ctrlPath = sessionFile + ".ctrl";
  const ackPath = sessionFile + ".ctrl.ack";
  const ctrlTimer = setInterval(() => {
    if (!existsSync(ctrlPath)) return;
    const raw = readFileSync(ctrlPath, "utf8").trim();
    try { unlinkSync(ctrlPath); } catch {}
    if (!raw) return;
    if (raw.startsWith("DONE:")) {
      const reply = raw.slice("DONE:".length);
      if (workingTimer) { clearTimeout(workingTimer); workingTimer = null; }
      appendMsg("assistant", reply);
      send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop" } });
      send({ type: "agent_settled" });
      writeFileSync(ackPath, raw + "\\n", "utf8");
    } else if (raw.startsWith("ASK_SELECT:")) {
      const id = raw.slice("ASK_SELECT:".length) || "dlg-gap";
      waitingDialog = { id, method: "select" };
      send({ type: "extension_ui_request", id, method: "select", title: "Gap deploy target", options: ["staging", "prod"] });
      writeFileSync(ackPath, raw + "\\n", "utf8");
    } else if (raw === "SPLIT_UTF8_PART1") {
      const frame = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "SPLIT_OK 🚀 DONE" }], stopReason: "stop" } }) + "\\n";
      const bytes = Buffer.from(frame, "utf8");
      const emojiIdx = bytes.indexOf(Buffer.from("🚀", "utf8"));
      process.stdout.write(bytes.subarray(0, emojiIdx + 2));
      pendingSplitTail = bytes.subarray(emojiIdx + 2);
      writeFileSync(ackPath, raw + "\\n", "utf8");
    } else if (raw === "SPLIT_UTF8_PART2") {
      if (pendingSplitTail) {
        process.stdout.write(pendingSplitTail);
        pendingSplitTail = null;
      }
      send({ type: "agent_settled" });
      writeFileSync(ackPath, raw + "\\n", "utf8");
    } else if (raw === "CRASH_NOW") {
      process.stderr.write("gap fatal worker crash\\n");
      writeFileSync(ackPath, raw + "\\n", "utf8");
      process.exit(1);
    }
  }, 10);
  ctrlTimer.unref?.();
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
    if (cmd.type === "prompt") {
      if (cmd.message.includes("HANDLED_CMD")) {
        send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } });
        return;
      }
      send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      send({ type: "agent_start" });
      appendMsg("user", cmd.message);
      if (cmd.message.includes("ASK_SELECT")) {
        waitingDialog = { id: "dlg-1", method: "select" };
        send({ type: "extension_ui_request", id: "dlg-1", method: "select", title: "Choose deploy target", options: ["staging", "prod"] });
      } else if (cmd.message.includes("ASK_CONFIRM")) {
        waitingDialog = { id: "dlg-2", method: "confirm" };
        send({ type: "extension_ui_request", id: "dlg-2", method: "confirm", title: "Proceed?", message: "Confirm release" });
      } else if (cmd.message.includes("STAY_QUIET")) {
        // Stay working silently until aborted or quiet-alerted.
        workingTimer = setTimeout(() => {}, 60_000);
      } else if (cmd.message.includes("CRASH_NOW")) {
        process.stderr.write("fatal worker crash\\n");
        process.exit(1);
      } else if (cmd.message.includes("RETRY_RECOVER")) {
        send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "transient 529" } });
        send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "RECOVERED_OK" }], stopReason: "stop" } });
        send({ type: "agent_settled" });
      } else if (cmd.message.includes("PROVIDER_ERR")) {
        send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "rate limit" } });
        send({ type: "agent_settled" });
      } else {
        const reply = "ECHO:" + cmd.message;
        appendMsg("assistant", reply);
        send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop" } });
        send({ type: "agent_settled" });
      }
    } else if (cmd.type === "extension_ui_response") {
      if (waitingDialog && waitingDialog.id === cmd.id) {
        const reply = "ANSWERED:" + JSON.stringify(cmd);
        waitingDialog = null;
        appendMsg("assistant", reply);
        send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop" } });
        send({ type: "agent_settled" });
      }
    } else if (cmd.type === "abort") {
      if (workingTimer) { clearTimeout(workingTimer); workingTimer = null; }
      send({ id: cmd.id, type: "response", command: "abort", success: true });
      send({ type: "agent_settled" });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
    { mode: 0o755 },
  );
  return script;
}

test("bot_session full lifecycle: start, needs_input -> respond (select & confirm), multi-turn send, done, abort/paused, stop/resume, quiet, problem, and clean shutdown", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d4-workers-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "orch", name: "Orch", role: "Project orchestrator", cwd: workspace });

  let supervisor: WorkerSupervisor | undefined;
  let capturedWorkerId = "";
  let step = 0;

  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "orch").session,
    overrides: {
      workerQuietMs: 120,
      workerSpawnConfig: { piBin: fakeBin },
      onWorkers: (s) => {
        supervisor = s;
      },
    },
    replies: (ctx) => {
      const last = textOf((ctx.messages as any[]).at(-1)?.content);
      step++;
      if (step === 1) {
        return {
          kind: "tool",
          name: "bot_session",
          args: { action: "start", label: "feat-x", prompt: "ASK_SELECT please" },
        };
      }
      if (last.includes("needs_input") && last.includes("dlg-1")) {
        const wid = capturedWorkerId || supervisor?.listRecords()[0]?.workerId || "";
        return {
          kind: "tool",
          name: "bot_session",
          args: { action: "respond", workerId: wid, requestId: "dlg-1", value: "staging" },
        };
      }
      return { kind: "text", text: "noted" };
    },
  });

  try {
    // 1. Start worker -> returns immediately, spawns sidecar under <bot>/session/workers/, asks select dialog -> bot responds -> worker finishes (done).
    await h.prompt("Start feat-x worker");
    assert.ok(supervisor);
    const workers = supervisor!.listRecords();
    assert.equal(workers.length, 1);
    const w = workers[0]!;
    capturedWorkerId = w.workerId;
    assert.match(w.sessionFile, /\/session\/workers\/w-[a-f0-9]+\.jsonl$/);

    // Sidecar header links parentSession for Pi's session-tree cost accounting!
    const header = JSON.parse(readFileSync(w.sessionFile, "utf8").split("\n")[0]!) as Record<string, unknown>;
    assert.equal(header.type, "session");
    assert.equal(header.version, 3);
    assert.equal(header.parentSession, getSingleBotPaths(agentDir, "orch").session);

    await waitUntil(() => supervisor!.getRecord(capturedWorkerId)?.status === "idle", 5000);
    assert.match(supervisor!.getRecord(capturedWorkerId)?.lastAssistantText ?? "", /ANSWERED:.*"value":"staging"/);
    assert.equal(h.statuses.get(STATUS_KEY), "bot:Orch · 1 idle", "status badge shows labelled idle live session count after settling");

    // Verify readWorkerRecords preserves live status when isBotLive=true.
    const liveRead = readWorkerRecords(store, "orch", { isBotLive: true });
    assert.equal(liveRead[0]?.status, "idle");

    // Verify disposition="handled" sets idle immediately without hanging in "working".
    await supervisor!.sendToWorker(capturedWorkerId, "HANDLED_CMD");
    assert.equal(supervisor!.getRecord(capturedWorkerId)?.status, "idle");

    // Verify transient error recovered by auto-retry emits done (not false problem).
    const alertsBeforeRetry = h.desktopAlerts.length;
    await supervisor!.sendToWorker(capturedWorkerId, "RETRY_RECOVER");
    await waitUntil(() => {
      const rec = supervisor!.getRecord(capturedWorkerId);
      return rec?.lastAssistantText === "RECOVERED_OK" && rec.status === "idle";
    }, 4000);
    assert.equal(h.desktopAlerts.length, alertsBeforeRetry, "transient recovered error must not fire false problem alert");

    // Verify idle abort does not corrupt the next normal turn into paused.
    await supervisor!.abortWorker(capturedWorkerId);
    await supervisor!.sendToWorker(capturedWorkerId, "normal after idle abort");
    await waitUntil(() => {
      const rec = supervisor!.getRecord(capturedWorkerId);
      return rec?.lastAssistantText === "ECHO:normal after idle abort" && rec.status === "idle";
    }, 4000);
    assert.equal(supervisor!.getRecord(capturedWorkerId)?.status, "idle");

    // 2. Multi-turn send + confirm dialog (status badge shows active + input count live!).
    await supervisor!.sendToWorker(capturedWorkerId, "ASK_CONFIRM");
    await waitUntil(() => supervisor!.getRecord(capturedWorkerId)?.status === "waiting_input", 5000);
    assert.equal(h.statuses.get(STATUS_KEY), "bot:Orch · 1 active (1 input)");
    await supervisor!.respondToDialog(capturedWorkerId, "dlg-2", { confirmed: true });
    await waitUntil(() => supervisor!.getRecord(capturedWorkerId)?.status === "idle", 5000);
    assert.equal(h.statuses.get(STATUS_KEY), "bot:Orch · 1 idle");
    assert.match(supervisor!.getRecord(capturedWorkerId)?.lastAssistantText ?? "", /"confirmed":true/);

    // 3. Stop worker -> badge returns to quiet bot name, session.jsonl stays on disk -> resume & send continues the same session!
    await supervisor!.stopWorker(capturedWorkerId);
    assert.equal(supervisor!.getRecord(capturedWorkerId)?.status, "stopped");
    assert.equal(h.statuses.get(STATUS_KEY), "bot:Orch");
    assert.equal(existsSync(w.sessionFile), true);
    await supervisor!.resumeWorker(capturedWorkerId, "continue after stop");
    await waitUntil(() => {
      const rec = supervisor!.getRecord(capturedWorkerId);
      return rec?.lastAssistantText === "ECHO:continue after stop" && rec.status === "idle";
    }, 5000);

    // 4. Quiet stall alert + abort -> paused notification (status badge shows 1 active while working!).
    const callsBeforeQuiet = h.calls.length;
    await supervisor!.sendToWorker(capturedWorkerId, "STAY_QUIET");
    assert.equal(h.statuses.get(STATUS_KEY), "bot:Orch · 1 active");
    await waitUntil(
      () => h.calls.slice(callsBeforeQuiet).some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("quiet")),
      4000,
    );
    const callsBeforeAbort = h.calls.length;
    await supervisor!.abortWorker(capturedWorkerId);
    await waitUntil(
      () => h.calls.slice(callsBeforeAbort).some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("paused")),
      4000,
    );

    // 5. Problem notifications: provider error + unexpected crash.
    const callsBeforeErr = h.calls.length;
    await supervisor!.sendToWorker(capturedWorkerId, "PROVIDER_ERR");
    await waitUntil(
      () => h.calls.slice(callsBeforeErr).some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("rate limit")),
      4000,
    );

    const w2 = await supervisor!.startWorker({ label: "crasher", prompt: "CRASH_NOW" });
    await waitUntil(() => supervisor!.getRecord(w2.workerId)?.status === "error", 4000);
    assert.ok(h.desktopAlerts.some((a) => a.title.includes("Pi worker problem")));

    // 6. Parent session_shutdown cleanly terminates all live workers (zero orphans) while keeping session files on disk!
    const supRef = supervisor!;
    await h.dispose();
    assert.equal(supRef.workerCounts().live, 0);
    assert.equal(existsSync(w.sessionFile), true);
  } finally {
    await h.dispose().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test("real `pi --mode rpc --session` smoke test: worker boots with PI_BOT_WORKER=1 and writes valid persisted session", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d4-real-rpc-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  // Tiny inline fake-provider extension so real `pi --mode rpc` runs with zero network/API cost
  // AND verifies PI_BOT_WORKER=1 suppresses top-level bot_manage registration inside worker sessions!
  const fakeExtPath = join(root, "fake-rpc-provider.ts");
  writeFileSync(
    fakeExtPath,
    `import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
export default function(pi: any) {
  pi.registerProvider("rpc-fake", {
    api: "rpc-fake-api",
    baseUrl: "http://127.0.0.1/never",
    apiKey: "fake-key",
    models: [{ id: "m1", name: "m1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model: any, ctx: any) {
      const toolNames = (ctx.tools ?? []).map((t: any) => t.name);
      const hasBotManage = toolNames.includes("bot_manage");
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const msg = {
          role: "assistant",
          content: [{ type: "text", text: "REAL_RPC_OK workerEnv=" + String(process.env.PI_BOT_WORKER) + " hasBotManage=" + String(hasBotManage) }],
          api: model.api, provider: model.provider, model: model.id,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop", timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: msg });
        stream.push({ type: "done", reason: "stop", message: msg });
        stream.end(msg);
      });
      return stream;
    },
  });
}
`,
    "utf8",
  );

  const store = new BotStore(agentDir);
  store.createBot({ id: "orch-real", name: "OrchReal", role: "Real RPC check", cwd: workspace });
  const botsEntry = join(resolve(import.meta.dirname, "../.."), "extensions", "bots", "index.ts");

  let supervisor: WorkerSupervisor | undefined;
  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: getSingleBotPaths(agentDir, "orch-real").session,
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
    const rec = await supervisor!.startWorker({
      label: "real-pi",
      model: "rpc-fake/m1",
      prompt: "Hello real pi rpc",
    });
    const supRef = supervisor!;
    await waitUntil(() => supRef.getRecord(rec.workerId)?.status === "idle", 15_000);
    assert.equal(supRef.getRecord(rec.workerId)?.lastAssistantText, "REAL_RPC_OK workerEnv=1 hasBotManage=false");
    await h.dispose();
    assert.equal(supRef.workerCounts().live, 0);
  } finally {
    await h.dispose().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test("attachLfLineReader preserves multi-byte UTF-8 split across chunks and never splits on U+2028/U+2029", () => {
  const stream = new PassThrough();
  const lines: string[] = [];
  const stop = attachLfLineReader(stream, (line) => lines.push(line));
  const payload = `{"text":"hello — 🚀 \u2028 line\u2029sep"}\r\n{"n":2}\n`;
  const bytes = Buffer.from(payload, "utf8");
  const emojiIdx = bytes.indexOf(Buffer.from("🚀", "utf8"));
  stream.write(bytes.subarray(0, emojiIdx + 2));
  stream.write(bytes.subarray(emojiIdx + 2));
  stream.end();
  stop();
  assert.deepEqual(lines, [`{"text":"hello — 🚀 \u2028 line\u2029sep"}`, `{"n":2}`]);
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readPidsForSession(sessionFile: string): number[] {
  const path = `${sessionFile}.pids`;
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((s) => Number(s));
}

test("worker lifecycle: idle auto-stop (timer + 30m default), keeps working/waiting_input/attached live, cleans PROVIDER_ERR child, preserves .jsonl and resumes", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d4-idle-stop-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "orch", name: "Orch", role: "Worker lifecycle test", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "orch");

  // Part A: real timer-driven auto-stop with short configurable workerIdleStopMs.
  let supervisor: WorkerSupervisor | undefined;
  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      workerQuietMs: 60_000,
      workerIdleStopMs: 800,
      workerSpawnConfig: { piBin: fakeBin, extraEnv: { FAKE_RPC_WRITE_PID: "1" } },
      onWorkers: (s) => {
        supervisor = s;
      },
    },
  });

  try {
    assert.ok(supervisor);
    const [idleRec, attachedIdleRec, workingRec, waitingRec, errRec] = await Promise.all([
      supervisor!.startWorker({ label: "idle-worker", prompt: "quick task" }),
      supervisor!.startWorker({ label: "attached-idle", prompt: "quick attached" }),
      supervisor!.startWorker({ label: "busy-worker", prompt: "STAY_QUIET" }),
      supervisor!.startWorker({ label: "ask-worker", prompt: "ASK_SELECT" }),
      supervisor!.startWorker({ label: "err-worker", prompt: "PROVIDER_ERR" }),
    ]);

    // Owner has attached-idle open in the worker console overlay -> must NOT be auto-stopped while open!
    supervisor!.attachUser(attachedIdleRec.workerId);

    await waitUntil(
      () =>
        supervisor!.getRecord(idleRec.workerId)?.status === "idle" &&
        supervisor!.getRecord(attachedIdleRec.workerId)?.status === "idle" &&
        supervisor!.getRecord(workingRec.workerId)?.status === "working" &&
        supervisor!.getRecord(waitingRec.workerId)?.status === "waiting_input" &&
        supervisor!.getRecord(errRec.workerId)?.status === "error",
      5000,
    );
    // Drain all pre-stop worker notifications (done / needs_input / problem) before snapshotting LLM calls.
    await h.session().waitForIdle();

    const idleJsonlBefore = readFileSync(idleRec.sessionFile, "utf8");
    const idlePidBefore = readPidsForSession(idleRec.sessionFile)[0]!;
    const attachedPid = readPidsForSession(attachedIdleRec.sessionFile)[0]!;
    const errPidBefore = readPidsForSession(errRec.sessionFile)[0]!;
    const workingPid = readPidsForSession(workingRec.sessionFile)[0]!;
    const waitingPid = readPidsForSession(waitingRec.sessionFile)[0]!;
    assert.ok(isPidAlive(idlePidBefore), "idle worker child should initially be alive");
    assert.ok(isPidAlive(errPidBefore), "PROVIDER_ERR child should initially be alive");
    const callsBeforeIdleStop = h.calls.length;
    const alertsBeforeIdleStop = h.desktopAlerts.length;

    // Wait for real setInterval auto-stop to fire on the unattached idle worker and PROVIDER_ERR child.
    await waitUntil(
      () =>
        supervisor!.getRecord(idleRec.workerId)?.status === "stopped" &&
        !isPidAlive(idlePidBefore) &&
        !isPidAlive(errPidBefore),
      5000,
    );

    // Idle auto-stop is silent (no LLM wake, no desktop alert), updates counts & badge, keeps record + .jsonl intact.
    assert.equal(h.calls.length, callsBeforeIdleStop, "idle auto-stop must not wake parent bot LLM");
    assert.equal(h.desktopAlerts.length, alertsBeforeIdleStop, "idle auto-stop must not emit desktop alert");
    assert.equal(supervisor!.workerCounts().live, 3, "working + waiting_input + attached-idle remain live");
    assert.equal(supervisor!.workerCounts().stopped, 1);
    assert.equal(existsSync(idleRec.sessionFile), true, "idle worker .jsonl must remain on disk");
    assert.equal(readFileSync(idleRec.sessionFile, "utf8"), idleJsonlBefore, ".jsonl bytes must remain untouched");

    // Registry on disk reflects status=stopped for idle worker and keeps error status/lastError for PROVIDER_ERR worker.
    const persisted = JSON.parse(readFileSync(bp.workersRegistry, "utf8")) as { workers: Array<Record<string, unknown>> };
    const persistedIdle = persisted.workers.find((w) => w.workerId === idleRec.workerId);
    const persistedErr = persisted.workers.find((w) => w.workerId === errRec.workerId);
    assert.equal(persistedIdle?.status, "stopped");
    assert.equal(persistedErr?.status, "error");
    assert.equal(persistedErr?.lastError, "rate limit");

    // Working, waiting_input, and console-attached workers MUST remain untouched past idleStopMs!
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(supervisor!.getRecord(workingRec.workerId)?.status, "working");
    assert.equal(supervisor!.getRecord(waitingRec.workerId)?.status, "waiting_input");
    assert.equal(supervisor!.getRecord(attachedIdleRec.workerId)?.status, "idle");
    assert.ok(isPidAlive(workingPid), "working worker process must never be auto-stopped");
    assert.ok(isPidAlive(waitingPid), "waiting_input worker process must never be auto-stopped");
    assert.ok(isPidAlive(attachedPid), "console-attached idle worker must not be auto-stopped while open");

    // Detaching the owner console allows attached-idle to auto-stop on the next sweep!
    supervisor!.detachUser(attachedIdleRec.workerId);
    await waitUntil(() => supervisor!.getRecord(attachedIdleRec.workerId)?.status === "stopped" && !isPidAlive(attachedPid), 5000);
    assert.equal(supervisor!.workerCounts().live, 2);
    assert.equal(h.statuses.get(STATUS_KEY), "bot:Orch · 2 active (1 input)");

    // Resuming the auto-stopped worker continues the exact same .jsonl session!
    await supervisor!.resumeWorker(idleRec.workerId, "resumed after auto-stop");
    await waitUntil(() => {
      const rec = supervisor!.getRecord(idleRec.workerId);
      return rec?.lastAssistantText === "ECHO:resumed after auto-stop" && rec.status === "idle";
    }, 5000);
    const pidsAfterResume = readPidsForSession(idleRec.sessionFile);
    assert.equal(pidsAfterResume.length, 2, "resume spawned a fresh RPC process");
    assert.notEqual(pidsAfterResume[1], idlePidBefore);
    const resumedJsonl = readFileSync(idleRec.sessionFile, "utf8");
    assert.ok(resumedJsonl.startsWith(idleJsonlBefore), "prior .jsonl history preserved verbatim");
    assert.match(resumedJsonl, /ECHO:resumed after auto-stop/);

    // Concurrent resumeWorker during an in-flight stopWorker waits cleanly and respawns without failing.
    const stopPromise = supervisor!.stopWorker(idleRec.workerId);
    const resumePromise = supervisor!.resumeWorker(idleRec.workerId, "after concurrent stop");
    await Promise.all([stopPromise, resumePromise]);
    await waitUntil(() => {
      const rec = supervisor!.getRecord(idleRec.workerId);
      return rec?.lastAssistantText === "ECHO:after concurrent stop" && rec.status === "idle";
    }, 5000);
    assert.equal(supervisor!.getRecord(idleRec.workerId)?.status, "idle");

    await h.dispose();

    // Part B: default 30-minute idle threshold with fake clock (not stopped at 29m59s, stopped at 30m00s).
    let clockMs = Date.parse("2026-12-08T10:00:00.000Z");
    const sup30m = new WorkerSupervisor({
      store,
      botId: "orch",
      notifier: { notify() {} },
      deliver() {},
      now: () => clockMs,
      spawnConfig: { piBin: fakeBin, extraEnv: { FAKE_RPC_WRITE_PID: "1" } },
    });
    try {
      const w30 = await sup30m.startWorker({ label: "default-30m", prompt: "hello 30m" });
      await waitUntil(() => sup30m.getRecord(w30.workerId)?.status === "idle", 5000);
      const pid30 = readPidsForSession(w30.sessionFile)[0]!;

      clockMs += 30 * 60 * 1000 - 1000; // 29m 59s
      await sup30m.sweepLifecycle();
      assert.equal(sup30m.getRecord(w30.workerId)?.status, "idle", "must NOT auto-stop before 30m");
      assert.ok(isPidAlive(pid30));

      clockMs += 1000; // exact 30m 00s
      await sup30m.sweepLifecycle();
      assert.equal(sup30m.getRecord(w30.workerId)?.status, "stopped", "must auto-stop at default 30m");
      assert.equal(isPidAlive(pid30), false);
      assert.equal(existsSync(w30.sessionFile), true, ".jsonl preserved after 30m auto-stop");
    } finally {
      await sup30m.stopAll();
    }
  } finally {
    await h.dispose().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test("worker lifecycle: stale stopped/error records auto-unlink after 3d default on startup/sweep/write/read while preserving .jsonl files", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d4-stale-unlink-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "orch", name: "Orch", role: "Stale cleanup test", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "orch");
  mkdirSync(bp.workersDir, { recursive: true });

  const DAY = 24 * 60 * 60 * 1000;
  let clockMs = Date.parse("2026-12-08T12:00:00.000Z");

  const makeFixture = (id: string, status: "stopped" | "error", updatedOffsetMs: number, activityOffsetMs?: number) => {
    const sessionFile = join(bp.workersDir, `${id}.jsonl`);
    const content = `{"type":"session","version":3,"id":"${id}","cwd":"${workspace}"}\n{"marker":"keep-${id}"}\n`;
    writeFileSync(sessionFile, content, "utf8");
    return {
      sessionFile,
      content,
      rawRecord: {
        schemaVersion: 1,
        workerId: id,
        label: id,
        cwd: workspace,
        sessionFile,
        status,
        createdAt: new Date(clockMs - 5 * DAY).toISOString(),
        updatedAt: new Date(clockMs - updatedOffsetMs).toISOString(),
        ...(activityOffsetMs !== undefined ? { lastActivityAt: new Date(clockMs - activityOffsetMs).toISOString() } : {}),
        ...(status === "error" ? { lastError: "old error" } : {}),
      },
    };
  };

  // w-stale-stopped omits lastActivityAt to verify cross-defaulting from updatedAt (not nowIso).
  const staleStopped = makeFixture("w-stale-stopped", "stopped", 3 * DAY + 1000, undefined);
  const staleError = makeFixture("w-stale-error", "error", 4 * DAY, 4 * DAY);
  const freshStopped = makeFixture("w-fresh-stopped", "stopped", 3 * DAY - 60 * 60 * 1000, 3 * DAY - 60 * 60 * 1000);
  const freshError = makeFixture("w-fresh-error", "error", 1 * DAY, 1 * DAY);
  const recentlyStoppedOldAct = makeFixture("w-recent-stop", "stopped", 60 * 60 * 1000, 4 * DAY);
  const allFixtures = [staleStopped, staleError, freshStopped, freshError, recentlyStoppedOldAct];

  writeJsonAtomic(bp.workersRegistry, {
    schemaVersion: 1,
    workers: allFixtures.map((f) => f.rawRecord),
  });

  try {
    // 1. Stateless readWorkerRecords filters stale entries without modifying workers.json on disk.
    const stateless = readWorkerRecords(store, "orch", { isBotLive: false, now: () => clockMs });
    assert.deepEqual(
      stateless.map((r) => r.workerId).sort(),
      ["w-fresh-error", "w-fresh-stopped", "w-recent-stop"],
      "readWorkerRecords must filter >=3d stopped/error records (including records omitting lastActivityAt)",
    );
    const diskBeforeStartup = JSON.parse(readFileSync(bp.workersRegistry, "utf8")) as { workers: unknown[] };
    assert.equal(diskBeforeStartup.workers.length, 5, "stateless readWorkerRecords must not mutate disk");

    // 2. Startup auto-unlinks stale stopped/error records and persists workers.json immediately, keeping all .jsonl files!
    const sup = new WorkerSupervisor({
      store,
      botId: "orch",
      notifier: { notify() {} },
      deliver() {},
      now: () => clockMs,
      spawnConfig: { piBin: fakeBin },
    });
    try {
      assert.deepEqual(
        sup.listRecords().map((r) => r.workerId).sort(),
        ["w-fresh-error", "w-fresh-stopped", "w-recent-stop"],
      );
      const diskAfterStartup = JSON.parse(readFileSync(bp.workersRegistry, "utf8")) as { workers: Array<{ workerId: string }> };
      assert.deepEqual(
        diskAfterStartup.workers.map((r) => r.workerId).sort(),
        ["w-fresh-error", "w-fresh-stopped", "w-recent-stop"],
        "startup must immediately persist unlinked stale records to workers.json",
      );
      for (const f of allFixtures) {
        assert.equal(existsSync(f.sessionFile), true, `.jsonl must be preserved on startup: ${f.sessionFile}`);
        assert.equal(readFileSync(f.sessionFile, "utf8"), f.content);
      }

      // 3. Advance clock 2h so w-fresh-stopped crosses 3 days while a live working worker stays alive -> sweep unlinks only w-fresh-stopped!
      const liveWorking = await sup.startWorker({ label: "live-long", prompt: "STAY_QUIET" });
      await waitUntil(() => sup.getRecord(liveWorking.workerId)?.status === "working", 5000);

      clockMs += 2 * 60 * 60 * 1000; // w-fresh-stopped is now 3d + 1h old
      await sup.sweepLifecycle();
      assert.equal(sup.getRecord("w-fresh-stopped"), undefined, "sweep must auto-unlink newly stale stopped record");
      assert.ok(sup.getRecord("w-fresh-error"), "1d+2h error record must remain");
      assert.ok(sup.getRecord("w-recent-stop"), "3h stopped record must remain");
      assert.equal(sup.getRecord(liveWorking.workerId)?.status, "working", "live working worker must remain");

      const diskAfterSweep = JSON.parse(readFileSync(bp.workersRegistry, "utf8")) as { workers: Array<{ workerId: string }> };
      assert.equal(diskAfterSweep.workers.some((w) => w.workerId === "w-fresh-stopped"), false);
      assert.equal(readFileSync(freshStopped.sessionFile, "utf8"), freshStopped.content, "unlinked .jsonl preserved");

      // 4. Write-path pruning: advance clock past 3d for w-fresh-error (without calling sweep first) -> stopping live worker saves & prunes w-fresh-error too!
      clockMs += 2 * DAY;
      await sup.stopWorker(liveWorking.workerId);
      const diskAfterWrite = JSON.parse(readFileSync(bp.workersRegistry, "utf8")) as { workers: Array<{ workerId: string }> };
      assert.equal(diskAfterWrite.workers.some((w) => w.workerId === "w-fresh-error"), false, "write path must prune stale error record");
      assert.ok(diskAfterWrite.workers.some((w) => w.workerId === liveWorking.workerId), "just-stopped worker stays");
      assert.equal(readFileSync(freshError.sessionFile, "utf8"), freshError.content, "stale error .jsonl preserved");
    } finally {
      await sup.stopAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bot_session delete & WorkerSupervisor.deleteWorker unlink idle/stopped/error while refusing working/waiting_input/console-attached and preserving .jsonl", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d4-delete-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "orch", name: "Orch", role: "Delete action test", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "orch");

  let supervisor: WorkerSupervisor | undefined;
  let nextToolArgs: Record<string, unknown> | undefined;
  const toolResults: Array<{ text: string; isError?: boolean; details?: unknown }> = [];

  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      workerSpawnConfig: { piBin: fakeBin, extraEnv: { FAKE_RPC_WRITE_PID: "1" } },
      onWorkers: (s) => {
        supervisor = s;
      },
    },
    replies: (ctx) => {
      const lastMsg = (ctx.messages as any[]).at(-1);
      if (lastMsg?.role === "toolResult") {
        toolResults.push({
          text: textOf(lastMsg.content),
          isError: lastMsg.isError,
          details: lastMsg.details,
        });
        return { kind: "text", text: "done" };
      }
      if (nextToolArgs) {
        const args = nextToolArgs;
        nextToolArgs = undefined;
        return { kind: "tool", name: "bot_session", args };
      }
      return { kind: "text", text: "ok" };
    },
  });

  const runBotSession = async (args: Record<string, unknown>) => {
    const before = toolResults.length;
    nextToolArgs = args;
    await h.prompt(`call bot_session ${String(args.action)}`);
    assert.equal(toolResults.length, before + 1);
    return toolResults.at(-1)!;
  };

  try {
    assert.ok(supervisor);
    const idleW = await supervisor!.startWorker({ label: "idle-del", prompt: "quick" });
    const stoppedW = await supervisor!.startWorker({ label: "stopped-del", prompt: "quick2" });
    const errW = await supervisor!.startWorker({ label: "err-del", prompt: "CRASH_NOW" });
    const workingW = await supervisor!.startWorker({ label: "working-del", prompt: "STAY_QUIET" });
    const waitingW = await supervisor!.startWorker({ label: "waiting-del", prompt: "ASK_SELECT" });

    await waitUntil(
      () =>
        supervisor!.getRecord(idleW.workerId)?.status === "idle" &&
        supervisor!.getRecord(stoppedW.workerId)?.status === "idle" &&
        supervisor!.getRecord(errW.workerId)?.status === "error" &&
        supervisor!.getRecord(workingW.workerId)?.status === "working" &&
        supervisor!.getRecord(waitingW.workerId)?.status === "waiting_input",
      5000,
    );
    await supervisor!.stopWorker(stoppedW.workerId);

    const idlePid = readPidsForSession(idleW.sessionFile)[0]!;
    const idleBytes = readFileSync(idleW.sessionFile, "utf8");
    const stoppedBytes = readFileSync(stoppedW.sessionFile, "utf8");
    const errBytes = readFileSync(errW.sessionFile, "utf8");

    // 1. Refuses working, waiting_input, and console-attached workers clearly without unlinking or killing them.
    const workingRes = await runBotSession({ action: "delete", workerId: workingW.workerId });
    assert.equal(workingRes.isError, true, "delete on working worker must fail");
    assert.match(workingRes.text, /working/i);
    assert.match(workingRes.text, /stop/i);
    assert.ok(supervisor!.getRecord(workingW.workerId));

    const waitingRes = await runBotSession({ action: "delete", workerId: waitingW.workerId });
    assert.equal(waitingRes.isError, true, "delete on waiting_input worker must fail");
    assert.match(waitingRes.text, /waiting_input/i);
    assert.match(waitingRes.text, /stop/i);
    assert.ok(supervisor!.getRecord(waitingW.workerId));

    supervisor!.attachUser(idleW.workerId);
    const attachedRes = await runBotSession({ action: "delete", workerId: idleW.workerId });
    assert.equal(attachedRes.isError, true, "delete on console-attached worker must fail");
    assert.match(attachedRes.text, /console/i);
    assert.ok(supervisor!.getRecord(idleW.workerId));
    supervisor!.detachUser(idleW.workerId);

    // 2. Missing / unknown workerId fails clearly.
    const missingIdRes = await runBotSession({ action: "delete" });
    assert.equal(missingIdRes.isError, true);
    assert.match(missingIdRes.text, /workerId/i);

    const unknownRes = await runBotSession({ action: "delete", workerId: "w-missing" });
    assert.equal(unknownRes.isError, true);
    assert.match(unknownRes.text, /not found/i);

    // 3. Idle worker: stops child process, unlinks from workers.json & list, reports preserved .jsonl path, keeps .jsonl intact!
    const idleRes = await runBotSession({ action: "delete", workerId: idleW.workerId });
    assert.notEqual(idleRes.isError, true, `expected idle delete to succeed, got: ${idleRes.text}`);
    assert.ok(idleRes.text.includes(idleW.sessionFile), "tool response must report preserved .jsonl path");
    assert.equal((idleRes.details as Record<string, unknown>)?.unlinked, true);
    assert.equal((idleRes.details as Record<string, unknown>)?.sessionFile, idleW.sessionFile);
    assert.equal((idleRes.details as Record<string, unknown>)?.sessionFilePreserved, true);
    assert.equal(isPidAlive(idlePid), false, "idle worker child process must be terminated on delete");
    assert.equal(supervisor!.getRecord(idleW.workerId), undefined);
    assert.equal(existsSync(idleW.sessionFile), true, "idle worker .jsonl MUST stay on disk");
    assert.equal(readFileSync(idleW.sessionFile, "utf8"), idleBytes);

    // 4. Stopped & error workers: unlink cleanly, report preserved .jsonl path, keep .jsonl intact!
    const stoppedRes = await runBotSession({ action: "delete", workerId: stoppedW.workerId });
    assert.notEqual(stoppedRes.isError, true, `expected stopped delete to succeed, got: ${stoppedRes.text}`);
    assert.ok(stoppedRes.text.includes(stoppedW.sessionFile));
    assert.equal(readFileSync(stoppedW.sessionFile, "utf8"), stoppedBytes);

    const errRes = await runBotSession({ action: "delete", workerId: errW.workerId });
    assert.notEqual(errRes.isError, true, `expected error delete to succeed, got: ${errRes.text}`);
    assert.ok(errRes.text.includes(errW.sessionFile));
    assert.equal(readFileSync(errW.sessionFile, "utf8"), errBytes);

    // Confirm bot_session list and workers.json on disk contain ONLY workingW and waitingW.
    const listRes = await runBotSession({ action: "list" });
    assert.doesNotMatch(listRes.text, new RegExp(`${idleW.workerId}|${stoppedW.workerId}|${errW.workerId}`));
    assert.match(listRes.text, new RegExp(workingW.workerId));
    assert.match(listRes.text, new RegExp(waitingW.workerId));
    const disk = JSON.parse(readFileSync(bp.workersRegistry, "utf8")) as { workers: Array<{ workerId: string }> };
    assert.deepEqual(
      disk.workers.map((w) => w.workerId).sort(),
      [workingW.workerId, waitingW.workerId].sort(),
    );

    // 5. After disposing (bot offline), verify offline unlink helper & live-lock refusal & INV-G2 source lock.
    await h.dispose();

    // Live lock from another instance refuses offline unlink!
    const otherLocks = new BotLockManager({ instanceId: "other-tab" });
    const ownLocks = new BotLockManager({ instanceId: "this-tab" });
    assert.equal(otherLocks.acquire(bp.lock).ok, true);
    try {
      assert.throws(() => unlinkOfflineWorkerRecord(store, "orch", workingW.workerId, ownLocks), /another|active|open/i);
    } finally {
      otherLocks.release(bp.lock);
    }

    // When offline (unlocked), unlinks record cleanly while keeping .jsonl intact!
    const workingBytes = readFileSync(workingW.sessionFile, "utf8");
    const unlinked = unlinkOfflineWorkerRecord(store, "orch", workingW.workerId, ownLocks);
    assert.equal(unlinked.sessionFile, workingW.sessionFile);
    assert.equal(existsSync(workingW.sessionFile), true);
    assert.equal(readFileSync(workingW.sessionFile, "utf8"), workingBytes);
    assert.deepEqual(
      readWorkerRecords(store, "orch", { isBotLive: false }).map((w) => w.workerId),
      [waitingW.workerId],
    );

    // INV-G2 structural lock: workers.ts and worker-reload.ts must NEVER import or call fs file-deletion primitives.
    for (const fileName of ["workers.ts", "worker-reload.ts"]) {
      const src = readFileSync(join(import.meta.dirname, fileName), "utf8");
      assert.doesNotMatch(
        src,
        /\b(?:unlinkSync|rmSync|rmdirSync)\b|from\s+["']node:fs(?:\/promises)?["'][^;\n]*\b(?:unlink|rm|rmdir)\b|\b(?:fs|fsPromises)\.(?:unlink|rm|rmdir)\b|\b(?:unlink|rm|rmdir)\s*\(/,
        `${fileName} must never import or invoke filesystem deletion primitives (INV-G2)`,
      );
    }
  } finally {
    await h.dispose().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test("worker lifecycle edge cases: stale live PROVIDER_ERR auto-unlinks cleanly and startWorker rolls back on synchronous spawn failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d4-repairs-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "orch", name: "Orch", role: "Repair checks", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "orch");

  const DAY = 24 * 60 * 60 * 1000;
  let clockMs = Date.parse("2026-12-08T10:00:00.000Z");

  const sup = new WorkerSupervisor({
    store,
    botId: "orch",
    notifier: { notify() {} },
    deliver() {},
    now: () => clockMs,
    idleStopMs: 30 * 60 * 1000,
    staleUnlinkMs: 3 * DAY,
    spawnConfig: { piBin: fakeBin, extraEnv: { FAKE_RPC_WRITE_PID: "1" } },
  });

  try {
    // 1. Live PROVIDER_ERR worker whose clock jumps straight past staleUnlinkMs (e.g. laptop sleep > 3d)
    //    must BOTH terminate its child process AND unlink from memory + workers.json while keeping .jsonl!
    const errW = await sup.startWorker({ label: "stale-live-err", prompt: "PROVIDER_ERR" });
    await waitUntil(() => sup.getRecord(errW.workerId)?.status === "error", 5000);
    const errPid = readPidsForSession(errW.sessionFile)[0]!;
    const errBytes = readFileSync(errW.sessionFile, "utf8");
    assert.ok(isPidAlive(errPid));

    clockMs += 4 * DAY;
    await sup.sweepLifecycle();
    assert.equal(isPidAlive(errPid), false, "stale live PROVIDER_ERR child process must be terminated");
    assert.equal(sup.getRecord(errW.workerId), undefined, "stale live PROVIDER_ERR record must be unlinked from memory");
    const disk = JSON.parse(readFileSync(bp.workersRegistry, "utf8")) as { workers: Array<{ workerId: string }> };
    assert.equal(disk.workers.some((w) => w.workerId === errW.workerId), false, "stale live PROVIDER_ERR must be unlinked from workers.json");
    assert.equal(existsSync(errW.sessionFile), true, ".jsonl must be preserved on disk");
    assert.equal(readFileSync(errW.sessionFile, "utf8"), errBytes);

    // 2. Synchronous failure inside spawnForRecord (e.g. session/workers path blocked by a regular file)
    //    must roll back the in-memory record so no phantom idle worker remains!
    const blockedStore = new BotStore(join(root, "blocked-agent"));
    blockedStore.createBot({ id: "blk", name: "Blk", role: "Blocked spawn", cwd: workspace });
    const blockedBp = getSingleBotPaths(join(root, "blocked-agent"), "blk");
    writeFileSync(join(blockedBp.dir, "session"), "not-a-dir", "utf8");
    const blockedSup = new WorkerSupervisor({
      store: blockedStore,
      botId: "blk",
      notifier: { notify() {} },
      deliver() {},
      now: () => clockMs,
      spawnConfig: { piBin: fakeBin },
    });
    try {
      await assert.rejects(() => blockedSup.startWorker({ label: "phantom", prompt: "hi" }));
      assert.deepEqual(blockedSup.listRecords(), [], "failed startWorker must leave zero phantom records");
    } finally {
      await blockedSup.stopAll();
    }
  } finally {
    await sup.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("interrupted workers on stopAll() and unclean crash: durable status, delivery rollback, once-per-interruption startup surfacing, clearing on resume/stop/delete, and .jsonl preservation", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d4-interrupted-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "orch", name: "Orch", role: "Handles reload recovery", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "orch");

  const DAY = 24 * 60 * 60 * 1000;
  let clockMs = Date.parse("2026-12-08T10:00:00.000Z");

  const sup1 = new WorkerSupervisor({
    store,
    botId: "orch",
    notifier: { notify() {} },
    deliver() {},
    now: () => clockMs,
    spawnConfig: { piBin: fakeBin },
  });

  try {
    const wWork = await sup1.startWorker({ label: "active-build", prompt: "STAY_QUIET" });
    await waitUntil(() => sup1.getRecord(wWork.workerId)?.status === "working", 4000);

    const wWait = await sup1.startWorker({ label: "deploy-prompt", prompt: "ASK_SELECT" });
    await waitUntil(() => sup1.getRecord(wWait.workerId)?.status === "waiting_input", 4000);

    const wIdle = await sup1.startWorker({ label: "done-idle", prompt: "hello" });
    await waitUntil(() => sup1.getRecord(wIdle.workerId)?.status === "idle", 4000);

    const wStopped = await sup1.startWorker({ label: "manual-stop", prompt: "hello" });
    await waitUntil(() => sup1.getRecord(wStopped.workerId)?.status === "idle", 4000);
    await sup1.stopWorker(wStopped.workerId);

    const wErr = await sup1.startWorker({ label: "errored-job", prompt: "PROVIDER_ERR" });
    await waitUntil(() => sup1.getRecord(wErr.workerId)?.status === "error", 4000);

    const bytesBefore = new Map<string, string>(
      [wWork, wWait, wIdle, wStopped, wErr].map((w) => [w.sessionFile, readFileSync(w.sessionFile, "utf8")]),
    );

    // 1. stopAll() marks ONLY working & waiting_input as interrupted; idle/stopped -> stopped, error -> error.
    await sup1.stopAll();
    const diskAfterStop = JSON.parse(readFileSync(bp.workersRegistry, "utf8")) as {
      workers: Array<Record<string, unknown>>;
    };
    const byId = new Map(diskAfterStop.workers.map((w) => [String(w.workerId), w]));
    assert.equal(byId.get(wWork.workerId)?.status, "interrupted");
    assert.equal(byId.get(wWork.workerId)?.interruptedFrom, "working");
    assert.equal("interruptedNotified" in (byId.get(wWork.workerId) ?? {}), false, "unnotified must be absent on disk");
    assert.equal(byId.get(wWait.workerId)?.status, "interrupted");
    assert.equal(byId.get(wWait.workerId)?.interruptedFrom, "waiting_input");
    assert.equal("pendingDialog" in (byId.get(wWait.workerId) ?? {}), false);
    assert.equal("interruptedNotified" in (byId.get(wWait.workerId) ?? {}), false);
    assert.equal(byId.get(wIdle.workerId)?.status, "stopped");
    assert.equal("interruptedFrom" in (byId.get(wIdle.workerId) ?? {}), false);
    assert.equal(byId.get(wStopped.workerId)?.status, "stopped");
    assert.equal("interruptedFrom" in (byId.get(wStopped.workerId) ?? {}), false);
    assert.equal(byId.get(wErr.workerId)?.status, "error");
    assert.equal("interruptedFrom" in (byId.get(wErr.workerId) ?? {}), false);

    // 2. Delivery failure (false or synchronous throw) rolls back interruptedNotified so recovery is never lost!
    const supFalse = new WorkerSupervisor({
      store,
      botId: "orch",
      notifier: { notify() {} },
      deliver: () => false,
      now: () => clockMs,
      spawnConfig: { piBin: fakeBin },
    });
    supFalse.startMonitoring();
    await new Promise((r) => setTimeout(r, 40));
    await supFalse.stopAll();
    const diskAfterFalse = JSON.parse(readFileSync(bp.workersRegistry, "utf8")) as {
      workers: Array<Record<string, unknown>>;
    };
    assert.equal(
      "interruptedNotified" in (diskAfterFalse.workers.find((w) => w.workerId === wWork.workerId) ?? {}),
      false,
      "deliver() returning false must roll back interruptedNotified",
    );

    const supThrow = new WorkerSupervisor({
      store,
      botId: "orch",
      notifier: { notify() {} },
      deliver: () => {
        throw new Error("transient delivery boom");
      },
      now: () => clockMs,
      spawnConfig: { piBin: fakeBin },
    });
    supThrow.startMonitoring();
    await new Promise((r) => setTimeout(r, 40));
    await supThrow.stopAll();
    const diskAfterThrow = JSON.parse(readFileSync(bp.workersRegistry, "utf8")) as {
      workers: Array<Record<string, unknown>>;
    };
    assert.equal(
      "interruptedNotified" in (diskAfterThrow.workers.find((w) => w.workerId === wWork.workerId) ?? {}),
      false,
      "deliver() throwing must roll back interruptedNotified",
    );

    // 3. Fresh supervisor startup surfaces interrupted workers ONCE (UI warning + single concise message, zero blind resume).
    const notices2: Array<{ level: string; text: string }> = [];
    const delivered2: string[] = [];
    const sup2 = new WorkerSupervisor({
      store,
      botId: "orch",
      notifier: { notify() {} },
      onNotify: (level, text) => notices2.push({ level, text }),
      deliver: (text) => {
        delivered2.push(text);
        return true;
      },
      now: () => clockMs,
      spawnConfig: { piBin: fakeBin },
    });
    sup2.startMonitoring();
    await waitUntil(() => delivered2.length === 1, 2000);
    assert.equal(sup2.workerCounts().live, 0, "must never blind-auto-resume interrupted workers");
    assert.equal(sup2.workerCounts().interrupted, 2);
    assert.equal(notices2.filter((n) => n.level === "warning").length, 1);
    assert.match(notices2[0]!.text, new RegExp(wWork.workerId));
    assert.match(notices2[0]!.text, /active-build/);
    assert.match(notices2[0]!.text, new RegExp(wWait.workerId));
    assert.match(notices2[0]!.text, /deploy-prompt/);
    assert.doesNotMatch(notices2[0]!.text, new RegExp(`${wIdle.workerId}|${wStopped.workerId}|${wErr.workerId}`));

    assert.equal(delivered2.length, 1);
    assert.match(delivered2[0]!, new RegExp(wWork.workerId));
    assert.match(delivered2[0]!, /was working/);
    assert.match(delivered2[0]!, new RegExp(wWait.workerId));
    assert.match(delivered2[0]!, /was waiting_input/);
    assert.doesNotMatch(delivered2[0]!, new RegExp(`${wIdle.workerId}|${wStopped.workerId}|${wErr.workerId}`));
    assert.doesNotMatch(delivered2[0]!, /\.jsonl/, "bot startup message omits raw filesystem paths");

    const diskAfterNotify = JSON.parse(readFileSync(bp.workersRegistry, "utf8")) as {
      workers: Array<Record<string, unknown>>;
    };
    assert.equal(diskAfterNotify.workers.find((w) => w.workerId === wWork.workerId)?.interruptedNotified, true);
    assert.equal(diskAfterNotify.workers.find((w) => w.workerId === wWait.workerId)?.interruptedNotified, true);
    await sup2.stopAll();

    // 4. Subsequent restart before resume produces ZERO duplicate notices/messages, while keeping status="interrupted".
    const notices3: Array<{ level: string; text: string }> = [];
    const delivered3: string[] = [];
    const sup3 = new WorkerSupervisor({
      store,
      botId: "orch",
      notifier: { notify() {} },
      onNotify: (level, text) => notices3.push({ level, text }),
      deliver: (text) => {
        delivered3.push(text);
        return true;
      },
      now: () => clockMs,
      spawnConfig: { piBin: fakeBin },
    });
    sup3.startMonitoring();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(notices3.length, 0, "already-notified interrupted workers must not re-spam UI notice on 2nd reload");
    assert.equal(delivered3.length, 0, "already-notified interrupted workers must not re-spam bot on 2nd reload");
    assert.equal(sup3.getRecord(wWork.workerId)?.status, "interrupted");
    assert.equal(sup3.getRecord(wWait.workerId)?.status, "interrupted");

    // 5. Clearing interrupted state: manual stop -> stopped, resume -> working, re-interruption surfaces again, delete unlinks.
    await sup3.stopWorker(wWait.workerId);
    assert.equal(sup3.getRecord(wWait.workerId)?.status, "stopped");
    const diskAfterManualStop = JSON.parse(readFileSync(bp.workersRegistry, "utf8")) as {
      workers: Array<Record<string, unknown>>;
    };
    const stoppedWait = diskAfterManualStop.workers.find((w) => w.workerId === wWait.workerId)!;
    assert.equal(stoppedWait.status, "stopped");
    assert.equal("interruptedFrom" in stoppedWait, false);
    assert.equal("interruptedNotified" in stoppedWait, false);

    await sup3.resumeWorker(wWork.workerId, "STAY_QUIET");
    await waitUntil(() => sup3.getRecord(wWork.workerId)?.status === "working", 4000);
    assert.equal(sup3.getRecord(wWork.workerId)?.interruptedFrom, undefined);
    assert.equal(sup3.getRecord(wWork.workerId)?.interruptedNotified, undefined);

    // Interrupting the resumed worker a second time MUST surface once on the next startup!
    await sup3.stopAll();
    const delivered4: string[] = [];
    const sup4 = new WorkerSupervisor({
      store,
      botId: "orch",
      notifier: { notify() {} },
      deliver: (text) => {
        delivered4.push(text);
        return true;
      },
      now: () => clockMs,
      spawnConfig: { piBin: fakeBin },
    });
    sup4.startMonitoring();
    await waitUntil(() => delivered4.length === 1, 2000);
    assert.match(delivered4[0]!, new RegExp(wWork.workerId));
    assert.doesNotMatch(delivered4[0]!, new RegExp(wWait.workerId));

    // Delete/unlink an interrupted worker cleanly without touching .jsonl!
    const wWorkBytesBeforeDelete = readFileSync(wWork.sessionFile, "utf8");
    await sup4.deleteWorker(wWork.workerId);
    assert.equal(sup4.getRecord(wWork.workerId), undefined);
    assert.equal(readFileSync(wWork.sessionFile, "utf8"), wWorkBytesBeforeDelete, "deleteWorker must preserve .jsonl");
    await sup4.stopAll();

    // Every original worker's .jsonl file remains on disk!
    for (const [file] of bytesBefore) {
      assert.equal(existsSync(file), true, `${file} must never be deleted (INV-G2)`);
    }

    // 6. Unclean crash recovery (raw working/waiting_input/idle on disk) + 3d stale interrupted auto-unlink.
    const crashWorkFile = join(bp.workersDir, "w-crashwork.jsonl");
    const crashWaitFile = join(bp.workersDir, "w-crashwait.jsonl");
    const crashIdleFile = join(bp.workersDir, "w-crashidle.jsonl");
    const staleIntFile = join(bp.workersDir, "w-staleint.jsonl");
    for (const f of [crashWorkFile, crashWaitFile, crashIdleFile, staleIntFile]) {
      writeFileSync(f, `{"type":"session","version":3,"id":"${f}"}\n`, "utf8");
    }
    const isoNow = new Date(clockMs).toISOString();
    const iso4dAgo = new Date(clockMs - 4 * DAY).toISOString();
    writeJsonAtomic(bp.workersRegistry, {
      schemaVersion: 1,
      workers: [
        { schemaVersion: 1, workerId: "w-crashwork", label: "crashed-work", cwd: workspace, sessionFile: crashWorkFile, status: "working", createdAt: isoNow, updatedAt: isoNow, lastActivityAt: isoNow },
        { schemaVersion: 1, workerId: "w-crashwait", label: "crashed-wait", cwd: workspace, sessionFile: crashWaitFile, status: "waiting_input", createdAt: isoNow, updatedAt: isoNow, lastActivityAt: isoNow },
        { schemaVersion: 1, workerId: "w-crashidle", label: "crashed-idle", cwd: workspace, sessionFile: crashIdleFile, status: "idle", createdAt: isoNow, updatedAt: isoNow, lastActivityAt: isoNow },
        { schemaVersion: 1, workerId: "w-staleint", label: "old-interrupted", cwd: workspace, sessionFile: staleIntFile, status: "interrupted", interruptedFrom: "working", createdAt: iso4dAgo, updatedAt: iso4dAgo, lastActivityAt: iso4dAgo },
      ],
    });

    const offlineRead = readWorkerRecords(store, "orch", { isBotLive: false, now: () => clockMs });
    assert.deepEqual(
      offlineRead.map((w) => ({ id: w.workerId, status: w.status, from: w.interruptedFrom })),
      [
        { id: "w-crashwork", status: "interrupted", from: "working" },
        { id: "w-crashwait", status: "interrupted", from: "waiting_input" },
        { id: "w-crashidle", status: "stopped", from: undefined },
      ],
    );
    assert.equal(existsSync(staleIntFile), true, "stale interrupted .jsonl preserved on disk");
  } finally {
    await sup1.stopAll().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test("real-Pi session dispose() -> fresh session_start surfaces interrupted worker once, labels bot_session list & footer badge, and stays silent for stopped-only bots", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d4-reload-e2e-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "ops", name: "Ops", role: "Coordinator", cwd: workspace });
  store.createBot({ id: "calm", name: "Calm", role: "Stopped-only bot", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "ops");
  const calmBp = getSingleBotPaths(agentDir, "calm");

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

  let wActiveId = "";
  let wStoppedId = "";
  let activeFile = "";
  let activeBytes = "";
  try {
    assert.ok(sup1);
    const wActive = await sup1!.startWorker({ label: "migration-job", prompt: "STAY_QUIET" });
    await waitUntil(() => sup1!.getRecord(wActive.workerId)?.status === "working", 4000);
    const wStopped = await sup1!.startWorker({ label: "finished-job", prompt: "hello" });
    await waitUntil(() => sup1!.getRecord(wStopped.workerId)?.status === "idle", 4000);
    await sup1!.stopWorker(wStopped.workerId);
    wActiveId = wActive.workerId;
    wStoppedId = wStopped.workerId;
    activeFile = wActive.sessionFile;
    activeBytes = readFileSync(activeFile, "utf8");
  } finally {
    // Full real-Pi runtime.dispose() triggers session_shutdown -> teardownActiveBot -> stopAll()!
    await h1.dispose();
  }

  let listOutput = "";
  let askedList = false;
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
    replies: (ctx) => {
      const last = (ctx.messages as any[]).at(-1);
      if (last?.role === "toolResult") {
        listOutput = textOf(last.content);
        return { kind: "text", text: "listed" };
      }
      if (last?.role === "user" && textOf(last.content) === "List workers" && !askedList) {
        askedList = true;
        return { kind: "tool", name: "bot_session", args: { action: "list" } };
      }
      return { kind: "text", text: "noted interrupted worker" };
    },
  });

  try {
    // Startup warning notice + footer status badge + single bot follow-up turn!
    assert.ok(
      h2.notices.some((n) => n.level === "warning" && n.text.includes(wActiveId) && n.text.includes("migration-job")),
      "session_start emits warning UI notice naming interrupted worker",
    );
    assert.match(h2.statuses.get(STATUS_KEY) ?? "", /1 interrupted/, "footer badge surfaces interrupted count");
    await waitUntil(() => h2.calls.length >= 1, 3000);
    await h2.session().waitForIdle();
    const startupUserText = textOf((h2.calls[0]!.context.messages as any[]).at(-1)?.content);
    assert.match(startupUserText, new RegExp(wActiveId));
    assert.match(startupUserText, /migration-job/);
    assert.doesNotMatch(startupUserText, new RegExp(wStoppedId));
    assert.equal(sup2!.workerCounts().live, 0, "startup notification never auto-resumes worker");

    // bot_session list clearly labels interrupted ahead of stopped!
    await h2.prompt("List workers");
    assert.match(listOutput, new RegExp(`${wActiveId}.*\\[interrupted; was working\\]`));
    assert.match(listOutput, new RegExp(`${wStoppedId}.*\\[stopped\\]`));
    assert.ok(listOutput.indexOf(wActiveId) < listOutput.indexOf(wStoppedId), "interrupted sorts ahead of stopped");
    assert.equal(readFileSync(activeFile, "utf8"), activeBytes, ".jsonl untouched across dispose + restart");
  } finally {
    await h2.dispose();
  }

  // Second restart (h3) without resuming: zero repeat warning notice and zero repeat bot turn!
  const h3 = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: { triggerTickMs: 60_000, workerSpawnConfig: { piBin: fakeBin } },
  });
  try {
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(h3.notices.filter((n) => n.level === "warning" && /interrupted/i.test(n.text)).length, 0);
    assert.equal(h3.calls.length, 0, "no repeat startup turn on 2nd reload for already-notified interruption");
  } finally {
    await h3.dispose();
  }

  // Negative case: stopped-only bot emits zero interruption notices or turns on startup!
  mkdirSync(calmBp.workersDir, { recursive: true });
  const calmFile = join(calmBp.workersDir, "w-calm001.jsonl");
  writeFileSync(calmFile, `{"type":"session","version":3,"id":"calm"}\n`, "utf8");
  const nowIso = new Date().toISOString();
  writeJsonAtomic(calmBp.workersRegistry, {
    schemaVersion: 1,
    workers: [
      { schemaVersion: 1, workerId: "w-calm001", label: "done", cwd: workspace, sessionFile: calmFile, status: "stopped", createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso },
    ],
  });
  const hCalm = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: calmBp.session,
    overrides: { triggerTickMs: 60_000, workerSpawnConfig: { piBin: fakeBin } },
  });
  try {
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(hCalm.notices.filter((n) => n.level === "warning").length, 0);
    assert.equal(hCalm.calls.length, 0);
    assert.equal(hCalm.statuses.get(STATUS_KEY), "bot:Calm");
  } finally {
    await hCalm.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("fresh-look repairs: stopAll() rolls back unsettled async startup delivery and rejects concurrent start/send/resume without leaking processes", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d4-fl-repairs-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "orch", name: "Orch", role: "Race checks", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "orch");

  // 1. Pending async startup deliver() when stopAll() runs before Promise settles MUST roll back interruptedNotified
  //    even if the Promise later resolves true after shutdown!
  const supSetup = new WorkerSupervisor({
    store,
    botId: "orch",
    notifier: { notify() {} },
    deliver: () => true,
    spawnConfig: { piBin: fakeBin, extraEnv: { FAKE_RPC_WRITE_PID: "1" } },
  });
  let workerId = "";
  let workerSessionFile = "";
  try {
    const w = await supSetup.startWorker({ label: "async-race", prompt: "STAY_QUIET" });
    await waitUntil(() => supSetup.getRecord(w.workerId)?.status === "working", 4000);
    workerId = w.workerId;
    workerSessionFile = w.sessionFile;

    // 2. Concurrent resumeWorker / sendToWorker racing with stopAll() MUST reject cleanly and NEVER spawn a new child!
    const pidsBeforeShutdown = readPidsForSession(workerSessionFile).length;
    const stopPromise = supSetup.stopAll();
    await assert.rejects(() => supSetup.resumeWorker(workerId, "late resume"), /shut down/i);
    await assert.rejects(() => supSetup.sendToWorker(workerId, "late send"), /shut down/i);
    await assert.rejects(() => supSetup.startWorker({ label: "late-start", prompt: "hi" }), /shut down/i);
    await stopPromise;
    assert.equal(
      readPidsForSession(workerSessionFile).length,
      pidsBeforeShutdown,
      "concurrent resume/send during stopAll must never spawn a leaked child process",
    );
    const diskAfterRace = JSON.parse(readFileSync(bp.workersRegistry, "utf8")) as {
      workers: Array<Record<string, unknown>>;
    };
    assert.equal(diskAfterRace.workers.find((w) => w.workerId === workerId)?.status, "interrupted");

    // Now boot fresh supervisor with an unsettled async deliver() Promise, and call stopAll() before it settles!
    let resolveDelivery!: (value: boolean) => void;
    let deliveryStarted = false;
    const supAsync = new WorkerSupervisor({
      store,
      botId: "orch",
      notifier: { notify() {} },
      deliver: () => {
        deliveryStarted = true;
        return new Promise<boolean>((resolve) => {
          resolveDelivery = resolve;
        });
      },
      spawnConfig: { piBin: fakeBin },
    });
    supAsync.startMonitoring();
    await waitUntil(() => deliveryStarted, 2000);
    await supAsync.stopAll();
    // Late resolution after stopAll() must NOT re-mark or keep interruptedNotified!
    resolveDelivery(true);
    await new Promise((r) => setTimeout(r, 30));

    const diskAfterAsyncAbort = JSON.parse(readFileSync(bp.workersRegistry, "utf8")) as {
      workers: Array<Record<string, unknown>>;
    };
    const recAfterAsyncAbort = diskAfterAsyncAbort.workers.find((w) => w.workerId === workerId);
    assert.equal(recAfterAsyncAbort?.status, "interrupted");
    assert.equal(
      "interruptedNotified" in (recAfterAsyncAbort ?? {}),
      false,
      "stopAll() during unsettled async startup delivery must roll back interruptedNotified",
    );
  } finally {
    await supSetup.stopAll().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

// Invariant (docs/adr/20261208-hand-off-live-bot-workers-across-reload.md): parked child processes
// keep their OS PID and buffer stdout frames losslessly until the successor supervisor claims them.
test("reload handoff (real Pi AgentSession.reload): live workers keep identical PIDs, preserve pending dialogs, buffer mid-reload event for new closure, render accurately in /bots, and handle subsequent send/done", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d4-reload-handoff-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "orch", name: "Orch", role: "Reload continuity", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "orch");

  // Seed one historical already-notified interrupted worker to verify it does not re-notify on reload.
  mkdirSync(bp.workersDir, { recursive: true });
  const histFile = join(bp.workersDir, "w-histint.jsonl");
  writeFileSync(histFile, `{"type":"session","version":3,"id":"w-histint"}\n`, "utf8");
  const isoNow = new Date().toISOString();
  writeJsonAtomic(bp.workersRegistry, {
    schemaVersion: 1,
    workers: [
      {
        schemaVersion: 1,
        workerId: "w-histint",
        label: "old-crash",
        cwd: workspace,
        sessionFile: histFile,
        status: "interrupted",
        interruptedFrom: "working",
        interruptedNotified: true,
        createdAt: isoNow,
        updatedAt: isoNow,
        lastActivityAt: isoNow,
      },
    ],
  });

  let currentSup: WorkerSupervisor | undefined;
  let capturedBotsWorkersView = "";

  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      triggerTickMs: 60_000,
      workerSpawnConfig: { piBin: fakeBin, extraEnv: { FAKE_RPC_WRITE_PID: "1", FAKE_RPC_CTRL: "1" } },
      onWorkers: (s) => {
        if (s) currentSup = s;
      },
    },
    ui: {
      onCustom: async (factory) => {
        const fakeTui = { terminal: { rows: 32, columns: 100 }, requestRender() {} };
        const fakeTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
        await new Promise<void>((resolvePanel) => {
          const panel = factory(fakeTui, fakeTheme, {}, () => resolvePanel()) as BotsPanel;
          panel.handleInput("w");
          capturedBotsWorkersView = panel.render(100).join("\n");
          panel.handleInput("\x1b");
          panel.handleInput("\x1b");
        });
      },
    },
  });

  try {
    assert.ok(currentSup);
    const supBefore = currentSup!;
    const wGap = await supBefore.startWorker({ label: "gap-completer", prompt: "STAY_QUIET" });
    const wStillWorking = await supBefore.startWorker({ label: "still-running", prompt: "STAY_QUIET" });
    const wWaiting = await supBefore.startWorker({ label: "waiting-dlg", prompt: "ASK_SELECT" });
    const wIdle = await supBefore.startWorker({ label: "warm-idle", prompt: "quick" });

    await waitUntil(
      () =>
        supBefore.getRecord(wGap.workerId)?.status === "working" &&
        supBefore.getRecord(wStillWorking.workerId)?.status === "working" &&
        supBefore.getRecord(wWaiting.workerId)?.status === "waiting_input" &&
        supBefore.getRecord(wIdle.workerId)?.status === "idle",
      5000,
    );
    await h.session().waitForIdle();

    const pidGap = readPidsForSession(wGap.sessionFile)[0]!;
    const pidWorking = readPidsForSession(wStillWorking.sessionFile)[0]!;
    const pidWaiting = readPidsForSession(wWaiting.sessionFile)[0]!;
    const pidIdle = readPidsForSession(wIdle.sessionFile)[0]!;
    const jsonlBefore = readFileSync(wStillWorking.sessionFile, "utf8");
    const handoffKey = createReloadHandoffKey(agentDir, "orch", bp.session);

    const callsBeforeReload = h.calls.length;
    const noticesBeforeReload = h.notices.length;

    let pidAliveDuringGap = false;
    let handoffRegisteredDuringGap = false;
    let lockRefusedDuringGap = false;
    await h.session().reload({
      beforeSessionStart: async () => {
        pidAliveDuringGap =
          isPidAlive(pidGap) && isPidAlive(pidWorking) && isPidAlive(pidWaiting) && isPidAlive(pidIdle);
        const globalMap = (globalThis as Record<symbol, unknown>)[RELOAD_HANDOFF_SYMBOL] as Map<string, unknown> | undefined;
        handoffRegisteredDuringGap = Boolean(globalMap instanceof Map && globalMap.has(handoffKey));
        const competitor = new BotLockManager({ instanceId: "competing-tab" });
        lockRefusedDuringGap = !competitor.acquire(bp.lock).ok;
        assert.equal(pidAliveDuringGap, true, "child processes MUST stay alive during /reload gap");
        writeFileSync(`${wGap.sessionFile}.ctrl`, "DONE:GAP_FINISHED_OK\n", "utf8");
        await waitUntil(() => existsSync(`${wGap.sessionFile}.ctrl.ack`), 3000);
        await new Promise((r) => setTimeout(r, 40));
      },
    });

    assert.equal(handoffRegisteredDuringGap, true, "handoff bundle parked on Symbol.for('pi-bots:reload-handoff') under normalized key");
    assert.equal(lockRefusedDuringGap, true, "bot .lock MUST stay held during /reload gap so another tab cannot steal it");
    assert.equal(getReloadHandoffRegistry().has(handoffKey), false, "handoff removed atomically on reclaim");
    assert.ok(currentSup && currentSup !== supBefore, "reloaded extension instantiates fresh WorkerSupervisor");

    // All 4 live workers preserved identical OS PIDs without respawning!
    assert.deepEqual(readPidsForSession(wGap.sessionFile), [pidGap]);
    assert.deepEqual(readPidsForSession(wStillWorking.sessionFile), [pidWorking]);
    assert.deepEqual(readPidsForSession(wWaiting.sessionFile), [pidWaiting]);
    assert.deepEqual(readPidsForSession(wIdle.sessionFile), [pidIdle]);
    assert.equal(isPidAlive(pidGap), true);
    assert.equal(isPidAlive(pidWorking), true);
    assert.equal(isPidAlive(pidWaiting), true);
    assert.equal(isPidAlive(pidIdle), true);

    // Zero interrupted notifications; states accurately reflect pre-reload + buffered gap transition.
    assert.equal(
      h.notices.slice(noticesBeforeReload).filter((n) => /interrupted/i.test(n.text)).length,
      0,
      "successful /reload handoff must emit zero interrupted notifications",
    );
    assert.equal(currentSup!.getRecord(wGap.workerId)?.status, "idle");
    assert.equal(currentSup!.getRecord(wGap.workerId)?.lastAssistantText, "GAP_FINISHED_OK");
    assert.equal(currentSup!.getRecord(wStillWorking.workerId)?.status, "working");
    assert.equal(currentSup!.getRecord(wWaiting.workerId)?.status, "waiting_input");
    assert.equal(currentSup!.getRecord(wWaiting.workerId)?.pendingDialog?.requestId, "dlg-1");
    assert.equal(currentSup!.getRecord(wIdle.workerId)?.status, "idle");
    assert.equal(currentSup!.getRecord("w-histint")?.status, "interrupted");
    assert.match(h.statuses.get(STATUS_KEY) ?? "", /2 active \(1in|1 input\)/, "footer badge shows accurate live counts right after reclaim");

    // Buffered gap event flushes to the NEW extension closure!
    await waitUntil(
      () =>
        h.calls
          .slice(callsBeforeReload)
          .some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("GAP_FINISHED_OK")),
      4000,
    );
    await h.session().waitForIdle();

    // Operator opens /bots post-reload -> Workers tab accurately renders live working, waiting_input,
    // idle, and historical interrupted workers with zero false interruption copy on live workers!
    await h.prompt("/bots");
    assert.match(capturedBotsWorkersView, /still-running/);
    assert.match(capturedBotsWorkersView, /waiting-dlg/);
    assert.match(capturedBotsWorkersView, /gap-completer/);
    assert.match(capturedBotsWorkersView, /old-crash/);
    assert.match(capturedBotsWorkersView, /2 active/);
    assert.match(capturedBotsWorkersView, /1 interrupted/);
    assert.doesNotMatch(capturedBotsWorkersView, /still-running.*interrupted|waiting-dlg.*interrupted/);

    // Pending dialog from before reload remains answerable post-reload on the exact same PID!
    await currentSup!.respondToDialog(wWaiting.workerId, "dlg-1", { value: "prod" });
    await waitUntil(() => currentSup!.getRecord(wWaiting.workerId)?.status === "idle", 4000);
    assert.match(currentSup!.getRecord(wWaiting.workerId)?.lastAssistantText ?? "", /"value":"prod"/);
    assert.deepEqual(readPidsForSession(wWaiting.sessionFile), [pidWaiting]);

    // Subsequent send/done flows cleanly through the NEW extension closure using the SAME child PID!
    const callsBeforeSend = h.calls.length;
    await currentSup!.sendToWorker(wGap.workerId, "POST_RELOAD_TURN");
    await waitUntil(
      () =>
        currentSup!.getRecord(wGap.workerId)?.status === "idle" &&
        currentSup!.getRecord(wGap.workerId)?.lastAssistantText === "ECHO:POST_RELOAD_TURN",
      4000,
    );
    await waitUntil(
      () =>
        h.calls
          .slice(callsBeforeSend)
          .some((c) => textOf((c.context.messages as any[]).at(-1)?.content).includes("ECHO:POST_RELOAD_TURN")),
      4000,
    );
    assert.deepEqual(readPidsForSession(wGap.sessionFile), [pidGap]);
    assert.equal(readFileSync(wStillWorking.sessionFile, "utf8"), jsonlBefore, "working worker .jsonl preserved verbatim");
  } finally {
    await h.dispose().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

/** Minimal deterministic extension-lifecycle harness for two-closure reload/shutdown/fallback isolation tests. */
function createReloadTestClosure(opts: {
  agentDir: string;
  sessionFile: string;
  cwd: string;
  overrides?: Omit<BotsOverrides, "agentDir" | "notifier" | "onNotify">;
}) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => Promise<void> | void>>();
  let invalidated = false;
  const staleCalls: string[] = [];
  const delivered: string[] = [];
  const notices: Array<{ level: string; text: string }> = [];
  const desktopAlerts: Array<{ title: string; body: string }> = [];
  const statuses: Array<string | undefined> = [];
  let supervisor: WorkerSupervisor | undefined;

  const pi = {
    on(event: string, fn: (event: any, ctx: any) => Promise<void> | void) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {};
    },
    registerTool() {},
    registerCommand() {},
    sendUserMessage(text: string) {
      if (invalidated) {
        staleCalls.push(`sendUserMessage:${text.slice(0, 60)}`);
        throw new Error("Stale invalidated pi.sendUserMessage called after reload!");
      }
      delivered.push(text);
    },
    setModel: async () => true,
    setThinkingLevel() {},
    getAllTools: () => [],
    events: { on() {}, emit() {} },
  };

  const ctx = {
    hasUI: true,
    cwd: opts.cwd,
    sessionManager: {
      getSessionFile: () => opts.sessionFile,
      getCwd: () => opts.cwd,
    },
    modelRegistry: { find: () => undefined },
    ui: {
      notify(text: string, level = "info") {
        if (invalidated) {
          staleCalls.push(`ui.notify:${level}:${text.slice(0, 60)}`);
          throw new Error("Stale invalidated ctx.ui.notify called after reload!");
        }
        notices.push({ level, text });
      },
      setStatus(_key: string, text: string | undefined) {
        if (invalidated) {
          staleCalls.push(`ui.setStatus:${String(text)}`);
          return;
        }
        statuses.push(text);
      },
    },
  };

  const notifier = {
    notify(title: string, body: string) {
      if (invalidated) {
        staleCalls.push(`notifier:${title}:${body.slice(0, 60)}`);
        throw new Error("Stale invalidated notifier.notify called after reload!");
      }
      desktopAlerts.push({ title, body });
    },
  };

  activate(pi as any, {
    isWorker: false,
    triggerTickMs: 60_000,
    inboxPollMs: 60_000,
    ...opts.overrides,
    agentDir: opts.agentDir,
    notifier,
    onNotify: (level, text) => {
      if (invalidated) {
        staleCalls.push(`onNotify:${level}:${text.slice(0, 60)}`);
      }
    },
    onWorkers: (s) => {
      if (s) supervisor = s;
    },
  });

  const emit = async (eventName: string, eventPayload: any) => {
    for (const fn of handlers.get(eventName) ?? []) {
      await fn(eventPayload, ctx);
    }
  };

  return {
    get supervisor() {
      return supervisor;
    },
    delivered,
    notices,
    desktopAlerts,
    statuses,
    staleCalls,
    async start(reason: "startup" | "reload" = "startup") {
      await emit("session_start", { type: "session_start", reason });
    },
    async shutdown(reason?: string) {
      await emit("session_shutdown", reason === undefined ? { type: "session_shutdown" } : { type: "session_shutdown", reason });
      invalidated = true;
    },
  };
}

test("reload handoff two-closure isolation: buffers needs_input, crash/problem, split UTF-8 chunk, and rapid double reload with zero stale old-closure calls", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d4-reload-isolation-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "orch", name: "Orch", role: "Isolation checks", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "orch");
  const spawnCfg = { piBin: fakeBin, extraEnv: { FAKE_RPC_WRITE_PID: "1", FAKE_RPC_CTRL: "1" } };

  const c1 = createReloadTestClosure({ agentDir, sessionFile: bp.session, cwd: workspace, overrides: { workerSpawnConfig: spawnCfg } });
  const c2 = createReloadTestClosure({ agentDir, sessionFile: bp.session, cwd: workspace, overrides: { workerSpawnConfig: spawnCfg } });
  const c3 = createReloadTestClosure({ agentDir, sessionFile: bp.session, cwd: workspace, overrides: { workerSpawnConfig: spawnCfg } });

  try {
    await c1.start("startup");
    assert.ok(c1.supervisor);
    const wDlg = await c1.supervisor!.startWorker({ label: "gap-dlg", prompt: "STAY_QUIET" });
    const wCrash = await c1.supervisor!.startWorker({ label: "gap-crash", prompt: "STAY_QUIET" });
    const wSplit = await c1.supervisor!.startWorker({ label: "gap-split", prompt: "STAY_QUIET" });
    const wDouble = await c1.supervisor!.startWorker({ label: "gap-double", prompt: "STAY_QUIET" });

    await waitUntil(
      () =>
        c1.supervisor!.getRecord(wDlg.workerId)?.status === "working" &&
        c1.supervisor!.getRecord(wCrash.workerId)?.status === "working" &&
        c1.supervisor!.getRecord(wSplit.workerId)?.status === "working" &&
        c1.supervisor!.getRecord(wDouble.workerId)?.status === "working",
      5000,
    );
    const pidDlg = readPidsForSession(wDlg.sessionFile)[0]!;
    const pidSplit = readPidsForSession(wSplit.sessionFile)[0]!;
    const pidDouble = readPidsForSession(wDouble.sessionFile)[0]!;

    // Emit FIRST half of a multi-byte UTF-8 JSONL frame BEFORE reload!
    writeFileSync(`${wSplit.sessionFile}.ctrl`, "SPLIT_UTF8_PART1\n", "utf8");
    await waitUntil(() => existsSync(`${wSplit.sessionFile}.ctrl.ack`), 3000);
    rmSync(`${wSplit.sessionFile}.ctrl.ack`, { force: true });
    await new Promise((r) => setTimeout(r, 30));

    // Reload #1: shut down c1 with reason="reload" (invalidates c1 completely!).
    await c1.shutdown("reload");

    // Emit needs_input, unexpected crash, UTF-8 second half, and DONE during the parked gap!
    writeFileSync(`${wDlg.sessionFile}.ctrl`, "ASK_SELECT:dlg-gap\n", "utf8");
    writeFileSync(`${wCrash.sessionFile}.ctrl`, "CRASH_NOW\n", "utf8");
    writeFileSync(`${wSplit.sessionFile}.ctrl`, "SPLIT_UTF8_PART2\n", "utf8");
    writeFileSync(`${wDouble.sessionFile}.ctrl`, "DONE:DOUBLE_RELOAD_SURVIVED\n", "utf8");
    await waitUntil(
      () =>
        existsSync(`${wDlg.sessionFile}.ctrl.ack`) &&
        existsSync(`${wCrash.sessionFile}.ctrl.ack`) &&
        existsSync(`${wSplit.sessionFile}.ctrl.ack`) &&
        existsSync(`${wDouble.sessionFile}.ctrl.ack`),
      4000,
    );
    await new Promise((r) => setTimeout(r, 50));

    // ZERO stale callbacks invoked on invalidated c1!
    assert.deepEqual(c1.staleCalls, [], "invalidated closure #1 must NEVER be called during reload gap");

    // Rapid double reload: c2 reclaims AND IMMEDIATELY reloads into c3 BEFORE setTimeout(0) flushes!
    await c2.start("reload");
    assert.ok(c2.supervisor);
    assert.equal(c2.supervisor!.getRecord(wDlg.workerId)?.status, "waiting_input");
    assert.equal(c2.supervisor!.getRecord(wCrash.workerId)?.status, "error");
    assert.equal(c2.supervisor!.getRecord(wSplit.workerId)?.lastAssistantText, "SPLIT_OK 🚀 DONE");
    assert.equal(c2.supervisor!.getRecord(wDouble.workerId)?.lastAssistantText, "DOUBLE_RELOAD_SURVIVED");

    await c2.shutdown("reload");
    await c3.start("reload");
    assert.ok(c3.supervisor);

    // Wait for deferred deliveries to flush into c3!
    await waitUntil(() => c3.delivered.length >= 4, 3000);
    assert.deepEqual(c1.staleCalls, [], "closure #1 stayed completely untouched");
    assert.deepEqual(c2.staleCalls, [], "closure #2 stayed completely untouched after rapid double reload");
    assert.equal(c2.delivered.length, 0, "rapid double reload carried buffered events forward without delivering to c2");

    // Verify all 4 events arrived cleanly in c3!
    assert.ok(c3.delivered.some((m) => m.includes("needs_input") && m.includes("dlg-gap")), "gap needs_input delivered to new closure");
    assert.ok(c3.delivered.some((m) => m.includes("problem") && m.includes("gap fatal worker crash")), "gap crash problem delivered to new closure");
    assert.ok(c3.delivered.some((m) => m.includes("SPLIT_OK 🚀 DONE")), "split multi-byte UTF-8 JSONL reassembled losslessly across reload");
    assert.ok(c3.delivered.some((m) => m.includes("DOUBLE_RELOAD_SURVIVED")), "rapid double reload flushed buffered DONE to final closure");
    assert.ok(c3.desktopAlerts.some((a) => a.title.includes("needs input")), "gap needs_input desktop alert delivered to new closure");
    assert.ok(c3.desktopAlerts.some((a) => a.title.includes("problem")), "gap crash desktop alert delivered to new closure");

    // Live surviving workers still have identical PIDs and accept commands through c3!
    assert.deepEqual(readPidsForSession(wDlg.sessionFile), [pidDlg]);
    assert.deepEqual(readPidsForSession(wSplit.sessionFile), [pidSplit]);
    assert.deepEqual(readPidsForSession(wDouble.sessionFile), [pidDouble]);
    await c3.supervisor!.respondToDialog(wDlg.workerId, "dlg-gap", { value: "staging" });
    await waitUntil(() => c3.delivered.some((m) => m.includes("ANSWERED:") && m.includes("staging")), 4000);
    assert.deepEqual(readPidsForSession(wDlg.sessionFile), [pidDlg]);
  } finally {
    await c3.shutdown("quit").catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test("reload handoff safety fallback timer: unreclaimed bundle runs stopAll() after TTL, kills children, marks active workers interrupted, releases lock, and preserves .jsonl", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d4-reload-fallback-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "orch", name: "Orch", role: "Fallback check", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "orch");
  const spawnCfg = { piBin: fakeBin, extraEnv: { FAKE_RPC_WRITE_PID: "1" } };
  const handoffKey = createReloadHandoffKey(agentDir, "orch", bp.session);

  const c1 = createReloadTestClosure({
    agentDir,
    sessionFile: bp.session,
    cwd: workspace,
    overrides: { workerSpawnConfig: spawnCfg, workerReloadHandoffTtlMs: 150 },
  });

  try {
    await c1.start("startup");
    const wWork = await c1.supervisor!.startWorker({ label: "fb-work", prompt: "STAY_QUIET" });
    const wWait = await c1.supervisor!.startWorker({ label: "fb-wait", prompt: "ASK_SELECT" });
    const wIdle = await c1.supervisor!.startWorker({ label: "fb-idle", prompt: "quick" });
    await waitUntil(
      () =>
        c1.supervisor!.getRecord(wWork.workerId)?.status === "working" &&
        c1.supervisor!.getRecord(wWait.workerId)?.status === "waiting_input" &&
        c1.supervisor!.getRecord(wIdle.workerId)?.status === "idle",
      5000,
    );
    const pidWork = readPidsForSession(wWork.sessionFile)[0]!;
    const pidWait = readPidsForSession(wWait.sessionFile)[0]!;
    const pidIdle = readPidsForSession(wIdle.sessionFile)[0]!;
    const workBytes = readFileSync(wWork.sessionFile, "utf8");
    const waitBytes = readFileSync(wWait.sessionFile, "utf8");
    const idleBytes = readFileSync(wIdle.sessionFile, "utf8");

    // Park via reload and deliberately DO NOT reclaim (simulates disabled extension or failed reload).
    await c1.shutdown("reload");

    // Immediately after reload shutdown (before 150ms TTL), workers and lock stay parked!
    assert.equal(isPidAlive(pidWork), true, "working child initially stays alive while parked");
    assert.equal(isPidAlive(pidWait), true, "waiting child initially stays alive while parked");
    assert.equal(isPidAlive(pidIdle), true, "idle child initially stays alive while parked");
    assert.equal(getReloadHandoffRegistry().has(handoffKey), true, "handoff parked in global registry");
    assert.equal(existsSync(bp.lock), true, "lock retained while parked");

    // Wait for safety fallback timer to expire and clean up everything!
    await waitUntil(
      () =>
        !isPidAlive(pidWork) &&
        !isPidAlive(pidWait) &&
        !isPidAlive(pidIdle) &&
        !existsSync(bp.lock) &&
        !getReloadHandoffRegistry().has(handoffKey),
      4000,
    );

    // Zero stale calls on old closure c1!
    assert.deepEqual(c1.staleCalls, [], "fallback must never invoke invalidated old closure callbacks");

    // Persisted workers.json accurately marks active workers interrupted and idle worker stopped!
    const disk = JSON.parse(readFileSync(bp.workersRegistry, "utf8")) as { workers: Array<Record<string, unknown>> };
    const byId = new Map(disk.workers.map((w) => [String(w.workerId), w]));
    assert.equal(byId.get(wWork.workerId)?.status, "interrupted");
    assert.equal(byId.get(wWork.workerId)?.interruptedFrom, "working");
    assert.equal("interruptedNotified" in (byId.get(wWork.workerId) ?? {}), false);
    assert.equal(byId.get(wWait.workerId)?.status, "interrupted");
    assert.equal(byId.get(wWait.workerId)?.interruptedFrom, "waiting_input");
    assert.equal("pendingDialog" in (byId.get(wWait.workerId) ?? {}), false);
    assert.equal(byId.get(wIdle.workerId)?.status, "stopped");

    // All .jsonl files strictly preserved!
    assert.equal(readFileSync(wWork.sessionFile, "utf8"), workBytes);
    assert.equal(readFileSync(wWait.sessionFile, "utf8"), waitBytes);
    assert.equal(readFileSync(wIdle.sessionFile, "utf8"), idleBytes);

    // Next fresh session open cleanly acquires the freed lock and surfaces the 2 interrupted workers once!
    const cNext = createReloadTestClosure({ agentDir, sessionFile: bp.session, cwd: workspace, overrides: { workerSpawnConfig: spawnCfg } });
    try {
      await cNext.start("startup");
      await waitUntil(() => cNext.delivered.length === 1, 2000);
      assert.match(cNext.delivered[0]!, new RegExp(wWork.workerId));
      assert.match(cNext.delivered[0]!, new RegExp(wWait.workerId));
      assert.doesNotMatch(cNext.delivered[0]!, new RegExp(wIdle.workerId));
    } finally {
      await cNext.shutdown("quit").catch(() => {});
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reload handoff boundaries: real shutdown (quit/undefined) kills & interrupts, deferred self-delete on reload stops & finalizes, zero-worker reload parks nothing, and repeated reloads leak zero listeners", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d4-reload-bounds-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "quitbot", name: "QuitBot", role: "Real shutdown checks", cwd: workspace });
  store.createBot({ id: "delbot", name: "DelBot", role: "Self delete on reload", cwd: workspace });
  store.createBot({ id: "emptybot", name: "EmptyBot", role: "Zero live workers", cwd: workspace });
  const spawnCfg = { piBin: fakeBin, extraEnv: { FAKE_RPC_WRITE_PID: "1" } };

  const exitListenersBefore = process.listenerCount("exit");

  try {
    // 1. Real shutdown and session switches (quit/new/resume/fork/undefined) kill workers immediately and mark working -> interrupted.
    for (const reason of ["quit", "new", "resume", "fork", undefined] as const) {
      const bp = getSingleBotPaths(agentDir, "quitbot");
      const key = createReloadHandoffKey(agentDir, "quitbot", bp.session);
      const c = createReloadTestClosure({ agentDir, sessionFile: bp.session, cwd: workspace, overrides: { workerSpawnConfig: spawnCfg } });
      await c.start("startup");
      const w = await c.supervisor!.startWorker({ label: `real-${String(reason)}`, prompt: "STAY_QUIET" });
      await waitUntil(() => c.supervisor!.getRecord(w.workerId)?.status === "working", 4000);
      await waitUntil(() => readFileSync(w.sessionFile, "utf8").includes("STAY_QUIET"), 4000);
      const pid = readPidsForSession(w.sessionFile)[0]!;
      const bytes = readFileSync(w.sessionFile, "utf8");

      await c.shutdown(reason);
      assert.equal(isPidAlive(pid), false, `reason=${String(reason)} must terminate worker immediately`);
      assert.equal(getReloadHandoffRegistry().has(key), false, `reason=${String(reason)} must never park handoff`);
      assert.equal(existsSync(bp.lock), false, `reason=${String(reason)} must release .lock immediately`);
      const disk = JSON.parse(readFileSync(bp.workersRegistry, "utf8")) as { workers: Array<Record<string, unknown>> };
      assert.equal(disk.workers.find((r) => r.workerId === w.workerId)?.status, "interrupted");
      assert.equal(readFileSync(w.sessionFile, "utf8"), bytes, ".jsonl preserved on real shutdown");
    }

    // 2. Deferred self-delete followed by session_shutdown(reason="reload") MUST stop workers & finalize delete (never park!).
    const delBp = getSingleBotPaths(agentDir, "delbot");
    const delKey = createReloadHandoffKey(agentDir, "delbot", delBp.session);
    let delSup: WorkerSupervisor | undefined;
    let askedDelete = false;
    const hDel = await createBotHarness({
      agentDir,
      workspace,
      sessionFile: delBp.session,
      overrides: {
        triggerTickMs: 60_000,
        workerSpawnConfig: spawnCfg,
        onWorkers: (s) => {
          if (s) delSup = s;
        },
      },
      replies: () => {
        if (!askedDelete) {
          askedDelete = true;
          return { kind: "tool", name: "bot_manage", args: { action: "delete", id: "delbot" } };
        }
        return { kind: "text", text: "self-deleted" };
      },
    });
    try {
      assert.ok(delSup);
      const wDel = await delSup!.startWorker({ label: "doomed-worker", prompt: "STAY_QUIET" });
      await waitUntil(() => delSup!.getRecord(wDel.workerId)?.status === "working", 4000);
      const delPid = readPidsForSession(wDel.sessionFile)[0]!;
      assert.equal(isPidAlive(delPid), true);

      await hDel.prompt("Delete yourself now");
      assert.equal(isPidAlive(delPid), false, "deferred self-delete stops live worker immediately");

      // Reload after deferred self-delete finalizes delete cleanly (keeping session.jsonl) and parks NOTHING!
      await hDel.session().reload();
      assert.equal(getReloadHandoffRegistry().has(delKey), false, "deleted bot must NEVER park a reload handoff");
      assert.equal(existsSync(delBp.config), false, "bot.json removed on reload after deferred self-delete");
      assert.equal(existsSync(delBp.lock), false, ".lock removed on reload after deferred self-delete");
      assert.equal(existsSync(delBp.session), true, "session.jsonl preserved on reload after deferred self-delete");
    } finally {
      await hDel.dispose().catch(() => {});
    }

    // 3. Zero-live-worker reload parks nothing and releases .lock immediately.
    const emptyBp = getSingleBotPaths(agentDir, "emptybot");
    const emptyKey = createReloadHandoffKey(agentDir, "emptybot", emptyBp.session);
    const cEmpty = createReloadTestClosure({ agentDir, sessionFile: emptyBp.session, cwd: workspace, overrides: { workerSpawnConfig: spawnCfg } });
    await cEmpty.start("startup");
    const wQuick = await cEmpty.supervisor!.startWorker({ label: "stopped-only", prompt: "hi" });
    await waitUntil(() => cEmpty.supervisor!.getRecord(wQuick.workerId)?.status === "idle", 4000);
    await cEmpty.supervisor!.stopWorker(wQuick.workerId);
    await cEmpty.shutdown("reload");
    assert.equal(getReloadHandoffRegistry().has(emptyKey), false, "zero live workers must not park an empty handoff bundle");
    assert.equal(existsSync(emptyBp.lock), false, "zero-live-worker reload releases .lock immediately");

    // 4. 5 consecutive real reloads keep one PID alive, leave 0 registry entries, and leak 0 process exit listeners!
    const hLoop = await createBotHarness({
      agentDir,
      workspace,
      sessionFile: emptyBp.session,
      overrides: {
        triggerTickMs: 60_000,
        workerSpawnConfig: spawnCfg,
        onWorkers: (s) => {
          if (s) delSup = s;
        },
      },
    });
    try {
      const wLoop = await delSup!.startWorker({ label: "five-reloads", prompt: "STAY_QUIET" });
      await waitUntil(() => delSup!.getRecord(wLoop.workerId)?.status === "working", 4000);
      const loopPid = readPidsForSession(wLoop.sessionFile)[0]!;
      for (let i = 0; i < 5; i++) {
        await hLoop.session().reload();
        assert.equal(isPidAlive(loopPid), true, `worker PID alive after reload #${i + 1}`);
        assert.equal(delSup!.getRecord(wLoop.workerId)?.status, "working", `worker stays working after reload #${i + 1}`);
        assert.equal(getReloadHandoffRegistry().has(emptyKey), false, `registry cleared after reload #${i + 1}`);
      }
      assert.deepEqual(readPidsForSession(wLoop.sessionFile), [loopPid]);
      assert.equal(process.listenerCount("exit"), exitListenersBefore, "zero leaked process exit listeners after 5 reloads");
    } finally {
      await hLoop.dispose().catch(() => {});
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reload handoff defensive paths: incompatible handoff schema version falls back safely and runReloadExitCleanupSync terminates parked children and frees lock", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-d4-reload-defensive-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = writeFakeRpcBin(root);
  const store = new BotStore(agentDir);
  store.createBot({ id: "skew", name: "Skew", role: "Version skew check", cwd: workspace });
  store.createBot({ id: "exithook", name: "ExitHook", role: "Process exit backstop", cwd: workspace });
  const spawnCfg = { piBin: fakeBin, extraEnv: { FAKE_RPC_WRITE_PID: "1" } };
  const exitListenersBefore = process.listenerCount("exit");

  try {
    // 1. Version skew: parked handoff carrying incompatible version runs fallback safely (kills child,
    //    marks active worker interrupted, releases lock, empties registry) and fresh session starts cleanly!
    const skewBp = getSingleBotPaths(agentDir, "skew");
    const skewKey = createReloadHandoffKey(agentDir, "skew", skewBp.session);
    const cSkew1 = createReloadTestClosure({
      agentDir,
      sessionFile: skewBp.session,
      cwd: workspace,
      overrides: { workerSpawnConfig: spawnCfg, workerReloadHandoffTtlMs: 30_000 },
    });
    await cSkew1.start("startup");
    const wSkew = await cSkew1.supervisor!.startWorker({ label: "skew-worker", prompt: "STAY_QUIET" });
    await waitUntil(
      () =>
        cSkew1.supervisor!.getRecord(wSkew.workerId)?.status === "working" &&
        readFileSync(wSkew.sessionFile, "utf8").includes("STAY_QUIET"),
      4000,
    );
    const skewPid = readPidsForSession(wSkew.sessionFile)[0]!;
    const skewBytes = readFileSync(wSkew.sessionFile, "utf8");
    await cSkew1.shutdown("reload");

    const parkedSkew = getReloadHandoffRegistry().get(skewKey);
    assert.ok(parkedSkew, "handoff parked before version skew simulation");
    (parkedSkew as { version: number }).version = 999;

    const cSkew2 = createReloadTestClosure({
      agentDir,
      sessionFile: skewBp.session,
      cwd: workspace,
      overrides: { workerSpawnConfig: spawnCfg },
    });
    try {
      await cSkew2.start("reload");
      assert.equal(isPidAlive(skewPid), false, "incompatible version fallback must terminate parked child");
      assert.equal(getReloadHandoffRegistry().has(skewKey), false, "incompatible entry removed from registry");
      assert.equal(cSkew2.supervisor!.getRecord(wSkew.workerId)?.status, "interrupted");
      assert.equal(readFileSync(wSkew.sessionFile, "utf8"), skewBytes, ".jsonl preserved on version-skew fallback");
      assert.deepEqual(cSkew1.staleCalls, [], "old closure never invoked during version-skew fallback");
    } finally {
      await cSkew2.shutdown("quit").catch(() => {});
    }

    // 2. Abrupt host process exit backstop: runReloadExitCleanupSync terminates parked child, releases lock,
    //    clears registry, and detaches process.on("exit") listener cleanly.
    const exitBp = getSingleBotPaths(agentDir, "exithook");
    const exitKey = createReloadHandoffKey(agentDir, "exithook", exitBp.session);
    const cExit = createReloadTestClosure({
      agentDir,
      sessionFile: exitBp.session,
      cwd: workspace,
      overrides: { workerSpawnConfig: spawnCfg, workerReloadHandoffTtlMs: 30_000 },
    });
    await cExit.start("startup");
    const wExit = await cExit.supervisor!.startWorker({ label: "exit-backstop", prompt: "STAY_QUIET" });
    await waitUntil(() => cExit.supervisor!.getRecord(wExit.workerId)?.status === "working", 4000);
    const exitPid = readPidsForSession(wExit.sessionFile)[0]!;
    await cExit.shutdown("reload");

    assert.equal(getReloadHandoffRegistry().has(exitKey), true);
    assert.equal(existsSync(exitBp.lock), true);
    assert.equal(isPidAlive(exitPid), true);

    runReloadExitCleanupSync();

    await waitUntil(() => !isPidAlive(exitPid), 3000);
    assert.equal(existsSync(exitBp.lock), false, "exit backstop must release retained bot .lock");
    assert.equal(getReloadHandoffRegistry().size, 0, "exit backstop must clear global handoff registry");
    assert.equal(process.listenerCount("exit"), exitListenersBefore, "exit backstop must detach process exit listener");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
