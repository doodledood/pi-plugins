// Live in-tab worker console overlay for @doodledood/pi-bots.
// Attaches directly to WorkerSupervisor's single RPC process for owned workers (or read-only
// JSONL tailing for unowned workers) so the parent bot stays active, triggers/inbox keep running,
// sibling workers keep executing, and <worker>.jsonl always has a single writer.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonObject, JsonValue, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  AssistantMessageComponent,
  getMarkdownTheme,
  initTheme,
  ToolExecutionComponent,
  UserMessageComponent,
  type Theme,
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
import { existsSync, statSync } from "node:fs";
import { stripControlChars, type PendingWorkerDialog, type WorkerRecord } from "./types.ts";
import { cut, wrapKeyHints, wrapPlain } from "./ui.ts";
import { readSessionMessages, type WorkerStreamEvent, type WorkerSupervisor } from "./workers.ts";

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

export type WorkerDialogAnswer = { value?: string; confirmed?: boolean; cancelled?: boolean };

export type WorkerConsoleMode =
  | {
      kind: "owned";
      supervisor: WorkerSupervisor;
      botName: string;
      isBotRunning: () => boolean;
      onAnswerDialog: (dialog: PendingWorkerDialog) => Promise<WorkerDialogAnswer | undefined>;
    }
  | {
      kind: "readonly";
      ownerBotId: string;
      ownerBotName: string;
      ownerBotActive: boolean;
      onPollRecord?: () => WorkerRecord | undefined;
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
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return args === undefined ? {} : { value: String(args).slice(0, 512) };
  }
  const serialized = JSON.stringify(args);
  if (Buffer.byteLength(serialized) <= MAX_TOOL_FIELD_BYTES) {
    return args as JsonObject;
  }
  return { preview: boundedText(serialized, Math.floor(MAX_TOOL_FIELD_BYTES / 2)) as JsonValue };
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
  const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const rawContent = Array.isArray(rec.content) ? rec.content : [];
  const content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> = [];
  let usedBytes = 0;
  for (const item of rawContent) {
    if (typeof item !== "object" || item === null) continue;
    const block = item as Record<string, unknown>;
    if (typeof block.text === "string") {
      const remaining = Math.max(0, MAX_TOOL_RESULT_BYTES - usedBytes);
      if (remaining <= 0) break;
      const text = boundedText(block.text, remaining);
      usedBytes += Buffer.byteLength(text);
      content.push({ type: "text", text });
    } else if (block.type === "image") {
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

function fileStatStamp(filePath: string): string {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return "missing";
  }
}

function padAnsi(text: string, width: number): string {
  const single = text.replace(/[\r\n]+/g, " ");
  const clipped = visibleWidth(single) > width ? truncateToWidth(single, width, "…") : single;
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

export class WorkerConsoleOverlay implements Component, Focusable {
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly mode: WorkerConsoleMode;
  private readonly onClose: () => void;
  private readonly now: () => number;
  private readonly readOnlyPollMs: number;
  private readonly editor: Editor | undefined;

  private record: WorkerRecord;
  private readonly transcript: TranscriptItem[] = [];
  private transcriptBytes = 0;
  private omittedItems = 0;
  private readonly allToolComponents = new Map<string, ToolExecutionComponent>();
  private readonly pendingTools = new Map<string, ToolExecutionComponent>();
  private streamingAssistant: AssistantMessageComponent | undefined;
  private toolsExpanded = false;
  private queuedSteering: string[] = [];
  private queuedFollowUp: string[] = [];
  private inlineNotice: { level: "info" | "warning" | "error"; text: string } | undefined;

  private _focused = true;
  private hydrating = true;
  private bufferedEvents: WorkerStreamEvent[] = [];
  private hydratedMessageKeys = new Set<string>();
  private disposed = false;
  private closed = false;
  private answeringDialog = false;
  private submitting = false;
  private scrollFromBottom = 0;
  private lastTranscriptViewport = 8;
  private lastMaxScroll = 0;

  private spinnerFrame = 0;
  private activityStartedAt: number | undefined;
  private activityTimer: ReturnType<typeof setInterval> | undefined;
  private readOnlyTimer: ReturnType<typeof setInterval> | undefined;
  private lastReadOnlyStamp = "";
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

    this.start();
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

  private start(): void {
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
      void this.hydrateOwned();
      return;
    }

    // Read-only mode (worker owned by another bot or opened from a non-bot tab).
    this.hydrateReadOnly();
    if (this.mode.ownerBotActive) {
      this.readOnlyTimer = setInterval(() => {
        if (this.disposed || this.mode.kind !== "readonly") return;
        const polled = this.mode.onPollRecord?.();
        let changed = false;
        if (polled && (polled.status !== this.record.status || polled.updatedAt !== this.record.updatedAt || polled.pendingDialog?.requestId !== this.record.pendingDialog?.requestId)) {
          this.record = { ...polled };
          changed = true;
        }
        const stamp = fileStatStamp(this.record.sessionFile);
        if (stamp !== this.lastReadOnlyStamp) {
          this.hydrateReadOnly();
          changed = true;
        }
        if (changed) this.requestRender();
      }, this.readOnlyPollMs);
      this.readOnlyTimer.unref?.();
    }
  }

  private async hydrateOwned(): Promise<void> {
    if (this.mode.kind !== "owned") return;
    const { supervisor } = this.mode;
    const workerId = this.record.workerId;

    if (!supervisor.isLive(workerId)) {
      if (!existsSync(this.record.sessionFile)) {
        this.inlineNotice = {
          level: "error",
          text: `Worker session file is missing: ${this.record.sessionFile}`,
        };
      } else {
        const persisted = readSessionMessages(this.record.sessionFile);
        this.hydrateMessages(persisted);
      }
      this.hydrating = false;
      this.drainBufferedEvents();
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

    this.hydrateMessages(messages);

    const snap = supervisor.getLiveSnapshot(workerId);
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
          comp.updateResult(projectToolResult(tool.partialResult, false), true);
        }
      }
      this.syncActivityTimer();
    }

    this.hydrating = false;
    this.drainBufferedEvents();
    this.requestRender();
  }

  private hydrateReadOnly(): void {
    this.lastReadOnlyStamp = fileStatStamp(this.record.sessionFile);
    this.clearTranscript();
    if (!existsSync(this.record.sessionFile)) {
      this.inlineNotice = {
        level: "warning",
        text: `Worker session file not found yet: ${this.record.sessionFile}`,
      };
      this.hydrating = false;
      this.requestRender();
      return;
    }
    const messages = readSessionMessages(this.record.sessionFile);
    this.hydrateMessages(messages);
    this.hydrating = false;
    this.requestRender();
  }

  private clearTranscript(): void {
    this.transcript.length = 0;
    this.transcriptBytes = 0;
    this.omittedItems = 0;
    this.allToolComponents.clear();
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
    for (const msg of messages) {
      this.hydratedMessageKeys.add(this.messageDedupKey(msg));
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
    const comp = this.allToolComponents.get(msg.toolCallId) ?? this.ensureToolComponent(msg.toolName, msg.toolCallId, {});
    comp.updateResult(projectToolResult({ content: msg.content, details: msg.details }, msg.isError));
    this.pendingTools.delete(msg.toolCallId);
  }

  private drainBufferedEvents(): void {
    const queued = this.bufferedEvents;
    this.bufferedEvents = [];
    for (const event of queued) {
      if ((event.type === "message_start" || event.type === "message_end") && this.hydratedMessageKeys.has(this.messageDedupKey(event.message))) {
        continue;
      }
      this.applyStreamEvent(event);
    }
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
      const comp = this.ensureToolComponent(block.name, block.id, block.arguments);
      comp.updateArgs(boundedToolArgs(block.arguments));
    }
  }

  private ensureToolComponent(name: string, id: string, args: unknown): ToolExecutionComponent {
    const existing = this.allToolComponents.get(id);
    if (existing) return existing;
    const projectedArgs = boundedToolArgs(args);
    const comp = new ToolExecutionComponent(name, id, projectedArgs, { showImages: false }, undefined, this.tui, this.record.cwd);
    comp.setExpanded(this.toolsExpanded);
    this.allToolComponents.set(id, comp);
    this.pendingTools.set(id, comp);
    this.appendTranscript({
      spacing: false,
      estimatedBytes: estimateBytes(projectedArgs),
      component: comp,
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

  private appendTranscript(item: TranscriptItem): void {
    this.transcript.push(item);
    this.transcriptBytes += item.estimatedBytes;
    while (this.transcript.length > 1 && (this.transcript.length > MAX_TRANSCRIPT_ITEMS || this.transcriptBytes > MAX_TRANSCRIPT_BYTES)) {
      const removed = this.transcript.shift();
      if (!removed) break;
      this.transcriptBytes -= removed.estimatedBytes;
      this.omittedItems++;
    }
  }

  private applyStreamEvent(event: WorkerStreamEvent): void {
    switch (event.type) {
      case "agent_start":
        this.record = { ...event.record };
        this.activityStartedAt = this.now();
        this.streamingAssistant = undefined;
        this.syncActivityTimer();
        break;
      case "status":
        this.record = { ...event.record };
        this.syncActivityTimer();
        break;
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
          this.streamingAssistant?.updateContent(projected, false);
          this.syncToolCallsFromAssistant(projected);
          this.streamingAssistant = undefined;
          if (event.message.stopReason === "aborted" || event.message.stopReason === "error") {
            const detail =
              event.message.stopReason === "aborted"
                ? "Worker turn aborted."
                : (event.message.errorMessage ?? "Worker model error.");
            for (const tool of this.pendingTools.values()) {
              tool.updateResult({ content: [{ type: "text", text: detail }], isError: true });
            }
            this.pendingTools.clear();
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
        comp.updateResult(projectToolResult(event.partialResult, false), true);
        break;
      }
      case "tool_execution_end": {
        const comp = this.ensureToolComponent(event.toolName, event.toolCallId, {});
        comp.updateResult(projectToolResult(event.result, event.isError, event.durationMs), false);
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
        this.record = { ...this.record, pendingDialog: undefined };
        break;
      case "agent_settled":
        this.record = { ...event.record };
        this.streamingAssistant = undefined;
        this.pendingTools.clear();
        this.queuedSteering = [];
        this.queuedFollowUp = [];
        this.syncActivityTimer();
        break;
      case "notice":
        this.addTranscriptNotice(event.text, event.level);
        break;
      case "supervisor_shutdown":
        this.close();
        return;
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
    this.scrollFromBottom = Math.max(0, Math.min(this.lastMaxScroll, this.scrollFromBottom + Math.trunc(delta)));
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

  private async handleSubmit(raw: string, deliverAs: "steer" | "followUp"): Promise<void> {
    if (this.mode.kind !== "owned" || this.disposed || this.submitting) return;
    const text = raw.trim();
    if (!text) {
      if (this.record.pendingDialog && deliverAs === "steer") {
        await this.handleAnswerDialog();
      }
      return;
    }

    const { supervisor } = this.mode;
    const workerId = this.record.workerId;
    this.submitting = true;
    this.inlineNotice = undefined;
    this.editor?.addToHistory(text);
    this.editor?.setText("");
    this.scrollFromBottom = 0;
    this.requestRender();

    try {
      supervisor.markUserDriving(workerId);
      if (!supervisor.isLive(workerId)) {
        if (!existsSync(this.record.sessionFile)) {
          throw new Error(`Worker session file is missing: ${this.record.sessionFile}`);
        }
        const rec = await supervisor.resumeWorker(workerId, text, "owner");
        this.record = { ...rec };
      } else {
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
      this.requestRender();
    }
  }

  private async handleAnswerDialog(): Promise<void> {
    if (this.mode.kind !== "owned" || this.disposed || this.answeringDialog) return;
    const dialog = this.record.pendingDialog;
    if (!dialog) {
      this.inlineNotice = { level: "info", text: "Worker has no pending input dialog." };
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
    this.requestRender();

    try {
      const answer = await onAnswerDialog(dialog);
      if (this.disposed) return;
      if (!answer) {
        this.inlineNotice = {
          level: "info",
          text: "Dialog dismissed — press Enter (empty prompt) or Ctrl+R to answer, or Ctrl+X to abort.",
        };
        return;
      }
      const updated = await supervisor.respondToDialog(workerId, dialog.requestId, answer, "owner");
      this.record = { ...updated };
      this.syncActivityTimer();
    } catch (error) {
      this.inlineNotice = {
        level: "error",
        text: error instanceof Error ? error.message : String(error),
      };
    } finally {
      this.answeringDialog = false;
      this.requestRender();
    }
  }

  private async handleDequeue(): Promise<void> {
    if (this.mode.kind !== "owned" || this.disposed || !this.editor) return;
    try {
      const cleared = await this.mode.supervisor.clearWorkerQueue(this.record.workerId);
      const restored = [...cleared.steering, ...cleared.followUp];
      if (restored.length === 0) return;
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
      this.inlineNotice = { level: "info", text: "Worker is not currently running." };
      this.requestRender();
      return;
    }
    this.inlineNotice = undefined;
    try {
      this.mode.supervisor.markUserDriving(this.record.workerId);
      const updated = await this.mode.supervisor.abortWorker(this.record.workerId, "owner");
      this.record = { ...updated };
      this.inlineNotice = { level: "warning", text: "Abort requested for current worker turn." };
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
    for (const comp of this.allToolComponents.values()) {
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

    // Owned interactive mode.
    if (matchesKey(data, Key.ctrl("x"))) {
      void this.handleAbort();
      return;
    }
    if (matchesKey(data, Key.ctrl("r"))) {
      void this.handleAnswerDialog();
      return;
    }
    if (this.keybindings.matches(data, "app.message.followUp") || matchesKey(data, Key.alt("enter"))) {
      if (this.editor) {
        void this.handleSubmit(this.editor.getExpandedText(), "followUp");
      }
      return;
    }
    if (this.keybindings.matches(data, "app.message.dequeue") || matchesKey(data, Key.alt("up"))) {
      void this.handleDequeue();
      return;
    }

    // Enter on an empty editor while a dialog is pending opens the native dialog responder directly.
    if (matchesKey(data, Key.enter) && this.record.pendingDialog && this.editor && this.editor.getText().trim().length === 0) {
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

  private renderDialogBanner(contentWidth: number): string[] {
    const dialog = this.record.pendingDialog;
    if (!dialog) return [];
    const lines: string[] = [];
    const head = `Needs input (${dialog.method}): ${dialog.title ?? dialog.message ?? "worker prompt"}`;
    for (const l of wrapPlain(head, contentWidth)) {
      lines.push(this.theme.fg("warning", this.theme.bold(l)));
    }
    if (dialog.title && dialog.message) {
      for (const l of wrapPlain(dialog.message, contentWidth)) {
        lines.push(this.theme.fg("muted", l));
      }
    }
    if (dialog.options && dialog.options.length > 0) {
      const preview = dialog.options.slice(0, 4).map((o, i) => `${i + 1}. ${cut(o, Math.max(12, contentWidth - 6))}`);
      if (dialog.options.length > 4) preview.push(`+${dialog.options.length - 4} more options`);
      for (const opt of preview) {
        lines.push(this.theme.fg("text", `  ${opt}`));
      }
    }
    if (this.mode.kind === "owned") {
      lines.push(this.theme.fg("accent", cut("Press Enter (empty prompt) or Ctrl+R to answer", contentWidth)));
    }
    return lines;
  }

  private renderQueueLines(contentWidth: number): string[] {
    const items: Array<{ label: string; text: string }> = [
      ...this.queuedSteering.map((text) => ({ label: "steer", text })),
      ...this.queuedFollowUp.map((text) => ({ label: "follow-up", text })),
    ];
    if (items.length === 0) return [];
    const shown = items.slice(0, MAX_QUEUE_LINES);
    const lines = shown.map((q) =>
      this.theme.fg("dim", cut(`↳ ${q.label}: ${q.text}`, contentWidth)),
    );
    if (items.length > MAX_QUEUE_LINES) {
      lines.push(this.theme.fg("dim", cut(`  +${items.length - MAX_QUEUE_LINES} more queued`, contentWidth)));
    }
    return lines;
  }

  private footerHints(): string[] {
    if (this.mode.kind === "readonly") {
      return ["ctrl+o tools", "pgup/dn scroll", "esc back"];
    }
    if (this.record.pendingDialog) {
      return ["enter/ctrl+r answer", "ctrl+x abort", "ctrl+o tools", "pgup/dn scroll", "esc back to bot"];
    }
    if (this.record.status === "working") {
      return ["enter steer", "alt+enter follow-up", "alt+up dequeue", "ctrl+x abort", "ctrl+o tools", "pgup/dn scroll", "esc back to bot"];
    }
    if (this.record.status === "idle") {
      return ["enter send", "ctrl+o tools", "pgup/dn scroll", "esc back to bot"];
    }
    return ["enter resume & send", "ctrl+o tools", "pgup/dn scroll", "esc back to bot"];
  }

  render(width: number): string[] {
    const panelWidth = Math.max(24, width);
    const innerWidth = Math.max(20, panelWidth - 2);
    const contentWidth = Math.max(16, innerWidth - 2);
    const terminalRows = Math.max(12, this.tui.terminal.rows);
    const targetHeight = Math.max(10, Math.min(Math.floor(terminalRows * 0.92), terminalRows - 2));

    const borderColor = this._focused ? "borderAccent" : "border";
    const border = (s: string) => this.theme.fg(borderColor, s);
    const dimBorder = (s: string) => this.theme.fg("borderMuted", s);
    const framedLine = (content: string) => `${border("│")} ${padAnsi(content, contentWidth)} ${border("│")}`;

    // Title bar
    const labelPart = this.record.label ? `${this.record.label} (${this.record.workerId})` : this.record.workerId;
    const titleRaw = ` Worker: ${cut(labelPart, Math.max(10, innerWidth - 12))} `;
    const clippedTitle = truncateToWidth(titleRaw, Math.max(1, innerWidth - 1), "…");
    const titleWidth = visibleWidth(clippedTitle);
    const topLine =
      border("╭─") +
      this.theme.bold(this.theme.fg("text", clippedTitle)) +
      border(`${"─".repeat(Math.max(0, innerWidth - titleWidth - 1))}╮`);

    // Status row: worker status + live parent bot indicator (proving the bot stays running!)
    const frame = BREATHING_FRAMES[this.spinnerFrame % BREATHING_FRAMES.length]!;
    const elapsed = this.activityStartedAt !== undefined ? ` ${formatElapsed(this.now() - this.activityStartedAt)}` : "";
    let workerStatusStyled: string;
    let workerStatusPlain: string;
    switch (this.record.status) {
      case "working":
        workerStatusPlain = `${frame} working${elapsed}`;
        workerStatusStyled = `${this.theme.fg("accent", frame)} ${this.theme.fg("text", "working")}${elapsed ? this.theme.fg("dim", elapsed) : ""}`;
        break;
      case "waiting_input":
        workerStatusPlain = "● needs input";
        workerStatusStyled = `${this.theme.fg("warning", "●")} ${this.theme.fg("warning", "needs input")}`;
        break;
      case "idle":
        workerStatusPlain = "● idle";
        workerStatusStyled = `${this.theme.fg("success", "●")} ${this.theme.fg("muted", "idle")}`;
        break;
      case "error":
        workerStatusPlain = "✕ error";
        workerStatusStyled = `${this.theme.fg("error", "✕")} ${this.theme.fg("error", "error")}`;
        break;
      default:
        workerStatusPlain = "○ stopped";
        workerStatusStyled = `${this.theme.fg("muted", "○")} ${this.theme.fg("muted", "stopped")}`;
        break;
    }

    let botSidePlain: string;
    let botSideStyled: string;
    if (this.mode.kind === "owned") {
      const botBusy = this.mode.isBotRunning();
      const shortBot = cut(this.mode.botName, 20);
      botSidePlain = `● bot:${shortBot} ${botBusy ? "working" : "live"}`;
      botSideStyled = botBusy
        ? `${this.theme.fg("warning", "●")} ${this.theme.fg("muted", `bot:${shortBot}`)} ${this.theme.fg("warning", "working")}`
        : `${this.theme.fg("success", "●")} ${this.theme.fg("muted", `bot:${shortBot}`)} ${this.theme.fg("dim", "live")}`;
    } else {
      const shortOwner = cut(this.mode.ownerBotName, 18);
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

    // Subtle secondary line: mode / cwd
    if (this.mode.kind === "readonly") {
      const roNote = this.mode.ownerBotActive
        ? `Owned by ${this.mode.ownerBotName} in another tab · tailing live`
        : `Open ${this.mode.ownerBotName} (/resume_bot ${this.mode.ownerBotId}) to interact`;
      headerLines.push(framedLine(this.theme.fg("dim", cut(roNote, contentWidth))));
    } else if (this.record.status === "stopped" || this.record.status === "error") {
      const sub = this.record.lastError
        ? `err: ${this.record.lastError} · type a message to resume`
        : `cwd: ${this.record.cwd} · type a message to resume`;
      headerLines.push(framedLine(this.theme.fg(this.record.lastError ? "error" : "dim", cut(sub, contentWidth))));
    } else {
      headerLines.push(framedLine(this.theme.fg("dim", cut(`cwd: ${this.record.cwd}`, contentWidth))));
    }

    headerLines.push(dimBorder(`├${"─".repeat(innerWidth)}┤`));

    // Bottom blocks: dialog banner, inline error/feedback, queue, editor (owned only), footer hints
    const dialogLines = this.renderDialogBanner(contentWidth);
    const noticeLines = this.inlineNotice
      ? wrapPlain(this.inlineNotice.text, contentWidth).map((l) =>
          this.theme.fg(
            this.inlineNotice!.level === "error" ? "error" : this.inlineNotice!.level === "warning" ? "warning" : "muted",
            l,
          ),
        )
      : [];
    const queueLines = this.renderQueueLines(contentWidth);

    let editorLines: string[] = [];
    if (this.editor) {
      const rawEditor = this.editor.render(contentWidth);
      const maxEditorRows = Math.max(3, Math.min(6, Math.floor(targetHeight * 0.25)));
      if (rawEditor.length <= maxEditorRows) {
        editorLines = rawEditor;
      } else {
        const cursorIdx = rawEditor.findIndex((l) => l.includes(CURSOR_MARKER));
        const startIdx =
          cursorIdx < 0
            ? Math.max(0, rawEditor.length - maxEditorRows)
            : Math.max(0, Math.min(cursorIdx, rawEditor.length - maxEditorRows));
        editorLines = rawEditor.slice(startIdx, startIdx + maxEditorRows);
      }
    }

    const hintLines = wrapKeyHints(this.footerHints(), contentWidth).map((l) => this.theme.fg("dim", l));
    const lowerDividerCount = 1;
    const bottomBorderCount = 1;
    const bottomRows =
      lowerDividerCount +
      dialogLines.length +
      noticeLines.length +
      queueLines.length +
      editorLines.length +
      hintLines.length +
      bottomBorderCount;

    const transcriptViewport = Math.max(2, targetHeight - headerLines.length - bottomRows);
    this.lastTranscriptViewport = transcriptViewport;

    // Project newest transcript items into bounded lines.
    const projectedReverse: string[] = [];
    let renderOmitted = this.omittedItems > 0;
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

    const allLines = projectedReverse.reverse();
    if (renderOmitted) {
      allLines.unshift(this.theme.fg("warning", cut(OMISSION_MARKER, contentWidth)));
    }
    if (allLines.length === 0) {
      if (this.hydrating) {
        allLines.push(this.theme.fg("muted", cut("Loading worker transcript…", contentWidth)));
      } else if (this.record.status === "working") {
        allLines.push(this.theme.fg("muted", cut(`${frame} Waiting for worker output…`, contentWidth)));
      } else {
        allLines.push(this.theme.fg("muted", cut("No messages in this worker session yet.", contentWidth)));
      }
    }

    this.lastMaxScroll = Math.max(0, allLines.length - transcriptViewport);
    this.scrollFromBottom = Math.min(this.scrollFromBottom, this.lastMaxScroll);
    const sliceStart = Math.max(0, allLines.length - transcriptViewport - this.scrollFromBottom);
    const visibleTranscript = allLines.slice(sliceStart, sliceStart + transcriptViewport);
    while (visibleTranscript.length < transcriptViewport) visibleTranscript.unshift("");

    const out: string[] = [...headerLines];
    for (const line of visibleTranscript) {
      out.push(framedLine(line));
    }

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

    for (const line of dialogLines) out.push(framedLine(line));
    for (const line of noticeLines) out.push(framedLine(line));
    for (const line of queueLines) out.push(framedLine(line));
    for (const line of editorLines) out.push(framedLine(line));
    for (const line of hintLines) out.push(framedLine(line));
    out.push(border(`╰${"─".repeat(innerWidth)}╯`));

    return out;
  }
}
