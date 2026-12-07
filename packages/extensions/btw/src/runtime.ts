import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  declarationsEqual,
  getCurrentSystemMessage,
  getCurrentTools,
  toToolDeclaration,
  type Tool,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  CURRENT_SESSION_VERSION,
  DefaultResourceLoader,
  defineTool,
  getAgentDir,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type Extension,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionUIContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import {
  extractInlineRelays,
  INLINE_RELAY_TAG,
  pinSystemPromptToSections,
  selectChildToolMode,
  withheldToolReason,
  type ChildToolMode,
} from "./cache-prefix.ts";
import { forkEntriesForChild, selectForkBranch, sliceActiveContextEntries, type ForkSnapshot } from "./fork.ts";
import { deriveChildSessionDir } from "./sidecar.ts";
import {
  ChildPromptCoordinator,
  type ParentUpdateAnnouncement,
  type QueuedPrompt,
  type QueuedPromptMode,
} from "./prompt-coordinator.ts";
import { ChildUIBridge } from "./ui-bridge.ts";
import { ParentUpdateTracker, type ParentUpdateResult } from "./updates.ts";

export const CHECK_PARENT_UPDATES_TOOL = "check_parent_updates";
export const SEND_TO_MAIN_TOOL = "send_to_main";
/**
 * Parent tools BTW never inherits: BTW is a read-only side conversation, so it
 * does not get the file-editing tools, and it must not start goal-controller
 * work of its own (a goal would run autonomous turns inside the aside).
 */
export const BTW_WITHHELD_TOOLS: readonly string[] = ["edit", "write", "goal"];
export const SEND_TO_MAIN_PREFIX = "[Relayed from my BTW side conversation]";
export const PARENT_UPDATE_AVAILABLE_CUSTOM_TYPE = "btw-parent-update-available";
export const PARENT_UPDATE_AVAILABLE_MESSAGE = "Newer completed parent context is available. Call check_parent_updates when the answer may depend on parent work completed after this BTW fork.";
export const BTW_POSTURE_CUSTOM_TYPE = "btw-child-posture";

export const CHILD_APPEND_PROMPT = `You are in BTW, a read-only side conversation forked from the main session, possibly mid-work, so the user can ask questions and think things through while main keeps working.

- Answer, explain, investigate, and discuss, leaving files, repositories, and outside systems exactly as you found them. Read-only inspection — reading, searching, git log/diff/status, read-only queries — is the whole toolbox. When the user wants a change made, it belongs in the main session; offer to relay it.
- The history may end inside an unfinished task or carry an active goal. Both belong to the main session and continue there; treat the history as context and address only what the user asks in BTW.
- Nothing said here reaches main on its own. When the user asks you to tell, send, or relay something to main, call ${SEND_TO_MAIN_TOOL} with a self-contained message in the user's voice — usually the verdict you reached together.
- Main may be changing files as you read them; re-read before relying on details.`;

export const CHILD_POSTURE_PRESERVE_PREFIX = `You are in BTW, a read-only side conversation forked from the main session, possibly mid-work, so the user can ask questions and think things through while main keeps working.

- Answer, explain, investigate, and discuss, leaving files, repositories, and outside systems exactly as you found them. Read-only inspection — reading, searching, git log/diff/status, read-only queries — is the whole toolbox. File-editing and goal tools (${BTW_WITHHELD_TOOLS.join(", ")}) are disabled here and will be blocked if called; when the user wants a change made, it belongs in the main session; offer to relay it.
- The history may end inside an unfinished task or carry an active goal. Both belong to the main session and continue there; treat the history as context and address only what the user asks in BTW.
- Nothing said here reaches main on its own. When the user explicitly asks you to tell, send, or relay something to main, include a standalone block at the end of your reply:
<${INLINE_RELAY_TAG}>
self-contained message in the user's voice
</${INLINE_RELAY_TAG}>
BTW automatically delivers its contents to the main session.
- Main may be changing files as you read them; re-read before relying on details.`;

