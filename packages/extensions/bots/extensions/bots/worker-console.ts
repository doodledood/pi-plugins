// Live in-tab worker console overlay for @doodledood/pi-bots.
// Attaches directly to WorkerSupervisor's single RPC process for owned workers (or read-only
// incremental JSONL tailing for unowned workers) so the parent bot stays active, triggers/inbox
// keep running, sibling workers keep executing, and <worker>.jsonl always has a single writer.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonObject, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  AssistantMessageComponent,
  getMarkdownTheme,
  initTheme,
  ToolExecutionComponent,
  UserMessageComponent,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  Editor,
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type EditorTheme,
  type Focusable,
  type KeybindingsManager,
  type OverlayOptions,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { existsSync } from "node:fs";
import { isPlainObject, stripControlChars, type PendingWorkerDialog, type WorkerRecord } from "./types.ts";
import { cut, wrapKeyHints, wrapPlain } from "./ui.ts";
import {
  readSessionMessagesIncremental,
  toJsonObject,
  type IncrementalJsonlCursor,
} from "./worker-protocol.ts";
import { normalizeOfflineWorkerStatus, readSessionMessages, type WorkerStreamEvent, type WorkerSupervisor } from "./workers.ts";

export const WORKER_CONSOLE_OVERLAY_OPTIONS: OverlayOptions = {
  anchor: "center",
  width: "92%",
  minWidth: 56,
  maxHeight: "92%",
  margin: { top: 1, right: 1, bottom: 1, left: 1 },
};

const MAX_TRANSCRIPT_ITEMS = 160;
const MAX_TRANSCRIPT_BYTES = 256_000;
const MAX_ITEM_TEXT_BYTES = 64_000;
const MAX_TOOL_FIELD_BYTES = 24_000;
const MAX_TOOL_RESULT_BYTES = 32_000;
const MAX_PROJECTED_LINES = 1_200;
const MAX_QUEUE_LINES = 3;
const ACTIVITY_TICK_MS = 250;
const DEFAULT_READONLY_POLL_MS = 1_000;
const BREATHING_FRAMES = ["●", "◉", "○", "◉"] as const;
const OMISSION_MARKER = "… older worker transcript omitted; full session preserved on disk …";
const FIELD_OMISSION_MARKER = "… content truncated for display …";

export type WorkerDialogAnswer =
  | { value: string; confirmed?: never; cancelled?: never }
  | { confirmed: boolean; value?: never; cancelled?: never }
  | { cancelled: true; value?: never; confirmed?: never };

export interface ReadOnlyPollResult {
  record?: WorkerRecord;
  ownerBotActive: boolean;
}

export type WorkerConsoleMode =
  | {
      kind: "owned";
      supervisor: WorkerSupervisor;
      botName: string;
      isBotRunning: () => boolean;
      onAnswerDialog: (dialog: PendingWorkerDialog, signal: AbortSignal) => Promise<WorkerDialogAnswer | undefined>;
    }
  | {
      kind: "readonly";
      ownerBotId: string;
      ownerBotName: string;
      ownerBotActive: boolean;
      onPollRecord?: () => ReadOnlyPollResult;
    };

export interface WorkerConsoleOptions {
  worker: WorkerRecord;
  mode: WorkerConsoleMode;
  tui: TUI;
  theme: Theme;
  keybindings: KeybindingsManager;
  onClose: () => void;
  now?: () => number;
  readOnlyPollMs?: number;
}

interface TranscriptItem {
  component: Component;
  spacing: boolean;
  estimatedBytes: number;
  toolCallId?: string;
}

let themeInitialized = false;

/** Ensures Pi's global theme singleton is ready before constructing native message/tool components. */
function ensurePiTheme(): void {
  if (themeInitialized) return;
  try {
    getMarkdownTheme().bold("x");
    themeInitialized = true;
  } catch {
    initTheme();
    themeInitialized = true;
  }
}

function estimateBytes(value: unknown): number {
  try {
    return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value));
  } catch {
    return 1_024;
  }
}

function boundedText(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const marker = `${FIELD_OMISSION_MARKER}\n`;
  const markerBytes = Buffer.byteLength(marker);
  if (markerBytes >= maxBytes) return FIELD_OMISSION_MARKER.slice(0, maxBytes);
  const keep = maxBytes - markerBytes;
  // Slice from tail cleanly on UTF-8 codepoint boundary.
  const buf = Buffer.from(text, "utf8");
  let start = Math.max(0, buf.length - keep);
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return marker + buf.subarray(start).toString("utf8");
}

function boundedToolArgs(args: unknown): JsonObject {
  if (!isPlainObject(args)) {
    return args === undefined ? {} : { value: String(args).slice(0, 512) };
  }
  const clean = toJsonObject(args);
  const serialized = JSON.stringify(clean);
  if (Buffer.byteLength(serialized) <= MAX_TOOL_FIELD_BYTES) {
    return clean;
  }
  return { preview: boundedText(serialized, Math.floor(MAX_TOOL_FIELD_BYTES / 2)) };
}

function projectAssistantMessage(msg: AssistantMessage): AssistantMessage {
  const content: AssistantMessage["content"] = msg.content.map((block) => {
    if (block.type === "text") {
      return { ...block, text: boundedText(block.text, MAX_ITEM_TEXT_BYTES) };
    }
    if (block.type === "thinking") {
      return { ...block, thinking: boundedText(block.thinking, MAX_ITEM_TEXT_BYTES) };
    }
    return { ...block, arguments: boundedToolArgs(block.arguments) };
  });
  return { ...msg, content };
}

