import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonObject, JsonValue } from "@earendil-works/pi-ai";
import {
  AssistantMessageComponent,
  getMarkdownTheme,
  ToolExecutionComponent,
  type AgentSession,
  type AgentSessionEvent,
  type Theme,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  Editor,
  Key,
  type KeybindingsManager,
  matchesKey,
  truncateToWidth,
  type Component,
  type EditorTheme,
  type Focusable,
  type OverlayOptions,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { QueuedPrompt, QueuedPromptMode } from "./prompt-coordinator.ts";

export type OverlayPhase = "opening" | "ready" | "closing";

export const BTW_OVERLAY_OPTIONS = {
  anchor: "right-center",
  width: "48%",
  minWidth: 52,
  maxHeight: "94%",
  margin: { top: 1, right: 1, bottom: 1 },
} satisfies OverlayOptions;

export interface BtwOverlayCallbacks {
  /** Enter submits as a steer, the follow-up key (Alt+Enter) as a follow-up; idle, both start a run. */
  onSubmit(text: string, mode: QueuedPromptMode): void;
  /** The dequeue key (Alt+Up): take back every queued prompt into the editor. */
  onDequeue(): void;
  onMain(): void;
  onClose(): void;
  onAbort(): void;
  onDispose?(): void;
}

type TranscriptItem = {
  component: Component;
  spacing: boolean;
  estimatedBytes: number;
};

const MAX_TRANSCRIPT_ITEMS = 160;
const MAX_TRANSCRIPT_ESTIMATED_BYTES = 256_000;
const MAX_TRANSCRIPT_ITEM_BYTES = 64_000;
const MAX_TOOL_FIELD_BYTES = 24_000;
const MAX_ASSISTANT_CONTENT_BYTES = 56_000;
const MAX_TOOL_RESULT_FIELD_BYTES = 16_000;
const MAX_TOOL_RESULT_BYTES = 36_000;
const MAX_PROJECTED_LINES = 1_200;
const MAX_PROJECTED_BYTES = 160_000;
const TRANSCRIPT_OMISSION_MARKER = "… older BTW transcript omitted; full child session retained …";
const ITEM_OMISSION_MARKER = "… older projected content omitted …";
/** Queued prompts listed above the editor; the rest collapse into one "+N more" line. */
const MAX_QUEUE_LINES = 4;
const BREATHING_FRAMES = ["●", "◉", "○", "◉"] as const;
const ACTIVITY_TICK_MS = 250;

type ChildActivity = "waiting" | "thinking" | "writing" | "tool";

export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1_000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

function estimateBytes(value: unknown): number {
  try {
    return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value));
  } catch {
    return 1_024;
  }
}

function utf8BytesAt(text: string, index: number): { bytes: number; units: number } {
  const first = text.charCodeAt(index);
  if (first >= 0xd800 && first <= 0xdbff && index + 1 < text.length) {
    const second = text.charCodeAt(index + 1);
    if (second >= 0xdc00 && second <= 0xdfff) return { bytes: 4, units: 2 };
  }
  if (first <= 0x7f) return { bytes: 1, units: 1 };
  if (first <= 0x7ff) return { bytes: 2, units: 1 };
  return { bytes: 3, units: 1 };
}

function utf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let used = 0;
  let start = text.length;
  while (start > 0) {
    let candidate = start - 1;
    const last = text.charCodeAt(candidate);
    if (last >= 0xdc00 && last <= 0xdfff && candidate > 0) {
      const previous = text.charCodeAt(candidate - 1);
      if (previous >= 0xd800 && previous <= 0xdbff) candidate -= 1;
    }
    const { bytes } = utf8BytesAt(text, candidate);
    if (used + bytes > maxBytes) break;
    used += bytes;
    start = candidate;
  }
  return text.slice(start);
}

function utf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let used = 0;
  let end = 0;
  while (end < text.length) {
    const { bytes, units } = utf8BytesAt(text, end);
    if (used + bytes > maxBytes) break;
    used += bytes;
    end += units;
  }
  return text.slice(0, end);
}

export function boundedText(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const marker = `${ITEM_OMISSION_MARKER}\n`;
  const markerBytes = Buffer.byteLength(marker);
  if (markerBytes >= maxBytes) return utf8Prefix(marker, maxBytes);
  return marker + utf8Tail(text, maxBytes - markerBytes);
}

function boundedValue(value: unknown, maxBytes: number): unknown {
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? String(value);
  } catch {
    return { projection: boundedText(String(value), Math.max(0, Math.floor((maxBytes - 32) / 6))) };
  }
  if (Buffer.byteLength(serialized) <= maxBytes) return value;
  // JSON string escaping can expand a retained code unit to six bytes. Reserve
  // wrapper overhead and use that worst case so the projection itself is hard-bounded.
  return { projection: boundedText(serialized, Math.max(0, Math.floor((maxBytes - 32) / 6))) };
}