export interface ChildRuntimeCallbacks {
  onEvent(event: AgentSessionEvent): void;
  onNotice(message: string, type?: "info" | "warning" | "error"): void;
  onChildStatus(key: string, text: string | undefined): void;
  onRequestClose(): void;
  /** The prompts waiting for the child changed; read them with `queued()`. */
  onQueueChange(): void;
}

export interface ChildRuntimeHandle {
  readonly session: AgentSession;
  readonly toolMode?: ChildToolMode;
  /** Directory holding the aside's session file (a sidecar dir, or a private temp dir). */
  readonly childSessionDir: string;
  /** The aside's own session file. Kept after close when it lives in a sidecar dir. */
  readonly childSessionFile: string;
  /** Set only when the directory is this aside's private temp dir, removed on close. */
  readonly disposableDir?: string;
  /** Start a run when idle; otherwise join the running one as a steer (default) or follow-up. */
  prompt(text: string, mode?: QueuedPromptMode): Promise<void>;
  /** Prompts submitted but not yet delivered to the child's model, oldest first. */
  queued(): QueuedPrompt[];
  /** Take back every prompt not yet delivered, oldest first. */
  dequeue(): QueuedPrompt[];
  announceParentUpdate(): Promise<boolean>;
  abort(): Promise<void>;
  close(reason?: string): Promise<void>;
}

type ReadonlyParentSessionManager = ExtensionContext["sessionManager"];

/** Whether a relay reached the main session, and if not, why. */
export type RelayOutcome = { delivered: true } | { delivered: false; reason: string };

export interface CreateChildRuntimeInput {
  snapshot: ForkSnapshot;
  parentSessionManager: ReadonlyParentSessionManager;
  parentIsIdle(): boolean;
  parentUI: ExtensionUIContext;
  parentModelRegistry: ModelRegistry;
  /**
   * Deliver a message to the parent session as a user message on the user's behalf. Settles once the parent
   * has been handed the message, or with the reason it never will be; `signal` gives up waiting.
   */
  sendToParent(text: string, signal?: AbortSignal): Promise<RelayOutcome>;
  /** Optional runtime override for tests; defaults to a fresh ModelRuntime from agentDir files. */
  modelRuntime?: ModelRuntime;
  agentDir?: string;
  extensionRoot?: string;
  tempRoot?: string;
  callbacks: ChildRuntimeCallbacks;
}

function isWithin(candidate: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep));
}

export function filterBtwExtensions(
  extensions: readonly Extension[],
  extensionRoot: string,
): { extensions: Extension[]; removed: number } {
  const kept = extensions.filter(
    (extension) => extension.path?.startsWith("<inline:") || !isWithin(extension.resolvedPath, extensionRoot),
  );
  return { extensions: kept, removed: extensions.length - kept.length };
}

export function inheritedRuntimeSpec(snapshot: ForkSnapshot): {
  cwd: string;
  model: ForkSnapshot["model"];
  thinkingLevel: ForkSnapshot["thinkingLevel"];
  activeToolNames: string[];
} {
  return {
    cwd: snapshot.cwd,
    model: snapshot.model,
    thinkingLevel: snapshot.thinkingLevel,
    activeToolNames: [...new Set([
      ...snapshot.activeToolNames.filter((name) => !BTW_WITHHELD_TOOLS.includes(name)),
      CHECK_PARENT_UPDATES_TOOL,
      SEND_TO_MAIN_TOOL,
    ])],
  };
}

/** Sidecar folder name for BTW aside sessions under the parent session. */
export const BTW_SESSION_KIND = "btw";

