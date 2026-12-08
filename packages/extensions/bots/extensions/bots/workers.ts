// Managed persisted Pi RPC worker sessions (`bot_session`) owned by an active bot session.
// Stores sidecar child sessions under <botDir>/session/workers/<workerId>.jsonl with parentSession
// linked to <botDir>/session.jsonl for session-tree cost accounting.
// Uses strict LF-only JSONL framing with UTF-8 StringDecoder per Pi's RPC contract.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonObject, JsonValue, TextContent, ThinkingContent, ToolCall, ToolResultMessage, Usage, UserMessage } from "@earendil-works/pi-ai";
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
const MAX_HYDRATED_MESSAGES = 160;
const MAX_TRACKED_ACTIVE_TOOLS = 64;
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const VALID_WORKER_STATUSES = new Set<WorkerStatus>(["working", "waiting_input", "idle", "stopped", "error"]);

const WORKER_SORT_RANK: Record<WorkerStatus, number> = {
  waiting_input: 0,
  working: 1,
  idle: 2,
  error: 3,
  stopped: 4,
};

export interface WorkerCounts {
  working: number;
  waitingInput: number;
  idle: number;
  /** Sessions currently executing or blocked waiting for input (`working + waitingInput`). */
  active: number;
  /** All currently running RPC child processes (`working + waitingInput + idle`). */
  live: number;
  stopped: number;
  error: number;
  total: number;
}

/** Single owning worker-count aggregation shared by the footer status badge and every `/bots` view. */
export function summarizeWorkerCounts(workers: readonly WorkerRecord[]): WorkerCounts {
  let working = 0;
  let waitingInput = 0;
  let idle = 0;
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
      case "error":
        error++;
        break;
      case "stopped":
        stopped++;
        break;
    }
  }
  const active = working + waitingInput;
  const live = active + idle;
  return { working, waitingInput, idle, active, live, stopped, error, total: workers.length };
}

/** Sorts workers active-first (`waiting_input` -> `working` -> `idle` -> `error` -> `stopped`), newest `updatedAt` within tier. */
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
  deliver: (text: string) => void;
  onNotify?: (level: "info" | "warning" | "error", text: string) => void;
  onStateChange?: () => void;
  now?: () => number;
  quietMs?: number;
  quietCheckMs?: number;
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
  record: WorkerRecord;
  streamingMessage?: AssistantMessage;
  activeTools: ActiveToolSnapshot[];
  queuedSteering: string[];
  queuedFollowUp: string[];
}

export type WorkerStreamEvent =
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

export type WorkerStreamListener = (event: WorkerStreamEvent) => void;

type AssistantContentBlock = TextContent | ThinkingContent | ToolCall;

interface StreamingMessageState {
  base: Omit<AssistantMessage, "content">;
  blocks: Map<number, AssistantContentBlock>;
  toolJson: Map<number, string>;
}