function projectArgumentsRecord(
  value: unknown,
  maxBytes = MAX_TOOL_FIELD_BYTES,
): { value: JsonObject; omitted: boolean } {
  // Tool-call arguments are JSON, and boundedValue returns either that JSON
  // unchanged or a { projection: string } wrapper, so the result stays JSON.
  const projected = boundedValue(value, maxBytes);
  const omitted = projected !== value;
  if (typeof projected === "object" && projected !== null && !Array.isArray(projected)) {
    return { value: Object.fromEntries(Object.entries(projected)) as JsonObject, omitted };
  }
  return { value: { projection: projected as JsonValue }, omitted };
}

type TailProjection<T> = { block: T; omitted: boolean };

type RetainedTail<T> = { blocks: T[]; omitted: boolean };

/** Retain newest projected blocks within a serialized byte budget. */
function retainProjectedTail<S, T>(
  sources: readonly S[],
  byteBudget: number,
  markerBytes: number,
  initialBytes: number,
  project: (source: S, maxFieldBytes?: number) => TailProjection<T>,
  initiallyOmitted = false,
): RetainedTail<T> {
  const reverse: T[] = [];
  let encodedBytes = initialBytes;
  let omitted = initiallyOmitted;

  for (let index = sources.length - 1; index >= 0; index -= 1) {
    let projection = project(sources[index]!);
    let blockBytes = estimateBytes(projection.block);
    const reserveMarker = index > 0 || omitted || projection.omitted;
    const separatorBytes = reverse.length > 0 ? 1 : 0;
    const markerReserve = reserveMarker ? markerBytes + 1 : 0;

    if (encodedBytes + separatorBytes + blockBytes + markerReserve > byteBudget) {
      projection = project(
        sources[index]!,
        Math.max(0, Math.floor((byteBudget - encodedBytes - markerBytes - 64) / 6)),
      );
      blockBytes = estimateBytes(projection.block);
      if (encodedBytes + separatorBytes + blockBytes + markerBytes + 1 > byteBudget) {
        omitted = true;
        break;
      }
    }

    reverse.push(projection.block);
    encodedBytes += separatorBytes + blockBytes;
    omitted ||= projection.omitted;
  }

  if (reverse.length < sources.length) omitted = true;
  return { blocks: reverse.reverse(), omitted };
}

type AssistantBlockProjection = TailProjection<AssistantMessage["content"][number]>;

function projectAssistantBlock(
  block: AssistantMessage["content"][number],
  maxFieldBytes = MAX_TOOL_FIELD_BYTES,
): AssistantBlockProjection {
  if (block.type === "text") {
    const text = boundedText(block.text, maxFieldBytes);
    return {
      block: { type: "text", text },
      omitted: text !== block.text || Boolean(block.textSignature),
    };
  }
  if (block.type === "thinking") {
    const thinking = boundedText(block.thinking, maxFieldBytes);
    return {
      block: {
        type: "thinking",
        thinking,
        ...(block.redacted === undefined ? {} : { redacted: block.redacted }),
      },
      omitted: thinking !== block.thinking || Boolean(block.thinkingSignature),
    };
  }
  const argumentsProjection = projectArgumentsRecord(block.arguments, maxFieldBytes);
  return {
    block: {
      type: "toolCall",
      id: block.id,
      name: block.name,
      arguments: argumentsProjection.value,
    },
    omitted: argumentsProjection.omitted || Boolean(block.thoughtSignature),
  };
}

export function projectAssistantMessage(message: AssistantMessage): AssistantMessage {
  const markerBlock: AssistantMessage["content"][number] = {
    type: "text",
    text: ITEM_OMISSION_MARKER,
  };
  const markerBytes = estimateBytes(markerBlock);
  const retained = retainProjectedTail(
    message.content,
    MAX_ASSISTANT_CONTENT_BYTES,
    markerBytes,
    2, // JSON array brackets
    projectAssistantBlock,
  );
  const content = retained.blocks;
  if (retained.omitted) content.unshift(markerBlock);
  return {
    role: "assistant",
    content,
    api: message.api,
    provider: message.provider,
    model: message.model,
    usage: message.usage,
    stopReason: message.stopReason,
    ...(message.errorMessage
      ? { errorMessage: boundedText(message.errorMessage, 4_000) }
      : {}),
    timestamp: message.timestamp,
  };
}

export function projectToolArguments(value: unknown): unknown {
  return boundedValue(value, MAX_TOOL_FIELD_BYTES);
}

export interface ProjectedToolContent {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  [key: string]: unknown;
}

export interface ProjectedToolResult {
  content: ProjectedToolContent[];
  details?: unknown;
  isError: boolean;
  terminate?: boolean;
}

interface ProjectableToolResult {
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string; [key: string]: unknown }>;
  details?: unknown;
  isError?: boolean;
  terminate?: boolean;
}

