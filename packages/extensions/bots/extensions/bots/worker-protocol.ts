// Pure, zero-IO Pi RPC wire-message parsers, delta-only streaming message accumulator, and
// bounded JSONL message readers shared by WorkerSupervisor and WorkerConsoleOverlay.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  JsonObject,
  JsonValue,
  TextContent,
  ThinkingContent,
  ToolCall,
  ToolResultMessage,
  Usage,
  UserMessage,
} from "@earendil-works/pi-ai";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { isPlainObject } from "./types.ts";

export type AssistantContentBlock = TextContent | ThinkingContent | ToolCall;

export interface StreamingMessageState {
  readonly base: Omit<AssistantMessage, "content">;
  readonly blocks: ReadonlyMap<number, AssistantContentBlock>;
  readonly toolJson: ReadonlyMap<number, string>;
}

/** Upper bound on bytes read from the tail of a persisted worker `.jsonl` file on initial hydration. */
export const MAX_TAIL_READ_BYTES = 512 * 1024;
export const MAX_HYDRATED_MESSAGES = 160;

export function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function parseUsage(raw: unknown): Usage {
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

export function toJsonValue(raw: unknown, seen?: WeakSet<object>): JsonValue | undefined {
  if (raw === null || typeof raw === "string" || typeof raw === "boolean") return raw;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== "object") return undefined;
  const visited = seen ?? new WeakSet<object>();
  if (visited.has(raw)) return "[Circular]";
  if (Array.isArray(raw)) {
    visited.add(raw);
    try {
      const out: JsonValue[] = [];
      for (const item of raw) {
        const converted = toJsonValue(item, visited);
        out.push(converted === undefined ? null : converted);
      }
      return out;
    } finally {
      visited.delete(raw);
    }
  }
  if (isPlainObject(raw)) {
    return toJsonObject(raw, visited);
  }
  return undefined;
}

export function toJsonObject(raw: unknown, seen?: WeakSet<object>): JsonObject {
  const out: JsonObject = {};
  if (!isPlainObject(raw)) return out;
  const visited = seen ?? new WeakSet<object>();
  if (visited.has(raw)) return out;
  visited.add(raw);
  try {
    for (const [k, v] of Object.entries(raw)) {
      const converted = toJsonValue(v, visited);
      if (converted !== undefined) out[k] = converted;
    }
    return out;
  } finally {
    visited.delete(raw);
  }
}

