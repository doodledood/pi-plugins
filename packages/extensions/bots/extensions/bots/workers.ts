// Managed persisted Pi RPC worker sessions (`bot_session`) owned by an active bot session.
// Stores sidecar child sessions under <botDir>/session/workers/<workerId>.jsonl with parentSession
// linked to <botDir>/session.jsonl for session-tree cost accounting.
// Uses strict LF-only JSONL framing with UTF-8 StringDecoder per Pi's RPC contract.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { BotLockManager } from "./locks.ts";
import type { DesktopNotifier } from "./notify.ts";
import { initPiSessionFile, writeJsonAtomic, type BotStore } from "./store.ts";
import {
  assertNonEmptyString,
  assertThinkingLevel,
  DEFAULT_WORKER_IDLE_STOP_MS,
  DEFAULT_WORKER_QUIET_MS,
  DEFAULT_WORKER_STALE_UNLINK_MS,
  isPlainObject,
  SCHEMA_VERSION,
  stripControlChars,
  VALID_THINKING_LEVELS,
  ValidationError,
  WORKER_ENV_FLAG,
  type BotThinkingLevel,
  type PendingWorkerDialog,
  type WorkerInterruptedFrom,
  type WorkerRecord,
  type WorkerStatus,
} from "./types.ts";
import {
  applyRpcMessageUpdate,
  createStreamingState,
  materializeStreamingMessage,
  MAX_HYDRATED_MESSAGES,
  parseAgentMessage,
  readBoundedTailUtf8,
  toJsonObject,
  type StreamingMessageState,
} from "./worker-protocol.ts";

export { applyRpcMessageUpdate, parseAgentMessage, toJsonObject } from "./worker-protocol.ts";

const MAX_STORED_STOPPED_WORKERS = 50;
const MAX_TRACKED_ACTIVE_TOOLS = 64;
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const VALID_WORKER_STATUSES = new Set<WorkerStatus>(["working", "waiting_input", "idle", "interrupted", "stopped", "error"]);

const WORKER_SORT_RANK: Record<WorkerStatus, number> = {
  waiting_input: 0,
  working: 1,
  idle: 2,
  interrupted: 3,
  error: 4,
  stopped: 5,
};

export interface WorkerCounts {
  working: number;
  waitingInput: number;
  idle: number;
  /** Sessions currently executing or blocked waiting for input (`working + waitingInput`). */
  active: number;
  /** All currently running RPC child processes (`working + waitingInput + idle`). */
  live: number;
  /** Sessions that were actively `working` or `waiting_input` when interrupted by reload, shutdown, or crash. */
  interrupted: number;
  stopped: number;
  error: number;
  total: number;
}

/** Single owning worker-count aggregation shared by the footer status badge and every `/bots` view. */
export function summarizeWorkerCounts(workers: readonly WorkerRecord[]): WorkerCounts {
  let working = 0;
  let waitingInput = 0;
  let idle = 0;
  let interrupted = 0;
  let stopped = 0;
  let error = 0;
  for (const w of workers) {
    switch (w.status) {
      case "working":
        working++;
        break;
      case "waiting_input":
        waitingInput++;
        break;
      case "idle":
        idle++;
        break;
      case "interrupted":
        interrupted++;
        break;
      case "error":
        error++;
        break;
      case "stopped":
        stopped++;
        break;
      default: {
        const exhaustive: never = w.status;
        throw new Error(`Unhandled worker status: ${String(exhaustive)}`);
      }
    }
  }
  const active = working + waitingInput;
  const live = active + idle;
  return { working, waitingInput, idle, active, live, interrupted, stopped, error, total: workers.length };
}

/**
 * Single owning offline-status normalization shared by `readWorkerRecords`, `commands.ts`, and
 * `worker-console.ts`: preserves `error`, maps active (`working`/`waiting_input`) or already
 * `interrupted` records to `"interrupted"`, and normalizes `idle`/`stopped` to `"stopped"`.
 */
export function normalizeOfflineWorkerStatus(status: WorkerStatus): WorkerStatus {
  if (status === "error") return "error";
  if (status === "working" || status === "waiting_input" || status === "interrupted") return "interrupted";
  return "stopped";
}

function clearInterruptedMeta(rec: WorkerRecord): void {
  delete rec.interruptedFrom;
  delete rec.interruptedNotified;
}