function projectToolBlock(
  block: ProjectableToolResult["content"][number],
  maxFieldBytes = MAX_TOOL_RESULT_FIELD_BYTES,
): { block: ProjectedToolContent; omitted: boolean } {
  if (typeof block.text === "string") {
    const text = boundedText(block.text, maxFieldBytes);
    return { block: { ...block, text }, omitted: text !== block.text };
  }
  if (typeof block.data === "string" && Buffer.byteLength(block.data) > maxFieldBytes) {
    return {
      block: { ...block, data: "", text: "[projected image data omitted]" },
      omitted: true,
    };
  }
  return { block: { ...block }, omitted: false };
}

export function projectToolResult(result: ProjectableToolResult): ProjectedToolResult {
  let projectedDetails = result.details === undefined
    ? undefined
    : boundedValue(result.details, MAX_TOOL_RESULT_FIELD_BYTES);
  let omitted = projectedDetails !== result.details;
  const baseResult = (): ProjectedToolResult => ({
    content: [],
    ...(projectedDetails === undefined ? {} : { details: projectedDetails }),
    isError: result.isError ?? false,
    ...(result.terminate === undefined ? {} : { terminate: result.terminate }),
  });
  if (estimateBytes(baseResult()) > MAX_TOOL_RESULT_BYTES - 1_024) {
    projectedDetails = { projection: ITEM_OMISSION_MARKER };
    omitted = true;
  }

  const contentBudget = MAX_TOOL_RESULT_BYTES - estimateBytes(baseResult()) + 2;
  const markerBlock: ProjectedToolContent = { type: "text", text: ITEM_OMISSION_MARKER };
  const markerBytes = estimateBytes(markerBlock);
  const retained = retainProjectedTail(
    result.content,
    contentBudget,
    markerBytes,
    0,
    projectToolBlock,
    omitted,
  );
  omitted = retained.omitted;
  const content = retained.blocks;
  if (omitted) content.unshift(markerBlock);
  return {
    content,
    ...(projectedDetails === undefined ? {} : { details: projectedDetails }),
    isError: result.isError ?? false,
    ...(result.terminate === undefined ? {} : { terminate: result.terminate }),
  };
}