function projectToolResult(
  raw: unknown,
  isError: boolean,
  durationMs?: number,
): {
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  details?: unknown;
  isError: boolean;
  durationMs?: number;
} {
  const rec = isPlainObject(raw) ? raw : {};
  const rawContent = Array.isArray(rec.content) ? rec.content : [];
  const content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> = [];
  let usedBytes = 0;
  for (const item of rawContent) {
    if (!isPlainObject(item)) continue;
    if (typeof item.text === "string") {
      const remaining = Math.max(0, MAX_TOOL_RESULT_BYTES - usedBytes);
      if (remaining <= 0) break;
      const text = boundedText(item.text, remaining);
      usedBytes += Buffer.byteLength(text);
      content.push({ type: "text", text });
    } else if (item.type === "image") {
      content.push({ type: "text", text: "[image output omitted]" });
    }
  }
  if (content.length === 0 && typeof raw === "string" && raw.length > 0) {
    content.push({ type: "text", text: boundedText(raw, MAX_TOOL_RESULT_BYTES) });
  }
  return {
    content,
    isError,
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function userMessageText(msg: AgentMessage): string {
  if (msg.role !== "user") return "";
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .map((b) => (b.type === "text" ? b.text : "[image]"))
    .join("\n");
}

function formatElapsed(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1_000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m ${rem}s`;
}

function padAnsi(text: string, width: number): string {
  const single = text.replace(/[\r\n]+/g, " ");
  const clipped = visibleWidth(single) > width ? truncateToWidth(single, width, "…") : single;
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

const COLLAPSIBLE_TOOL_RENDERER: ToolRenderers = {};

export class WorkerConsoleOverlay implements Component, Focusable {
  readonly ready: Promise<void>;

  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly mode: WorkerConsoleMode;
  private readonly onClose: () => void;
  private readonly now: () => number;
  private readonly readOnlyPollMs: number;
  private readonly editor: Editor | undefined;

  private record: WorkerRecord;
  private ownerBotActive: boolean;
  private sessionFileMissing = false;
  private readonly transcript: TranscriptItem[] = [];
  private transcriptBytes = 0;
  private omittedItems = 0;
  private readonly toolComponentsById = new Map<string, ToolExecutionComponent>();
  private readonly pendingTools = new Map<string, ToolExecutionComponent>();
  private readonly toolByteParts = new WeakMap<Component, { args: number; result: number }>();
  private streamingAssistant: AssistantMessageComponent | undefined;
  private toolsExpanded = false;
  private queuedSteering: string[] = [];
  private queuedFollowUp: string[] = [];
  private inlineNotice: { level: "info" | "warning" | "error"; text: string; kind?: "dialog-dismissed" | "transient" } | undefined;

  private _focused = true;
  private hydrating = true;
  private bufferedEvents: WorkerStreamEvent[] = [];
  private hydratedMessageKeys = new Set<string>();
  private disposed = false;
  private closed = false;
  private answeringDialog = false;
  private activeDialogAbort: AbortController | undefined;
  private submitting = false;
  private scrollFromBottom = 0;
  private lastTranscriptViewport = 8;
  private lastMaxScroll = 0;

  private spinnerFrame = 0;
  private activityStartedAt: number | undefined;
  private activityTimer: ReturnType<typeof setInterval> | undefined;
  private readOnlyTimer: ReturnType<typeof setInterval> | undefined;
  private readOnlyCursor: IncrementalJsonlCursor | undefined;
  private unsubscribeStream: (() => void) | undefined;

  constructor(options: WorkerConsoleOptions) {
    ensurePiTheme();
    this.tui = options.tui;
    this.theme = options.theme;
    this.keybindings = options.keybindings;
    this.mode = options.mode;
    this.onClose = options.onClose;
    this.now = options.now ?? Date.now;
    this.readOnlyPollMs = options.readOnlyPollMs ?? DEFAULT_READONLY_POLL_MS;
    this.record = { ...options.worker };
    this.ownerBotActive = options.mode.kind === "readonly" ? options.mode.ownerBotActive : true;

    if (this.mode.kind === "owned") {
      const editorTheme: EditorTheme = {
        borderColor: (text) => this.theme.fg(this._focused ? "borderAccent" : "borderMuted", text),
        selectList: {
          selectedPrefix: (text) => this.theme.fg("accent", text),
          selectedText: (text) => this.theme.fg("accent", text),
          description: (text) => this.theme.fg("muted", text),
          scrollInfo: (text) => this.theme.fg("dim", text),
          noMatch: (text) => this.theme.fg("warning", text),
        },
      };
      this.editor = new Editor(this.tui, editorTheme, { paddingX: 1, autocompleteMaxVisible: 5 });
      this.editor.focused = true;
      this.editor.onSubmit = (text) => {
        void this.handleSubmit(text, "steer");
      };
    }

    this.ready = this.start();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    if (this.editor) this.editor.focused = value;
  }

  private requestRender(): void {
    if (!this.disposed) this.tui.requestRender();
  }

  private start(): Promise<void> {
    if (this.record.status === "working") {
      const parsed = Date.parse(this.record.lastActivityAt);
      this.activityStartedAt = Number.isFinite(parsed) ? parsed : this.now();
      this.startActivityTimer();
    }

    if (this.mode.kind === "owned") {
      const { supervisor } = this.mode;
      supervisor.attachUser(this.record.workerId);
      this.unsubscribeStream = supervisor.subscribe(this.record.workerId, (event) => {
        if (this.disposed) return;
        if (event.type === "supervisor_shutdown") {
          this.close();
          return;
        }
        if (this.hydrating) {
          this.bufferedEvents.push(event);
          return;
        }
        this.applyStreamEvent(event);
      });
      return this.hydrateOwned();
    }

    this.pollReadOnlyMessages();
    if (this.ownerBotActive) {
      this.readOnlyTimer = setInterval(() => {
        if (this.disposed || this.mode.kind !== "readonly") return;
        let changed = false;
        const polled = this.mode.onPollRecord?.();
        if (polled) {
          if (polled.ownerBotActive !== this.ownerBotActive) {
            this.ownerBotActive = polled.ownerBotActive;
            changed = true;
          }
          if (
            polled.record &&
            (polled.record.status !== this.record.status ||
              polled.record.updatedAt !== this.record.updatedAt ||
              polled.record.pendingDialog?.requestId !== this.record.pendingDialog?.requestId)
          ) {
            this.record = { ...polled.record };
            this.syncActivityTimer();
            changed = true;
          }
          if (
            !this.ownerBotActive &&
            this.record.status !== "error" &&
            this.record.status !== "stopped" &&
            this.record.status !== "interrupted"
          ) {
            const prevStatus = this.record.status;
            const nextStatus = normalizeOfflineWorkerStatus(prevStatus);
            this.record = {
              ...this.record,
              status: nextStatus,
              ...(nextStatus === "interrupted" && (prevStatus === "working" || prevStatus === "waiting_input")
                ? { interruptedFrom: prevStatus }
                : {}),
              pendingDialog: undefined,
            };
            this.syncActivityTimer();
            changed = true;
          }
        }
        if (this.pollReadOnlyMessages()) {
          changed = true;
        }
        if (!this.ownerBotActive && this.readOnlyTimer) {
          clearInterval(this.readOnlyTimer);
          this.readOnlyTimer = undefined;
          changed = true;
        }
        if (changed) this.requestRender();
      }, this.readOnlyPollMs);
      this.readOnlyTimer.unref?.();
    }
    return Promise.resolve();
  }

  private async hydrateOwned(): Promise<void> {
    if (this.mode.kind !== "owned") return;
    const { supervisor } = this.mode;
    const workerId = this.record.workerId;

    if (!supervisor.isLive(workerId)) {
      if (!existsSync(this.record.sessionFile)) {
        this.sessionFileMissing = true;
        this.inlineNotice = {
          level: "error",
          text: `Worker session file is missing: ${this.record.sessionFile}`,
        };
      } else {
        this.sessionFileMissing = false;
        const persisted = readSessionMessages(this.record.sessionFile);
        this.hydrateMessages(persisted);
      }
      const watermark = supervisor.getStreamSeq();
      this.hydrating = false;
      this.reconcileBufferedEvents(watermark, undefined);
      this.requestRender();
      return;
    }

    let messages: AgentMessage[] = [];
    try {
      messages = await supervisor.getWorkerMessages(workerId);
    } catch (error) {
      this.inlineNotice = {
        level: "warning",
        text: `Could not load full worker history: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (this.disposed) return;

    this.sessionFileMissing = false;
    this.hydrateMessages(messages);

    // Read the live snapshot (and global stream watermark even if the worker exited mid-await)
    // synchronously right before flipping hydrating=false, then reconcile pre-watermark completed
    // messages BEFORE rendering snap's newer streamingMessage/activeTools to preserve exact order.
    const snap = supervisor.getLiveSnapshot(workerId);
    const watermark = snap?.seq ?? supervisor.getStreamSeq();
    this.hydrating = false;
    this.reconcileBufferedEvents(watermark, snap);
    this.requestRender();
  }

  private pollReadOnlyMessages(): boolean {
    const res = readSessionMessagesIncremental(this.record.sessionFile, this.readOnlyCursor);
    this.readOnlyCursor = res.cursor;
    if (res.missing) {
      const changed = !this.sessionFileMissing || this.hydrating;
      this.sessionFileMissing = true;
      this.clearTranscript();
      this.inlineNotice = {
        level: "warning",
        text: `Worker session file not found yet: ${this.record.sessionFile}`,
      };
      this.hydrating = false;
      if (changed) this.requestRender();
      return changed;
    }

    let changed = false;
    if (this.sessionFileMissing) {
      this.sessionFileMissing = false;
      this.inlineNotice = undefined;
      changed = true;
    }
    if (res.reset) {
      this.clearTranscript();
      changed = true;
    }
    if (res.messages.length > 0) {
      this.hydrateMessages(res.messages);
      changed = true;
    }
    if (this.hydrating) {
      this.hydrating = false;
      changed = true;
    }
    if (changed) this.requestRender();
    return changed;
  }

  private clearTranscript(): void {
    this.transcript.length = 0;
    this.transcriptBytes = 0;
    this.omittedItems = 0;
    this.toolComponentsById.clear();
    this.pendingTools.clear();
    this.streamingAssistant = undefined;
    this.hydratedMessageKeys.clear();
  }

  private messageDedupKey(msg: AgentMessage): string {
    const ts = "timestamp" in msg && typeof msg.timestamp === "number" ? msg.timestamp : 0;
    if (msg.role === "user") {
      return `user:${ts}:${userMessageText(msg).slice(0, 80)}`;
    }
    if (msg.role === "assistant") {
      const text = msg.content.map((b) => (b.type === "text" ? b.text : b.type === "toolCall" ? b.id : "")).join("|");
      return `assistant:${ts}:${text.slice(0, 80)}`;
    }
    if (msg.role === "toolResult") {
      return `toolResult:${msg.toolCallId}`;
    }
    return `${msg.role}:${ts}`;
  }

  private hydrateMessages(messages: readonly AgentMessage[]): void {
    const trackDedup = this.mode.kind === "owned" && this.hydrating;
    for (const msg of messages) {
      if (trackDedup) this.hydratedMessageKeys.add(this.messageDedupKey(msg));
      if (msg.role === "user") {
        const text = boundedText(userMessageText(msg), MAX_ITEM_TEXT_BYTES);
        if (text) {
          this.appendTranscript({
            spacing: this.transcript.length > 0,
            estimatedBytes: estimateBytes(text),
            component: new UserMessageComponent(text, getMarkdownTheme(), 0),
          });
        }
      } else if (msg.role === "assistant") {
        const projected = projectAssistantMessage(msg);
        const comp = new AssistantMessageComponent(projected, false, getMarkdownTheme(), "thinking", 0);
        this.appendTranscript({
          spacing: this.transcript.length > 0,
          estimatedBytes: estimateBytes(projected.content),
          component: comp,
        });
        for (const block of projected.content) {
          if (block.type === "toolCall") {
            const toolComp = this.ensureToolComponent(block.name, block.id, block.arguments);
            toolComp.setArgsComplete();
          }
        }
      } else if (msg.role === "toolResult") {
        this.applyToolResultMessage(msg);
      }
    }
  }

  private applyToolResultMessage(msg: ToolResultMessage): void {
    const comp = this.toolComponentsById.get(msg.toolCallId) ?? this.ensureToolComponent(msg.toolName, msg.toolCallId, {});
    const projected = projectToolResult({ content: msg.content, details: msg.details }, msg.isError);
    comp.updateResult(projected);
    this.updateToolByteParts(comp, { result: estimateBytes(projected) });
    this.pendingTools.delete(msg.toolCallId);
  }

  private reconcileBufferedEvents(
    watermark: number,
    snap: ReturnType<WorkerSupervisor["getLiveSnapshot"]>,
  ): void {
    const queued = this.bufferedEvents;
    this.bufferedEvents = [];

    const preEvents: WorkerStreamEvent[] = [];
    const postEvents: WorkerStreamEvent[] = [];
    for (const event of queued) {
      if (event.seq <= watermark) preEvents.push(event);
      else postEvents.push(event);
    }

    // 1. Hydrate any completed messages that arrived between get_messages and watermark BEFORE
    //    attaching snap's newer in-flight streamingMessage/activeTools, preserving exact order.
    for (const event of preEvents) {
      if (event.type === "message_end" && !this.hydratedMessageKeys.has(this.messageDedupKey(event.message))) {
        this.hydrateMessages([event.message]);
      } else if (!snap && (event.type === "status" || event.type === "queue_update" || event.type === "dialog_cleared" || event.type === "notice")) {
        this.applyStreamEvent(event);
      }
    }

    // 2. Apply live snapshot (or latest supervisor record if worker exited while hydrating).
    if (snap) {
      this.record = { ...snap.record };
      this.queuedSteering = [...snap.queuedSteering];
      this.queuedFollowUp = [...snap.queuedFollowUp];
      if (snap.streamingMessage) {
        const key = this.messageDedupKey(snap.streamingMessage);
        if (!this.hydratedMessageKeys.has(key)) {
          this.beginStreamingAssistant(snap.streamingMessage);
        }
      }
      for (const tool of snap.activeTools) {
        const comp = this.ensureToolComponent(tool.toolName, tool.toolCallId, tool.args);
        if (tool.started) comp.markExecutionStarted();
        if (tool.partialResult !== undefined) {
          const projected = projectToolResult(tool.partialResult, false);
          comp.updateResult(projected, true);
          this.updateToolByteParts(comp, { result: estimateBytes(projected) });
        }
      }
      this.syncActivityTimer();
    } else if (this.mode.kind === "owned") {
      const latest = this.mode.supervisor.getRecord(this.record.workerId);
      if (latest) {
        this.record = { ...latest };
        this.syncActivityTimer();
      }
    }

    // 3. Apply strictly post-watermark events in order, then release hydration dedup memory.
    for (const event of postEvents) {
      if ((event.type === "message_start" || event.type === "message_end") && this.hydratedMessageKeys.has(this.messageDedupKey(event.message))) {
        continue;
      }
      this.applyStreamEvent(event);
    }
    this.hydratedMessageKeys.clear();
  }

  private beginStreamingAssistant(msg: AssistantMessage): void {
    const projected = projectAssistantMessage(msg);
    const comp = new AssistantMessageComponent(undefined, false, getMarkdownTheme(), "thinking", 0);
    comp.updateContent(projected, true);
    this.streamingAssistant = comp;
    this.appendTranscript({
      spacing: this.transcript.length > 0,
      estimatedBytes: estimateBytes(projected.content),
      component: comp,
    });
    this.syncToolCallsFromAssistant(projected);
  }

  private syncToolCallsFromAssistant(msg: AssistantMessage): void {
    for (const block of msg.content) {
      if (block.type !== "toolCall") continue;
      const projectedArgs = boundedToolArgs(block.arguments);
      const comp = this.ensureToolComponent(block.name, block.id, projectedArgs);
      comp.updateArgs(projectedArgs);
      this.updateToolByteParts(comp, { args: estimateBytes(projectedArgs) });
    }
  }

  private ensureToolComponent(name: string, id: string, args: unknown): ToolExecutionComponent {
    const existing = this.toolComponentsById.get(id);
    if (existing) return existing;
    const projectedArgs = boundedToolArgs(args);
    // Pass `{}` (not `undefined`) so ToolExecutionComponent uses Pi's collapsible call/result fallback (Ctrl+O expands).
    const comp = new ToolExecutionComponent(name, id, projectedArgs, { showImages: false }, COLLAPSIBLE_TOOL_RENDERER, this.tui, this.record.cwd);
    comp.setExpanded(this.toolsExpanded);
    const argsBytes = estimateBytes(projectedArgs);
    this.toolComponentsById.set(id, comp);
    this.pendingTools.set(id, comp);
    this.toolByteParts.set(comp, { args: argsBytes, result: 0 });
    this.appendTranscript({
      spacing: false,
      estimatedBytes: argsBytes,
      component: comp,
      toolCallId: id,
    });
    return comp;
  }

  private addTranscriptNotice(text: string, level: "info" | "warning" | "error"): void {
    const color = level === "error" ? "error" : level === "warning" ? "warning" : "muted";
    const safe = boundedText(stripControlChars(text), MAX_ITEM_TEXT_BYTES);
    const lines = safe.split("\n");
    this.appendTranscript({
      spacing: this.transcript.length > 0,
      estimatedBytes: estimateBytes(safe),
      component: {
        invalidate() {},
        render: (width) => lines.flatMap((line) => wrapTextWithAnsi(this.theme.fg(color, `› ${line}`), Math.max(1, width))),
      },
    });
  }

  private enforceTranscriptCaps(): void {
    while (this.transcript.length > 1 && (this.transcript.length > MAX_TRANSCRIPT_ITEMS || this.transcriptBytes > MAX_TRANSCRIPT_BYTES)) {
      const removed = this.transcript.shift();
      if (!removed) break;
      this.transcriptBytes = Math.max(0, this.transcriptBytes - removed.estimatedBytes);
      if (removed.toolCallId) {
        this.toolComponentsById.delete(removed.toolCallId);
        this.pendingTools.delete(removed.toolCallId);
      }
      if (removed.component === this.streamingAssistant) {
        this.streamingAssistant = undefined;
      }
      this.omittedItems++;
    }
  }

  private appendTranscript(item: TranscriptItem): void {
    this.transcript.push(item);
    this.transcriptBytes += item.estimatedBytes;
    this.enforceTranscriptCaps();
  }

  private updateTranscriptEstimate(component: Component, nextBytes: number): void {
    for (let i = this.transcript.length - 1; i >= 0; i--) {
      const item = this.transcript[i]!;
      if (item.component === component) {
        this.transcriptBytes = Math.max(0, this.transcriptBytes + nextBytes - item.estimatedBytes);
        item.estimatedBytes = nextBytes;
        this.enforceTranscriptCaps();
        return;
      }
    }
  }

  private updateToolByteParts(component: Component, patch: Partial<{ args: number; result: number }>): void {
    const prev = this.toolByteParts.get(component) ?? { args: 0, result: 0 };
    const next = { ...prev, ...patch };
    this.toolByteParts.set(component, next);
    this.updateTranscriptEstimate(component, next.args + next.result);
  }

  private settlePendingToolsWith(message: string): void {
    for (const tool of this.pendingTools.values()) {
      const projected = { content: [{ type: "text", text: message }], isError: true };
      tool.updateResult(projected);
      this.updateToolByteParts(tool, { result: estimateBytes(projected) });
    }
    this.pendingTools.clear();
  }

  private abortActiveDialog(): void {
    if (this.activeDialogAbort) {
      this.activeDialogAbort.abort();
      this.activeDialogAbort = undefined;
    }
  }

  private applyStreamEvent(event: WorkerStreamEvent): void {
    switch (event.type) {
      case "agent_start":
        this.record = { ...event.record };
        this.sessionFileMissing = false;
        this.activityStartedAt = this.now();
        this.streamingAssistant = undefined;
        this.syncActivityTimer();
        break;
      case "status": {
        this.record = { ...event.record };
        if (event.record.status === "error" || event.record.status === "stopped" || event.record.status === "interrupted") {
          this.streamingAssistant = undefined;
          if (this.pendingTools.size > 0) {
            this.settlePendingToolsWith(
              event.record.lastError ?? (event.record.status === "interrupted" ? "Worker interrupted." : "Worker stopped."),
            );
          }
          // On unexpected crash, restore lost queued prompts into the editor if empty so user input is not lost.
          if (event.record.status === "error" && this.editor && (this.queuedSteering.length > 0 || this.queuedFollowUp.length > 0)) {
            const lost = [...this.queuedSteering, ...this.queuedFollowUp];
            if (this.editor.getText().trim().length === 0) {
              this.editor.setText(lost.join("\n\n"));
            }
          }
          this.queuedSteering = [];
          this.queuedFollowUp = [];
        }
        this.syncActivityTimer();
        break;
      }
      case "message_start":
        if (event.message.role === "user") {
          const text = boundedText(userMessageText(event.message), MAX_ITEM_TEXT_BYTES);
          if (text) {
            this.appendTranscript({
              spacing: this.transcript.length > 0,
              estimatedBytes: estimateBytes(text),
              component: new UserMessageComponent(text, getMarkdownTheme(), 0),
            });
          }
        } else if (event.message.role === "assistant") {
          this.beginStreamingAssistant(event.message);
        }
        break;
      case "message_update": {
        const projected = projectAssistantMessage(event.message);
        if (!this.streamingAssistant) {
          this.beginStreamingAssistant(projected);
        } else {
          this.streamingAssistant.updateContent(projected, true);
          this.updateTranscriptEstimate(this.streamingAssistant, estimateBytes(projected.content));
          this.syncToolCallsFromAssistant(projected);
        }
        break;
      }
      case "message_end":
        if (event.message.role === "assistant") {
          const projected = projectAssistantMessage(event.message);
          if (!this.streamingAssistant) {
            this.beginStreamingAssistant(projected);
          }
          if (this.streamingAssistant) {
            this.streamingAssistant.updateContent(projected, false);
            this.updateTranscriptEstimate(this.streamingAssistant, estimateBytes(projected.content));
          }
          this.syncToolCallsFromAssistant(projected);
          this.streamingAssistant = undefined;
          if (event.message.stopReason === "aborted" || event.message.stopReason === "error") {
            const detail =
              event.message.stopReason === "aborted"
                ? "Worker turn aborted."
                : (event.message.errorMessage ?? "Worker model error.");
            this.settlePendingToolsWith(detail);
            this.addTranscriptNotice(detail, event.message.stopReason === "error" ? "error" : "warning");
          } else {
            for (const tool of this.pendingTools.values()) tool.setArgsComplete();
          }
        } else if (event.message.role === "toolResult") {
          this.applyToolResultMessage(event.message);
        }
        break;
      case "tool_execution_start": {
        const comp = this.ensureToolComponent(event.toolName, event.toolCallId, event.args);
        comp.markExecutionStarted();
        break;
      }
      case "tool_execution_update": {
        const comp = this.ensureToolComponent(event.toolName, event.toolCallId, event.args);
        const projected = projectToolResult(event.partialResult, false);
        comp.updateResult(projected, true);
        this.updateToolByteParts(comp, { result: estimateBytes(projected) });
        break;
      }
      case "tool_execution_end": {
        const comp = this.ensureToolComponent(event.toolName, event.toolCallId, {});
        const projected = projectToolResult(event.result, event.isError, event.durationMs);
        comp.updateResult(projected, false);
        this.updateToolByteParts(comp, { result: estimateBytes(projected) });
        this.pendingTools.delete(event.toolCallId);
        break;
      }
      case "queue_update":
        this.queuedSteering = [...event.steering];
        this.queuedFollowUp = [...event.followUp];
        break;
      case "dialog_requested":
        this.record = { ...this.record, status: "waiting_input", pendingDialog: event.dialog };
        this.syncActivityTimer();
        break;
      case "dialog_cleared":
        this.abortActiveDialog();
        this.record = { ...this.record, pendingDialog: undefined };
        if (this.inlineNotice?.kind === "dialog-dismissed") {
          this.inlineNotice = undefined;
        }
        break;
      case "agent_settled":
        this.abortActiveDialog();
        this.record = { ...event.record };
        this.streamingAssistant = undefined;
        if (this.pendingTools.size > 0) {
          this.settlePendingToolsWith(event.aborted ? "Worker turn aborted." : "Worker settled.");
        }
        if (!event.aborted && event.record.status !== "error") {
          this.queuedSteering = [];
          this.queuedFollowUp = [];
        }
        if (this.inlineNotice && this.inlineNotice.level !== "error") {
          this.inlineNotice = undefined;
        }
        this.syncActivityTimer();
        break;
      case "notice":
        this.addTranscriptNotice(event.text, event.level);
        break;
      case "supervisor_shutdown":
        this.close();
        return;
      default: {
        const exhaustive: never = event;
        throw new Error(`Unhandled worker stream event: ${String(exhaustive)}`);
      }
    }
    this.requestRender();
  }

  private syncActivityTimer(): void {
    if (this.record.status === "working") {
      if (this.activityStartedAt === undefined) this.activityStartedAt = this.now();
      this.startActivityTimer();
    } else {
      this.stopActivityTimer();
      this.activityStartedAt = undefined;
    }
  }

  private startActivityTimer(): void {
    if (this.activityTimer || this.disposed) return;
    this.activityTimer = setInterval(() => {
      if (this.disposed) return;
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
  }

  scrollBy(delta: number): void {
    if (!Number.isFinite(delta) || delta === 0) return;
    // Allow +1 headroom when transitioning from scrollFromBottom=0 -> >0, where the scroll-tag
    // divider can shrink transcriptViewport by 1 row; render() clamps strictly to true lastMaxScroll.
    const maxCap = this.scrollFromBottom === 0 ? this.lastMaxScroll + 1 : this.lastMaxScroll;
    this.scrollFromBottom = Math.max(0, Math.min(maxCap, this.scrollFromBottom + Math.trunc(delta)));
    this.requestRender();
  }

  /**
   * Native Pi mouse routing per ADR 20261014-use-pi-native-mouse-routing-for-overlays:
   * handles wheel scrolling and left-click focus; leaves press/drag unhandled for text selection.
   */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel") {
      if (event.wheelDelta) this.scrollBy(-event.wheelDelta);
      return { handled: true };
    }
    if (event.type === "click" && event.button === "left") {
      return { focus: true };
    }
    return undefined;
  }

  private isEditorActive(): boolean {
    if (!this.editor || this.mode.kind !== "owned") return false;
    return !(this.sessionFileMissing && !this.mode.supervisor.isLive(this.record.workerId));
  }

  private async handleSubmit(raw: string, deliverAs: "steer" | "followUp"): Promise<void> {
    if (this.mode.kind !== "owned" || this.disposed) return;
    if (!this.isEditorActive()) return;
    const text = raw.trim();
    if (this.submitting) {
      // Guard against Editor.submitValue clearing the draft if submit raced an in-flight call.
      if (text && this.editor && this.editor.getText().trim().length === 0) {
        this.editor.setText(text);
        this.requestRender();
      }
      return;
    }

    const pendingDialog = this.record.pendingDialog;
    if (!text) {
      if (pendingDialog && deliverAs === "steer") {
        await this.handleAnswerDialog();
      }
      return;
    }

    // Never silently route typed text into `steer` while the worker is blocked waiting on a dialog.
    if (pendingDialog) {
      if (pendingDialog.method === "input" || pendingDialog.method === "editor") {
        const { supervisor } = this.mode;
        const workerId = this.record.workerId;
        this.submitting = true;
        if (this.editor) this.editor.disableSubmit = true;
        this.inlineNotice = undefined;
        this.editor?.addToHistory(text);
        this.editor?.setText("");
        this.requestRender();
        try {
          supervisor.markUserDriving(workerId);
          const updated = await supervisor.respondToDialog(workerId, pendingDialog.requestId, { value: text }, "owner");
          this.record = { ...updated };
          this.syncActivityTimer();
        } catch (error) {
          if (this.editor && !this.editor.getText().trim()) {
            this.editor.setText(text);
          }
          this.inlineNotice = {
            level: "error",
            text: error instanceof Error ? error.message : String(error),
          };
        } finally {
          this.submitting = false;
          if (this.editor) this.editor.disableSubmit = false;
          this.requestRender();
        }
        return;
      }
      if (this.editor && this.editor.getText().trim().length === 0) {
        this.editor.setText(text);
      }
      this.inlineNotice = {
        level: "warning",
        text: `Pending ${pendingDialog.method} dialog — press Ctrl+R to choose an option, or clear text and press Enter.`,
      };
      this.requestRender();
      return;
    }

    const { supervisor } = this.mode;
    const workerId = this.record.workerId;
    this.submitting = true;
    if (this.editor) this.editor.disableSubmit = true;
    this.inlineNotice = undefined;
    this.editor?.addToHistory(text);
    this.editor?.setText("");
    this.scrollFromBottom = 0;
    this.requestRender();

    try {
      if (!supervisor.isLive(workerId)) {
        const rec = await supervisor.resumeWorker(workerId, text, "owner");
        supervisor.markUserDriving(workerId);
        this.record = { ...rec };
        this.sessionFileMissing = false;
      } else {
        supervisor.markUserDriving(workerId);
        const rec = await supervisor.sendToWorker(workerId, text, deliverAs, "owner");
        this.record = { ...rec };
      }
      this.syncActivityTimer();
    } catch (error) {
      // Restore draft so user input is never lost on send/resume failure.
      if (this.editor && !this.editor.getText().trim()) {
        this.editor.setText(text);
      }
      this.inlineNotice = {
        level: "error",
        text: error instanceof Error ? error.message : String(error),
      };
    } finally {
      this.submitting = false;
      if (this.editor) this.editor.disableSubmit = false;
      this.requestRender();
    }
  }

  private async handleAnswerDialog(): Promise<void> {
    if (this.mode.kind !== "owned" || this.disposed || this.answeringDialog || this.submitting) return;
    const dialog = this.record.pendingDialog;
    if (!dialog) {
      this.inlineNotice = { level: "info", text: "Worker has no pending input dialog.", kind: "transient" };
      this.requestRender();
      return;
    }

    const { supervisor, onAnswerDialog } = this.mode;
    const workerId = this.record.workerId;
    this.answeringDialog = true;
    this.inlineNotice = undefined;
    // Activate owner driving BEFORE opening Pi's native selector so a background bot turn
    // cannot answer or race the dialog while the owner is choosing.
    supervisor.markUserDriving(workerId);
    const controller = new AbortController();
    this.activeDialogAbort = controller;
    this.requestRender();

    try {
      const answer = await onAnswerDialog(dialog, controller.signal);
      if (this.disposed || controller.signal.aborted) return;
      if (!answer) {
        this.inlineNotice = {
          level: "info",
          text: "Dialog dismissed — press Enter (empty prompt) or Ctrl+R to answer, or Ctrl+X to abort.",
          kind: "dialog-dismissed",
        };
        return;
      }
      const updated = await supervisor.respondToDialog(workerId, dialog.requestId, answer, "owner");
      this.record = { ...updated };
      this.syncActivityTimer();
    } catch (error) {
      if (!controller.signal.aborted) {
        this.inlineNotice = {
          level: "error",
          text: error instanceof Error ? error.message : String(error),
        };
      }
    } finally {
      if (this.activeDialogAbort === controller) this.activeDialogAbort = undefined;
      this.answeringDialog = false;
      this.requestRender();
    }
  }

  private async handleDequeue(): Promise<void> {
    if (this.mode.kind !== "owned" || this.disposed || !this.editor || !this.isEditorActive()) return;
    try {
      const cleared = await this.mode.supervisor.clearWorkerQueue(this.record.workerId);
      const restored = [...cleared.steering, ...cleared.followUp];
      if (restored.length === 0) return;
      // Mutating the worker's queue is an owner intervention: switch to driving so the bot won't race edits.
      this.mode.supervisor.markUserDriving(this.record.workerId);
      const draft = this.editor.getText();
      const combined = [restored.join("\n\n"), draft].filter((s) => s.trim().length > 0).join("\n\n");
      this.editor.setText(combined);
      this.inlineNotice = undefined;
    } catch (error) {
      this.inlineNotice = {
        level: "error",
        text: error instanceof Error ? error.message : String(error),
      };
    } finally {
      this.requestRender();
    }
  }

  private async handleAbort(): Promise<void> {
    if (this.mode.kind !== "owned" || this.disposed) return;
    if (this.record.status !== "working" && this.record.status !== "waiting_input") {
      this.inlineNotice = { level: "info", text: "Worker is not currently running.", kind: "transient" };
      this.requestRender();
      return;
    }
    this.inlineNotice = { level: "warning", text: "Aborting current worker turn…", kind: "transient" };
    this.requestRender();
    try {
      this.mode.supervisor.markUserDriving(this.record.workerId);
      // Per Pi RPC contract (docs/rpc-commands.md): clear_queue before abort and restore queued text into editor.
      if (this.queuedSteering.length > 0 || this.queuedFollowUp.length > 0) {
        try {
          const cleared = await this.mode.supervisor.clearWorkerQueue(this.record.workerId);
          const restored = [...cleared.steering, ...cleared.followUp];
          if (restored.length > 0 && this.editor) {
            const draft = this.editor.getText();
            const combined = [restored.join("\n\n"), draft].filter((s) => s.trim().length > 0).join("\n\n");
            this.editor.setText(combined);
          }
        } catch {
          // Still proceed to abort even if clear_queue fails on a minimal/unresponsive child.
        }
      }
      const updated = await this.mode.supervisor.abortWorker(this.record.workerId, "owner");
      this.record = { ...updated };
      if (updated.status !== "working" && updated.status !== "waiting_input" && this.inlineNotice?.kind === "transient") {
        this.inlineNotice = undefined;
      }
    } catch (error) {
      this.inlineNotice = {
        level: "error",
        text: error instanceof Error ? error.message : String(error),
      };
    } finally {
      this.requestRender();
    }
  }

  private toggleToolsExpanded(): void {
    this.toolsExpanded = !this.toolsExpanded;
    for (const comp of this.toolComponentsById.values()) {
      comp.setExpanded(this.toolsExpanded);
    }
    this.requestRender();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.dispose();
    this.onClose();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abortActiveDialog();
    this.stopActivityTimer();
    if (this.readOnlyTimer) {
      clearInterval(this.readOnlyTimer);
      this.readOnlyTimer = undefined;
    }
    this.unsubscribeStream?.();
    this.unsubscribeStream = undefined;
    if (this.mode.kind === "owned") {
      this.mode.supervisor.detachUser(this.record.workerId);
    }
    this.clearTranscript();
    this.bufferedEvents = [];
  }

  handleInput(data: string): void {
    if (this.disposed || this.answeringDialog) return;

    // Esc ALWAYS closes the worker console and returns to the bot — never aborts the worker.
    if (matchesKey(data, Key.escape)) {
      this.close();
      return;
    }
    if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.ctrl("up"))) {
      this.scrollBy(Math.max(1, this.lastTranscriptViewport - 2));
      return;
    }
    if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.ctrl("down"))) {
      this.scrollBy(-Math.max(1, this.lastTranscriptViewport - 2));
      return;
    }
    if (this.keybindings.matches(data, "app.tools.expand") || matchesKey(data, Key.ctrl("o"))) {
      this.toggleToolsExpanded();
      return;
    }

    if (this.mode.kind === "readonly") {
      if (data === "q") {
        this.close();
        return;
      }
      if (matchesKey(data, Key.up) || data === "k") {
        this.scrollBy(1);
        return;
      }
      if (matchesKey(data, Key.down) || data === "j") {
        this.scrollBy(-1);
        return;
      }
      return;
    }

    if (!this.isEditorActive()) {
      if (data === "q") {
        this.close();
        return;
      }
      if (matchesKey(data, Key.up) || data === "k") {
        this.scrollBy(1);
        return;
      }
      if (matchesKey(data, Key.down) || data === "j") {
        this.scrollBy(-1);
        return;
      }
      return;
    }

    if (matchesKey(data, Key.ctrl("x"))) {
      void this.handleAbort();
      return;
    }
    if (matchesKey(data, Key.ctrl("r"))) {
      if (!this.submitting) void this.handleAnswerDialog();
      return;
    }
    if (this.keybindings.matches(data, "app.message.followUp") || matchesKey(data, Key.alt("enter"))) {
      if (this.editor && !this.submitting) {
        void this.handleSubmit(this.editor.getExpandedText(), "followUp");
      }
      return;
    }
    if (this.keybindings.matches(data, "app.message.dequeue") || matchesKey(data, Key.alt("up"))) {
      void this.handleDequeue();
      return;
    }

    if (
      !this.submitting &&
      matchesKey(data, Key.enter) &&
      this.record.pendingDialog &&
      this.editor &&
      this.editor.getText().trim().length === 0
    ) {
      void this.handleAnswerDialog();
      return;
    }

    this.editor?.handleInput(data);
    this.requestRender();
  }

  invalidate(): void {
    this.editor?.invalidate();
    for (const item of this.transcript) item.component.invalidate();
  }

  private renderDialogBanner(contentWidth: number, maxRows: number): string[] {
    const dialog = this.record.pendingDialog;
    if (!dialog || maxRows <= 0) return [];
    const lines: string[] = [];
    const head = `Needs input (${dialog.method}): ${dialog.title ?? dialog.message ?? "worker prompt"}`;
    const headWrapped = wrapPlain(head, contentWidth);
    const hintLine =
      this.mode.kind === "owned"
        ? this.theme.fg(
            "accent",
            cut(
              dialog.method === "input" || dialog.method === "editor"
                ? "Type answer + Enter, or Ctrl+R for full prompt"
                : "Press Enter (empty prompt) or Ctrl+R to answer",
              contentWidth,
            ),
          )
        : undefined;

    const reserveHint = hintLine ? 1 : 0;
    const headBudget = Math.max(1, maxRows - reserveHint);
    for (const l of headWrapped.slice(0, headBudget)) {
      lines.push(this.theme.fg("warning", this.theme.bold(l)));
    }

    if (dialog.title && dialog.message && lines.length + reserveHint < maxRows) {
      const msgBudget = maxRows - lines.length - reserveHint;
      for (const l of wrapPlain(dialog.message, contentWidth).slice(0, msgBudget)) {
        lines.push(this.theme.fg("muted", l));
      }
    }

    if (dialog.options && dialog.options.length > 0 && lines.length + reserveHint < maxRows) {
      const optBudget = maxRows - lines.length - reserveHint;
      const total = dialog.options.length;
      const maxShownOptions = Math.min(4, optBudget);
      const needsOverflow = total > maxShownOptions;
      const shownCount = needsOverflow ? Math.min(4, Math.max(0, optBudget - 1)) : total;
      for (let i = 0; i < shownCount; i++) {
        lines.push(this.theme.fg("text", `  ${i + 1}. ${cut(dialog.options[i]!, Math.max(12, contentWidth - 6))}`));
      }
      if (total > shownCount && lines.length + reserveHint < maxRows) {
        const extra = total - shownCount;
        const overflowLabel =
          shownCount === 0
            ? `${total} ${total === 1 ? "option" : "options"}`
            : `+${extra} more ${extra === 1 ? "option" : "options"}`;
        lines.push(this.theme.fg("dim", `  ${overflowLabel}`));
      }
    }

    if (hintLine && lines.length < maxRows) {
      lines.push(hintLine);
    }
    return lines.slice(0, maxRows);
  }

  private renderQueueLines(contentWidth: number, maxRows: number): string[] {
    if (maxRows <= 0) return [];
    const items: Array<{ label: string; text: string }> = [
      ...this.queuedSteering.map((text) => ({ label: "steer", text })),
      ...this.queuedFollowUp.map((text) => ({ label: "follow-up", text })),
    ];
    if (items.length === 0) return [];
    const cap = Math.min(MAX_QUEUE_LINES, maxRows);
    const shownCount = items.length > cap ? Math.max(0, cap - 1) : items.length;
    const lines = items.slice(0, shownCount).map((q) =>
      this.theme.fg("dim", cut(`↳ ${q.label}: ${q.text}`, contentWidth)),
    );
    if (items.length > shownCount && lines.length < maxRows) {
      lines.push(this.theme.fg("dim", cut(`  +${items.length - shownCount} more queued`, contentWidth)));
    }
    return lines;
  }

  private isDriving(): boolean {
    return this.mode.kind === "owned" && this.mode.supervisor.isUserDriving(this.record.workerId);
  }

  private footerHints(): string[] {
    if (this.mode.kind === "readonly") {
      return ["ctrl+o tools", "pgup/dn scroll", "esc back"];
    }
    const exitHint = this.isDriving() ? "esc hand back" : "esc back to bot";
    if (this.record.pendingDialog) {
      const answerHint =
        this.record.pendingDialog.method === "input" || this.record.pendingDialog.method === "editor"
          ? "enter/ctrl+r answer"
          : "enter/ctrl+r choose";
      return [answerHint, "ctrl+x abort", "ctrl+o tools", "pgup/dn scroll", exitHint];
    }
    if (this.record.status === "working") {
      return ["enter steer", "alt+enter follow-up", "alt+up dequeue", "ctrl+x abort", "ctrl+o tools", "pgup/dn scroll", exitHint];
    }
    if (this.record.status === "idle") {
      return ["enter send", "ctrl+o tools", "pgup/dn scroll", exitHint];
    }
    if (this.sessionFileMissing) {
      return ["ctrl+o tools", "pgup/dn scroll", exitHint];
    }
    return ["enter resume & send", "ctrl+o tools", "pgup/dn scroll", exitHint];
  }

  render(width: number): string[] {
    const panelWidth = Math.max(24, width);
    const innerWidth = Math.max(20, panelWidth - 2);
    const contentWidth = Math.max(16, innerWidth - 2);
    const terminalRows = Math.max(12, this.tui.terminal.rows);
    const targetHeight = Math.max(10, Math.min(Math.floor(terminalRows * 0.92), terminalRows - 2));

    // Calm Graphite frame: quiet border around the modal so state dots and editor lead.
    const border = (s: string) => this.theme.fg("border", s);
    const dimBorder = (s: string) => this.theme.fg("borderMuted", s);
    const framedLine = (content: string) => `${border("│")} ${padAnsi(content, contentWidth)} ${border("│")}`;

    const labelPart = this.record.label ? `${this.record.label} (${this.record.workerId})` : this.record.workerId;
    const titleRaw = ` Worker: ${cut(labelPart, Math.max(10, innerWidth - 12))} `;
    const clippedTitle = truncateToWidth(titleRaw, Math.max(1, innerWidth - 1), "…");
    const titleWidth = visibleWidth(clippedTitle);
    const topLine =
      border("╭─") +
      this.theme.bold(this.theme.fg("text", clippedTitle)) +
      border(`${"─".repeat(Math.max(0, innerWidth - titleWidth - 1))}╮`);

    const frame = BREATHING_FRAMES[this.spinnerFrame % BREATHING_FRAMES.length]!;
    const elapsed = this.activityStartedAt !== undefined ? ` ${formatElapsed(this.now() - this.activityStartedAt)}` : "";
    const driving = this.isDriving();
    const drivingPlain = driving ? " · driving" : "";
    const drivingStyled = driving ? `${this.theme.fg("dim", " · ")}${this.theme.fg("accent", "driving")}` : "";

    let workerStatusStyled: string;
    let workerStatusPlain: string;
    switch (this.record.status) {
      case "working":
        workerStatusPlain = `${frame} working${elapsed}${drivingPlain}`;
        workerStatusStyled = `${this.theme.fg("accent", frame)} ${this.theme.fg("text", "working")}${elapsed ? this.theme.fg("dim", elapsed) : ""}${drivingStyled}`;
        break;
      case "waiting_input":
        workerStatusPlain = `● needs input${drivingPlain}`;
        workerStatusStyled = `${this.theme.fg("warning", "●")} ${this.theme.fg("warning", "needs input")}${drivingStyled}`;
        break;
      case "idle":
        workerStatusPlain = `● idle${drivingPlain}`;
        workerStatusStyled = `${this.theme.fg("muted", "●")} ${this.theme.fg("muted", "idle")}${drivingStyled}`;
        break;
      case "interrupted":
        workerStatusPlain = `○ interrupted${drivingPlain}`;
        workerStatusStyled = `${this.theme.fg("warning", "○")} ${this.theme.fg("warning", "interrupted")}${drivingStyled}`;
        break;
      case "error":
        workerStatusPlain = `✕ error${drivingPlain}`;
        workerStatusStyled = `${this.theme.fg("error", "✕")} ${this.theme.fg("error", "error")}${drivingStyled}`;
        break;
      case "stopped":
        workerStatusPlain = `○ stopped${drivingPlain}`;
        workerStatusStyled = `${this.theme.fg("dim", "○")} ${this.theme.fg("muted", "stopped")}${drivingStyled}`;
        break;
      default: {
        const exhaustive: never = this.record.status;
        throw new Error(`Unhandled worker status: ${String(exhaustive)}`);
      }
    }

    const fixedBotChrome = this.mode.kind === "owned" ? 14 : 13;
    const dynamicBotNameMax = Math.max(12, Math.min(40, contentWidth - visibleWidth(workerStatusPlain) - fixedBotChrome));

    let botSidePlain: string;
    let botSideStyled: string;
    if (this.mode.kind === "owned") {
      const botBusy = this.mode.isBotRunning();
      const shortBot = cut(this.mode.botName, dynamicBotNameMax);
      botSidePlain = `● bot:${shortBot} ${botBusy ? "working" : "live"}`;
      botSideStyled = botBusy
        ? `${this.theme.fg("accent", "●")} ${this.theme.fg("muted", `bot:${shortBot}`)} ${this.theme.fg("accent", "working")}`
        : `${this.theme.fg("success", "●")} ${this.theme.fg("muted", `bot:${shortBot}`)} ${this.theme.fg("dim", "live")}`;
    } else {
      const shortOwner = cut(this.mode.ownerBotName, dynamicBotNameMax);
      botSidePlain = `read-only · ${shortOwner}`;
      botSideStyled = this.theme.fg("warning", "read-only") + this.theme.fg("dim", ` · ${shortOwner}`);
    }

    const headerLines: string[] = [topLine];
    if (visibleWidth(workerStatusPlain) + 3 + visibleWidth(botSidePlain) <= contentWidth) {
      const gap = " ".repeat(Math.max(2, contentWidth - visibleWidth(workerStatusPlain) - visibleWidth(botSidePlain)));
      headerLines.push(framedLine(`${workerStatusStyled}${gap}${botSideStyled}`));
    } else {
      headerLines.push(framedLine(workerStatusStyled));
      headerLines.push(framedLine(botSideStyled));
    }

    if (this.mode.kind === "readonly") {
      const roNote = this.ownerBotActive
        ? "Active in another tab · tailing live"
        : `Run /resume_bot ${this.mode.ownerBotId} to interact`;
      for (const l of wrapPlain(roNote, contentWidth).slice(0, 2)) {
        headerLines.push(framedLine(this.theme.fg("dim", l)));
      }
    } else if (this.sessionFileMissing && this.record.status !== "working" && this.record.status !== "waiting_input" && this.record.status !== "idle") {
      headerLines.push(framedLine(this.theme.fg("error", cut("session file missing · cannot resume", contentWidth))));
    } else {
      headerLines.push(framedLine(this.theme.fg("dim", cut(`cwd: ${this.record.cwd}`, contentWidth))));
      if (this.record.status === "error" && this.record.lastError) {
        for (const l of wrapPlain(`err: ${this.record.lastError}`, contentWidth).slice(0, 2)) {
          headerLines.push(framedLine(this.theme.fg("error", l)));
        }
      } else if (this.record.status === "interrupted") {
        const prevNote = this.record.interruptedFrom ? ` (was ${this.record.interruptedFrom})` : "";
        headerLines.push(
          framedLine(this.theme.fg("warning", cut(`Interrupted by reload/shutdown${prevNote} · send a message to resume`, contentWidth))),
        );
      }
    }

    headerLines.push(dimBorder(`├${"─".repeat(innerWidth)}┤`));

    // Reserve pinned chrome (header + editor + footer hints + bottom border) first so Pi's
    // maxHeight slice can never crop the editor or exit hint on short terminals (18–24 rows).
    const hintLines = wrapKeyHints(this.footerHints(), contentWidth).map((l) => this.theme.fg("dim", l));
    const maxEditorRows = targetHeight < 20 ? 3 : Math.max(3, Math.min(6, Math.floor(targetHeight * 0.25)));
    const showEditor = this.isEditorActive();
    let editorLines: string[] = [];
    if (showEditor && this.editor) {
      const rawEditor = this.editor.render(contentWidth);
      if (rawEditor.length <= maxEditorRows || rawEditor.length <= 2) {
        editorLines = rawEditor;
      } else {
        // Keep Editor's top and bottom borders pinned while windowing only interior body lines around CURSOR_MARKER.
        const topBorder = rawEditor[0]!;
        const bottomBorder = rawEditor[rawEditor.length - 1]!;
        const body = rawEditor.slice(1, -1);
        const maxBody = Math.max(1, maxEditorRows - 2);
        const cursorIdx = body.findIndex((l) => l.includes(CURSOR_MARKER));
        const startIdx =
          cursorIdx < 0
            ? Math.max(0, body.length - maxBody)
            : Math.max(0, Math.min(cursorIdx, body.length - maxBody));
        editorLines = [topBorder, ...body.slice(startIdx, startIdx + maxBody), bottomBorder];
      }
    }

    const pinnedChrome = headerLines.length + editorLines.length + hintLines.length + 1; // +1 bottom border
    const wantsExtra = Boolean(
      this.scrollFromBottom > 0 ||
        this.record.pendingDialog ||
        this.inlineNotice ||
        this.queuedSteering.length > 0 ||
        this.queuedFollowUp.length > 0 ||
        !showEditor,
    );
    const lowerDividerCount = wantsExtra ? 1 : 0;
    const minTranscriptRows = targetHeight - pinnedChrome - lowerDividerCount >= 3 ? 2 : targetHeight - pinnedChrome - lowerDividerCount >= 1 ? 1 : 0;
    let extraBudget = Math.max(0, targetHeight - pinnedChrome - lowerDividerCount - minTranscriptRows);

    // Reserve inlineNotice rows ahead of dialog option previews so error/warning/abort feedback
    // is never starved to 0 rows when a multi-option select dialog is open on 18–24 row terminals.
    const rawWrappedNotice = this.inlineNotice ? wrapPlain(this.inlineNotice.text, contentWidth) : [];
    const noticeReserve =
      rawWrappedNotice.length === 0 || extraBudget === 0
        ? 0
        : this.record.pendingDialog
          ? Math.min(rawWrappedNotice.length, extraBudget >= 4 ? 2 : 1)
          : Math.min(rawWrappedNotice.length, extraBudget);

    const dialogBudget = this.record.pendingDialog ? Math.max(extraBudget > 0 ? 1 : 0, extraBudget - noticeReserve) : 0;
    const dialogLines = this.renderDialogBanner(contentWidth, dialogBudget);
    extraBudget = Math.max(0, extraBudget - dialogLines.length);

    let noticeLines: string[] = [];
    if (this.inlineNotice && extraBudget > 0) {
      const kept =
        rawWrappedNotice.length <= extraBudget
          ? rawWrappedNotice
          : [...rawWrappedNotice.slice(0, extraBudget - 1), cut(rawWrappedNotice.slice(extraBudget - 1).join(" "), contentWidth)];
      const noticeColor =
        this.inlineNotice.level === "error" ? "error" : this.inlineNotice.level === "warning" ? "warning" : "muted";
      noticeLines = kept.map((l) => this.theme.fg(noticeColor, l));
      extraBudget = Math.max(0, extraBudget - noticeLines.length);
    }

    const queueLines = this.renderQueueLines(contentWidth, extraBudget);

    const bottomRows = lowerDividerCount + dialogLines.length + noticeLines.length + queueLines.length + editorLines.length + hintLines.length + 1;
    const transcriptViewport = Math.max(0, targetHeight - headerLines.length - bottomRows);
    this.lastTranscriptViewport = Math.max(1, transcriptViewport);

    const projectedReverse: string[] = [];
    let renderOmitted = this.omittedItems > 0;
    if (transcriptViewport > 0) {
      outer: for (let i = this.transcript.length - 1; i >= 0; i--) {
        const item = this.transcript[i]!;
        const rendered = item.component.render(contentWidth);
        for (let j = rendered.length - 1; j >= 0; j--) {
          if (projectedReverse.length >= MAX_PROJECTED_LINES) {
            renderOmitted = true;
            break outer;
          }
          projectedReverse.push(truncateToWidth(rendered[j]!.replace(/[\r\n]+/g, " "), contentWidth, "…"));
        }
        if (item.spacing && i > 0) {
          if (projectedReverse.length >= MAX_PROJECTED_LINES) {
            renderOmitted = true;
            break;
          }
          projectedReverse.push("");
        }
      }
    }

    const allLines = projectedReverse.reverse();
    if (renderOmitted && transcriptViewport > 0) {
      allLines.unshift(this.theme.fg("warning", cut(OMISSION_MARKER, contentWidth)));
    }
    if (allLines.length === 0 && transcriptViewport > 0) {
      if (this.hydrating) {
        allLines.push(this.theme.fg("muted", cut("Loading worker transcript…", contentWidth)));
      } else if (this.sessionFileMissing) {
        allLines.push(this.theme.fg("muted", cut("Worker session file not found on disk.", contentWidth)));
      } else if (this.record.status === "working") {
        allLines.push(this.theme.fg("muted", cut(`${frame} Waiting for worker output…`, contentWidth)));
      } else {
        allLines.push(this.theme.fg("muted", cut("No messages in this worker session yet.", contentWidth)));
      }
    }

    this.lastMaxScroll = Math.max(0, allLines.length - transcriptViewport);
    this.scrollFromBottom = Math.min(this.scrollFromBottom, this.lastMaxScroll);
    const sliceStart = Math.max(0, allLines.length - transcriptViewport - this.scrollFromBottom);
    const visibleTranscript = transcriptViewport > 0 ? allLines.slice(sliceStart, sliceStart + transcriptViewport) : [];
    while (visibleTranscript.length < transcriptViewport) visibleTranscript.unshift("");

    const out: string[] = [...headerLines];
    for (const line of visibleTranscript) {
      out.push(framedLine(line));
    }

    if (lowerDividerCount > 0) {
      if (this.scrollFromBottom > 0) {
        const scrollTag = ` ↑ ${this.scrollFromBottom} older · PgDn latest `;
        const clippedTag = truncateToWidth(scrollTag, Math.max(1, innerWidth - 1), "…");
        const tagW = visibleWidth(clippedTag);
        out.push(
          dimBorder("├─") +
            this.theme.fg("dim", clippedTag) +
            dimBorder(`${"─".repeat(Math.max(0, innerWidth - tagW - 1))}┤`),
        );
      } else {
        out.push(dimBorder(`├${"─".repeat(innerWidth)}┤`));
      }
    }

    for (const line of dialogLines) out.push(framedLine(line));
    for (const line of noticeLines) out.push(framedLine(line));
    for (const line of queueLines) out.push(framedLine(line));
    for (const line of editorLines) out.push(framedLine(line));
    for (const line of hintLines) out.push(framedLine(line));
    out.push(border(`╰${"─".repeat(innerWidth)}╯`));

    return out.slice(0, targetHeight);
  }
}