export function parseAssistantBlock(raw: unknown): AssistantContentBlock | undefined {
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
export function parseAgentMessage(raw: unknown, fallbackTimestamp = 0): AgentMessage | undefined {
  if (!isPlainObject(raw) || typeof raw.role !== "string") return undefined;
  const timestamp = typeof raw.timestamp === "number" ? raw.timestamp : fallbackTimestamp;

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

export function createStreamingState(initial?: AssistantMessage, fallbackTimestamp = 0): StreamingMessageState {
  const blocks = new Map<number, AssistantContentBlock>();
  if (initial) {
    initial.content.forEach((block, idx) => {
      blocks.set(idx, block.type === "toolCall" ? { ...block, arguments: { ...block.arguments } } : { ...block });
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
        timestamp: fallbackTimestamp,
      };
  return { base, blocks, toolJson: new Map() };
}

export function materializeStreamingMessage(state: StreamingMessageState): AssistantMessage {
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
 * Never mutates `current`; returns a fresh `StreamingMessageState` and materialized `AssistantMessage`
 * without sparse array holes.
 */
export function applyRpcMessageUpdate(
  current: StreamingMessageState | undefined,
  rawEvent: Record<string, unknown>,
  fallbackTimestamp = 0,
): { state: StreamingMessageState; message: AssistantMessage; subType?: string } {
  let base = current ? { ...current.base } : createStreamingState(undefined, fallbackTimestamp).base;
  const blocks = new Map<number, AssistantContentBlock>(current ? current.blocks : []);
  const toolJson = new Map<number, string>(current ? current.toolJson : []);

  if (isPlainObject(rawEvent.usage)) {
    base = { ...base, usage: parseUsage(rawEvent.usage) };
  }

  // Some SDK-shaped events carry a cumulative message snapshot directly; absorb it if present.
  if (isPlainObject(rawEvent.message) && rawEvent.message.role === "assistant") {
    const parsed = parseAgentMessage(rawEvent.message, fallbackTimestamp);
    if (parsed && parsed.role === "assistant") {
      const nextState = createStreamingState(parsed, fallbackTimestamp);
      const sub =
        isPlainObject(rawEvent.assistantMessageEvent) && typeof rawEvent.assistantMessageEvent.type === "string"
          ? rawEvent.assistantMessageEvent.type
          : undefined;
      return { state: nextState, message: parsed, ...(sub ? { subType: sub } : {}) };
    }
  }

  const sub = isPlainObject(rawEvent.assistantMessageEvent) ? rawEvent.assistantMessageEvent : undefined;
  const subType = sub && typeof sub.type === "string" ? sub.type : undefined;
  if (!sub || !subType) {
    const nextState: StreamingMessageState = { base, blocks, toolJson };
    return { state: nextState, message: materializeStreamingMessage(nextState) };
  }

  const idx =
    typeof sub.contentIndex === "number" && Number.isInteger(sub.contentIndex) && sub.contentIndex >= 0
      ? sub.contentIndex
      : 0;

  switch (subType) {
    case "text_start": {
      blocks.set(idx, { type: "text", text: "" });
      break;
    }
    case "text_delta": {
      const delta = typeof sub.delta === "string" ? sub.delta : "";
      const prev = blocks.get(idx);
      const prevText = prev?.type === "text" ? prev.text : "";
      blocks.set(idx, { type: "text", text: prevText + delta });
      break;
    }
    case "text_end": {
      const content = typeof sub.content === "string" ? sub.content : undefined;
      if (content !== undefined) {
        blocks.set(idx, { type: "text", text: content });
      }
      break;
    }
    case "thinking_start": {
      blocks.set(idx, { type: "thinking", thinking: "" });
      break;
    }
    case "thinking_delta": {
      const delta = typeof sub.delta === "string" ? sub.delta : "";
      const prev = blocks.get(idx);
      const prevThinking = prev?.type === "thinking" ? prev.thinking : "";
      blocks.set(idx, { type: "thinking", thinking: prevThinking + delta });
      break;
    }
    case "thinking_end": {
      const content = typeof sub.content === "string" ? sub.content : undefined;
      if (content !== undefined) {
        blocks.set(idx, { type: "thinking", thinking: content });
      }
      break;
    }
    case "toolcall_start": {
      const id = typeof sub.id === "string" && sub.id.length > 0 ? sub.id : `tc-${idx}`;
      const name = typeof sub.toolName === "string" && sub.toolName.length > 0 ? sub.toolName : "tool";
      blocks.set(idx, { type: "toolCall", id, name, arguments: {} });
      toolJson.set(idx, "");
      break;
    }
    case "toolcall_delta": {
      const delta = typeof sub.delta === "string" ? sub.delta : "";
      const prev = blocks.get(idx);
      const accumulated = (toolJson.get(idx) ?? "") + delta;
      toolJson.set(idx, accumulated);
      if (prev?.type === "toolCall") {
        try {
          const parsed: unknown = JSON.parse(accumulated);
          if (isPlainObject(parsed)) {
            blocks.set(idx, { ...prev, arguments: toJsonObject(parsed) });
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
        blocks.set(idx, toolCall);
      }
      toolJson.delete(idx);
      break;
    }
    case "done": {
      const parsed = parseAgentMessage(sub.message, fallbackTimestamp);
      if (parsed && parsed.role === "assistant") {
        const nextState = createStreamingState(parsed, fallbackTimestamp);
        return { state: nextState, message: parsed, subType };
      }
      break;
    }
    case "error": {
      const parsed = parseAgentMessage(sub.error, fallbackTimestamp);
      if (parsed && parsed.role === "assistant") {
        const nextState = createStreamingState(parsed, fallbackTimestamp);
        return { state: nextState, message: parsed, subType };
      }
      break;
    }
  }

  const nextState: StreamingMessageState = { base, blocks, toolJson };
  return { state: nextState, message: materializeStreamingMessage(nextState), subType };
}

/** Reads at most the last `maxBytes` of a file, dropping any partial leading line when sliced mid-file. */
export function readBoundedTailBytes(filePath: string, maxBytes = MAX_TAIL_READ_BYTES): { bytes: Buffer; size: number; ino: number } | undefined {
  if (!existsSync(filePath)) return undefined;
  let fd: number | undefined;
  try {
    const st = statSync(filePath);
    const start = Math.max(0, st.size - maxBytes);
    const length = st.size - start;
    if (length === 0) return { bytes: Buffer.alloc(0), size: 0, ino: st.ino };
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const bytesRead = readSync(fd, buf, offset, length - offset, start + offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    let slice = buf.subarray(0, offset);
    if (start > 0) {
      // Advance past the first LF byte so we never parse a mid-line UTF-8/JSON fragment.
      const nl = slice.indexOf(0x0a);
      slice = nl >= 0 ? slice.subarray(nl + 1) : Buffer.alloc(0);
    }
    return { bytes: Buffer.from(slice), size: start + offset, ino: st.ino };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export function readBoundedTailUtf8(filePath: string, maxBytes = MAX_TAIL_READ_BYTES): { text: string; size: number; ino: number } | undefined {
  const res = readBoundedTailBytes(filePath, maxBytes);
  if (!res) return undefined;
  return { text: res.bytes.toString("utf8"), size: res.size, ino: res.ino };
}

/** Splits raw UTF-8 bytes strictly on LF (`0x0a`) before decoding, keeping any trailing incomplete line undecoded. */
function parseCompleteJsonlByteLines(raw: Buffer): { messages: AgentMessage[]; remainder: Buffer } {
  const messages: AgentMessage[] = [];
  let start = 0;
  let idx: number;
  while ((idx = raw.indexOf(0x0a, start)) !== -1) {
    let lineEnd = idx;
    if (lineEnd > start && raw[lineEnd - 1] === 0x0d) lineEnd--;
    if (lineEnd > start) {
      const trimmed = raw.subarray(start, lineEnd).toString("utf8").trim();
      if (trimmed) {
        try {
          const entry = JSON.parse(trimmed) as unknown;
          if (isPlainObject(entry) && entry.type === "message" && isPlainObject(entry.message)) {
            const parsed = parseAgentMessage(entry.message);
            if (parsed) messages.push(parsed);
          }
        } catch {
          // Ignore malformed lines while another process appends.
        }
      }
    }
    start = idx + 1;
  }
  const remainder = start < raw.length ? Buffer.from(raw.subarray(start)) : Buffer.alloc(0);
  return { messages, remainder };
}

export interface IncrementalJsonlCursor {
  ino: number;
  offset: number;
  partial: Buffer;
}

/**
 * Incrementally reads newly appended `AgentMessage` records from a `.jsonl` session file.
 * On first call, file truncation, inode replacement, or a >`MAX_TAIL_READ_BYTES` burst, performs a
 * bounded tail read (`reset: true`) so large bursts never drop the final tail when polling stops.
 * Splits strictly on LF bytes before UTF-8 decoding so multi-byte codepoints spanning reads never corrupt.
 */
export function readSessionMessagesIncremental(
  sessionFile: string,
  cursor: IncrementalJsonlCursor | undefined,
  maxInitialMessages = MAX_HYDRATED_MESSAGES,
): { reset: boolean; messages: AgentMessage[]; cursor: IncrementalJsonlCursor | undefined; missing: boolean } {
  if (!existsSync(sessionFile)) {
    return { reset: true, messages: [], cursor: undefined, missing: true };
  }
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(sessionFile);
  } catch {
    return { reset: true, messages: [], cursor: undefined, missing: true };
  }

  const deltaBytes = cursor !== undefined ? st.size - cursor.offset : 0;
  const canAdvance =
    cursor !== undefined &&
    cursor.ino === st.ino &&
    deltaBytes >= 0 &&
    deltaBytes <= MAX_TAIL_READ_BYTES;

  if (canAdvance && deltaBytes === 0) {
    return { reset: false, messages: [], cursor, missing: false };
  }

  if (!canAdvance) {
    const tail = readBoundedTailBytes(sessionFile, MAX_TAIL_READ_BYTES);
    if (!tail) return { reset: true, messages: [], cursor: undefined, missing: true };
    const { messages, remainder } = parseCompleteJsonlByteLines(tail.bytes);
    return {
      reset: true,
      messages: messages.slice(-Math.max(1, maxInitialMessages)),
      cursor: { ino: tail.ino, offset: tail.size, partial: remainder },
      missing: false,
    };
  }

  let fd: number | undefined;
  let chunkBytes: Buffer;
  let readEnd = cursor.offset;
  try {
    fd = openSync(sessionFile, "r");
    const buf = Buffer.allocUnsafe(deltaBytes);
    let read = 0;
    while (read < deltaBytes) {
      const n = readSync(fd, buf, read, deltaBytes - read, cursor.offset + read);
      if (n <= 0) break;
      read += n;
    }
    readEnd = cursor.offset + read;
    chunkBytes = buf.subarray(0, read);
  } catch {
    return { reset: true, messages: [], cursor: undefined, missing: !existsSync(sessionFile) };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  const combined = cursor.partial.length > 0 ? Buffer.concat([cursor.partial, chunkBytes]) : chunkBytes;
  const { messages, remainder } = parseCompleteJsonlByteLines(combined);
  return {
    reset: false,
    messages,
    cursor: { ino: st.ino, offset: readEnd, partial: remainder },
    missing: false,
  };
}