function messageText(message: AgentMessage): string {
  if (message.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  return message.content
    .map((block) => (block.type === "text" ? block.text : "[image]"))
    .join("\n");
}

function padAnsi(text: string, width: number): string {
  const clipped = truncateToWidth(text, width, "");
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

function framed(theme: Theme, content: string, width: number, borderColor: "border" | "borderAccent" = "border"): string {
  const inner = Math.max(1, width - 2);
  return theme.fg(borderColor, "│") + padAnsi(content, inner) + theme.fg(borderColor, "│");
}

export class BtwOverlay implements Component, Focusable {
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly callbacks: BtwOverlayCallbacks;
  private readonly keybindings: KeybindingsManager;
  private readonly editor: Editor;
  private queue: QueuedPrompt[] = [];
  private readonly transcript: TranscriptItem[] = [];
  private transcriptEstimatedBytes = 0;
  private omittedTranscriptItems = 0;
  private readonly pendingTools = new Map<string, ToolExecutionComponent>();
  private readonly toolProjectionBytes = new WeakMap<Component, { args: number; result: number }>();
  private readonly childStatuses = new Map<string, string>();
  private _focused = false;
  private phase: OverlayPhase = "opening";
  private phaseMessage = "Forking the parent's latest state…";
  private parentRunning = false;
  private childRunning = false;
  private childActivity: ChildActivity = "waiting";
  private activeToolName: string | undefined;
  private activityStartedAt: number | undefined;
  private spinnerFrame = 0;
  private activityTimer: ReturnType<typeof setInterval> | undefined;
  private childSession: AgentSession | undefined;
  private forkLeafId: string | null = null;
  private scrollFromBottom = 0;
  private lastTranscriptViewport = 8;
  private lastMaxScroll = 0;
  private disposed = false;

  constructor(tui: TUI, theme: Theme, keybindings: KeybindingsManager, callbacks: BtwOverlayCallbacks) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.callbacks = callbacks;

    const editorTheme: EditorTheme = {
      borderColor: (text) => theme.fg(this._focused ? "borderAccent" : "borderMuted", text),
      selectList: {
        selectedPrefix: (text) => theme.fg("accent", text),
        selectedText: (text) => theme.fg("accent", text),
        description: (text) => theme.fg("muted", text),
        scrollInfo: (text) => theme.fg("dim", text),
        noMatch: (text) => theme.fg("warning", text),
      },
    };
    this.editor = new Editor(tui, editorTheme, { paddingX: 1, autocompleteMaxVisible: 5 });
    this.editor.onSubmit = (text) => this.submit(text, "steer");
    this.startActivityTimer();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.editor.focused = value;
    this.requestRender();
  }

  setForkLeaf(id: string | null): void {
    this.forkLeafId = id;
    this.requestRender();
  }

  attachSession(session: AgentSession): void {
    this.childSession = session;
    this.phase = "ready";
    this.phaseMessage = "Independent context · shared workspace";
    if (!this.childRunning) this.stopActivityTimer();
    this.requestRender();
  }

  /** Submitting stays open while the child loads: prompts queue and run once it is ready. */
  setOpeningMessage(message: string): void {
    this.phase = "opening";
    this.phaseMessage = message;
    this.startActivityTimer();
    this.requestRender();
  }

  setClosing(message = "Closing child session…"): void {
    this.phase = "closing";
    this.phaseMessage = message;
    this.editor.disableSubmit = true;
    this.stopActivityTimer();
    this.requestRender();
  }

  setParentRunning(running: boolean): void {
    this.parentRunning = running;
    this.requestRender();
  }

  /** Prompts submitted but not yet delivered to the child's model, oldest first. */
  setQueue(queue: readonly QueuedPrompt[]): void {
    this.queue = [...queue];
    this.requestRender();
  }

  /** Put taken-back prompts into the editor ahead of any draft, as main's Alt+Up does. */
  restoreToEditor(prompts: readonly QueuedPrompt[]): void {
    if (prompts.length === 0) return;
    const draft = this.editor.getText();
    const combined = [prompts.map((prompt) => prompt.text).join("\n\n"), draft]
      .filter((text) => text.trim())
      .join("\n\n");
    this.editor.setText(combined);
    this.requestRender();
  }

  setChildStatus(key: string, text: string | undefined): void {
    if (text) this.childStatuses.set(key, text);
    else this.childStatuses.delete(key);
    this.requestRender();
  }

  focusEditor(): void {
    this.scrollFromBottom = 0;
    this.requestRender();
  }

  /** Positive deltas scroll toward older transcript lines; negative deltas return toward the tail. */
  scrollBy(delta: number): void {
    if (!Number.isFinite(delta) || delta === 0) return;
    this.scrollFromBottom = Math.max(
      0,
      Math.min(this.lastMaxScroll, this.scrollFromBottom + Math.trunc(delta)),
    );
    this.requestRender();
  }

  addNotice(message: string, type: "info" | "warning" | "error" = "info"): void {
    const color = type === "error" ? "error" : type === "warning" ? "warning" : "muted";
    const projected = boundedText(message, MAX_TRANSCRIPT_ITEM_BYTES);
    const lines = projected.split("\n");
    this.appendTranscript({
      spacing: this.transcript.length > 0,
      estimatedBytes: estimateBytes(projected),
      component: {
        invalidate() {},
        render: (width) => lines.flatMap((line) => wrapTextWithAnsi(this.theme.fg(color, `› ${line}`), Math.max(1, width))),
      },
    });
    this.requestRender();
  }

  handleSessionEvent(event: AgentSessionEvent): void {
    switch (event.type) {
      case "agent_start":
        this.childRunning = true;
        this.childActivity = "waiting";
        this.activeToolName = undefined;
        this.startActivityTimer(true);
        break;
      case "agent_settled":
        this.childRunning = false;
        this.childActivity = "waiting";
        this.activeToolName = undefined;
        if (this.phase !== "opening") this.stopActivityTimer();
        break;
      case "message_start":
        if (event.message.role === "user") {
          const text = boundedText(messageText(event.message), MAX_TRANSCRIPT_ITEM_BYTES);
          if (text) {
            this.appendTranscript({
              spacing: this.transcript.length > 0,
              estimatedBytes: estimateBytes(text),
              component: new UserMessageComponent(text, getMarkdownTheme(), 0),
            });
          }
        } else if (event.message.role === "assistant") {
          const component = new AssistantMessageComponent(undefined, false, getMarkdownTheme(), "thinking", 0);
          const projected = projectAssistantMessage(event.message);
          component.updateContent(projected);
          this.appendTranscript({
            spacing: this.transcript.length > 0,
            estimatedBytes: estimateBytes(projected.content),
            component,
          });
        }
        break;
      case "message_update":
        if (event.message.role === "assistant") {
          const sub = event.assistantMessageEvent?.type;
          if (sub === "thinking_start" || sub === "thinking_delta") {
            this.childActivity = "thinking";
            this.activeToolName = undefined;
          } else if (sub === "text_start" || sub === "text_delta") {
            this.childActivity = "writing";
            this.activeToolName = undefined;
          } else if (sub === "toolcall_start" || sub === "toolcall_delta") {
            this.childActivity = "tool";
            const lastTool = [...event.message.content].reverse().find((block) => block.type === "toolCall");
            if (lastTool?.type === "toolCall") this.activeToolName = lastTool.name;
          }
          const assistant = this.findStreamingAssistant();
          const projected = projectAssistantMessage(event.message);
          assistant?.updateContent(projected);
          if (assistant) this.updateTranscriptEstimate(assistant, estimateBytes(projected.content));
          this.projectToolCalls(event.message);
        }
        break;
      case "message_end":
        if (event.message.role === "assistant") {
          const assistant = this.findStreamingAssistant();
          const projected = projectAssistantMessage(event.message);
          assistant?.updateContent(projected);
          if (assistant) this.updateTranscriptEstimate(assistant, estimateBytes(projected.content));
          this.projectToolCalls(event.message);
          if (event.message.stopReason === "aborted" || event.message.stopReason === "error") {
            const errorMessage = event.message.stopReason === "aborted"
              ? "Child run aborted."
              : (event.message.errorMessage ?? "Child model request failed.");
            for (const component of this.pendingTools.values()) {
              component.updateResult({
                content: [{ type: "text", text: errorMessage }],
                isError: true,
              });
            }
            this.pendingTools.clear();
            this.addNotice(errorMessage, event.message.stopReason === "error" ? "error" : "warning");
          } else {
            for (const component of this.pendingTools.values()) component.setArgsComplete();
          }
        }
        break;
      case "tool_execution_start": {
        this.childActivity = "tool";
        this.activeToolName = event.toolName;
        const component = this.ensureTool(event.toolName, event.toolCallId, event.args);
        component.markExecutionStarted();
        break;
      }
      case "tool_execution_update": {
        const component = this.pendingTools.get(event.toolCallId);
        const projected = projectToolResult({ ...event.partialResult, isError: false });
        component?.updateResult(projected, true);
        if (component) this.updateToolResultEstimate(component, estimateBytes(projected));
        break;
      }
      case "tool_execution_end": {
        const component = this.pendingTools.get(event.toolCallId);
        const projected = projectToolResult({ ...event.result, isError: event.isError });
        component?.updateResult(projected);
        if (component) this.updateToolResultEstimate(component, estimateBytes(projected));
        this.pendingTools.delete(event.toolCallId);
        if (this.pendingTools.size === 0 && this.childRunning) {
          this.childActivity = "waiting";
          this.activeToolName = undefined;
        }
        break;
      }
      case "compaction_start":
        this.addNotice(`Compacting child context (${event.reason})…`, "info");
        break;
      case "compaction_end":
        if (event.aborted) this.addNotice("Child compaction aborted.", "warning");
        else if (event.errorMessage) this.addNotice(event.errorMessage, "error");
        else this.addNotice("Child context compacted.", "info");
        break;
      case "auto_retry_start":
        this.addNotice(`Retrying child request ${event.attempt}/${event.maxAttempts}…`, "warning");
        break;
      case "auto_retry_end":
        if (!event.success) this.addNotice(event.finalError ?? "Child retry failed.", "error");
        break;
      case "summarization_retry_scheduled":
        this.addNotice(`Retrying child summarization ${event.attempt}/${event.maxAttempts}…`, "warning");
        break;
      case "queue_update":
      case "agent_end":
      case "turn_start":
      case "turn_end":
      case "entry_appended":
      case "session_info_changed":
      case "thinking_level_changed":
      case "summarization_retry_attempt_start":
      case "summarization_retry_finished":
      case "bash_execution_update":
        break;
      default: {
        const exhaustive: never = event;
        void exhaustive;
      }
    }
    this.requestRender();
  }

  private appendTranscript(item: TranscriptItem): void {
    this.transcript.push(item);
    this.transcriptEstimatedBytes += item.estimatedBytes;
    this.enforceTranscriptCaps();
  }

  private updateTranscriptEstimate(component: Component, estimatedBytes: number): void {
    const item = this.transcript.findLast((candidate) => candidate.component === component);
    if (!item) return;
    this.transcriptEstimatedBytes += estimatedBytes - item.estimatedBytes;
    item.estimatedBytes = estimatedBytes;
    this.enforceTranscriptCaps();
  }

  private updateToolEstimate(
    component: Component,
    update: Partial<{ args: number; result: number }>,
  ): void {
    const current = this.toolProjectionBytes.get(component) ?? { args: 0, result: 0 };
    const next = { ...current, ...update };
    this.toolProjectionBytes.set(component, next);
    this.updateTranscriptEstimate(component, next.args + next.result);
  }

  private updateToolResultEstimate(component: Component, resultBytes: number): void {
    this.updateToolEstimate(component, { result: resultBytes });
  }

  private enforceTranscriptCaps(): void {
    while (
      this.transcript.length > 1 &&
      (
        this.transcript.length > MAX_TRANSCRIPT_ITEMS ||
        this.transcriptEstimatedBytes > MAX_TRANSCRIPT_ESTIMATED_BYTES
      )
    ) {
      const omitted = this.transcript.shift();
      if (!omitted) break;
      this.transcriptEstimatedBytes -= omitted.estimatedBytes;
      this.omittedTranscriptItems += 1;
    }
  }

  private findStreamingAssistant(): AssistantMessageComponent | undefined {
    for (let index = this.transcript.length - 1; index >= 0; index -= 1) {
      const component = this.transcript[index]!.component;
      if (component instanceof AssistantMessageComponent) return component;
    }
    return undefined;
  }

  private projectToolCalls(message: AssistantMessage): void {
    for (const block of message.content) {
      if (block.type !== "toolCall") continue;
      const projectedArgs = projectToolArguments(block.arguments);
      const component = this.ensureTool(block.name, block.id, projectedArgs);
      component.updateArgs(projectedArgs);
      this.updateToolEstimate(component, { args: estimateBytes(projectedArgs) });
    }
  }

  private ensureTool(name: string, id: string, args: unknown): ToolExecutionComponent {
    const existing = this.pendingTools.get(id);
    if (existing) return existing;
    const projectedArgs = projectToolArguments(args);
    const component = new ToolExecutionComponent(
      name,
      id,
      projectedArgs,
      { showImages: false },
      this.childSession?.getToolDefinition(name),
      this.tui,
      this.childSession?.sessionManager.getCwd() ?? process.cwd(),
    );
    component.setExpanded(false);
    this.pendingTools.set(id, component);
    const argsBytes = estimateBytes(projectedArgs);
    this.toolProjectionBytes.set(component, { args: argsBytes, result: 0 });
    this.appendTranscript({
      spacing: false,
      estimatedBytes: argsBytes,
      component,
    });
    return component;
  }

  private submit(raw: string, mode: QueuedPromptMode): void {
    const text = raw.trim();
    if (!text) return;
    const control = text.toLowerCase();
    this.editor.addToHistory(text);
    this.editor.setText("");

    if (control === "done" || control === "/done" || control === "/btw done") {
      this.callbacks.onClose();
      return;
    }
    if (control === "/main") {
      this.callbacks.onMain();
      return;
    }
    this.callbacks.onSubmit(text, mode);
  }

  /**
   * Pi's fullscreen renderer routes mouse events over the pane here. The wheel
   * scrolls the transcript by Pi's (already accelerated) wheel delta; a click
   * takes keyboard focus. Press and drag stay unhandled so Pi's screen-level
   * text selection keeps working over the pane, mirroring Pi's own Editor.
   */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel") {
      // Pi: negative wheelDelta scrolls up (toward older lines); scrollBy's
      // positive delta moves toward older lines.
      if (event.wheelDelta) this.scrollBy(-event.wheelDelta);
      return { handled: true };
    }
    if (event.type === "click" && event.button === "left") return { focus: true };
    return undefined;
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.ctrl("up"))) {
      this.scrollBy(Math.max(1, this.lastTranscriptViewport - 2));
      return;
    }
    if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.ctrl("down"))) {
      this.scrollBy(-Math.max(1, this.lastTranscriptViewport - 2));
      return;
    }
    if (matchesKey(data, Key.escape)) {
      if (this.childRunning) this.callbacks.onAbort();
      else this.callbacks.onMain();
      return;
    }
    if (this.keybindings.matches(data, "app.message.followUp")) {
      if (this.phase !== "closing") this.submit(this.editor.getExpandedText(), "followUp");
      return;
    }
    if (this.keybindings.matches(data, "app.message.dequeue")) {
      this.callbacks.onDequeue();
      return;
    }
    this.editor.handleInput(data);
    this.requestRender();
  }

  render(width: number): string[] {
    const panelWidth = Math.max(1, width);
    const innerWidth = Math.max(1, panelWidth - 2);
    const contentWidth = Math.max(1, innerWidth - 2);
    const actualTerminalRows = Math.max(1, this.tui.terminal.rows);
    const margin = BTW_OVERLAY_OPTIONS.margin;
    const availableRows = Math.max(1, actualTerminalRows - margin.top - margin.bottom);
    const targetHeight = Math.max(1, Math.min(Math.floor(actualTerminalRows * 0.94), availableRows));
    const borderColor = this._focused ? "borderAccent" : "border";
    const border = (value: string) => this.theme.fg(borderColor, value);
    const dimBorder = (value: string) => this.theme.fg("borderMuted", value);

    const frame = BREATHING_FRAMES[this.spinnerFrame % BREATHING_FRAMES.length]!;
    const elapsed = this.activityStartedAt === undefined
      ? undefined
      : formatElapsed(Date.now() - this.activityStartedAt);
    const parentDot = this.parentRunning
      ? this.theme.fg("warning", "●")
      : this.theme.fg("dim", "○");
    const parentStatus = `${parentDot} parent ${this.parentRunning ? "running" : "idle"}`;
    const focusLabel = this._focused ? this.theme.fg("accent", "FOCUSED") : this.theme.fg("dim", "VISIBLE");
    const fork = this.forkLeafId ? this.forkLeafId.slice(0, 8) : "root";
    const statusText = this.phase === "ready"
      ? (this.childRunning
        ? `${this.theme.fg("accent", frame)} child ${this.activityLabel()}${elapsed ? ` ${this.theme.fg("dim", elapsed)}` : ""}   ${parentStatus}`
        : `${this.theme.fg("success", "●")} child ready   ${parentStatus}`)
      : this.phase === "opening"
        ? `${this.theme.fg("warning", frame)} ${this.theme.fg("warning", this.phaseMessage)}${elapsed ? ` ${this.theme.fg("dim", elapsed)}` : ""}   ${parentStatus}`
        : this.theme.fg("warning", this.phaseMessage);

    // Editor already maintains a cursor-aware viewport. Keep it intact: tail
    // slicing can hide the current line and cursor when editing near the top of
    // a long multiline message.
    const renderedEditorLines = this.editor.render(contentWidth);
    const shortLayout = targetHeight < 18;
    const editorBudget = shortLayout ? Math.max(1, targetHeight - 4) : renderedEditorLines.length;
    const cursorLine = renderedEditorLines.findIndex((line) => line.includes(CURSOR_MARKER));
    const editorStart = cursorLine < 0
      ? Math.max(0, renderedEditorLines.length - editorBudget)
      : Math.max(0, Math.min(cursorLine, renderedEditorLines.length - editorBudget));
    const editorLines = renderedEditorLines.slice(editorStart, editorStart + editorBudget);
    const queueLines = shortLayout ? [] : this.renderQueue(contentWidth);
    const fixedLines = 8 + editorLines.length + queueLines.length;
    const transcriptViewport = shortLayout ? 0 : Math.max(1, targetHeight - fixedLines);
    this.lastTranscriptViewport = transcriptViewport;

    const projectedReverse: string[] = [];
    let projectedBytes = 0;
    let renderOmitted = this.omittedTranscriptItems > 0;

    transcriptItems:
    for (let itemIndex = this.transcript.length - 1; itemIndex >= 0; itemIndex -= 1) {
      const item = this.transcript[itemIndex]!;
      const rendered = item.component.render(contentWidth);
      for (let lineIndex = rendered.length - 1; lineIndex >= 0; lineIndex -= 1) {
        const line = truncateToWidth(rendered[lineIndex]!, contentWidth, "");
        const lineBytes = Buffer.byteLength(line);
        if (
          projectedReverse.length >= MAX_PROJECTED_LINES ||
          projectedBytes + lineBytes > MAX_PROJECTED_BYTES
        ) {
          renderOmitted = true;
          break transcriptItems;
        }
        projectedReverse.push(line);
        projectedBytes += lineBytes;
      }
      if (item.spacing && itemIndex > 0) {
        if (projectedReverse.length >= MAX_PROJECTED_LINES) {
          renderOmitted = true;
          break;
        }
        projectedReverse.push("");
      }
    }

    const allTranscriptLines = projectedReverse.reverse();
    if (renderOmitted) {
      allTranscriptLines.unshift(this.theme.fg("warning", TRANSCRIPT_OMISSION_MARKER));
    }
    if (allTranscriptLines.length === 0) {
      if (this.phase === "opening") {
        allTranscriptLines.push(this.theme.fg("muted", "Start typing — BTW sends it the moment it's ready."));
      } else {
        allTranscriptLines.push(this.theme.fg("muted", "Ask a side question while main keeps working."));
        allTranscriptLines.push(this.theme.fg("dim", "BTW sees main's later work only when it checks for updates."));
      }
    } else if (this.phase === "ready" && this.childRunning && this.childActivity === "waiting") {
      const waitParts = [
        `${this.theme.fg("accent", frame)} ${this.theme.fg("muted", "Waiting for model…")}`,
        ...(elapsed ? [this.theme.fg("dim", elapsed)] : []),
        ...(this.parentRunning ? [this.theme.fg("dim", "· independent of main")] : []),
      ];
      allTranscriptLines.push("");
      allTranscriptLines.push(truncateToWidth(waitParts.join(" "), contentWidth, ""));
    }

    this.lastMaxScroll = Math.max(0, allTranscriptLines.length - transcriptViewport);
    this.scrollFromBottom = Math.min(this.scrollFromBottom, this.lastMaxScroll);
    const start = Math.max(0, allTranscriptLines.length - transcriptViewport - this.scrollFromBottom);
    const visibleTranscript = allTranscriptLines.slice(start, start + transcriptViewport);
    while (visibleTranscript.length < transcriptViewport) visibleTranscript.unshift("");

    const extensionStatus = [...this.childStatuses.values()].at(-1);
    const phaseLine = extensionStatus ? `${this.phaseMessage} · ${extensionStatus}` : this.phaseMessage;

    const lines: string[] = [];
    const title = ` BTW  /  FORK ${fork} `;
    const titleWidth = Math.min(innerWidth, visibleWidth(title));
    lines.push(border("╭─") + this.theme.fg("accent", this.theme.bold(truncateToWidth(title, titleWidth, ""))) + border("─".repeat(Math.max(0, innerWidth - titleWidth - 1)) + "╮"));
    if (!shortLayout) {
      lines.push(framed(this.theme, ` ${statusText}`, panelWidth, borderColor));
      lines.push(framed(this.theme, ` ${focusLabel} ${this.theme.fg("dim", `· ${phaseLine}`)}`, panelWidth, borderColor));
      lines.push(dimBorder("├") + dimBorder("─".repeat(innerWidth)) + dimBorder("┤"));
      for (const line of visibleTranscript) lines.push(framed(this.theme, ` ${line}`, panelWidth, borderColor));
      if (this.scrollFromBottom > 0) {
        const scrollHint = ` ↑ ${this.scrollFromBottom} older · PgDn latest `;
        const hintWidth = Math.min(innerWidth - 2, visibleWidth(scrollHint));
        lines.push(
          dimBorder("├─") +
          this.theme.fg("dim", truncateToWidth(scrollHint, hintWidth, "")) +
          dimBorder("─".repeat(Math.max(0, innerWidth - hintWidth - 1)) + "┤"),
        );
      } else {
        lines.push(dimBorder("├") + dimBorder("─".repeat(innerWidth)) + dimBorder("┤"));
      }
    }
    for (const line of queueLines) lines.push(framed(this.theme, ` ${line}`, panelWidth, borderColor));
    for (const line of editorLines) lines.push(framed(this.theme, ` ${line}`, panelWidth, borderColor));
    lines.push(framed(this.theme, ` ${this.theme.fg("dim", this.actionHint())}`, panelWidth, borderColor));
    if (!shortLayout) {
      lines.push(framed(this.theme, ` ${this.theme.fg("dim", "Wheel/PgUp/PgDn scroll · click in/out to focus")}`, panelWidth, borderColor));
    }
    lines.push(border("╰") + border("─".repeat(innerWidth)) + border("╯"));

    const rendered = lines.map((line) => truncateToWidth(line, panelWidth, ""));
    return rendered;
  }

  /** The keys that matter right now, as main's editor would treat them. */
  private actionHint(): string {
    if (this.phase === "closing") return "Closing…";
    if (this.childRunning) {
      const followUpKey = this.keybindings.getKeys("app.message.followUp")[0];
      return [
        "Enter steer",
        ...(followUpKey ? [`${followUpKey} follow-up`] : []),
        "Esc stop",
      ].join(" · ");
    }
    return `${this.phase === "opening" ? "Enter queue" : "Enter send"} · Esc main · /done close`;
  }

  /** Main's pending-messages block: one dim line per queued prompt and how to take them back. */
  private renderQueue(width: number): string[] {
    if (this.queue.length === 0) return [];
    const shown = this.queue.length > MAX_QUEUE_LINES ? this.queue.slice(0, MAX_QUEUE_LINES - 1) : this.queue;
    const lines = shown.map((prompt) => {
      const label = prompt.mode === "followUp" ? "Follow-up" : "Steering";
      const firstLine = prompt.text.split("\n", 1)[0] ?? "";
      return truncateToWidth(this.theme.fg("dim", `${label}: ${firstLine}`), width);
    });
    if (shown.length < this.queue.length) {
      lines.push(this.theme.fg("dim", `+${this.queue.length - shown.length} more queued`));
    }
    const dequeueKey = this.keybindings.getKeys("app.message.dequeue")[0];
    if (dequeueKey) {
      lines.push(truncateToWidth(this.theme.fg("dim", `↳ ${dequeueKey} to edit all queued messages`), width));
    }
    return lines;
  }

  invalidate(): void {
    this.editor.invalidate();
    for (const item of this.transcript) item.component.invalidate();
  }

  private activityLabel(): string {
    switch (this.childActivity) {
      case "thinking":
        return "thinking";
      case "writing":
        return "writing";
      case "tool":
        return this.activeToolName ? `running ${this.activeToolName}` : "running tool";
      case "waiting":
        return "waiting for model";
    }
  }

  private startActivityTimer(resetStart = false): void {
    if (this.disposed) return;
    if (resetStart || this.activityStartedAt === undefined) {
      this.activityStartedAt = Date.now();
      this.spinnerFrame = 0;
    }
    if (this.activityTimer) return;
    this.activityTimer = setInterval(() => {
      if (this.disposed) {
        this.stopActivityTimer();
        return;
      }
      this.spinnerFrame = (this.spinnerFrame + 1) % BREATHING_FRAMES.length;
      this.requestRender();
    }, ACTIVITY_TICK_MS);
    this.activityTimer.unref?.();
  }

  private stopActivityTimer(): void {
    if (this.activityTimer) {
      clearInterval(this.activityTimer);
      this.activityTimer = undefined;
    }
    this.activityStartedAt = undefined;
    this.spinnerFrame = 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopActivityTimer();
    this.pendingTools.clear();
    this.transcript.length = 0;
    this.transcriptEstimatedBytes = 0;
    this.callbacks.onDispose?.();
  }

  private requestRender(): void {
    if (!this.disposed) this.tui.requestRender();
  }
}