/** Sorts workers active-first (`waiting_input` -> `working` -> `idle` -> `interrupted` -> `error` -> `stopped`), newest `updatedAt` within tier. */
export function sortWorkersActiveFirst(workers: readonly WorkerRecord[]): WorkerRecord[] {
  return [...workers].sort((a, b) => {
    const rankDiff = WORKER_SORT_RANK[a.status] - WORKER_SORT_RANK[b.status];
    if (rankDiff !== 0) return rankDiff;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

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
  deliver: (text: string) => boolean | void | Promise<boolean | void>;
  onNotify?: (level: "info" | "warning" | "error", text: string) => void;
  onStateChange?: () => void;
  now?: () => number;
  quietMs?: number;
  quietCheckMs?: number;
  idleStopMs?: number;
  staleUnlinkMs?: number;
  spawnConfig?: WorkerSpawnConfig;
}

export type WorkerMutationCaller = "bot" | "owner";

export interface ActiveToolSnapshot {
  toolCallId: string;
  toolName: string;
  args: unknown;
  started: boolean;
  partialResult?: unknown;
}

export interface WorkerLiveSnapshot {
  /** Monotonic stream sequence number as of this snapshot; events with `seq <= snapshot.seq` are already reflected. */
  seq: number;
  record: WorkerRecord;
  streamingMessage?: AssistantMessage;
  activeTools: ActiveToolSnapshot[];
  queuedSteering: string[];
  queuedFollowUp: string[];
}

export type WorkerStreamEventPayload =
  | { type: "agent_start"; record: WorkerRecord }
  | { type: "message_start"; message: AgentMessage }
  | { type: "message_update"; message: AssistantMessage; subType?: string }
  | { type: "message_end"; message: AgentMessage }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: unknown }
  | { type: "tool_execution_update"; toolCallId: string; toolName: string; args: unknown; partialResult: unknown }
  | { type: "tool_execution_end"; toolCallId: string; toolName: string; result: unknown; isError: boolean; durationMs?: number }
  | { type: "queue_update"; steering: string[]; followUp: string[] }
  | { type: "dialog_requested"; dialog: PendingWorkerDialog }
  | { type: "dialog_cleared" }
  | { type: "agent_settled"; aborted: boolean; record: WorkerRecord }
  | { type: "notice"; level: "info" | "warning" | "error"; text: string }
  | { type: "status"; record: WorkerRecord }
  | { type: "supervisor_shutdown" };

export type WorkerStreamEvent = WorkerStreamEventPayload & { seq: number };

export type WorkerStreamListener = (event: WorkerStreamEvent) => void;

interface UserAttachment {
  driving: boolean;
  /** Set when a competing bot mutation was rejected while owner was driving so detach hands back cleanly. */
  botBlockedWhileDriving: boolean;
  /** Set when a needs_input dialog arrived while user was attached and wasn't yet sent to bot. */
  heldDialogRequestId?: string;
  /** Set when worker settled/errored/paused while user was driving (flushed once on detach). */
  pendingHandback?: {
    kind: "done" | "paused" | "problem";
    detail?: string;
  };
}

interface PendingRpcRequest {
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface LiveWorker {
  record: WorkerRecord;
  child: ChildProcess;
  pendingRequests: Map<string, PendingRpcRequest>;
  reqSeq: number;
  stopping: boolean;
  stopPromise?: Promise<void>;
  aborting: boolean;
  settled: boolean;
  stderrTail: string;
  pendingTurnError?: string;
  lastQuietNotifiedAt?: number;
  streaming?: StreamingMessageState;
  activeTools: Map<string, ActiveToolSnapshot>;
  queuedSteering: string[];
  queuedFollowUp: string[];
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

function parseWorkerTimestampMs(record: Pick<WorkerRecord, "updatedAt" | "lastActivityAt">): number {
  const updatedMs = Date.parse(record.updatedAt);
  const activityMs = Date.parse(record.lastActivityAt);
  if (Number.isFinite(updatedMs) && Number.isFinite(activityMs)) return Math.max(updatedMs, activityMs);
  if (Number.isFinite(updatedMs)) return updatedMs;
  if (Number.isFinite(activityMs)) return activityMs;
  return NaN;
}

/**
 * Pure staleness predicate for `workers.json` auto-unlinking.
 * Only non-live records (`stopped`, `error`, `interrupted`) ever become stale; live records (`working`, `waiting_input`, `idle`) never do.
 */
export function isWorkerRecordStale(
  record: Pick<WorkerRecord, "status" | "updatedAt" | "lastActivityAt">,
  nowMs: number,
  staleUnlinkMs: number = DEFAULT_WORKER_STALE_UNLINK_MS,
): boolean {
  if (record.status !== "stopped" && record.status !== "error" && record.status !== "interrupted") return false;
  if (!Number.isFinite(staleUnlinkMs) || staleUnlinkMs <= 0) return false;
  const refMs = parseWorkerTimestampMs(record);
  if (!Number.isFinite(refMs)) return false;
  return nowMs - refMs >= staleUnlinkMs;
}

function parseInterruptedFrom(value: unknown): WorkerInterruptedFrom | undefined {
  return value === "working" || value === "waiting_input" ? value : undefined;
}

function readWorkerRecordsInternal(
  store: BotStore,
  botId: string,
  options: {
    isBotLive: boolean;
    now?: () => number;
    staleUnlinkMs?: number;
    includeStale?: boolean;
    onCorrupt?: (message: string) => void;
  },
): { records: WorkerRecord[]; normalizedFromCrash: boolean } {
  const bp = store.botPaths(botId);
  if (!existsSync(bp.workersRegistry)) return { records: [], normalizedFromCrash: false };
  const nowFn = options.now ?? Date.now;
  const nowMs = nowFn();
  const staleUnlinkMs = options.staleUnlinkMs ?? DEFAULT_WORKER_STALE_UNLINK_MS;
  const includeStale = options.includeStale === true;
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
      return { records: [], normalizedFromCrash: false };
    }
    const out: WorkerRecord[] = [];
    let normalizedFromCrash = false;
    for (const item of parsed.workers) {
      if (!isPlainObject(item) || typeof item.workerId !== "string" || typeof item.sessionFile !== "string") continue;
      const rawStatus =
        typeof item.status === "string" && VALID_WORKER_STATUSES.has(item.status as WorkerStatus)
          ? (item.status as WorkerStatus)
          : "stopped";
      const status: WorkerStatus = options.isBotLive ? rawStatus : normalizeOfflineWorkerStatus(rawStatus);
      const crashedActive = !options.isBotLive && (rawStatus === "working" || rawStatus === "waiting_input");
      if (crashedActive) normalizedFromCrash = true;

      const interruptedFrom: WorkerInterruptedFrom | undefined =
        status === "interrupted"
          ? crashedActive
            ? (rawStatus as WorkerInterruptedFrom)
            : parseInterruptedFrom(item.interruptedFrom)
          : undefined;
      const interruptedNotified: true | undefined =
        status === "interrupted" && !crashedActive && item.interruptedNotified === true ? true : undefined;

      const thinking =
        typeof item.thinking === "string" && (VALID_THINKING_LEVELS as readonly string[]).includes(item.thinking)
          ? (item.thinking as BotThinkingLevel)
          : undefined;
      const pendingDialog = options.isBotLive ? parsePendingDialog(item.pendingDialog) : undefined;
      const nowIso = new Date(nowMs).toISOString();
      const createdAt = typeof item.createdAt === "string" ? item.createdAt : nowIso;
      const updatedAt =
        typeof item.updatedAt === "string"
          ? item.updatedAt
          : typeof item.lastActivityAt === "string"
            ? item.lastActivityAt
            : createdAt;
      const lastActivityAt = typeof item.lastActivityAt === "string" ? item.lastActivityAt : updatedAt;
      const record: WorkerRecord = {
        schemaVersion: SCHEMA_VERSION,
        workerId: item.workerId,
        ...(typeof item.label === "string" ? { label: item.label } : {}),
        cwd: typeof item.cwd === "string" ? item.cwd : defaultCwd,
        ...(typeof item.model === "string" ? { model: item.model } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
        sessionFile: item.sessionFile,
        status,
        createdAt,
        updatedAt,
        lastActivityAt,
        ...(typeof item.lastAssistantText === "string" ? { lastAssistantText: item.lastAssistantText } : {}),
        ...(typeof item.lastError === "string" ? { lastError: item.lastError } : {}),
        ...(pendingDialog ? { pendingDialog } : {}),
        ...(interruptedFrom !== undefined ? { interruptedFrom } : {}),
        ...(interruptedNotified === true ? { interruptedNotified: true } : {}),
      };
      if (!includeStale && isWorkerRecordStale(record, nowMs, staleUnlinkMs)) continue;
      out.push(record);
    }
    return { records: sortWorkersActiveFirst(out), normalizedFromCrash };
  } catch (error) {
    options.onCorrupt?.(`Corrupt worker registry at ${bp.workersRegistry}: ${(error as Error).message}`);
    return { records: [], normalizedFromCrash: false };
  }
}

/**
 * Stateless read of `<bot>/state/workers.json`. When `isBotLive` is true (the bot is actively open
 * in another tab), preserves persisted statuses and any `pendingDialog`; when `isBotLive` is false,
 * normalizes via `normalizeOfflineWorkerStatus` (preserving `error`/`interrupted`, upgrading
 * crashed `working`/`waiting_input` to `interrupted`, and normalizing `idle` to `stopped`).
 * Filters out stale non-live records (`>= staleUnlinkMs`) unless `includeStale` is true.
 * Returned records are sorted active-first.
 */
export function readWorkerRecords(
  store: BotStore,
  botId: string,
  options: {
    isBotLive: boolean;
    now?: () => number;
    staleUnlinkMs?: number;
    includeStale?: boolean;
    onCorrupt?: (message: string) => void;
  },
): WorkerRecord[] {
  return readWorkerRecordsInternal(store, botId, options).records;
}

/**
 * Unlinks a single worker record from an offline bot's `<bot>/state/workers.json`, refusing if
 * another live Pi session holds the bot's `.lock`. Also prunes stale records on write.
 * Preserves the worker's `.jsonl` session file on disk.
 */
export function unlinkOfflineWorkerRecord(
  store: BotStore,
  botId: string,
  workerId: string,
  locks: BotLockManager,
  options: { now?: () => number; staleUnlinkMs?: number } = {},
): WorkerRecord {
  const bp = store.botPaths(botId);
  const other = locks.heldByOther(bp.lock);
  if (other.held) {
    const who = other.holder ? `PID ${other.holder.pid}` : "another active session";
    throw new ValidationError(
      `Bot "${botId}" is currently open in ${who}; open that session to unlink its workers.`,
    );
  }
  const nowFn = options.now ?? Date.now;
  const nowMs = nowFn();
  const staleUnlinkMs = options.staleUnlinkMs ?? DEFAULT_WORKER_STALE_UNLINK_MS;
  const all = readWorkerRecords(store, botId, { isBotLive: false, now: nowFn, includeStale: true });
  const target = all.find((r) => r.workerId === workerId);
  if (!target) {
    throw new ValidationError(`Worker "${workerId}" not found.`);
  }
  const remaining = all
    .filter((r) => r.workerId !== workerId && !isWorkerRecordStale(r, nowMs, staleUnlinkMs))
    .slice(0, MAX_STORED_STOPPED_WORKERS);
  if (!store.isTombstoned(botId) && existsSync(bp.dir)) {
    writeJsonAtomic(bp.workersRegistry, { schemaVersion: SCHEMA_VERSION, workers: remaining });
  }
  return target;
}

/** Reads recent user/assistant messages from a persisted Pi v3 JSONL session file (bounded tail read for `bot_session read`). */
export function readSessionTranscriptTail(sessionFile: string, tailMessages = 10): Array<{ role: string; text: string; timestamp?: string }> {
  const tail = readBoundedTailUtf8(sessionFile);
  if (!tail) return [];
  const out: Array<{ role: string; text: string; timestamp?: string }> = [];
  for (const line of tail.text.split("\n")) {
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
 * Reads structured `AgentMessage[]` (`user`, `assistant`, `toolResult`) from the bounded tail of a
 * persisted Pi v3 JSONL session file for rich console hydration.
 */
export function readSessionMessages(sessionFile: string, maxMessages = MAX_HYDRATED_MESSAGES): AgentMessage[] {
  const tail = readBoundedTailUtf8(sessionFile);
  if (!tail) return [];
  const out: AgentMessage[] = [];
  for (const line of tail.text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed) as unknown;
      if (!isPlainObject(entry) || entry.type !== "message" || !isPlainObject(entry.message)) continue;
      const parsed = parseAgentMessage(entry.message);
      if (parsed) out.push(parsed);
    } catch {
      // Ignore partial/malformed lines while another process may be appending.
    }
  }
  return out.slice(-Math.max(1, maxMessages));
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

function formatDialogDelivery(rec: WorkerRecord, dialog: PendingWorkerDialog): string {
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
  return details.join("\n");
}

function formatInterruptedWorkerBrief(rec: WorkerRecord): string {
  const namePart = rec.label ? `${stripControlChars(rec.label)} (${rec.workerId})` : rec.workerId;
  return rec.interruptedFrom ? `${namePart}, was ${rec.interruptedFrom}` : namePart;
}

function formatInterruptedUiNotice(workers: readonly WorkerRecord[]): string {
  const count = workers.length;
  const noun = count === 1 ? "worker was" : "workers were";
  const listed = workers.map(formatInterruptedWorkerBrief).join("; ");
  return `${count} ${noun} interrupted by reload/shutdown: ${listed}. Inspect via /bots or bot_session.`;
}

function formatInterruptedStartupMessage(workers: readonly WorkerRecord[]): string {
  const lines: string[] = [
    "[Workers interrupted by reload/shutdown]",
    "These worker sessions were active when this bot reloaded or shut down and are now stopped (not auto-resumed; transcripts are intact):",
  ];
  for (const rec of workers) {
    const labelPart = rec.label ? ` (${stripControlChars(rec.label)})` : "";
    const prevPart = rec.interruptedFrom ? `; was ${rec.interruptedFrom}` : "";
    lines.push(`- ${rec.workerId}${labelPart} [interrupted${prevPart}]`);
  }
  lines.push(
    'Inspect with bot_session({ action: "read", workerId: "..." }), resume with bot_session({ action: "resume", workerId: "...", prompt: "..." }), dismiss with bot_session({ action: "stop", workerId: "..." }), or ask the owner before resuming risky work.',
  );
  return lines.join("\n");
}

function setActiveTool(worker: LiveWorker, snap: ActiveToolSnapshot): void {
  if (!worker.activeTools.has(snap.toolCallId) && worker.activeTools.size >= MAX_TRACKED_ACTIVE_TOOLS) {
    const oldest = worker.activeTools.keys().next().value;
    if (oldest !== undefined) worker.activeTools.delete(oldest);
  }
  worker.activeTools.set(snap.toolCallId, snap);
}

export class WorkerSupervisor {
  private readonly store: BotStore;
  private readonly botId: string;
  private readonly notifier: DesktopNotifier;
  private readonly deliver: (text: string) => boolean | void | Promise<boolean | void>;
  private readonly onNotify?: (level: "info" | "warning" | "error", text: string) => void;
  private readonly onStateChange?: () => void;
  private readonly now: () => number;
  private readonly quietMs: number;
  private readonly quietCheckMs: number;
  private readonly idleStopMs: number;
  private readonly staleUnlinkMs: number;
  private readonly spawnConfig: WorkerSpawnConfig;

  private readonly live = new Map<string, LiveWorker>();
  private readonly records = new Map<string, WorkerRecord>();
  private readonly listeners = new Map<string, Set<WorkerStreamListener>>();
  private readonly userAttachments = new Map<string, UserAttachment>();
  private streamSeq = 0;
  private quietTimer: ReturnType<typeof setInterval> | undefined;
  private startupNotifyTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingStartupDelivery: { rollback: () => void; settled: boolean } | undefined;
  private surfacedInterruptedOnBoot = false;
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
    this.idleStopMs = deps.idleStopMs ?? DEFAULT_WORKER_IDLE_STOP_MS;
    this.staleUnlinkMs = deps.staleUnlinkMs ?? DEFAULT_WORKER_STALE_UNLINK_MS;
    const positiveWindows = [this.quietMs, this.idleStopMs, this.staleUnlinkMs].filter(
      (v) => Number.isFinite(v) && v > 0,
    );
    const fastestWindow = positiveWindows.length > 0 ? Math.min(...positiveWindows) : DEFAULT_WORKER_QUIET_MS;
    this.quietCheckMs = deps.quietCheckMs ?? Math.min(30_000, Math.max(25, Math.floor(fastestWindow / 2)));
    this.spawnConfig = deps.spawnConfig ?? {};
    const loaded = readWorkerRecordsInternal(this.store, this.botId, {
      isBotLive: false,
      now: this.now,
      includeStale: true,
      onCorrupt: (msg) => this.onNotify?.("warning", msg),
    });
    for (const rec of loaded.records) {
      this.records.set(rec.workerId, rec);
    }
    if (this.pruneStaleInMemory() || loaded.normalizedFromCrash) {
      this.saveRegistry();
    }
  }

  startMonitoring(): void {
    if (this.closed) return;
    if (!this.quietTimer) {
      this.quietTimer = setInterval(() => {
        this.checkQuietStalls();
        void this.sweepLifecycle();
      }, this.quietCheckMs);
      this.quietTimer.unref?.();
    }
    this.surfaceInterruptedWorkersOnce();
  }

  private surfaceInterruptedWorkersOnce(): void {
    if (this.surfacedInterruptedOnBoot || this.closed) return;
    this.surfacedInterruptedOnBoot = true;
    const pending = this.sortedRecords().filter((r) => r.status === "interrupted" && !r.interruptedNotified);
    if (pending.length === 0) return;

    this.onNotify?.("warning", formatInterruptedUiNotice(pending));

    // Defer bot-session follow-up to the next macrotask so Pi's session_start / bindExtensions
    // finishes cleanly before sendUserMessage triggers a bot turn.
    this.startupNotifyTimer = setTimeout(() => {
      this.startupNotifyTimer = undefined;
      if (this.closed) return;
      const stillPending = this.sortedRecords().filter((r) => r.status === "interrupted" && !r.interruptedNotified);
      if (stillPending.length === 0) return;

      for (const rec of stillPending) {
        rec.interruptedNotified = true;
      }
      this.saveRegistry();

      const rollback = () => {
        let changed = false;
        for (const rec of stillPending) {
          if (this.records.get(rec.workerId) === rec && rec.status === "interrupted" && rec.interruptedNotified === true) {
            delete rec.interruptedNotified;
            changed = true;
          }
        }
        if (changed) this.saveRegistry();
      };

      try {
        const result = this.deliver(formatInterruptedStartupMessage(stillPending));
        if (result === false) {
          rollback();
        } else if (result && typeof (result as Promise<unknown>).then === "function") {
          const inflight = { rollback, settled: false };
          this.pendingStartupDelivery = inflight;
          void (result as Promise<unknown>).then(
            (resolved) => {
              if (inflight.settled) return;
              inflight.settled = true;
              if (this.pendingStartupDelivery === inflight) this.pendingStartupDelivery = undefined;
              if (this.closed || resolved === false) rollback();
            },
            () => {
              if (inflight.settled) return;
              inflight.settled = true;
              if (this.pendingStartupDelivery === inflight) this.pendingStartupDelivery = undefined;
              rollback();
            },
          );
        }
      } catch {
        rollback();
      }
    }, 0);
    this.startupNotifyTimer.unref?.();
  }

  workerCounts(): WorkerCounts {
    return summarizeWorkerCounts([...this.records.values()]);
  }

  isLive(workerId: string): boolean {
    const worker = this.live.get(workerId);
    return Boolean(worker && !worker.stopping);
  }

  private sortedRecords(): WorkerRecord[] {
    return sortWorkersActiveFirst([...this.records.values()]);
  }

  private pruneStaleInMemory(nowMs = this.now()): boolean {
    let pruned = false;
    for (const [id, rec] of [...this.records.entries()]) {
      if (this.live.has(id) || this.userAttachments.has(id)) continue;
      if (isWorkerRecordStale(rec, nowMs, this.staleUnlinkMs)) {
        this.records.delete(id);
        pruned = true;
      }
    }
    return pruned;
  }

  listRecords(): WorkerRecord[] {
    if (this.pruneStaleInMemory()) {
      this.saveRegistry();
    }
    return this.sortedRecords();
  }

  getRecord(workerId: string): WorkerRecord | undefined {
    return this.records.get(workerId);
  }

  subscribe(workerId: string, listener: WorkerStreamListener): () => void {
    let set = this.listeners.get(workerId);
    if (!set) {
      set = new Set();
      this.listeners.set(workerId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(workerId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(workerId);
    };
  }

  private emitStream(workerId: string, payload: WorkerStreamEventPayload): void {
    const seq = ++this.streamSeq;
    const set = this.listeners.get(workerId);
    if (!set || set.size === 0) return;
    const event: WorkerStreamEvent = { ...payload, seq };
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch {
        // Isolate listener UI errors from RPC protocol handling.
      }
    }
  }

  getStreamSeq(): number {
    return this.streamSeq;
  }

  getLiveSnapshot(workerId: string): WorkerLiveSnapshot | undefined {
    const worker = this.live.get(workerId);
    if (!worker) return undefined;
    return {
      seq: this.streamSeq,
      record: { ...worker.record },
      ...(worker.streaming ? { streamingMessage: materializeStreamingMessage(worker.streaming) } : {}),
      activeTools: [...worker.activeTools.values()].map((t) => ({ ...t })),
      queuedSteering: [...worker.queuedSteering],
      queuedFollowUp: [...worker.queuedFollowUp],
    };
  }

  async getWorkerMessages(workerId: string, maxMessages = MAX_HYDRATED_MESSAGES): Promise<AgentMessage[]> {
    const rec = this.records.get(workerId);
    if (!rec) return [];
    const worker = this.live.get(workerId);
    if (worker) {
      try {
        const data = await this.sendRpcCommand(worker, { type: "get_messages" }, 5_000);
        if (isPlainObject(data) && Array.isArray(data.messages)) {
          const parsed: AgentMessage[] = [];
          for (const item of data.messages) {
            const msg = parseAgentMessage(item, this.now());
            if (msg) parsed.push(msg);
          }
          return parsed.slice(-Math.max(1, maxMessages));
        }
      } catch {
        // Fall back to persisted JSONL when RPC worker does not support get_messages or timed out.
      }
    }
    return readSessionMessages(rec.sessionFile, maxMessages);
  }

  async clearWorkerQueue(workerId: string): Promise<{ steering: string[]; followUp: string[] }> {
    const worker = this.live.get(workerId);
    if (!worker) return { steering: [], followUp: [] };
    const data = await this.sendRpcCommand(worker, { type: "clear_queue" }, 5_000);
    const steering = isPlainObject(data) && Array.isArray(data.steering) ? data.steering.map(String) : [];
    const followUp = isPlainObject(data) && Array.isArray(data.followUp) ? data.followUp.map(String) : [];
    worker.queuedSteering = [];
    worker.queuedFollowUp = [];
    this.emitStream(workerId, { type: "queue_update", steering: [], followUp: [] });
    return { steering, followUp };
  }

  /** Marks that the owner has opened the live console for `workerId` (starts in passive watch mode). */
  attachUser(workerId: string): void {
    if (!this.userAttachments.has(workerId)) {
      this.userAttachments.set(workerId, { driving: false, botBlockedWhileDriving: false });
    }
  }

  /** Escalates an attached console to active owner driving so the parent bot does not race mid-interaction. */
  markUserDriving(workerId: string): void {
    const existing = this.userAttachments.get(workerId);
    if (existing) {
      existing.driving = true;
    } else {
      this.userAttachments.set(workerId, { driving: true, botBlockedWhileDriving: false });
    }
  }

  isUserDriving(workerId: string): boolean {
    return this.userAttachments.get(workerId)?.driving === true;
  }

  /**
   * Detaches the owner's console cleanly. Flushes any unanswered `needs_input` dialog to the
   * parent bot immediately (whether newly held while open or left pending after driving/blocking
   * the bot), or flushes one concise handback summary if the worker settled/paused/errored while
   * the owner was actively driving it.
   */
  detachUser(workerId: string): void {
    const att = this.userAttachments.get(workerId);
    this.userAttachments.delete(workerId);
    if (!att || this.closed) return;
    const rec = this.records.get(workerId);
    if (!rec) return;

    if (rec.pendingDialog) {
      const wasHeld = att.heldDialogRequestId === rec.pendingDialog.requestId;
      if (wasHeld || att.driving || att.botBlockedWhileDriving) {
        const label = rec.label ?? rec.workerId;
        this.deliver(formatDialogDelivery(rec, rec.pendingDialog));
        if (wasHeld) {
          this.notifier.notify(`Pi worker needs input (${label})`, rec.pendingDialog.title ?? rec.pendingDialog.message ?? rec.pendingDialog.method);
        }
        return;
      }
    }

    if (att.driving && att.pendingHandback) {
      const label = rec.label ?? rec.workerId;
      if (att.pendingHandback.kind === "done") {
        const body = rec.lastAssistantText ? `\n\n${rec.lastAssistantText}` : "";
        this.deliver(`[Worker "${label}" (${rec.workerId}) done (after owner interaction)]\nSession: ${rec.sessionFile}${body}`);
      } else if (att.pendingHandback.kind === "paused") {
        this.deliver(
          `[Worker "${label}" (${rec.workerId}) paused (after owner interaction)]\nSession: ${rec.sessionFile}\nTurn aborted; resume anytime with bot_session({ action: "send", workerId: "${rec.workerId}", message: "..." }).`,
        );
      } else {
        const detail = att.pendingHandback.detail ?? rec.lastError ?? "Worker error";
        this.deliver(`[Worker "${label}" (${rec.workerId}) problem (after owner interaction)]\nSession: ${rec.sessionFile}\n${stripControlChars(detail)}`);
        this.notifier.notify(`Pi worker problem (${label})`, detail);
      }
    }
  }

  private assertNotOwnerDriving(workerId: string, caller: WorkerMutationCaller): void {
    if (caller === "bot" && this.isUserDriving(workerId)) {
      const att = this.userAttachments.get(workerId);
      if (att) att.botBlockedWhileDriving = true;
      throw new ValidationError(
        `Owner is currently interacting with worker "${workerId}" in the console; wait until they close it.`,
      );
    }
  }

  private saveRegistry(): void {
    const bp = this.store.botPaths(this.botId);
    if (this.store.isTombstoned(this.botId) || !existsSync(bp.dir)) return;
    this.pruneStaleInMemory();
    const all = this.sortedRecords();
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
    this.emitStream(rec.workerId, { type: "status", record: { ...rec } });
  }

  private sendRpcCommand(worker: LiveWorker, payload: Record<string, unknown>, timeoutMs = 15_000): Promise<unknown> {
    if (!worker.child.stdin || worker.child.stdin.destroyed || worker.child.exitCode !== null || worker.child.signalCode !== null) {
      return Promise.reject(new Error(`Worker "${worker.record.workerId}" process is not running.`));
    }
    const id = `rpc-${++worker.reqSeq}`;
    const frame = `${JSON.stringify({ id, ...payload })}\n`;
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        worker.pendingRequests.delete(id);
        rejectPromise(new Error(`RPC command "${String(payload.type)}" timed out on worker "${worker.record.workerId}".`));
      }, timeoutMs);
      timer.unref?.();
      worker.pendingRequests.set(id, {
        resolve: resolvePromise,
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

  private assertOpen(): void {
    if (this.closed) {
      throw new ValidationError("Worker supervisor is shut down.");
    }
  }

  private spawnForRecord(record: WorkerRecord): LiveWorker {
    this.assertOpen();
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
      activeTools: new Map(),
      queuedSteering: [],
      queuedFollowUp: [],
    };
    this.live.set(record.workerId, worker);
    record.pendingDialog = undefined;
    record.lastError = undefined;
    clearInterruptedMeta(record);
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
      worker.streaming = undefined;
      worker.activeTools.clear();
      worker.queuedSteering = [];
      worker.queuedFollowUp = [];
      this.rejectAllPending(worker, err);
      // Only the currently live child owns record/stream transitions; stale exits cannot evict a respawned worker.
      if (this.live.get(record.workerId) !== worker) return;
      const hadDialog = Boolean(record.pendingDialog);
      this.live.delete(record.workerId);
      if (this.records.get(record.workerId) !== record) return;
      record.status = "error";
      record.lastError = err.message;
      record.pendingDialog = undefined;
      this.touch(record);
      if (hadDialog) this.emitStream(record.workerId, { type: "dialog_cleared" });
      this.emitStream(record.workerId, { type: "queue_update", steering: [], followUp: [] });
      this.emitStream(record.workerId, { type: "notice", level: "error", text: `Failed to spawn Pi RPC worker: ${err.message}` });
      if (!this.closed) {
        const att = this.userAttachments.get(record.workerId);
        if (att) att.heldDialogRequestId = undefined;
        if (att?.driving) {
          att.pendingHandback = { kind: "problem", detail: `Failed to spawn Pi RPC worker: ${err.message}` };
        } else {
          const label = record.label ?? record.workerId;
          this.deliver(`[Worker "${label}" (${record.workerId}) problem]\nFailed to spawn Pi RPC worker: ${err.message}`);
          this.notifier.notify(`Pi worker problem (${label})`, err.message);
        }
      }
    });
    child.on("close", (code, signal) => {
      if (worker.settled) return;
      if (worker.stopping && worker.stopPromise) {
        // terminateWorker's finalize() owns record mutation, stream cleanup, and single registry save.
        return;
      }
      worker.settled = true;
      worker.streaming = undefined;
      worker.activeTools.clear();
      worker.queuedSteering = [];
      worker.queuedFollowUp = [];
      const stderrSummary = worker.stderrTail.trim();
      this.rejectAllPending(
        worker,
        new Error(`Worker exited (code=${String(code)}, signal=${String(signal)})${stderrSummary ? `: ${stderrSummary}` : ""}`),
      );
      if (this.live.get(record.workerId) !== worker) return;
      const hadDialog = Boolean(record.pendingDialog);
      this.live.delete(record.workerId);
      const priorStatus = record.status;
      const wasWorking = priorStatus === "working" || priorStatus === "waiting_input";
      record.pendingDialog = undefined;
      const att = this.userAttachments.get(record.workerId);
      if (att) att.heldDialogRequestId = undefined;
      if (this.records.get(record.workerId) !== record) return;
      if (worker.stopping || this.closed) {
        if (this.closed && !worker.stopping && wasWorking) {
          record.status = "interrupted";
          record.interruptedFrom = priorStatus as WorkerInterruptedFrom;
          delete record.interruptedNotified;
        } else if (this.closed && priorStatus === "error") {
          clearInterruptedMeta(record);
        } else {
          clearInterruptedMeta(record);
          record.status = "stopped";
        }
        record.updatedAt = new Date(this.now()).toISOString();
        this.saveRegistry();
        this.onStateChange?.();
        this.emitStream(record.workerId, { type: "status", record: { ...record } });
        if (hadDialog) this.emitStream(record.workerId, { type: "dialog_cleared" });
        this.emitStream(record.workerId, { type: "queue_update", steering: [], followUp: [] });
        return;
      }
      if (code !== 0 || wasWorking) {
        const errDetail = stderrSummary || `exited unexpectedly (code=${String(code)}, signal=${String(signal)})`;
        record.status = "error";
        record.lastError = errDetail;
        this.touch(record);
        if (hadDialog) this.emitStream(record.workerId, { type: "dialog_cleared" });
        this.emitStream(record.workerId, { type: "queue_update", steering: [], followUp: [] });
        this.emitStream(record.workerId, { type: "notice", level: "error", text: stripControlChars(errDetail) });
        if (att?.driving) {
          att.pendingHandback = { kind: "problem", detail: errDetail };
        } else {
          const label = record.label ?? record.workerId;
          this.deliver(`[Worker "${label}" (${record.workerId}) problem]\nSession: ${record.sessionFile}\n${stripControlChars(errDetail)}`);
          this.notifier.notify(`Pi worker problem (${label})`, errDetail);
        }
      } else {
        record.status = "stopped";
        record.updatedAt = new Date(this.now()).toISOString();
        this.saveRegistry();
        this.onStateChange?.();
        this.emitStream(record.workerId, { type: "status", record: { ...record } });
        if (hadDialog) this.emitStream(record.workerId, { type: "dialog_cleared" });
        this.emitStream(record.workerId, { type: "queue_update", steering: [], followUp: [] });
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
    if (worker.stopping || worker.settled || this.records.get(worker.record.workerId) !== worker.record) return;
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
      worker.streaming = undefined;
      const att = this.userAttachments.get(rec.workerId);
      if (att) att.pendingHandback = undefined;
      this.touch(rec);
      this.emitStream(rec.workerId, { type: "agent_start", record: { ...rec } });
      return;
    }

    if (event.type === "extension_error") {
      const msg = typeof event.error === "string" ? event.error : "Unknown extension error";
      const label = rec.label ?? rec.workerId;
      const clean = stripControlChars(msg);
      this.onNotify?.("warning", `Worker "${label}" extension error: ${clean}`);
      this.emitStream(rec.workerId, { type: "notice", level: "warning", text: `Extension error: ${clean}` });
      return;
    }

    if (event.type === "message_start" && isPlainObject(event.message)) {
      const parsed = parseAgentMessage(event.message, this.now());
      if (parsed) {
        if (parsed.role === "assistant") {
          worker.streaming = createStreamingState(parsed, this.now());
        }
        this.emitStream(rec.workerId, { type: "message_start", message: parsed });
      }
      return;
    }

    if (event.type === "message_update") {
      const updated = applyRpcMessageUpdate(worker.streaming, event, this.now());
      worker.streaming = updated.state;
      this.emitStream(rec.workerId, {
        type: "message_update",
        message: updated.message,
        ...(updated.subType ? { subType: updated.subType } : {}),
      });
      return;
    }

    if (event.type === "message_end" && isPlainObject(event.message)) {
      const parsed = parseAgentMessage(event.message, this.now());
      if (event.message.role === "assistant") {
        worker.streaming = undefined;
        const text = extractAssistantText(event.message);
        if (text) rec.lastAssistantText = text;
        if (event.message.stopReason === "error") {
          // Defer notifying until agent_settled so Pi's transient auto-retry recoveries do not emit false problems.
          worker.pendingTurnError = typeof event.message.errorMessage === "string" ? event.message.errorMessage : "Model error";
        } else {
          worker.pendingTurnError = undefined;
        }
      }
      if (parsed) {
        this.emitStream(rec.workerId, { type: "message_end", message: parsed });
      }
      return;
    }

    if (event.type === "tool_execution_start" && typeof event.toolCallId === "string" && typeof event.toolName === "string") {
      setActiveTool(worker, {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
        started: true,
      });
      this.emitStream(rec.workerId, {
        type: "tool_execution_start",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
      });
      return;
    }

    if (event.type === "tool_execution_update" && typeof event.toolCallId === "string" && typeof event.toolName === "string") {
      const prev = worker.activeTools.get(event.toolCallId);
      if (prev) {
        prev.partialResult = event.partialResult;
      } else {
        setActiveTool(worker, {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
          started: true,
          partialResult: event.partialResult,
        });
      }
      this.emitStream(rec.workerId, {
        type: "tool_execution_update",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
        partialResult: event.partialResult,
      });
      return;
    }

    if (event.type === "tool_execution_end" && typeof event.toolCallId === "string" && typeof event.toolName === "string") {
      worker.activeTools.delete(event.toolCallId);
      this.emitStream(rec.workerId, {
        type: "tool_execution_end",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        result: event.result,
        isError: event.isError === true,
        ...(typeof event.durationMs === "number" ? { durationMs: event.durationMs } : {}),
      });
      return;
    }

    if (event.type === "queue_update") {
      worker.queuedSteering = Array.isArray(event.steering) ? event.steering.map(String) : [];
      worker.queuedFollowUp = Array.isArray(event.followUp) ? event.followUp.map(String) : [];
      this.emitStream(rec.workerId, {
        type: "queue_update",
        steering: [...worker.queuedSteering],
        followUp: [...worker.queuedFollowUp],
      });
      return;
    }

    if (event.type === "compaction_start") {
      const reason = typeof event.reason === "string" ? event.reason : "threshold";
      this.emitStream(rec.workerId, { type: "notice", level: "info", text: `Compacting context (${reason})…` });
      return;
    }

    if (event.type === "compaction_end") {
      if (event.aborted === true) {
        this.emitStream(rec.workerId, { type: "notice", level: "warning", text: "Compaction aborted." });
      } else if (typeof event.errorMessage === "string" && event.errorMessage.trim()) {
        this.emitStream(rec.workerId, { type: "notice", level: "error", text: stripControlChars(event.errorMessage) });
      } else {
        this.emitStream(rec.workerId, { type: "notice", level: "info", text: "Context compacted." });
      }
      return;
    }

    if (event.type === "auto_retry_start") {
      const attempt = typeof event.attempt === "number" ? event.attempt : 1;
      const maxAttempts = typeof event.maxAttempts === "number" ? event.maxAttempts : 3;
      this.emitStream(rec.workerId, { type: "notice", level: "warning", text: `Retrying request ${attempt}/${maxAttempts}…` });
      return;
    }

    if (event.type === "auto_retry_end" && event.success === false) {
      const errMsg = typeof event.finalError === "string" ? stripControlChars(event.finalError) : "Retry failed.";
      this.emitStream(rec.workerId, { type: "notice", level: "error", text: errMsg });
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
      this.emitStream(rec.workerId, { type: "dialog_requested", dialog });

      if (!this.closed) {
        const att = this.userAttachments.get(rec.workerId);
        if (att) {
          // Owner has this worker open: give them first chance to answer without racing the bot.
          // If they close without answering, detachUser() flushes needs_input to the bot immediately.
          att.heldDialogRequestId = dialog.requestId;
        } else {
          const label = rec.label ?? rec.workerId;
          this.deliver(formatDialogDelivery(rec, dialog));
          this.notifier.notify(`Pi worker needs input (${label})`, dialog.title ?? dialog.message ?? dialog.method);
        }
      }
      return;
    }

    if (event.type === "agent_settled") {
      rec.pendingDialog = undefined;
      worker.streaming = undefined;
      worker.activeTools.clear();
      const wasAborted = event.aborted === true || worker.aborting;
      worker.aborting = false;
      // Per Pi RPC contract (docs/rpc-commands.md), queued prompts survive abort and terminal errors
      // until cleared via `clear_queue` or drained on a later turn; clear only on normal completion.
      if (!wasAborted && !worker.pendingTurnError) {
        worker.queuedSteering = [];
        worker.queuedFollowUp = [];
      }
      const att = this.userAttachments.get(rec.workerId);
      if (att) att.heldDialogRequestId = undefined;

      if (wasAborted) {
        worker.pendingTurnError = undefined;
        rec.status = "idle";
        this.touch(rec);
        this.emitStream(rec.workerId, { type: "dialog_cleared" });
        this.emitStream(rec.workerId, { type: "agent_settled", aborted: true, record: { ...rec } });
        if (!this.closed) {
          if (att?.driving) {
            att.pendingHandback = { kind: "paused" };
          } else {
            const label = rec.label ?? rec.workerId;
            this.deliver(
              `[Worker "${label}" (${rec.workerId}) paused]\nSession: ${rec.sessionFile}\nTurn aborted; resume anytime with bot_session({ action: "send", workerId: "${rec.workerId}", message: "..." }).`,
            );
          }
        }
        return;
      }

      if (worker.pendingTurnError) {
        const errMsg = worker.pendingTurnError;
        worker.pendingTurnError = undefined;
        rec.status = "error";
        rec.lastError = errMsg;
        this.touch(rec);
        this.emitStream(rec.workerId, { type: "dialog_cleared" });
        this.emitStream(rec.workerId, { type: "agent_settled", aborted: false, record: { ...rec } });
        if (!this.closed) {
          if (att?.driving) {
            att.pendingHandback = { kind: "problem", detail: `Error: ${errMsg}` };
          } else {
            const label = rec.label ?? rec.workerId;
            this.deliver(`[Worker "${label}" (${rec.workerId}) problem]\nSession: ${rec.sessionFile}\nError: ${stripControlChars(errMsg)}`);
            this.notifier.notify(`Pi worker error (${label})`, errMsg);
          }
        }
        return;
      }

      rec.status = "idle";
      this.touch(rec);
      this.emitStream(rec.workerId, { type: "dialog_cleared" });
      this.emitStream(rec.workerId, { type: "agent_settled", aborted: false, record: { ...rec } });
      if (!this.closed) {
        if (att?.driving) {
          att.pendingHandback = { kind: "done" };
        } else {
          const label = rec.label ?? rec.workerId;
          const body = rec.lastAssistantText ? `\n\n${rec.lastAssistantText}` : "";
          this.deliver(`[Worker "${label}" (${rec.workerId}) done]\nSession: ${rec.sessionFile}${body}`);
        }
      }
    }
  }

  checkQuietStalls(): void {
    if (this.closed) return;
    const nowMs = this.now();
    for (const worker of this.live.values()) {
      const rec = worker.record;
      if (rec.status !== "working") continue;
      if (this.isUserDriving(rec.workerId)) continue;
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

  /**
   * Periodic worker lifecycle maintenance:
   * 1. Auto-stops live `idle` child processes inactive for >= `idleStopMs` (30m default),
   *    transitioning silently to `status: "stopped"` while keeping `workers.json` + `.jsonl` intact.
   *    Also stops idle live `error` child processes (e.g. after provider errors) while preserving
   *    `status: "error"` and `lastError` (or unlinking them once `>= staleUnlinkMs`).
   *    Never touches `working`, `waiting_input`, or owner-attached console workers.
   * 2. Auto-unlinks stale `stopped`/`error` records (`>= staleUnlinkMs`, 3d default) from
   *    `workers.json` while always preserving `.jsonl` session files on disk.
   */
  async sweepLifecycle(): Promise<void> {
    if (this.closed) return;
    const nowMs = this.now();
    const idleChecksEnabled = Number.isFinite(this.idleStopMs) && this.idleStopMs > 0;
    const stops: Array<Promise<void>> = [];
    let unlinkedAny = false;

    for (const worker of [...this.live.values()]) {
      if (worker.stopping) continue;
      const rec = worker.record;
      if (rec.status === "working" || rec.status === "waiting_input") continue;
      if (this.userAttachments.has(rec.workerId)) continue;

      if (rec.status === "idle") {
        if (!idleChecksEnabled) continue;
        const idleSinceMs = parseWorkerTimestampMs(rec);
        if (Number.isFinite(idleSinceMs) && nowMs - idleSinceMs >= this.idleStopMs) {
          stops.push(this.terminateWorker(worker));
        }
        continue;
      }

      if (rec.status === "error") {
        if (isWorkerRecordStale(rec, nowMs, this.staleUnlinkMs)) {
          this.records.delete(rec.workerId);
          worker.stopping = true;
          unlinkedAny = true;
          stops.push(this.terminateWorker(worker, { skipRecordSave: true, preserveErrorStatus: true }));
        } else if (idleChecksEnabled) {
          const errSinceMs = parseWorkerTimestampMs(rec);
          if (Number.isFinite(errSinceMs) && nowMs - errSinceMs >= this.idleStopMs) {
            stops.push(this.terminateWorker(worker, { preserveErrorStatus: true }));
          }
        }
      }
    }

    if (stops.length > 0) {
      await Promise.all(stops);
    }
    if (this.closed) return;
    if (this.pruneStaleInMemory(this.now()) || unlinkedAny) {
      this.saveRegistry();
      this.onStateChange?.();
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
      const data = await this.sendRpcCommand(worker, {
        type: "prompt",
        message,
        streamingBehavior,
      });
      if (isPlainObject(data)) {
        if (data.disposition === "handled") {
          // Only revert to "idle" when we weren't already running; never overwrite a settled "idle" back to "working".
          if (rec.pendingDialog) {
            rec.status = "waiting_input";
            this.touch(rec);
          } else if (priorStatus !== "working" && rec.status === "working") {
            rec.status = "idle";
            this.touch(rec);
          }
        } else if (data.disposition === "queued" && rec.pendingDialog) {
          rec.status = "waiting_input";
          this.touch(rec);
        }
      }
    } catch (error) {
      // Never resurrect a settled/dead child process back to "idle" or "working" in workerCounts().
      if (!worker.settled && this.live.get(rec.workerId) === worker) {
        rec.status = rollbackStatus;
      } else if (rec.status !== "stopped") {
        rec.status = "error";
      }
      rec.lastError = error instanceof Error ? error.message : String(error);
      this.touch(rec);
      if (terminateOnFailure && !worker.settled) {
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
    this.assertOpen();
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
    let worker: LiveWorker;
    try {
      worker = this.spawnForRecord(record);
    } catch (error) {
      this.records.delete(workerId);
      const leaked = this.live.get(workerId);
      if (leaked) {
        await this.terminateWorker(leaked, { skipRecordSave: true });
      }
      throw error;
    }
    await this.submitPrompt(worker, prompt, "followUp", "error", true);
    return record;
  }

  async sendToWorker(
    workerId: string,
    message: string,
    deliverAs: "followUp" | "steer" = "followUp",
    caller: WorkerMutationCaller = "bot",
  ): Promise<WorkerRecord> {
    this.assertOpen();
    this.assertNotOwnerDriving(workerId, caller);
    const text = assertNonEmptyString(message, "message");
    if (!this.records.has(workerId)) throw new ValidationError(`Worker "${workerId}" not found.`);
    let worker = this.live.get(workerId);
    if (worker?.stopping) {
      await worker.stopPromise;
      worker = this.live.get(workerId);
    }
    this.assertOpen();
    this.assertNotOwnerDriving(workerId, caller);
    const record = this.records.get(workerId);
    if (!record) throw new ValidationError(`Worker "${workerId}" not found.`);
    const prevStatus = record.status;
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
    caller: WorkerMutationCaller = "bot",
  ): Promise<WorkerRecord> {
    this.assertNotOwnerDriving(workerId, caller);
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

    if (worker.settled || worker.stopping || this.live.get(workerId) !== worker) {
      return worker.record;
    }

    const att = this.userAttachments.get(workerId);
    if (att && att.heldDialogRequestId === requestId) {
      att.heldDialogRequestId = undefined;
    }
    worker.record.pendingDialog = undefined;
    worker.record.status = "working";
    this.touch(worker.record);
    this.emitStream(workerId, { type: "dialog_cleared" });
    return worker.record;
  }

  async abortWorker(workerId: string, caller: WorkerMutationCaller = "bot"): Promise<WorkerRecord> {
    this.assertNotOwnerDriving(workerId, caller);
    const worker = this.live.get(workerId);
    if (!worker) throw new ValidationError(`Worker "${workerId}" is not currently running.`);

    // If the worker is blocked waiting on an extension dialog, cancel that dialog first so Pi's
    // RPC abort does not deadlock waiting for the dialog tool to unwind.
    const pending = worker.record.pendingDialog;
    if (pending && worker.child.stdin && !worker.child.stdin.destroyed) {
      worker.record.pendingDialog = undefined;
      if (worker.record.status === "waiting_input") {
        worker.record.status = "working";
      }
      const att = this.userAttachments.get(workerId);
      if (att && att.heldDialogRequestId === pending.requestId) {
        att.heldDialogRequestId = undefined;
      }
      this.touch(worker.record);
      this.emitStream(workerId, { type: "dialog_cleared" });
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

  async stopWorker(workerId: string, caller: WorkerMutationCaller = "bot"): Promise<WorkerRecord> {
    this.assertNotOwnerDriving(workerId, caller);
    const record = this.records.get(workerId);
    if (!record) throw new ValidationError(`Worker "${workerId}" not found.`);
    const worker = this.live.get(workerId);
    if (!worker) {
      clearInterruptedMeta(record);
      record.status = "stopped";
      record.updatedAt = new Date(this.now()).toISOString();
      this.saveRegistry();
      this.onStateChange?.();
      this.emitStream(record.workerId, { type: "status", record: { ...record } });
      return record;
    }
    await this.terminateWorker(worker);
    if (this.records.get(workerId) === record && (record.status !== "stopped" || record.interruptedFrom || record.interruptedNotified)) {
      clearInterruptedMeta(record);
      record.status = "stopped";
      record.updatedAt = new Date(this.now()).toISOString();
      this.saveRegistry();
      this.onStateChange?.();
      this.emitStream(record.workerId, { type: "status", record: { ...record } });
    }
    return record;
  }

  /**
   * Unlinks a finished worker record (`idle`, `stopped`, or `error`) from `workers.json`, stopping
   * its child process first if still running, while strictly preserving its `.jsonl` session file
   * on disk. Refuses `working`, `waiting_input`, and console-attached workers until stopped/closed.
   */
  async deleteWorker(workerId: string, caller: WorkerMutationCaller = "bot"): Promise<WorkerRecord> {
    this.assertNotOwnerDriving(workerId, caller);
    if (this.userAttachments.has(workerId)) {
      throw new ValidationError(
        `Worker "${workerId}" is currently open in the worker console; close the console before deleting it.`,
      );
    }
    const record = this.records.get(workerId);
    if (!record) throw new ValidationError(`Worker "${workerId}" not found.`);
    if (record.status === "working" || record.status === "waiting_input") {
      throw new ValidationError(
        `Cannot delete worker "${workerId}" while status is "${record.status}". Stop it first with bot_session({ action: "stop", workerId: "${workerId}" }).`,
      );
    }
    const liveWorker = this.live.get(workerId);
    this.records.delete(workerId);
    if (liveWorker) {
      liveWorker.stopping = true;
    }
    this.saveRegistry();
    this.onStateChange?.();
    if (liveWorker) {
      await this.terminateWorker(liveWorker, { skipRecordSave: true });
    }
    this.listeners.delete(workerId);
    return record;
  }

  async resumeWorker(workerId: string, prompt?: string, caller: WorkerMutationCaller = "bot"): Promise<WorkerRecord> {
    this.assertOpen();
    this.assertNotOwnerDriving(workerId, caller);
    if (!this.records.has(workerId)) throw new ValidationError(`Worker "${workerId}" not found.`);
    let worker = this.live.get(workerId);
    if (worker?.stopping) {
      await worker.stopPromise;
      worker = this.live.get(workerId);
    }
    this.assertOpen();
    this.assertNotOwnerDriving(workerId, caller);
    const record = this.records.get(workerId);
    if (!record) throw new ValidationError(`Worker "${workerId}" not found.`);
    if (!existsSync(record.sessionFile)) {
      throw new ValidationError(`Worker "${workerId}" session file is missing: ${record.sessionFile}`);
    }
    const freshlySpawned = !worker;
    if (!worker) {
      worker = this.spawnForRecord(record);
    }
    if (prompt && prompt.trim().length > 0) {
      await this.submitPrompt(worker, prompt.trim(), "followUp", freshlySpawned ? "idle" : record.status, false);
    }
    return record;
  }

  private terminateWorker(
    worker: LiveWorker,
    options: { skipRecordSave?: boolean; preserveErrorStatus?: boolean; markInterruptedIfActive?: boolean } = {},
  ): Promise<void> {
    if (worker.settled) return worker.stopPromise ?? Promise.resolve();
    worker.stopping = true;
    if (worker.stopPromise) return worker.stopPromise;
    const finalize = () => {
      if (worker.settled) return;
      worker.settled = true;
      worker.streaming = undefined;
      worker.activeTools.clear();
      worker.queuedSteering = [];
      worker.queuedFollowUp = [];
      this.rejectAllPending(worker, new Error(`Worker "${worker.record.workerId}" stopped.`));
      const att = this.userAttachments.get(worker.record.workerId);
      if (att) att.heldDialogRequestId = undefined;
      const isCurrentLive = this.live.get(worker.record.workerId) === worker;
      if (isCurrentLive) {
        this.live.delete(worker.record.workerId);
      }
      const hadDialog = Boolean(worker.record.pendingDialog);
      worker.record.pendingDialog = undefined;
      if (isCurrentLive && this.records.get(worker.record.workerId) === worker.record) {
        const priorStatus = worker.record.status;
        if (options.markInterruptedIfActive && (priorStatus === "working" || priorStatus === "waiting_input")) {
          worker.record.status = "interrupted";
          worker.record.interruptedFrom = priorStatus;
          delete worker.record.interruptedNotified;
          worker.record.updatedAt = new Date(this.now()).toISOString();
        } else if (options.preserveErrorStatus && priorStatus === "error") {
          clearInterruptedMeta(worker.record);
        } else {
          clearInterruptedMeta(worker.record);
          worker.record.status = "stopped";
          worker.record.updatedAt = new Date(this.now()).toISOString();
        }
        if (!options.skipRecordSave) {
          this.saveRegistry();
          this.onStateChange?.();
          this.emitStream(worker.record.workerId, { type: "status", record: { ...worker.record } });
        }
      }
      if (isCurrentLive) {
        if (hadDialog) this.emitStream(worker.record.workerId, { type: "dialog_cleared" });
        this.emitStream(worker.record.workerId, { type: "queue_update", steering: [], followUp: [] });
      }
    };
    if (worker.child.exitCode !== null || worker.child.signalCode !== null) {
      finalize();
      worker.stopPromise = Promise.resolve();
      return worker.stopPromise;
    }
    worker.stopPromise = new Promise<void>((resolvePromise) => {
      let resolved = false;
      const done = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(killTimer);
        worker.child.off("close", done);
        finalize();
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
    return worker.stopPromise;
  }

  async stopAll(): Promise<void> {
    this.closed = true;
    this.userAttachments.clear();
    if (this.startupNotifyTimer) {
      clearTimeout(this.startupNotifyTimer);
      this.startupNotifyTimer = undefined;
    }
    if (this.pendingStartupDelivery && !this.pendingStartupDelivery.settled) {
      const inflight = this.pendingStartupDelivery;
      inflight.settled = true;
      this.pendingStartupDelivery = undefined;
      inflight.rollback();
    }
    if (this.quietTimer) {
      clearInterval(this.quietTimer);
      this.quietTimer = undefined;
    }
    for (const workerId of [...this.listeners.keys()]) {
      this.emitStream(workerId, { type: "supervisor_shutdown" });
    }
    this.listeners.clear();
    const running = [...this.live.values()];
    await Promise.all(running.map((w) => this.terminateWorker(w, { markInterruptedIfActive: true, preserveErrorStatus: true })));
  }
}