interface UserAttachment {
  driving: boolean;
  heldDialogRequestId?: string;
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

function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function parseUsage(raw: unknown): Usage {
  if (!isPlainObject(raw)) return emptyUsage();
  const cost = isPlainObject(raw.cost) ? raw.cost : {};
  return {
    input: typeof raw.input === "number" ? raw.input : 0,
    output: typeof raw.output === "number" ? raw.output : 0,
    cacheRead: typeof raw.cacheRead === "number" ? raw.cacheRead : 0,
    cacheWrite: typeof raw.cacheWrite === "number" ? raw.cacheWrite : 0,
    totalTokens: typeof raw.totalTokens === "number" ? raw.totalTokens : 0,
    cost: {
      input: typeof cost.input === "number" ? cost.input : 0,
      output: typeof cost.output === "number" ? cost.output : 0,
      cacheRead: typeof cost.cacheRead === "number" ? cost.cacheRead : 0,
      cacheWrite: typeof cost.cacheWrite === "number" ? cost.cacheWrite : 0,
      total: typeof cost.total === "number" ? cost.total : 0,
    },
  };
}

function toJsonValue(raw: unknown): JsonValue | undefined {
  if (raw === null || typeof raw === "string" || typeof raw === "boolean") return raw;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (Array.isArray(raw)) {
    const out: JsonValue[] = [];
    for (const item of raw) {
      const converted = toJsonValue(item);
      out.push(converted === undefined ? null : converted);
    }
    return out;
  }
  if (isPlainObject(raw)) {
    return toJsonObject(raw);
  }
  return undefined;
}

function toJsonObject(raw: unknown): JsonObject {
  const out: JsonObject = {};
  if (!isPlainObject(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const converted = toJsonValue(v);
    if (converted !== undefined) out[k] = converted;
  }
  return out;
}

function parseAssistantBlock(raw: unknown): AssistantContentBlock | undefined {
  if (!isPlainObject(raw) || typeof raw.type !== "string") return undefined;
  if (raw.type === "text" && typeof raw.text === "string") {
    return {
      type: "text",
      text: raw.text,
      ...(typeof raw.textSignature === "string" ? { textSignature: raw.textSignature } : {}),
    };
  }
  if (raw.type === "thinking" && typeof raw.thinking === "string") {
    return {
      type: "thinking",
      thinking: raw.thinking,
      ...(typeof raw.thinkingSignature === "string" ? { thinkingSignature: raw.thinkingSignature } : {}),
      ...(typeof raw.redacted === "boolean" ? { redacted: raw.redacted } : {}),
    };
  }
  if (raw.type === "toolCall" && typeof raw.id === "string" && typeof raw.name === "string") {
    return {
      type: "toolCall",
      id: raw.id,
      name: raw.name,
      arguments: toJsonObject(raw.arguments),
      ...(typeof raw.thoughtSignature === "string" ? { thoughtSignature: raw.thoughtSignature } : {}),
    };
  }
  return undefined;
}

/** Validates raw wire/persisted JSON into a typed `AgentMessage` (`user`, `assistant`, or `toolResult`). */
export function parseAgentMessage(raw: unknown): AgentMessage | undefined {
  if (!isPlainObject(raw) || typeof raw.role !== "string") return undefined;
  const timestamp = typeof raw.timestamp === "number" ? raw.timestamp : Date.now();

  if (raw.role === "user") {
    if (typeof raw.content === "string") {
      const msg: UserMessage = { role: "user", content: raw.content, timestamp };
      return msg;
    }
    if (Array.isArray(raw.content)) {
      const blocks: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
      for (const b of raw.content) {
        if (!isPlainObject(b)) continue;
        if (b.type === "text" && typeof b.text === "string") {
          blocks.push({ type: "text", text: b.text });
        } else if (b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
          blocks.push({ type: "image", data: b.data, mimeType: b.mimeType });
        }
      }
      const msg: UserMessage = { role: "user", content: blocks, timestamp };
      return msg;
    }
    return undefined;
  }

  if (raw.role === "assistant") {
    const content: AssistantContentBlock[] = [];
    if (Array.isArray(raw.content)) {
      for (const item of raw.content) {
        const block = parseAssistantBlock(item);
        if (block) content.push(block);
      }
    } else if (typeof raw.content === "string" && raw.content.length > 0) {
      content.push({ type: "text", text: raw.content });
    }
    const stopReason =
      raw.stopReason === "stop" ||
      raw.stopReason === "length" ||
      raw.stopReason === "toolUse" ||
      raw.stopReason === "error" ||
      raw.stopReason === "aborted"
        ? raw.stopReason
        : "stop";
    const msg: AssistantMessage = {
      role: "assistant",
      content,
      api: typeof raw.api === "string" ? raw.api : "unknown",
      provider: typeof raw.provider === "string" ? raw.provider : "unknown",
      model: typeof raw.model === "string" ? raw.model : "unknown",
      usage: parseUsage(raw.usage),
      stopReason,
      timestamp,
      ...(typeof raw.errorMessage === "string" ? { errorMessage: raw.errorMessage } : {}),
    };
    return msg;
  }

  if (raw.role === "toolResult" && typeof raw.toolCallId === "string" && typeof raw.toolName === "string") {
    const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
    if (Array.isArray(raw.content)) {
      for (const b of raw.content) {
        if (!isPlainObject(b)) continue;
        if (b.type === "text" && typeof b.text === "string") {
          content.push({ type: "text", text: b.text });
        } else if (b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
          content.push({ type: "image", data: b.data, mimeType: b.mimeType });
        }
      }
    } else if (typeof raw.content === "string") {
      content.push({ type: "text", text: raw.content });
    }
    const details = raw.details !== undefined ? toJsonValue(raw.details) : undefined;
    const msg: ToolResultMessage = {
      role: "toolResult",
      toolCallId: raw.toolCallId,
      toolName: raw.toolName,
      content,
      ...(details !== undefined ? { details } : {}),
      isError: raw.isError === true,
      timestamp,
    };
    return msg;
  }

  return undefined;
}

function createStreamingState(initial?: AssistantMessage): StreamingMessageState {
  const blocks = new Map<number, AssistantContentBlock>();
  if (initial) {
    initial.content.forEach((block, idx) => {
      blocks.set(idx, { ...block });
    });
  }
  const base: Omit<AssistantMessage, "content"> = initial
    ? {
        role: "assistant",
        api: initial.api,
        provider: initial.provider,
        model: initial.model,
        usage: initial.usage,
        stopReason: initial.stopReason,
        timestamp: initial.timestamp,
        ...(initial.errorMessage !== undefined ? { errorMessage: initial.errorMessage } : {}),
      }
    : {
        role: "assistant",
        api: "unknown",
        provider: "unknown",
        model: "unknown",
        usage: emptyUsage(),
        stopReason: "stop",
        timestamp: Date.now(),
      };
  return { base, blocks, toolJson: new Map() };
}

function materializeStreamingMessage(state: StreamingMessageState): AssistantMessage {
  const orderedKeys = [...state.blocks.keys()].sort((a, b) => a - b);
  const content: AssistantContentBlock[] = [];
  for (const key of orderedKeys) {
    const block = state.blocks.get(key);
    if (block) content.push(block.type === "toolCall" ? { ...block, arguments: { ...block.arguments } } : { ...block });
  }
  return {
    ...state.base,
    content,
  };
}

/**
 * Pure accumulator for Pi RPC delta-only `message_update` records (`docs/json.md`).
 * Reconstructs a valid cumulative `AssistantMessage` without sparse array holes.
 */
export function applyRpcMessageUpdate(
  current: StreamingMessageState | undefined,
  rawEvent: Record<string, unknown>,
): { state: StreamingMessageState; message: AssistantMessage; subType?: string } {
  const state = current ?? createStreamingState();
  if (isPlainObject(rawEvent.usage)) {
    state.base = { ...state.base, usage: parseUsage(rawEvent.usage) };
  }

  // Some SDK-shaped events carry a cumulative message snapshot directly; absorb it if present.
  if (isPlainObject(rawEvent.message) && rawEvent.message.role === "assistant") {
    const parsed = parseAgentMessage(rawEvent.message);
    if (parsed && parsed.role === "assistant") {
      const nextState = createStreamingState(parsed);
      const sub = isPlainObject(rawEvent.assistantMessageEvent) && typeof rawEvent.assistantMessageEvent.type === "string"
        ? rawEvent.assistantMessageEvent.type
        : undefined;
      return { state: nextState, message: parsed, ...(sub ? { subType: sub } : {}) };
    }
  }

  const sub = isPlainObject(rawEvent.assistantMessageEvent) ? rawEvent.assistantMessageEvent : undefined;
  const subType = sub && typeof sub.type === "string" ? sub.type : undefined;
  if (!sub || !subType) {
    return { state, message: materializeStreamingMessage(state) };
  }

  const idx = typeof sub.contentIndex === "number" && Number.isInteger(sub.contentIndex) && sub.contentIndex >= 0
    ? sub.contentIndex
    : 0;

  switch (subType) {
    case "text_start": {
      state.blocks.set(idx, { type: "text", text: "" });
      break;
    }
    case "text_delta": {
      const delta = typeof sub.delta === "string" ? sub.delta : "";
      const prev = state.blocks.get(idx);
      const prevText = prev?.type === "text" ? prev.text : "";
      state.blocks.set(idx, { type: "text", text: prevText + delta });
      break;
    }
    case "text_end": {
      const content = typeof sub.content === "string" ? sub.content : undefined;
      if (content !== undefined) {
        state.blocks.set(idx, { type: "text", text: content });
      }
      break;
    }
    case "thinking_start": {
      state.blocks.set(idx, { type: "thinking", thinking: "" });
      break;
    }
    case "thinking_delta": {
      const delta = typeof sub.delta === "string" ? sub.delta : "";
      const prev = state.blocks.get(idx);
      const prevThinking = prev?.type === "thinking" ? prev.thinking : "";
      state.blocks.set(idx, { type: "thinking", thinking: prevThinking + delta });
      break;
    }
    case "thinking_end": {
      const content = typeof sub.content === "string" ? sub.content : undefined;
      if (content !== undefined) {
        state.blocks.set(idx, { type: "thinking", thinking: content });
      }
      break;
    }
    case "toolcall_start": {
      const id = typeof sub.id === "string" && sub.id.length > 0 ? sub.id : `tc-${idx}`;
      const name = typeof sub.toolName === "string" && sub.toolName.length > 0 ? sub.toolName : "tool";
      state.blocks.set(idx, { type: "toolCall", id, name, arguments: {} });
      state.toolJson.set(idx, "");
      break;
    }
    case "toolcall_delta": {
      const delta = typeof sub.delta === "string" ? sub.delta : "";
      const prev = state.blocks.get(idx);
      const accumulated = (state.toolJson.get(idx) ?? "") + delta;
      state.toolJson.set(idx, accumulated);
      if (prev?.type === "toolCall") {
        try {
          const parsed: unknown = JSON.parse(accumulated);
          if (isPlainObject(parsed)) {
            state.blocks.set(idx, { ...prev, arguments: toJsonObject(parsed) });
          }
        } catch {
          // Incomplete JSON chunk while arguments are still streaming; wait for more deltas or toolcall_end.
        }
      }
      break;
    }
    case "toolcall_end": {
      const toolCall = parseAssistantBlock(sub.toolCall);
      if (toolCall?.type === "toolCall") {
        state.blocks.set(idx, toolCall);
      }
      state.toolJson.delete(idx);
      break;
    }
    case "done": {
      const parsed = parseAgentMessage(sub.message);
      if (parsed && parsed.role === "assistant") {
        const nextState = createStreamingState(parsed);
        return { state: nextState, message: parsed, subType };
      }
      break;
    }
    case "error": {
      const parsed = parseAgentMessage(sub.error);
      if (parsed && parsed.role === "assistant") {
        const nextState = createStreamingState(parsed);
        return { state: nextState, message: parsed, subType };
      }
      break;
    }
  }

  return { state, message: materializeStreamingMessage(state), subType };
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
 * Returned records are sorted active-first.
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
      const rawStatus =
        typeof item.status === "string" && VALID_WORKER_STATUSES.has(item.status as WorkerStatus)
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
    return sortWorkersActiveFirst(out);
  } catch (error) {
    options.onCorrupt?.(`Corrupt worker registry at ${bp.workersRegistry}: ${(error as Error).message}`);
    return [];
  }
}

/** Reads recent user/assistant messages from a persisted Pi v3 JSONL session file (compact text summary for `bot_session read`). */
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
 * Reads structured `AgentMessage[]` (`user`, `assistant`, `toolResult`) from a persisted Pi v3 JSONL
 * session file for rich console hydration and read-only tailing.
 */
export function readSessionMessages(sessionFile: string, maxMessages = MAX_HYDRATED_MESSAGES): AgentMessage[] {
  if (!existsSync(sessionFile)) return [];
  const raw = readFileSync(sessionFile, "utf8");
  const out: AgentMessage[] = [];
  for (const line of raw.split("\n")) {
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
  private readonly records = new Map<string, WorkerRecord>();
  private readonly listeners = new Map<string, Set<WorkerStreamListener>>();
  private readonly userAttachments = new Map<string, UserAttachment>();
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

  workerCounts(): WorkerCounts {
    return summarizeWorkerCounts([...this.records.values()]);
  }

  isLive(workerId: string): boolean {
    return this.live.has(workerId);
  }

  listRecords(): WorkerRecord[] {
    return sortWorkersActiveFirst([...this.records.values()]);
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

  private emitStream(workerId: string, event: WorkerStreamEvent): void {
    const set = this.listeners.get(workerId);
    if (!set || set.size === 0) return;
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch {
        // Isolate listener UI errors from RPC protocol handling.
      }
    }
  }

  getLiveSnapshot(workerId: string): WorkerLiveSnapshot | undefined {
    const worker = this.live.get(workerId);
    if (!worker) return undefined;
    return {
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
            const msg = parseAgentMessage(item);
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
    const data = await this.sendRpcCommand(
      worker,
      { type: "clear_queue" },
      5_000,
    );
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
      this.userAttachments.set(workerId, { driving: false });
    }
  }

  /** Escalates an attached console to active owner driving so the parent bot does not race mid-interaction. */
  markUserDriving(workerId: string): void {
    const existing = this.userAttachments.get(workerId);
    if (existing) {
      existing.driving = true;
    } else {
      this.userAttachments.set(workerId, { driving: true });
    }
  }

  isUserDriving(workerId: string): boolean {
    return this.userAttachments.get(workerId)?.driving === true;
  }

  /**
   * Detaches the owner's console cleanly. Flushes any unanswered held `needs_input` dialog to the
   * parent bot immediately so dialogs are never stranded, or flushes one concise handback summary
   * if the worker settled/paused/errored while the owner was actively driving it.
   */
  detachUser(workerId: string): void {
    const att = this.userAttachments.get(workerId);
    this.userAttachments.delete(workerId);
    if (!att || this.closed) return;
    const rec = this.records.get(workerId);
    if (!rec) return;

    if (rec.pendingDialog && att.heldDialogRequestId === rec.pendingDialog.requestId) {
      const label = rec.label ?? rec.workerId;
      this.deliver(formatDialogDelivery(rec, rec.pendingDialog));
      this.notifier.notify(`Pi worker needs input (${label})`, rec.pendingDialog.title ?? rec.pendingDialog.message ?? rec.pendingDialog.method);
      return;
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
      throw new ValidationError(
        `Owner is currently interacting with worker "${workerId}" in the console; wait until they close it.`,
      );
    }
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
      activeTools: new Map(),
      queuedSteering: [],
      queuedFollowUp: [],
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
      worker.streaming = undefined;
      worker.activeTools.clear();
      this.rejectAllPending(worker, err);
      this.live.delete(record.workerId);
      record.status = "error";
      record.lastError = err.message;
      record.pendingDialog = undefined;
      this.touch(record);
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
      this.live.delete(record.workerId);
      const wasWorking = record.status === "working" || record.status === "waiting_input";
      record.pendingDialog = undefined;
      const att = this.userAttachments.get(record.workerId);
      if (att) att.heldDialogRequestId = undefined;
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
    if (worker.stopping || worker.settled) return;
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
      const parsed = parseAgentMessage(event.message);
      if (parsed) {
        if (parsed.role === "assistant") {
          worker.streaming = createStreamingState(parsed);
        }
        this.emitStream(rec.workerId, { type: "message_start", message: parsed });
      }
      return;
    }

    if (event.type === "message_update") {
      const updated = applyRpcMessageUpdate(worker.streaming, event);
      worker.streaming = updated.state;
      this.emitStream(rec.workerId, {
        type: "message_update",
        message: updated.message,
        ...(updated.subType ? { subType: updated.subType } : {}),
      });
      return;
    }

    if (event.type === "message_end" && isPlainObject(event.message)) {
      const parsed = parseAgentMessage(event.message);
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
      if (worker.activeTools.size >= MAX_TRACKED_ACTIVE_TOOLS) {
        const oldest = worker.activeTools.keys().next().value;
        if (oldest !== undefined) worker.activeTools.delete(oldest);
      }
      worker.activeTools.set(event.toolCallId, {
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
        worker.activeTools.set(event.toolCallId, {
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
      worker.queuedSteering = [];
      worker.queuedFollowUp = [];
      const wasAborted = event.aborted === true || worker.aborting;
      worker.aborting = false;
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

  async sendToWorker(
    workerId: string,
    message: string,
    deliverAs: "followUp" | "steer" = "followUp",
    caller: WorkerMutationCaller = "bot",
  ): Promise<WorkerRecord> {
    this.assertNotOwnerDriving(workerId, caller);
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
      record.status = "stopped";
      this.touch(record);
      return record;
    }
    await this.terminateWorker(worker);
    return record;
  }

  async resumeWorker(workerId: string, prompt?: string, caller: WorkerMutationCaller = "bot"): Promise<WorkerRecord> {
    this.assertNotOwnerDriving(workerId, caller);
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
    this.userAttachments.clear();
    if (this.quietTimer) {
      clearInterval(this.quietTimer);
      this.quietTimer = undefined;
    }
    for (const workerId of [...this.listeners.keys()]) {
      this.emitStream(workerId, { type: "supervisor_shutdown" });
    }
    this.listeners.clear();
    const running = [...this.live.values()];
    await Promise.all(running.map((w) => this.terminateWorker(w)));
  }
}
