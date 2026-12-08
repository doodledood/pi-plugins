import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { STATUS_KEY } from "./index.ts";
import { createBotHarness, textOf, waitUntil } from "./pi-harness.ts";
import { BotStore, getSingleBotPaths } from "./store.ts";
import { attachLfLineReader, readWorkerRecords, type WorkerSupervisor } from "./workers.ts";

/** Writes a standalone fake Pi RPC binary speaking Pi's LF-delimited JSONL protocol. */
function writeFakeRpcBin(dir: string): string {
  const script = join(dir, "fake-pi-rpc.mjs");
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const sessionIdx = args.indexOf("--session");
const sessionFile = sessionIdx >= 0 ? args[sessionIdx + 1] : undefined;
if (process.env.PI_BOT_WORKER !== "1") {
  process.stderr.write("missing PI_BOT_WORKER=1\\n");
  process.exit(2);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let waitingDialog = null;
let workingTimer = null;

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
        return {
          kind: "tool",
          name: "bot_session",
          args: { action: "respond", workerId: capturedWorkerId, requestId: "dlg-1", value: "staging" },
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
