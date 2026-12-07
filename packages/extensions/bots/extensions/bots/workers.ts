// Managed persisted Pi RPC worker sessions (`bot_session`) owned by an active bot session.
// Stores sidecar child sessions under <botDir>/session/workers/<workerId>.jsonl with parentSession
// linked to <botDir>/session.jsonl for session-tree cost accounting.
// Uses strict LF-only JSONL framing with UTF-8 StringDecoder per Pi's RPC contract.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { DesktopNotifier } from "./notify.ts";
import { initPiSessionFile, writeJsonAtomic, type BotStore } from "./store.ts";
import {
  assertNonEmptyString,
  assertThinkingLevel,
  DEFAULT_WORKER_QUIET_MS,
  isPlainObject,
  SCHEMA_VERSION,
  stripControlChars,
  VALID_THINKING_LEVELS,
  ValidationError,
  WORKER_ENV_FLAG,
  type BotThinkingLevel,
  type PendingWorkerDialog,
  type WorkerRecord,
  type WorkerStatus,
} from "./types.ts";

const MAX_STORED_STOPPED_WORKERS = 50;
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const VALID_WORKER_STATUSES = new Set<WorkerStatus>(["working", "waiting_input", "idle", "stopped", "error"]);

export interface WorkerSpawnConfig {
  /** Path or binary name for Pi CLI (default: "pi"). */
  piBin?: string;
  /** Optional extra CLI flags appended when spawning worker RPC processes. */
  extraArgs?: string[];
  /** Extra env vars merged into the spawned worker process. */
  extraEnv?: Record<string, string>;
}

export interface WorkerSupervisorDeps {
  store: BotStore;
  botId: string;
  notifier: DesktopNotifier;
  deliver: (text: string) => void;
  onNotify?: (level: "info" | "warning" | "error", text: string) => void;
  onStateChange?: () => void;
  now?: () => number;
  quietMs?: number;
  quietCheckMs?: number;
  spawnConfig?: WorkerSpawnConfig;
}

interface PendingRpcRequest {
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PromptResponseData {
  disposition?: "started" | "queued" | "handled";
}

interface LiveWorker {
  record: WorkerRecord;
  child: ChildProcess;
  pendingRequests: Map<string, PendingRpcRequest>;
  reqSeq: number;
  stopping: boolean;
  aborting: boolean;
  settled: boolean;
  stderrTail: string;
  pendingTurnError?: string;
  lastQuietNotifiedAt?: number;
}

function extractAssistantText(message: unknown): string {
  if (!isPlainObject(message)) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text: string } => isPlainObject(b) && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function parsePendingDialog(raw: unknown): PendingWorkerDialog | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (typeof raw.requestId !== "string" || typeof raw.method !== "string" || !DIALOG_METHODS.has(raw.method)) {
    return undefined;
  }
  return {
    requestId: raw.requestId,
    method: raw.method as PendingWorkerDialog["method"],
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    ...(typeof raw.message === "string" ? { message: raw.message } : {}),
    ...(Array.isArray(raw.options) ? { options: raw.options.map(String) } : {}),
    ...(typeof raw.placeholder === "string" ? { placeholder: raw.placeholder } : {}),
    ...(typeof raw.prefill === "string" ? { prefill: raw.prefill } : {}),
    requestedAt: typeof raw.requestedAt === "string" ? raw.requestedAt : new Date(0).toISOString(),
  };
}

/**
 * Stateless read of `<bot>/state/workers.json`. When `isBotLive` is true (the bot is actively open
 * in another tab), preserves persisted live statuses (`working`, `waiting_input`, `idle`) and any
 * `pendingDialog`; when `isBotLive` is false, normalizes non-error statuses to `"stopped"`.
 */
