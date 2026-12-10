// Isolated real-Pi test harness using createAgentSessionRuntime + scripted fake model +
// fake UI + optional fake pi-mcp-adapter event bus. Zero network, zero paid API calls.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context,
  type JsonObject,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai/compat";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionRuntime,
  type CreateAgentSessionRuntimeFactory,
  type ExtensionAPI,
  type ExtensionUIContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { activate, type BotsOverrides } from "./index.ts";
import type { DesktopNotifier } from "./notify.ts";

process.env.PI_OFFLINE ??= "1";

export const TEST_PROVIDER = "scripted-bots";
export const TEST_API = "scripted-bots-api";
export const TEST_MODEL: Model<any> = {
  id: "det",
  name: "det",
  api: TEST_API,
  provider: TEST_PROVIDER,
  baseUrl: "http://127.0.0.1/never",
  reasoning: false,
  input: ["text"],
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 1_000,
};

export const ALT_MODEL: Model<any> = {
  id: "alt",
  name: "alt",
  api: TEST_API,
  provider: TEST_PROVIDER,
  baseUrl: "http://127.0.0.1/never",
  reasoning: true,
  input: ["text"],
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 1_000,
};

export type ScriptedReply =
  | { kind: "text"; text: string }
  | { kind: "tool"; name: string; args: Record<string, unknown> }
  | { kind: "error"; message: string };

export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b: any) => (b?.type === "text" ? b.text : "")).join("");
}

export function systemText(context: Context): string {
  const parts: string[] = context.systemPrompt ? [context.systemPrompt] : [];
  for (const message of context.messages as any[]) {
    if (message.role !== "system") continue;
    parts.push(textOf(message.content));
    for (const section of Object.values(message.sections ?? {})) {
      if (typeof section === "string") parts.push(section);
    }
  }
  return parts.join("\n");
}

export interface FakeUiHooks {
  onSelect?: (title: string, options: string[]) => Promise<string | undefined> | string | undefined;
  onConfirm?: (title: string, message: string) => Promise<boolean> | boolean;
  onInput?: (title: string, placeholder?: string) => Promise<string | undefined> | string | undefined;
  onCustom?: (factory: any, opts: any) => Promise<any>;
}

export interface BotHarness {
  runtime: AgentSessionRuntime;
  session: () => AgentSession;
  root: string;
  agentDir: string;
  workspace: string;
  calls: Array<{ context: Context; model: string }>;
  notices: Array<{ level: string; text: string }>;
  desktopAlerts: Array<{ title: string; body: string }>;
  statuses: Map<string, string | undefined>;
  selectCalls: Array<{ title: string; options: string[] }>;
  confirmCalls: Array<{ title: string; message: string }>;
  prompt: (text: string) => Promise<void>;
  dispose: () => Promise<void>;
  cleanup: () => Promise<void>;
}

export interface BotHarnessOptions {
  agentDir?: string;
  workspace?: string;
  sessionFile?: string;
  replies?: (context: Context, callIndex: number) => ScriptedReply;
  overrides?: Omit<BotsOverrides, "agentDir" | "notifier" | "onNotify">;
  ui?: FakeUiHooks;
  extraExtensions?: Array<{ name: string; factory: (pi: ExtensionAPI) => void }>;
  compactionKeepRecentTokens?: number;
}