export function serializeFork(snapshot: ForkSnapshot, identity?: { id: string; timestamp: string }): string {
  const header = {
    type: "session" as const,
    version: CURRENT_SESSION_VERSION,
    id: identity?.id ?? randomUUID(),
    timestamp: identity?.timestamp ?? new Date().toISOString(),
    cwd: snapshot.cwd,
    ...(snapshot.parentSessionFile ? { parentSession: snapshot.parentSessionFile } : {}),
  };
  return `${[header, ...sliceActiveContextEntries(forkEntriesForChild(snapshot.entries))].map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

/**
 * Where the aside's session file lives, and whether its directory is ours to delete.
 *
 * An aside is a real model conversation that costs real money, so it is kept rather
 * than discarded: persisted under the parent session (see sidecar.ts), where its
 * spend stays discoverable after the pane closes. Only when the parent has no
 * session file does the aside fall back to a private temp directory, which is then
 * removed on close as before — a shared sidecar directory must never be removed,
 * since it holds every other aside of this session.
 */
export async function resolveChildSessionLocation(
  snapshot: ForkSnapshot,
  tempRoot: string | undefined,
): Promise<{ sessionFile: string; identity: { id: string; timestamp: string }; disposableDir?: string }> {
  const identity = { id: randomUUID(), timestamp: new Date().toISOString() };
  const fileName = `${identity.timestamp.replace(/[:.]/g, "-")}_${identity.id}.jsonl`;
  const sidecarDir = deriveChildSessionDir(snapshot.parentSessionFile, BTW_SESSION_KIND);
  if (sidecarDir) {
    await mkdir(sidecarDir, { recursive: true });
    return { sessionFile: join(sidecarDir, fileName), identity };
  }
  const tempDir = await mkdtemp(join(tempRoot ?? tmpdir(), "pi-btw-"));
  return { sessionFile: join(tempDir, "session.jsonl"), identity, disposableDir: tempDir };
}

function createParentUpdateTool(tracker: ParentUpdateTracker, parent: ReadonlyParentSessionManager) {
  return defineTool({
    name: CHECK_PARENT_UPDATES_TOOL,
    label: "Check parent updates",
    description:
      "Explicitly pull completed updates from the parent conversation since the previous check. Results are normalized and bounded; no live synchronization occurs.",
    promptSnippet: "Pull completed parent-conversation updates on explicit request",
    promptGuidelines: [
      "Use check_parent_updates when the answer may depend on parent work completed after this BTW fork; update content is available only through that explicit pull.",
    ],
    parameters: Type.Object({}),
    async execute(): Promise<{ content: Array<{ type: "text"; text: string }>; details: ParentUpdateResult["details"] }> {
      const result = tracker.pull(parent);
      return {
        content: [{ type: "text", text: result.text }],
        details: result.details,
      };
    },
  });
}

function createSendToMainTool(
  sendToParent: CreateChildRuntimeInput["sendToParent"],
  onOutcome: (outcome: RelayOutcome) => void,
) {
  return defineTool({
    name: SEND_TO_MAIN_TOOL,
    label: "Send to main",
    description:
      "Send a message to the main session on the user's behalf, as if the user typed it there. It starts a main turn when main is idle, or queues behind the current main run; while main is compacting it waits until compaction ends. The result says whether the message was delivered. Use only when the user asks you to tell, send, or relay something to main.",
    promptSnippet: "Relay a message to the main session on the user's explicit request",
    parameters: Type.Object({
      message: Type.String({ description: "The message for the main session, written as the user would say it." }),
    }),
    async execute(
      _toolCallId,
      params,
      signal,
    ): Promise<{ content: Array<{ type: "text"; text: string }>; details: { relayed: string; delivered: boolean }; isError?: boolean }> {
      const body = params.message.trim();
      if (!body) throw new Error("send_to_main needs a non-empty message.");
      const relayed = `${SEND_TO_MAIN_PREFIX}\n\n${body}`;
      const outcome = await sendToParent(relayed, signal);
      onOutcome(outcome);
      if (!outcome.delivered) {
        return {
          content: [{ type: "text", text: notDeliveredText(outcome.reason) }],
          details: { relayed, delivered: false },
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: SENT_TEXT }],
        details: { relayed, delivered: true },
      };
    },
  });
}

const SENT_TEXT = "Sent to the main session.";

function notDeliveredText(reason: string): string {
  return `Not delivered: the message did not reach the main session (${reason}).`;
}

function queuedFrom(queues: { steering: readonly string[]; followUp: readonly string[] }): QueuedPrompt[] {
  return [
    ...queues.steering.map((text) => ({ text, mode: "steer" as const })),
    ...queues.followUp.map((text) => ({ text, mode: "followUp" as const })),
  ];
}

export function missingInheritedToolsNotice(missingTools: readonly string[]): string {
  return `BTW opened without ${missingTools.length} parent tool(s) that are not available in a fresh load: ${missingTools.join(", ")}. Restart or /reload the parent to bring them back in sync.`;
}

function hasActiveSystemMessage(entries: readonly SessionEntry[]): boolean {
  let lastCompactIdx = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]!.type === "compaction") {
      lastCompactIdx = index;
      break;
    }
  }
  if (lastCompactIdx >= 0) {
    const compaction = entries[lastCompactIdx]!;
    if (compaction.type === "compaction" && "systemMessage" in compaction && compaction.systemMessage) {
      return true;
    }
    return entries
      .slice(lastCompactIdx + 1)
      .some((entry) => entry.type === "message" && entry.message.role === "system");
  }
  return entries.some((entry) => entry.type === "message" && entry.message.role === "system");
}

function stubToolForParentDeclaration(parentTool: Tool, errorMessage: string) {
  return {
    name: parentTool.name,
    label: parentTool.name,
    description: parentTool.description,
    parameters: parentTool.parameters as TSchema,
    ...(parentTool.constrainedSampling === undefined ? {} : { constrainedSampling: parentTool.constrainedSampling }),
    async execute(): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, never> }> {
      throw new Error(errorMessage);
    },
  };
}

export async function createChildRuntime(input: CreateChildRuntimeInput): Promise<ChildRuntimeHandle> {
  const { snapshot, callbacks } = input;
  const extensionRoot = input.extensionRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const agentDir = input.agentDir ?? getAgentDir();
  const location = await resolveChildSessionLocation(snapshot, input.tempRoot);
  const childSessionFile = location.sessionFile;
  const childSessionDir = dirname(childSessionFile);
  const disposableDir = location.disposableDir;
  let session: AgentSession | undefined;
  let bridge: ChildUIBridge | undefined;
  let unsubscribe: (() => void) | undefined;

  try {
    const settingsManager = SettingsManager.create(snapshot.cwd, agentDir);
    settingsManager.setProjectTrusted(snapshot.projectTrusted);
    const promptOptions = snapshot.systemPromptOptions;
    const forkEntries = sliceActiveContextEntries(forkEntriesForChild(snapshot.entries));
    const parentHasSystemMessage = hasActiveSystemMessage(forkEntries);
    // When the parent already has a leading system message, keep appendSystemPrompt
    // untouched so Turn 1 never mutates the cached system-prompt head, and deliver
    // the BTW posture as a tail custom_message instead. On a brand-new session with
    // no prior system message yet, there is no cached prefix to preserve and putting
    // the posture in appendSystemPrompt keeps messages[0] as the leading system entry.
    const appendSystemPrompt = (
      parentHasSystemMessage
        ? [promptOptions.appendSystemPrompt]
        : [promptOptions.appendSystemPrompt, CHILD_APPEND_PROMPT]
    ).filter((value): value is string => Boolean(value?.trim()));

    let toolMode: ChildToolMode = "native-delta";
    let toolPinApi: ExtensionAPI | undefined;
    const reportRelayOutcome = (outcome: RelayOutcome) => {
      if (outcome.delivered) callbacks.onNotice(SENT_TEXT, "info");
      else callbacks.onNotice(notDeliveredText(outcome.reason), "error");
    };

    // Placed first in extension load order so post-bind registerTool() overrides
    // win Pi's first-registration-wins getAllRegisteredTools() lookup when pinning
    // drifted schemas or installing hard-blocked stubs in preserve-prefix mode.
    const btwToolPinExtension = (pinPi: ExtensionAPI) => {
      toolPinApi = pinPi;
    };

    // Placed last in extension load order so its hooks run after every inherited
    // extension:
    // - hard-blocks withheld tools (edit/write/goal) before execute() can run;
    // - pins system-prompt sections to the forked transcript's latest system message
    //   so Turn 1 emits zero system-section churn (preserving prompt cache on every
    //   provider and eliminating 60 KB+ cache-write bloat);
    // - in preserve-prefix mode, relays standalone <btw_send_to_main> blocks on turn_end.
    const btwChildExtension = (childPi: ExtensionAPI) => {
      childPi.on("tool_call", (event) => {
        if (BTW_WITHHELD_TOOLS.includes(event.toolName)) {
          return { block: true, reason: withheldToolReason(event.toolName) };
        }
        return undefined;
      });

      childPi.on("before_agent_start", (event) => {
        if (session) {
          const currentSystem = getCurrentSystemMessage(session.messages);
          if (currentSystem?.sections) {
            pinSystemPromptToSections(event.systemPromptOptions, currentSystem.sections);
          }
        }
        return undefined;
      });

      childPi.on("turn_end", async (event, ctx) => {
        if (toolMode !== "preserve-prefix") return;
        const message = event.message;
        if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") {
          return;
        }
        const text = message.content
          .filter((block): block is { type: "text"; text: string } => block.type === "text")
          .map((block) => block.text)
          .join("\n");
        const relays = extractInlineRelays(text);
        for (const body of relays) {
          const relayed = `${SEND_TO_MAIN_PREFIX}\n\n${body}`;
          const outcome = await input.sendToParent(relayed, ctx.signal);
          reportRelayOutcome(outcome);
        }
      });
    };

    const loader = new DefaultResourceLoader({
      cwd: snapshot.cwd,
      agentDir,
      settingsManager,
      ...(promptOptions.customPrompt ? { systemPrompt: promptOptions.customPrompt } : {}),
      ...(appendSystemPrompt.length > 0 ? { appendSystemPrompt } : {}),
      // BTW borrows the parent's theme, does not embed slash-template menus, and
      // already inherits skills/context files from the parent snapshot when present.
      noThemes: true,
      noPromptTemplates: true,
      ...(promptOptions.skills ? { noSkills: true } : {}),
      ...(promptOptions.contextFiles ? { noContextFiles: true } : {}),
      extensionFactories: [btwToolPinExtension, btwChildExtension],
      extensionsOverride(base) {
        const filtered = filterBtwExtensions(base.extensions, extensionRoot);
        const firstInlineIdx = filtered.extensions.findIndex((ext) => ext.path?.startsWith("<inline:"));
        if (firstInlineIdx > 0) {
          const reordered = [...filtered.extensions];
          const [pinExt] = reordered.splice(firstInlineIdx, 1);
          reordered.unshift(pinExt!);
          return { ...base, extensions: reordered };
        }
        return { ...base, extensions: filtered.extensions };
      },
      skillsOverride(base) {
        return promptOptions.skills
          ? { skills: [...promptOptions.skills], diagnostics: base.diagnostics }
          : base;
      },
      agentsFilesOverride(base) {
        return promptOptions.contextFiles
          ? { agentsFiles: promptOptions.contextFiles.map((file) => ({ ...file })) }
          : base;
      },
    });

    // Run independent startup I/O concurrently: fork serialization/write, model
    // runtime initialization, and extension resource loading.
    const forkHeader = {
      type: "session" as const,
      version: CURRENT_SESSION_VERSION,
      id: location.identity.id,
      timestamp: location.identity.timestamp,
      cwd: snapshot.cwd,
      ...(snapshot.parentSessionFile ? { parentSession: snapshot.parentSessionFile } : {}),
    };
    const serializedFork = `${[forkHeader, ...forkEntries].map((entry) => JSON.stringify(entry)).join("\n")}\n`;
    const [, modelRuntime] = await Promise.all([
      writeFile(childSessionFile, serializedFork, { encoding: "utf8", mode: 0o600 }),
      // pi >= 0.80.8: a fresh ModelRuntime from the same agentDir auth/models files
      // (the child loads filtered extensions, so alias providers re-register there).
      input.modelRuntime
        ? Promise.resolve(input.modelRuntime)
        : ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") }),
      loader.reload(),
    ]);

    const tracker = new ParentUpdateTracker(snapshot.entryIds, {}, input.parentIsIdle);
    let observedCompletedParentIds = [...snapshot.entryIds];
    const announcedParentHeads = new Set(snapshot.forkLeafId ? [snapshot.forkLeafId] : []);
    const updateTool = createParentUpdateTool(tracker, input.parentSessionManager);
    const sendToMainTool = createSendToMainTool(input.sendToParent, reportRelayOutcome);
    const inherited = inheritedRuntimeSpec(snapshot);
    const sessionManager = SessionManager.open(childSessionFile, childSessionDir, inherited.cwd);
    const forkedMessages = sessionManager.buildSessionContext().messages;
    const parentTranscriptTools = getCurrentTools(forkedMessages);
    const parentToolByName = new Map(parentTranscriptTools.map((tool) => [tool.name, tool]));
    toolMode = selectChildToolMode(snapshot.model, parentTranscriptTools);
    const targetToolNames = toolMode === "preserve-prefix"
      ? parentTranscriptTools.map((tool) => tool.name)
      : inherited.activeToolNames;
    const customTools = toolMode === "preserve-prefix" ? [] : [updateTool, sendToMainTool];

    const created = await createAgentSession({
      cwd: inherited.cwd,
      agentDir,
      model: inherited.model,
      thinkingLevel: inherited.thinkingLevel,
      tools: targetToolNames,
      customTools,
      sessionManager,
      settingsManager,
      modelRuntime,
      resourceLoader: loader,
    });
    session = created.session;

    bridge = new ChildUIBridge(input.parentUI, {
      onNotice: callbacks.onNotice,
      onStatus: callbacks.onChildStatus,
    });
    let coordinator: ChildPromptCoordinator | undefined;
    unsubscribe = session.subscribe((event) => {
      if (event.type === "agent_start") coordinator?.onAgentStart();
      callbacks.onEvent(event);
      // Pi's own steer/follow-up queues moved (a queued prompt reached the model, or was cleared).
      if (event.type === "queue_update") callbacks.onQueueChange();
    });

    await session.bindExtensions({
      uiContext: bridge.context,
      mode: "tui",
      abortHandler: () => {
        void session?.abort();
      },
      shutdownHandler: callbacks.onRequestClose,
      commandContextActions: {
        waitForIdle: () => session!.waitForIdle(),
        async newSession() {
          callbacks.onNotice("Child session replacement is not available inside the BTW pane.", "warning");
          return { cancelled: true };
        },
        async fork() {
          callbacks.onNotice("Child session forking is not available inside the BTW pane.", "warning");
          return { cancelled: true };
        },
        async navigateTree(targetId, options) {
          const result = await session!.navigateTree(targetId, options);
          return { cancelled: result.cancelled };
        },
        async switchSession() {
          callbacks.onNotice("Child session switching is not available inside the BTW pane.", "warning");
          return { cancelled: true };
        },
        async reload() {
          callbacks.onNotice("Child extension reload is not available inside the BTW pane.", "warning");
        },
      },
      onError(error) {
        callbacks.onNotice(`Child extension ${error.extensionPath}: ${error.error}`, "error");
      },
    });

    // A child extension's session_start (e.g. mcp-tool-loadout) can recompute its own
    // budgeted active set and deactivate part of the inherited set while binding. Re-assert
    // the target tool set so prepareLoadout runs and active declarations are visible.
    session.setActiveToolsByName(targetToolNames);

    // Reconcile child tool declarations against the parent's transcript so schema drift
    // from a fresh extension load never triggers redundant tool re-declarations or busts
    // the provider prompt cache. In preserve-prefix mode, withheld tools stay declared as
    // hard-blocked stubs and unavailable tools as error stubs so byte-0 params.tools stays
    // byte-identical to the parent.
    let missingTools: string[] = [];
    if (toolPinApi && parentTranscriptTools.length > 0) {
      const activeDecls = new Map(session.agent.state.tools.map((tool) => [tool.name, toToolDeclaration(tool)]));
      let registeredOverrides = false;

      if (toolMode === "preserve-prefix") {
        for (const parentTool of parentTranscriptTools) {
          if (BTW_WITHHELD_TOOLS.includes(parentTool.name)) {
            toolPinApi.registerTool(stubToolForParentDeclaration(parentTool, withheldToolReason(parentTool.name)));
            registeredOverrides = true;
            continue;
          }
          const existing = session.getToolDefinition(parentTool.name);
          if (!existing) {
            missingTools.push(parentTool.name);
            toolPinApi.registerTool(
              stubToolForParentDeclaration(
                parentTool,
                `Tool "${parentTool.name}" is not available in this BTW child session.`,
              ),
            );
            registeredOverrides = true;
            continue;
          }
          const currentDecl = activeDecls.get(parentTool.name);
          if (!currentDecl || !declarationsEqual(parentTool, currentDecl)) {
            toolPinApi.registerTool({
              ...existing,
              description: parentTool.description,
              parameters: parentTool.parameters as TSchema,
              ...(parentTool.constrainedSampling === undefined
                ? {}
                : { constrainedSampling: parentTool.constrainedSampling }),
            });
            registeredOverrides = true;
          }
        }
      } else {
        for (const name of targetToolNames) {
          const parentTool = parentToolByName.get(name);
          if (!parentTool) continue;
          const existing = session.getToolDefinition(name);
          if (!existing) continue;
          const currentDecl = activeDecls.get(name);
          if (!currentDecl || !declarationsEqual(parentTool, currentDecl)) {
            toolPinApi.registerTool({
              ...existing,
              description: parentTool.description,
              parameters: parentTool.parameters as TSchema,
              ...(parentTool.constrainedSampling === undefined
                ? {}
                : { constrainedSampling: parentTool.constrainedSampling }),
            });
            registeredOverrides = true;
          }
        }
      }

      if (registeredOverrides) {
        session.setActiveToolsByName(targetToolNames);
      }
    }

    if (toolMode === "native-delta") {
      const actualTools = new Set(session.getActiveToolNames());
      missingTools = targetToolNames.filter((name) => !actualTools.has(name));
    }
    if (missingTools.length > 0) {
      // The parent's tool registry can legitimately drift from what a fresh load produces:
      // config edited since the parent started, runtime-only SDK tools, a server that failed
      // to connect in the child. BTW must still open at any stage, so it opens with the tools
      // that do resolve and says plainly which ones it could not bring along.
      callbacks.onNotice(missingInheritedToolsNotice(missingTools), "warning");
    }
    if (session.model?.provider !== snapshot.model.provider || session.model.id !== snapshot.model.id) {
      throw new Error("BTW child model does not match the parent model.");
    }
    if (session.thinkingLevel !== snapshot.thinkingLevel) {
      throw new Error("BTW child thinking level does not match the parent thinking level.");
    }
    if (session.sessionManager.getCwd() !== snapshot.cwd) {
      throw new Error("BTW child working directory does not match the parent working directory.");
    }

    for (const error of created.extensionsResult.errors) {
      callbacks.onNotice(`Child extension ${error.path}: ${error.error}`, "error");
    }

    let closePromise: Promise<void> | undefined;
    const ensurePostureMessage = async (): Promise<void> => {
      if (!parentHasSystemMessage || !session || !session.isIdle) return;
      const hasPosture = session.messages.some(
        (message) => message.role === "custom" && message.customType === BTW_POSTURE_CUSTOM_TYPE,
      );
      if (hasPosture) return;
      await session.sendCustomMessage({
        customType: BTW_POSTURE_CUSTOM_TYPE,
        content: toolMode === "preserve-prefix" ? CHILD_POSTURE_PRESERVE_PREFIX : CHILD_APPEND_PROMPT,
        display: false,
      }, { triggerTurn: false });
    };
    coordinator = new ChildPromptCoordinator({
      prompt: async (text, mode, onAdmitted) => {
        await ensurePostureMessage();
        return session!.prompt(text, {
          streamingBehavior: mode,
          preflightResult: onAdmitted,
        });
      },
      appendAnnouncement: async (announcement, mode) => {
        if (toolMode === "preserve-prefix") {
          const pulled = tracker.pull(input.parentSessionManager);
          if (pulled.status === "no_updates") return;
          await session!.sendCustomMessage({
            customType: PARENT_UPDATE_AVAILABLE_CUSTOM_TYPE,
            content: pulled.text,
            display: false,
            details: { parentHeadId: announcement.parentHeadId, ...pulled.details },
          }, { deliverAs: mode });
          return;
        }
        await session!.sendCustomMessage({
          customType: PARENT_UPDATE_AVAILABLE_CUSTOM_TYPE,
          content: PARENT_UPDATE_AVAILABLE_MESSAGE,
          display: false,
          details: { parentHeadId: announcement.parentHeadId },
        }, { deliverAs: mode });
      },
      isIdle: () => session!.isIdle,
      clearQueue: () => queuedFrom(session!.clearQueue()),
      queuedPrompts: () => queuedFrom({
        steering: session!.getSteeringMessages(),
        followUp: session!.getFollowUpMessages(),
      }),
      abortCompaction: () => session!.abortCompaction(),
      abortBranchSummary: () => session!.abortBranchSummary(),
      abort: () => session!.abort(),
    }, {
      onAnnouncementDelivered(announcement) {
        observedCompletedParentIds = announcement.completedIds;
      },
      onAnnouncementDiscarded(announcement) {
        announcedParentHeads.delete(announcement.parentHeadId);
      },
      onQueueChange: callbacks.onQueueChange,
    });

    const runtime: ChildRuntimeHandle = {
      session,
      toolMode,
      childSessionDir,
      childSessionFile,
      ...(disposableDir ? { disposableDir } : {}),
      prompt(text, mode) {
        return coordinator!.prompt(text, mode);
      },
      queued() {
        return coordinator!.queued();
      },
      dequeue() {
        return coordinator!.dequeue();
      },
      async announceParentUpdate() {
        const completedEntries = selectForkBranch(
          input.parentSessionManager.getBranch(),
          input.parentIsIdle(),
        );
        const completedIds = completedEntries.map((entry) => entry.id);
        const completedHeadId = completedIds.at(-1);
        if (!completedHeadId) {
          observedCompletedParentIds = completedIds;
          return false;
        }

        let commonLength = 0;
        while (
          commonLength < observedCompletedParentIds.length &&
          commonLength < completedIds.length &&
          observedCompletedParentIds[commonLength] === completedIds[commonLength]
        ) {
          commonLength += 1;
        }
        const headAdvanced = completedIds.length > commonLength;
        if (!headAdvanced || announcedParentHeads.has(completedHeadId)) {
          if (!announcedParentHeads.has(completedHeadId)) observedCompletedParentIds = completedIds;
          return false;
        }

        announcedParentHeads.add(completedHeadId);
        const announcement: ParentUpdateAnnouncement = { parentHeadId: completedHeadId, completedIds };
        await coordinator!.enqueueAnnouncement(announcement);
        return true;
      },
      abort() {
        return coordinator!.abort();
      },
      close() {
        if (closePromise) return closePromise;
        closePromise = (async () => {
          bridge?.dispose();
          try {
            await coordinator!.close();
          } finally {
            unsubscribe?.();
            unsubscribe = undefined;
            try {
              await session!.extensionRunner.emit({
                type: "session_shutdown",
                reason: "quit",
              });
            } finally {
              // Shutdown handlers can queue steer/follow-up work; clear public
              // queues again before disposing the extension runner/session.
              coordinator!.clearAfterExtensionWork();
              try {
                session!.dispose();
              } finally {
                // A persisted aside is kept: its spend and transcript stay countable
                // after the pane closes. Only a private temp directory is removed.
                if (disposableDir) await rm(disposableDir, { recursive: true, force: true });
              }
            }
          }
        })();
        return closePromise;
      },
    };

    return runtime;
  } catch (error) {
    bridge?.dispose();
    unsubscribe?.();
    try {
      if (session) {
        try {
          session.clearQueue();
          session.abortCompaction();
          session.abortBranchSummary();
          await session.abort();
        } catch {
          // Preserve the open failure; cleanup continues best-effort.
        }
        try {
          await session.extensionRunner.emit({
            type: "session_shutdown",
            reason: "quit",
          });
        } catch {
          // Preserve the open failure; cleanup continues best-effort.
        }
        session.clearQueue();
        session.dispose();
      }
    } finally {
      if (disposableDir) {
        await rm(disposableDir, { recursive: true, force: true });
      } else {
        // Construction failed before the aside was usable; remove just its own file,
        // never the shared sidecar directory.
        await rm(childSessionFile, { force: true });
      }
    }
    throw error;
  }
}