export function readWorkerRecords(
  store: BotStore,
  botId: string,
  options: { isBotLive: boolean; now?: () => number; onCorrupt?: (message: string) => void },
): WorkerRecord[] {
  const bp = store.botPaths(botId);
  if (!existsSync(bp.workersRegistry)) return [];
  const nowFn = options.now ?? Date.now;
  let defaultCwd: string;
  try {
    defaultCwd = store.requireConfig(botId).cwd;
  } catch {
    defaultCwd = bp.dir;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(bp.workersRegistry, "utf8"));
    if (!isPlainObject(parsed) || !Array.isArray(parsed.workers)) {
      options.onCorrupt?.(`Invalid worker registry at ${bp.workersRegistry}.`);
      return [];
    }
    const out: WorkerRecord[] = [];
    for (const item of parsed.workers) {
      if (!isPlainObject(item) || typeof item.workerId !== "string" || typeof item.sessionFile !== "string") continue;
      const rawStatus = typeof item.status === "string" && VALID_WORKER_STATUSES.has(item.status as WorkerStatus)
        ? (item.status as WorkerStatus)
        : "stopped";
      const status: WorkerStatus = options.isBotLive ? rawStatus : rawStatus === "error" ? "error" : "stopped";
      const thinking =
        typeof item.thinking === "string" && (VALID_THINKING_LEVELS as readonly string[]).includes(item.thinking)
          ? (item.thinking as BotThinkingLevel)
          : undefined;
      const pendingDialog = options.isBotLive ? parsePendingDialog(item.pendingDialog) : undefined;
      const nowIso = new Date(nowFn()).toISOString();
      out.push({
        schemaVersion: SCHEMA_VERSION,
        workerId: item.workerId,
        ...(typeof item.label === "string" ? { label: item.label } : {}),
        cwd: typeof item.cwd === "string" ? item.cwd : defaultCwd,
        ...(typeof item.model === "string" ? { model: item.model } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
        sessionFile: item.sessionFile,
        status,
        createdAt: typeof item.createdAt === "string" ? item.createdAt : nowIso,
        updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : nowIso,
        lastActivityAt: typeof item.lastActivityAt === "string" ? item.lastActivityAt : nowIso,
        ...(typeof item.lastAssistantText === "string" ? { lastAssistantText: item.lastAssistantText } : {}),
        ...(typeof item.lastError === "string" ? { lastError: item.lastError } : {}),
        ...(pendingDialog ? { pendingDialog } : {}),
      });
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } catch (error) {
    options.onCorrupt?.(`Corrupt worker registry at ${bp.workersRegistry}: ${(error as Error).message}`);
    return [];
  }
}

/** Reads recent user/assistant messages from a persisted Pi v3 JSONL session file. */
export function readSessionTranscriptTail(sessionFile: string, tailMessages = 10): Array<{ role: string; text: string; timestamp?: string }> {
  if (!existsSync(sessionFile)) return [];
  const raw = readFileSync(sessionFile, "utf8");
  const out: Array<{ role: string; text: string; timestamp?: string }> = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed) as unknown;
      if (!isPlainObject(entry) || entry.type !== "message" || !isPlainObject(entry.message)) continue;
      const role = entry.message.role;
      if (role !== "user" && role !== "assistant") continue;
      const text = extractAssistantText(entry.message);
      if (!text) continue;
      out.push({ role, text, ...(typeof entry.timestamp === "string" ? { timestamp: entry.timestamp } : {}) });
    } catch {
      // Ignore partial/malformed lines.
    }
  }
  return out.slice(-Math.max(1, tailMessages));
}

/**
 * Splits a byte/UTF-8 stream strictly on LF (\n), stripping an optional preceding CR (\r),
 * using StringDecoder so multi-byte UTF-8 sequences spanning pipe chunks never corrupt.
 */