const dummyTheme: Theme = {
  fg: (_color: any, text: string) => text,
  bg: (_color: any, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
  underline: (text: string) => text,
  strikethrough: (text: string) => text,
  inverse: (text: string) => text,
  getFgAnsi: () => "",
  getBgAnsi: () => "",
  getColorMode: () => "truecolor",
} as unknown as Theme;

export async function createBotHarness(opts: BotHarnessOptions = {}): Promise<BotHarness> {
  const ownsRoot = !opts.agentDir || !opts.workspace;
  const root = ownsRoot ? mkdtempSync(join(tmpdir(), "pi-bots-harness-")) : opts.agentDir!;
  const agentDir = opts.agentDir ?? join(root, "agent");
  const workspace = opts.workspace ?? join(root, "workspace");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const calls: Array<{ context: Context; model: string }> = [];
  const notices: Array<{ level: string; text: string }> = [];
  const desktopAlerts: Array<{ title: string; body: string }> = [];
  const statuses = new Map<string, string | undefined>();
  const selectCalls: Array<{ title: string; options: string[] }> = [];
  const confirmCalls: Array<{ title: string; message: string }> = [];

  const notifier: DesktopNotifier = {
    notify(title, body) {
      desktopAlerts.push({ title, body });
    },
  };

  let callCount = 0;
  const replyFn = opts.replies ?? (() => ({ kind: "text", text: "ok" }));

  const streamSimple = (selected: Model<any>, context: Context, _streamOptions?: SimpleStreamOptions) => {
    calls.push({ context: { ...context, messages: [...context.messages] }, model: `${selected.provider}/${selected.id}` });
    const reply = replyFn(context, callCount++);
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      const out: AssistantMessage = {
        role: "assistant",
        content: [],
        api: selected.api,
        provider: selected.provider,
        model: selected.id,
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
        },
        stopReason: reply.kind === "tool" ? "toolUse" : reply.kind === "error" ? "error" : "stop",
        timestamp: Date.now(),
      };
      if (reply.kind === "error") {
        out.errorMessage = reply.message;
        stream.push({ type: "start", partial: out });
        stream.push({ type: "error", reason: "error", error: out });
      } else if (reply.kind === "tool") {
        const call = { type: "toolCall" as const, id: `tc-${callCount}`, name: reply.name, arguments: reply.args as JsonObject };
        out.content.push(call);
        stream.push({ type: "start", partial: out });
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: out });
        stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: out });
        stream.push({ type: "done", reason: "toolUse", message: out });
      } else {
        out.content.push({ type: "text", text: reply.text });
        stream.push({ type: "start", partial: out });
        stream.push({ type: "done", reason: "stop", message: out });
      }
      stream.end(out);
    });
    return stream;
  };

  const makeUiContext = (): ExtensionUIContext =>
    ({
      select: async (title: string, options: string[]) => {
        selectCalls.push({ title, options });
        if (opts.ui?.onSelect) return await opts.ui.onSelect(title, options);
        return options[0];
      },
      confirm: async (title: string, message: string) => {
        confirmCalls.push({ title, message });
        if (opts.ui?.onConfirm) return await opts.ui.onConfirm(title, message);
        return true;
      },
      input: async (title: string, placeholder?: string) => {
        if (opts.ui?.onInput) return await opts.ui.onInput(title, placeholder);
        return undefined;
      },
      editor: async () => undefined,
      notify: (text: string, level: "info" | "warning" | "error" = "info") => {
        notices.push({ level, text });
      },
      onTerminalInput: () => () => {},
      setStatus: (key: string, text: string | undefined) => {
        statuses.set(key, text);
      },
      setWorkingMessage: () => {},
      setHiddenThinkingLabel: () => {},
      setWidget: () => {},
      setFooter: () => {},
      setHeader: () => {},
      setTitle: () => {},
      custom: async (factory: any, customOpts: any) => {
        if (opts.ui?.onCustom) return await opts.ui.onCustom(factory, customOpts);
        return undefined as any;
      },
      pasteToEditor: () => {},
      setEditorText: () => {},
      getEditorText: () => "",
      setEditorComponent: () => {},
      theme: dummyTheme,
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: false, error: "unsupported" }),
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
    }) as unknown as ExtensionUIContext;

  const createFactory: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
    const credentials = new InMemoryCredentialStore();
    await credentials.modify(TEST_PROVIDER, async () => ({ type: "api_key", key: "test-key" }));
    const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null });
    const registry = new ModelRegistry(modelRuntime);
    const providerConfig = {
      api: TEST_API,
      baseUrl: TEST_MODEL.baseUrl,
      models: [
        { id: TEST_MODEL.id, name: TEST_MODEL.name, reasoning: false, input: ["text"], cost: TEST_MODEL.cost, contextWindow: 1_000_000, maxTokens: 1_000 },
        { id: ALT_MODEL.id, name: ALT_MODEL.name, reasoning: true, input: ["text"], cost: ALT_MODEL.cost, contextWindow: 1_000_000, maxTokens: 1_000 },
      ],
      streamSimple,
    };
    registry.registerProvider(TEST_PROVIDER, providerConfig as any);

    const settingsManager = SettingsManager.inMemory({
      compaction: {
        enabled: false,
        ...(opts.compactionKeepRecentTokens !== undefined ? { keepRecentTokens: opts.compactionKeepRecentTokens } : {}),
      },
      retry: { enabled: false },
    });

    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      modelRuntime,
      settingsManager,
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [
          {
            name: "scripted-bots-provider",
            factory: (pi) => {
              pi.registerProvider(TEST_PROVIDER, providerConfig as any);
            },
          },
          {
            name: "pi-bots",
            factory: (pi) =>
              activate(pi, {
                isWorker: false,
                ...opts.overrides,
                agentDir,
                notifier,
              }),
          },
          ...(opts.extraExtensions ?? []),
        ],
      },
    });

    const created = await createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent,
      model: registry.find(TEST_PROVIDER, TEST_MODEL.id),
      thinkingLevel: "off",
    });

    return {
      ...created,
      services,
      diagnostics: services.diagnostics,
    };
  };

  const initialSessionManager = opts.sessionFile
    ? SessionManager.open(opts.sessionFile)
    : SessionManager.create(workspace, join(agentDir, "sessions"));

  const runtime = await createAgentSessionRuntime(createFactory, {
    cwd: initialSessionManager.getCwd(),
    agentDir,
    sessionManager: initialSessionManager,
  });

  const bindCurrent = async () => {
    const s = runtime.session;
    await s.bindExtensions({
      uiContext: makeUiContext(),
      commandContextActions: {
        waitForIdle: () => s.waitForIdle(),
        newSession: async (options) => {
          const res = await runtime.newSession(options);
          if (!res.cancelled) await bindCurrent();
          return res;
        },
        fork: async (entryId) => {
          const res = await runtime.fork(entryId);
          if (!res.cancelled) await bindCurrent();
          return res;
        },
        navigateTree: async (targetId, options) => s.navigateTree(targetId, options),
        switchSession: async (sessionPath, options) => {
          const { withSession, ...rest } = options ?? {};
          const res = await runtime.switchSession(sessionPath, rest);
          if (!res.cancelled) {
            await bindCurrent();
            if (withSession) {
              const nextSession = runtime.session;
              const nextUi = makeUiContext();
              await withSession({
                ui: nextUi,
                hasUI: true,
                cwd: nextSession.sessionManager.getCwd(),
                sessionManager: nextSession.sessionManager,
                model: nextSession.model,
                isIdle: () => true,
                abort: () => nextSession.abort(),
                hasPendingMessages: () => false,
                shutdown: () => {},
                getContextUsage: () => undefined,
                compact: () => {},
                getSystemPrompt: () => "",
                waitForIdle: () => nextSession.waitForIdle(),
                newSession: async (o: any) => runtime.newSession(o),
                fork: async (e: any) => runtime.fork(e),
                navigateTree: async (t: any, o: any) => nextSession.navigateTree(t, o),
                switchSession: async (p: any, o: any) => runtime.switchSession(p, o),
                reload: async () => nextSession.reload(),
                sendMessage: async () => {},
                sendUserMessage: async (c: any) => nextSession.prompt(c),
              } as any);
            }
          }
          return res;
        },
        reload: async () => {
          await s.reload();
        },
      },
      onError: (err) => notices.push({ level: "error", text: err.error }),
    });
  };

  await bindCurrent();

  return {
    runtime,
    session: () => runtime.session,
    root,
    agentDir,
    workspace,
    calls,
    notices,
    desktopAlerts,
    statuses,
    selectCalls,
    confirmCalls,
    async prompt(text: string) {
      await runtime.session.prompt(text);
    },
    async dispose() {
      await runtime.dispose();
    },
    async cleanup() {
      await runtime.dispose();
      if (ownsRoot) rmSync(root, { recursive: true, force: true });
    },
  };
}

export async function waitUntil(pred: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error("waitUntil timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}