export function attachLfLineReader(stream: NodeJS.ReadableStream, onLine: (line: string) => void): () => void {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const onData = (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let start = 0;
    let idx: number;
    while ((idx = buffer.indexOf("\n", start)) !== -1) {
      let line = buffer.slice(start, idx);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      start = idx + 1;
      if (line.length > 0) onLine(line);
    }
    buffer = buffer.slice(start);
  };
  const onEnd = () => {
    buffer += decoder.end();
    let line = buffer;
    buffer = "";
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.length > 0) onLine(line);
  };
  stream.on("data", onData);
  stream.on("end", onEnd);
  return () => {
    stream.off("data", onData);
    stream.off("end", onEnd);
  };
}

export class WorkerSupervisor {
  private readonly store: BotStore;
  private readonly botId: string;
  private readonly notifier: DesktopNotifier;
  private readonly deliver: (text: string) => void;
  private readonly onNotify?: (level: "info" | "warning" | "error", text: string) => void;
  private readonly onStateChange?: () => void;
  private readonly now: () => number;
  private readonly quietMs: number;
  private readonly quietCheckMs: number;
  private readonly spawnConfig: WorkerSpawnConfig;

  private readonly live = new Map<string, LiveWorker>();
  private records = new Map<string, WorkerRecord>();
  private quietTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor(deps: WorkerSupervisorDeps) {
    this.store = deps.store;
    this.botId = deps.botId;
    this.notifier = deps.notifier;
    this.deliver = deps.deliver;
    this.onNotify = deps.onNotify;
    this.onStateChange = deps.onStateChange;
    this.now = deps.now ?? Date.now;
    this.quietMs = deps.quietMs ?? DEFAULT_WORKER_QUIET_MS;
    this.quietCheckMs = deps.quietCheckMs ?? Math.min(30_000, Math.max(50, Math.floor(this.quietMs / 2)));
    this.spawnConfig = deps.spawnConfig ?? {};
    for (const rec of readWorkerRecords(this.store, this.botId, {
      isBotLive: false,
      now: this.now,
      onCorrupt: (msg) => this.onNotify?.("warning", msg),
    })) {
      this.records.set(rec.workerId, rec);
    }
  }

  startMonitoring(): void {
    if (this.quietTimer || this.closed) return;
    this.quietTimer = setInterval(() => {
      this.checkQuietStalls();
    }, this.quietCheckMs);
    this.quietTimer.unref?.();
  }

  activeCount(): number {
    let count = 0;
    for (const w of this.live.values()) {
      if (w.record.status === "working" || w.record.status === "waiting_input" || w.record.status === "idle") {
        count++;
      }
    }
    return count;
  }

  listRecords(): WorkerRecord[] {
    return [...this.records.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getRecord(workerId: string): WorkerRecord | undefined {
    return this.records.get(workerId);
  }

  private saveRegistry(): void {
    const bp = this.store.botPaths(this.botId);
    if (this.store.isTombstoned(this.botId) || !existsSync(bp.dir)) return;
    const all = this.listRecords();
    const liveOnes = all.filter((r) => this.live.has(r.workerId));
    const inactiveOnes = all.filter((r) => !this.live.has(r.workerId)).slice(0, MAX_STORED_STOPPED_WORKERS);
    const kept = [...liveOnes, ...inactiveOnes];
    if (kept.length < this.records.size) {
      const keptIds = new Set(kept.map((r) => r.workerId));
      for (const id of [...this.records.keys()]) {
        if (!keptIds.has(id)) this.records.delete(id);
      }
    }
    writeJsonAtomic(bp.workersRegistry, { schemaVersion: SCHEMA_VERSION, workers: kept });
  }

  private touch(rec: WorkerRecord): void {
    const iso = new Date(this.now()).toISOString();
    rec.updatedAt = iso;
    rec.lastActivityAt = iso;
    this.saveRegistry();
    this.onStateChange?.();
  }

  private sendRpcCommand<T = unknown>(worker: LiveWorker, payload: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
    if (!worker.child.stdin || worker.child.stdin.destroyed || worker.child.exitCode !== null || worker.child.signalCode !== null) {
      return Promise.reject(new Error(`Worker "${worker.record.workerId}" process is not running.`));
    }
    const id = `rpc-${++worker.reqSeq}`;
    const frame = `${JSON.stringify({ id, ...payload })}\n`;
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        worker.pendingRequests.delete(id);
        rejectPromise(new Error(`RPC command "${String(payload.type)}" timed out on worker "${worker.record.workerId}".`));
      }, timeoutMs);
      timer.unref?.();
      worker.pendingRequests.set(id, {
        resolve: (data) => resolvePromise(data as T),
        reject: rejectPromise,
        timer,
      });
      worker.child.stdin!.write(frame, "utf8", (err) => {
        if (err) {
          clearTimeout(timer);
          worker.pendingRequests.delete(id);
          rejectPromise(err);
        }
      });
    });
  }

  private spawnForRecord(record: WorkerRecord): LiveWorker {
    const bp = this.store.botPaths(this.botId);
    mkdirSync(bp.workersDir, { recursive: true });
    initPiSessionFile(record.sessionFile, record.cwd, bp.session);

    const piBin = this.spawnConfig.piBin ?? "pi";
    const args = [
      "--mode",
      "rpc",
      "--session",
      record.sessionFile,
      ...(record.model ? ["--model", record.model] : []),
      ...(record.thinking ? ["--thinking", record.thinking] : []),
      ...(this.spawnConfig.extraArgs ?? []),
    ];

    const child = spawn(piBin, args, {
      cwd: record.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        [WORKER_ENV_FLAG]: "1",
        PI_CODING_AGENT_DIR: this.store.agentDir,
        ...(this.spawnConfig.extraEnv ?? {}),
      },
    });
    // Prevent unhandled EPIPE errors if the child exits while stdin writes are in flight.
    child.stdin?.on("error", () => {});

    const worker: LiveWorker = {
      record,
      child,
      pendingRequests: new Map(),
      reqSeq: 0,
      stopping: false,
      aborting: false,
      settled: false,
      stderrTail: "",
    };
    this.live.set(record.workerId, worker);
    record.pendingDialog = undefined;
    record.lastError = undefined;
    record.status = "idle";
    this.touch(record);

    if (child.stdout) {
      attachLfLineReader(child.stdout, (line) => this.handleRpcLine(worker, line));
    }
    child.stderr?.on("data", (chunk: Buffer) => {
      worker.stderrTail = `${worker.stderrTail}${chunk.toString("utf8")}`.slice(-2000);
    });
    child.on("error", (err) => {
      if (worker.settled) return;
      worker.settled = true;
      this.rejectAllPending(worker, err);
      this.live.delete(record.workerId);
      record.status = "error";
      record.lastError = err.message;
      record.pendingDialog = undefined;
      this.touch(record);
      if (!this.closed) {
        const label = record.label ?? record.workerId;
        this.deliver(`[Worker "${label}" (${record.workerId}) problem]\nFailed to spawn Pi RPC worker: ${err.message}`);
        this.notifier.notify(`Pi worker problem (${label})`, err.message);
      }
    });
    child.on("close", (code, signal) => {
      if (worker.settled) return;
      worker.settled = true;
      const stderrSummary = worker.stderrTail.trim();
      this.rejectAllPending(
        worker,
        new Error(`Worker exited (code=${String(code)}, signal=${String(signal)})${stderrSummary ? `: ${stderrSummary}` : ""}`),
      );
      this.live.delete(record.workerId);
      const wasWorking = record.status === "working" || record.status === "waiting_input";
      record.pendingDialog = undefined;
      if (worker.stopping || this.closed) {
        record.status = "stopped";
        this.touch(record);
        return;
      }
      if (code !== 0 || wasWorking) {
        const errDetail = stderrSummary || `exited unexpectedly (code=${String(code)}, signal=${String(signal)})`;
        record.status = "error";
        record.lastError = errDetail;
        this.touch(record);
        const label = record.label ?? record.workerId;
        this.deliver(`[Worker "${label}" (${record.workerId}) problem]\nSession: ${record.sessionFile}\n${stripControlChars(errDetail)}`);
        this.notifier.notify(`Pi worker problem (${label})`, errDetail);
      } else {
        record.status = "stopped";
        this.touch(record);
      }
    });

    return worker;
  }

  private rejectAllPending(worker: LiveWorker, err: Error): void {
    for (const [, pending] of worker.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    worker.pendingRequests.clear();
  }

  private handleRpcLine(worker: LiveWorker, line: string): void {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainObject(event) || typeof event.type !== "string") return;

    const rec = worker.record;
    rec.lastActivityAt = new Date(this.now()).toISOString();
    worker.lastQuietNotifiedAt = undefined;

    if (event.type === "response" && typeof event.id === "string") {
      const pending = worker.pendingRequests.get(event.id);
      if (pending) {
        clearTimeout(pending.timer);
        worker.pendingRequests.delete(event.id);
        if (event.success === true) pending.resolve(event.data);
        else pending.reject(new Error(typeof event.error === "string" ? event.error : "RPC command failed"));
      }
      return;
    }

    if (event.type === "agent_start") {
      rec.status = "working";
      rec.lastAssistantText = undefined;
      worker.pendingTurnError = undefined;
      this.touch(rec);
      return;
    }

    if (event.type === "extension_error") {
      const msg = typeof event.error === "string" ? event.error : "Unknown extension error";
      const label = rec.label ?? rec.workerId;
      this.onNotify?.("warning", `Worker "${label}" extension error: ${stripControlChars(msg)}`);
      return;
    }

    if (event.type === "message_end" && isPlainObject(event.message) && event.message.role === "assistant") {
      const text = extractAssistantText(event.message);
      if (text) rec.lastAssistantText = text;
      if (event.message.stopReason === "error") {
        // Defer notifying until agent_settled so Pi's transient auto-retry recoveries do not emit false problems.
        worker.pendingTurnError = typeof event.message.errorMessage === "string" ? event.message.errorMessage : "Model error";
      } else {
        worker.pendingTurnError = undefined;
      }
      return;
    }

    if (event.type === "extension_ui_request" && typeof event.id === "string" && typeof event.method === "string") {
      if (!DIALOG_METHODS.has(event.method)) return;
      const dialog: PendingWorkerDialog = {
        requestId: event.id,
        method: event.method as PendingWorkerDialog["method"],
        ...(typeof event.title === "string" ? { title: event.title } : {}),
        ...(typeof event.message === "string" ? { message: event.message } : {}),
        ...(Array.isArray(event.options) ? { options: event.options.map(String) } : {}),
        ...(typeof event.placeholder === "string" ? { placeholder: event.placeholder } : {}),
        ...(typeof event.prefill === "string" ? { prefill: event.prefill } : {}),
        requestedAt: new Date(this.now()).toISOString(),
      };
      rec.pendingDialog = dialog;
      rec.status = "waiting_input";
      this.touch(rec);

      if (!this.closed) {
        const label = rec.label ?? rec.workerId;
        const details: string[] = [
          `[Worker "${label}" (${rec.workerId}) needs_input]`,
          `requestId: ${dialog.requestId}`,
          `method: ${dialog.method}`,
        ];
        if (dialog.title) details.push(`title: ${stripControlChars(dialog.title)}`);
        if (dialog.message) details.push(`message: ${stripControlChars(dialog.message)}`);
        if (dialog.options && dialog.options.length > 0) {
          details.push(`options:\n${dialog.options.map((o, i) => `  ${i + 1}. ${stripControlChars(o)}`).join("\n")}`);
        }
        details.push(
          `Answer with bot_session({ action: "respond", workerId: "${rec.workerId}", requestId: "${dialog.requestId}", ... }) or escalate to the owner if it requires their decision.`,
        );
        this.deliver(details.join("\n"));
        this.notifier.notify(`Pi worker needs input (${label})`, dialog.title ?? dialog.message ?? dialog.method);
      }
      return;
    }

    if (event.type === "agent_settled") {
      rec.pendingDialog = undefined;
      const wasAborted = event.aborted === true || worker.aborting;
      worker.aborting = false;

      if (wasAborted) {
        worker.pendingTurnError = undefined;
        rec.status = "idle";
        this.touch(rec);
        if (!this.closed) {
          const label = rec.label ?? rec.workerId;
          this.deliver(
            `[Worker "${label}" (${rec.workerId}) paused]\nSession: ${rec.sessionFile}\nTurn aborted; resume anytime with bot_session({ action: "send", workerId: "${rec.workerId}", message: "..." }).`,
          );
        }
        return;
      }

      if (worker.pendingTurnError) {
        const errMsg = worker.pendingTurnError;
        worker.pendingTurnError = undefined;
        rec.status = "error";
        rec.lastError = errMsg;
        this.touch(rec);
        if (!this.closed) {
          const label = rec.label ?? rec.workerId;
          this.deliver(`[Worker "${label}" (${rec.workerId}) problem]\nSession: ${rec.sessionFile}\nError: ${stripControlChars(errMsg)}`);
          this.notifier.notify(`Pi worker error (${label})`, errMsg);
        }
        return;
      }

      rec.status = "idle";
      this.touch(rec);
      if (!this.closed) {
        const label = rec.label ?? rec.workerId;
        const body = rec.lastAssistantText ? `\n\n${rec.lastAssistantText}` : "";
        this.deliver(`[Worker "${label}" (${rec.workerId}) done]\nSession: ${rec.sessionFile}${body}`);
      }
    }
  }

  checkQuietStalls(): void {
    if (this.closed) return;
    const nowMs = this.now();
    for (const worker of this.live.values()) {
      const rec = worker.record;
      if (rec.status !== "working") continue;
      const lastActivityMs = Date.parse(rec.lastActivityAt);
      if (Number.isNaN(lastActivityMs)) continue;
      const quietSince = worker.lastQuietNotifiedAt ?? lastActivityMs;
      if (nowMs - quietSince >= this.quietMs) {
        worker.lastQuietNotifiedAt = nowMs;
        const label = rec.label ?? rec.workerId;
        const mins = Math.max(1, Math.round((nowMs - lastActivityMs) / 60_000));
        this.deliver(
          `[Worker "${label}" (${rec.workerId}) quiet]\nSession: ${rec.sessionFile}\nStill working with no activity for ~${mins}m. Use bot_session({ action: "read", workerId: "${rec.workerId}" }) to inspect or abort/send if stuck.`,
        );
      }
    }
  }

  private async submitPrompt(
    worker: LiveWorker,
    message: string,
    streamingBehavior: "followUp" | "steer",
    rollbackStatus: WorkerStatus,
    terminateOnFailure: boolean,
  ): Promise<void> {
    const rec = worker.record;
    const priorStatus = rec.status;
    worker.aborting = false;
    worker.pendingTurnError = undefined;
    // Do not clobber waiting_input while a pendingDialog is still open.
    if (!rec.pendingDialog) {
      rec.status = "working";
    }
    rec.lastError = undefined;
    this.touch(rec);
    try {
      const data = await this.sendRpcCommand<PromptResponseData | undefined>(worker, {
        type: "prompt",
        message,
        streamingBehavior,
      });
      if (isPlainObject(data)) {
        if (data.disposition === "handled") {
          // Restore priorStatus (not forcing "idle", since slash commands can run mid-turn or during waiting_input).
          rec.status = rec.pendingDialog ? "waiting_input" : priorStatus === "working" ? "working" : "idle";
          this.touch(rec);
        } else if (data.disposition === "queued" && rec.pendingDialog) {
          rec.status = "waiting_input";
          this.touch(rec);
        }
      }
    } catch (error) {
      rec.status = rollbackStatus;
      rec.lastError = error instanceof Error ? error.message : String(error);
      this.touch(rec);
      if (terminateOnFailure) {
        await this.terminateWorker(worker);
      }
      throw error;
    }
  }

  async startWorker(input: {
    prompt: string;
    cwd?: string;
    label?: string;
    model?: string;
    thinking?: BotThinkingLevel;
  }): Promise<WorkerRecord> {
    const prompt = assertNonEmptyString(input.prompt, "prompt");
    const cfg = this.store.requireConfig(this.botId);
    const cwd = resolve(input.cwd ? assertNonEmptyString(input.cwd, "cwd") : cfg.cwd);
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      throw new ValidationError(`Worker cwd "${cwd}" does not exist or is not a directory.`);
    }
    const thinking = input.thinking !== undefined ? assertThinkingLevel(input.thinking) : cfg.thinking;
    const model = input.model?.trim() || cfg.model;
    const workerId = `w-${randomUUID().slice(0, 8)}`;
    const bp = this.store.botPaths(this.botId);
    const sessionFile = join(bp.workersDir, `${workerId}.jsonl`);
    const nowIso = new Date(this.now()).toISOString();

    const record: WorkerRecord = {
      schemaVersion: SCHEMA_VERSION,
      workerId,
      ...(input.label?.trim() ? { label: input.label.trim() } : {}),
      cwd,
      ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}),
      sessionFile,
      status: "idle",
      createdAt: nowIso,
      updatedAt: nowIso,
      lastActivityAt: nowIso,
    };
    this.records.set(workerId, record);
    const worker = this.spawnForRecord(record);
    await this.submitPrompt(worker, prompt, "followUp", "error", true);
    return record;
  }

  async sendToWorker(workerId: string, message: string, deliverAs: "followUp" | "steer" = "followUp"): Promise<WorkerRecord> {
    const text = assertNonEmptyString(message, "message");
    const record = this.records.get(workerId);
    if (!record) throw new ValidationError(`Worker "${workerId}" not found.`);
    const prevStatus = record.status;
    let worker = this.live.get(workerId);
    const freshlySpawned = !worker;
    if (!worker) {
      worker = this.spawnForRecord(record);
    }
    await this.submitPrompt(worker, text, deliverAs, freshlySpawned ? "error" : prevStatus, freshlySpawned);
    return record;
  }

  async respondToDialog(
    workerId: string,
    requestId: string,
    response: { value?: string; confirmed?: boolean; cancelled?: boolean },
  ): Promise<WorkerRecord> {
    const worker = this.live.get(workerId);
    if (!worker) throw new ValidationError(`Worker "${workerId}" is not currently running.`);
    const pending = worker.record.pendingDialog;
    if (!pending) throw new ValidationError(`Worker "${workerId}" has no pending input dialog.`);
    if (pending.requestId !== requestId) {
      throw new ValidationError(
        `Dialog requestId mismatch for worker "${workerId}": expected "${pending.requestId}", got "${requestId}".`,
      );
    }
    if (!worker.child.stdin || worker.child.stdin.destroyed) {
      throw new ValidationError(`Worker "${workerId}" stdin is closed.`);
    }

    const payload: Record<string, unknown> = { type: "extension_ui_response", id: requestId };
    if (response.cancelled) {
      payload.cancelled = true;
    } else if (pending.method === "confirm") {
      if (typeof response.confirmed !== "boolean") {
        throw new ValidationError(`Confirm dialog "${requestId}" requires boolean \`confirmed\` (or \`cancelled: true\`).`);
      }
      payload.confirmed = response.confirmed;
    } else {
      if (typeof response.value !== "string") {
        throw new ValidationError(`${pending.method} dialog "${requestId}" requires string \`value\` (or \`cancelled: true\`).`);
      }
      payload.value = response.value;
    }

    await new Promise<void>((resolvePromise, rejectPromise) => {
      worker.child.stdin!.write(`${JSON.stringify(payload)}\n`, "utf8", (err) => {
        if (err) rejectPromise(err);
        else resolvePromise();
      });
    });

    worker.record.pendingDialog = undefined;
    worker.record.status = "working";
    this.touch(worker.record);
    return worker.record;
  }

  async abortWorker(workerId: string): Promise<WorkerRecord> {
    const worker = this.live.get(workerId);
    if (!worker) throw new ValidationError(`Worker "${workerId}" is not currently running.`);

    // If the worker is blocked waiting on an extension dialog, cancel that dialog first so Pi's
    // RPC abort does not deadlock waiting for the dialog tool to unwind.
    const pending = worker.record.pendingDialog;
    if (pending && worker.child.stdin && !worker.child.stdin.destroyed) {
      worker.record.pendingDialog = undefined;
      await new Promise<void>((resolvePromise) => {
        worker.child.stdin!.write(`${JSON.stringify({ type: "extension_ui_response", id: pending.requestId, cancelled: true })}\n`, "utf8", () =>
          resolvePromise(),
        );
      });
    }

    const wasBusy = worker.record.status === "working" || worker.record.status === "waiting_input";
    if (wasBusy) worker.aborting = true;
    try {
      await this.sendRpcCommand(worker, { type: "abort" });
    } catch (error) {
      worker.aborting = false;
      throw error;
    }
    if (!wasBusy) {
      worker.aborting = false;
    }
    return worker.record;
  }

  async stopWorker(workerId: string): Promise<WorkerRecord> {
    const record = this.records.get(workerId);
    if (!record) throw new ValidationError(`Worker "${workerId}" not found.`);
    const worker = this.live.get(workerId);
    if (!worker) {
      record.status = "stopped";
      this.touch(record);
      return record;
    }
    await this.terminateWorker(worker);
    return record;
  }

  async resumeWorker(workerId: string, prompt?: string): Promise<WorkerRecord> {
    const record = this.records.get(workerId);
    if (!record) throw new ValidationError(`Worker "${workerId}" not found.`);
    if (!existsSync(record.sessionFile)) {
      throw new ValidationError(`Worker "${workerId}" session file is missing: ${record.sessionFile}`);
    }
    let worker = this.live.get(workerId);
    const freshlySpawned = !worker;
    if (!worker) {
      worker = this.spawnForRecord(record);
    }
    if (prompt && prompt.trim().length > 0) {
      await this.submitPrompt(worker, prompt.trim(), "followUp", freshlySpawned ? "idle" : record.status, false);
    }
    return record;
  }

  private terminateWorker(worker: LiveWorker): Promise<void> {
    worker.stopping = true;
    if (worker.child.exitCode !== null || worker.child.signalCode !== null) {
      this.live.delete(worker.record.workerId);
      worker.record.status = "stopped";
      worker.record.pendingDialog = undefined;
      this.touch(worker.record);
      return Promise.resolve();
    }
    return new Promise<void>((resolvePromise) => {
      let resolved = false;
      const done = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(killTimer);
        worker.child.off("close", done);
        this.live.delete(worker.record.workerId);
        worker.record.status = "stopped";
        worker.record.pendingDialog = undefined;
        this.touch(worker.record);
        resolvePromise();
      };
      worker.child.once("close", done);
      try {
        worker.child.stdin?.end();
      } catch {
        // Ignore.
      }
      try {
        worker.child.kill("SIGTERM");
      } catch {
        // Ignore.
      }
      const killTimer = setTimeout(() => {
        try {
          worker.child.kill("SIGKILL");
        } catch {
          // Ignore.
        }
        done();
      }, 2000);
      killTimer.unref?.();
    });
  }

  async stopAll(): Promise<void> {
    this.closed = true;
    if (this.quietTimer) {
      clearInterval(this.quietTimer);
      this.quietTimer = undefined;
    }
    const running = [...this.live.values()];
    await Promise.all(running.map((w) => this.terminateWorker(w)));
  }
}
