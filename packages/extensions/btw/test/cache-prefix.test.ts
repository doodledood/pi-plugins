// Unit and real-Pi wire-payload tests for prompt-cache prefix preservation.
// Holds docs/adr/20261207-preserve-parent-prompt-cache-on-btw-fork.md.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Model, Tool } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionCommandContext,
  type ExtensionUIContext,
  type NormalizedBuildSystemPromptOptions,
} from "@earendil-works/pi-coding-agent";
import {
  extractInlineRelays,
  INLINE_RELAY_TAG,
  pinSystemPromptToSections,
  selectChildToolMode,
  supportsNativeMidConvoToolChanges,
  unwrapSystemSection,
} from "../src/cache-prefix.ts";
import { snapshotParent } from "../src/fork.ts";
import {
  CHECK_PARENT_UPDATES_TOOL,
  createChildRuntime,
  SEND_TO_MAIN_PREFIX,
  SEND_TO_MAIN_TOOL,
} from "../src/runtime.ts";

process.env.PI_OFFLINE ??= "1";

function fakeModel(api: string, compat?: Record<string, unknown>): Model<any> {
  return {
    id: "m",
    name: "m",
    api,
    provider: "p",
    baseUrl: "http://127.0.0.1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 1_000,
    ...(compat ? { compat } : {}),
  } as Model<any>;
}

const dummyTool: Tool = {
  name: "read",
  description: "read file",
  parameters: { type: "object", properties: {} } as any,
};

test("supportsNativeMidConvoToolChanges and selectChildToolMode classify providers accurately", () => {
  const anthropicNative = fakeModel("anthropic-messages", {
    supportsMidConvoSystemMessages: true,
    supportsMidConvoToolChanges: true,
  });
  const openaiDirect = fakeModel("openai-responses", {
    supportsMidConvoSystemMessages: true,
    supportsAdditionalTools: true,
  });
  const geminiGateway = fakeModel("openai-completions");
  const geminiDirect = fakeModel("google-generative-ai");
  const openaiGateway = fakeModel("openai-responses");

  assert.equal(supportsNativeMidConvoToolChanges(anthropicNative), true);
  assert.equal(supportsNativeMidConvoToolChanges(openaiDirect), true);
  assert.equal(supportsNativeMidConvoToolChanges(geminiGateway), false);
  assert.equal(supportsNativeMidConvoToolChanges(geminiDirect), false);
  assert.equal(supportsNativeMidConvoToolChanges(openaiGateway), false);

  assert.equal(selectChildToolMode(anthropicNative, [dummyTool]), "native-delta");
  assert.equal(selectChildToolMode(openaiDirect, [dummyTool]), "native-delta");
  assert.equal(selectChildToolMode(geminiGateway, [dummyTool]), "preserve-prefix");
  assert.equal(selectChildToolMode(geminiDirect, [dummyTool]), "preserve-prefix");
  assert.equal(selectChildToolMode(openaiGateway, [dummyTool]), "preserve-prefix");
  assert.equal(selectChildToolMode(geminiGateway, []), "native-delta", "no cached prefix exists yet");
});

function makeNormalizedOptions(overrides: Partial<NormalizedBuildSystemPromptOptions> = {}): NormalizedBuildSystemPromptOptions {
  return {
    selectedTools: ["read", "bash"],
    hiddenTools: [],
    toolSnippets: {},
    toolGuidelines: {},
    promptGuidelines: [],
    appendSystemPrompt: "",
    sections: {},
    cwd: "/workspace/project",
    contextFiles: [],
    skills: [],
    ...overrides,
  };
}

test("pinSystemPromptToSections unwraps and pins every parent section atomically", () => {
  const parentSections: Record<string, string> = {
    preamble: "You are a coding assistant.",
    tools: "<tools>\n- read: Read files\n</tools>",
    rules: "<rules>\n- Be concise\n</rules>",
    mcp_tool_catalog: "<mcp_tool_catalog>\nold catalog v1\n</mcp_tool_catalog>",
    cwd: "<cwd>\n/workspace/project\n</cwd>",
  };

  const childOptions = makeNormalizedOptions({
    selectedTools: ["read", "bash", CHECK_PARENT_UPDATES_TOOL, SEND_TO_MAIN_TOOL],
    sections: { mcp_tool_catalog: "DRIFTED catalog v2", extra_section: "injected by child extension" },
    appendSystemPrompt: "Different child addendum",
    contextFiles: [{ path: "AGENTS.md", content: "ctx" }],
  });

  assert.equal(pinSystemPromptToSections(childOptions, parentSections), true);
  assert.equal(childOptions.customPrompt, "You are a coding assistant.");
  assert.equal(childOptions.appendSystemPrompt, "");
  assert.deepEqual(childOptions.contextFiles, []);
  assert.deepEqual(childOptions.skills, []);
  assert.deepEqual(childOptions.sections, {
    tools: "- read: Read files",
    rules: "- Be concise",
    mcp_tool_catalog: "old catalog v1",
    cwd: "/workspace/project",
  });
  assert.deepEqual(childOptions.selectedTools, ["read", "bash", CHECK_PARENT_UPDATES_TOOL, SEND_TO_MAIN_TOOL]);

  // Malformed target bails atomically without mutating options.
  const untouched = makeNormalizedOptions({ appendSystemPrompt: "keep" });
  assert.equal(unwrapSystemSection("tools", "not-wrapped"), undefined);
  assert.equal(pinSystemPromptToSections(untouched, { preamble: "p", tools: "bad", cwd: "<cwd>\n/w\n</cwd>" }), false);
  assert.equal(untouched.appendSystemPrompt, "keep");
});

test("extractInlineRelays extracts standalone blocks in order and ignores fenced code and prose mentions", () => {
  const text = [
    `Mentioning \`<${INLINE_RELAY_TAG}>inline code</${INLINE_RELAY_TAG}>\` does not relay.`,
    "```xml",
    `<${INLINE_RELAY_TAG}>`,
    "fenced example",
    `</${INLINE_RELAY_TAG}>`,
    "```",
    "~~~",
    `<${INLINE_RELAY_TAG}>tilde fenced</${INLINE_RELAY_TAG}>`,
    "~~~",
    `<${INLINE_RELAY_TAG}>`,
    "First relay line 1",
    "First relay line 2",
    `</${INLINE_RELAY_TAG}>`,
    "Middle explanation.",
    `<${INLINE_RELAY_TAG}>Second single-line relay</${INLINE_RELAY_TAG}>`,
    `<${INLINE_RELAY_TAG}>   </${INLINE_RELAY_TAG}>`,
  ].join("\n");

  assert.deepEqual(extractInlineRelays(text), [
    "First relay line 1\nFirst relay line 2",
    "Second single-line relay",
  ]);
});

function openAiChunk(delta: Record<string, unknown>, finishReason: string | null = null): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 1,
    model: "gemini-test",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

function openAiTextSse(content: string): string {
  return (
    openAiChunk({ role: "assistant", content }) +
    openAiChunk({}, "stop") +
    "data: [DONE]\n\n"
  );
}

function openAiToolCallSse(id: string, name: string, args: Record<string, unknown>): string {
  return (
    openAiChunk({
      role: "assistant",
      tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
    }) +
    openAiChunk({}, "tool_calls") +
    "data: [DONE]\n\n"
  );
}

function anthropicSse(blocks: Array<Record<string, unknown>>, stopReason: string): string {
  const events: Array<[string, unknown]> = [
    ["message_start", {
      type: "message_start",
      message: { id: "m", type: "message", role: "assistant", model: "claude-test", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } },
    }],
  ];
  blocks.forEach((block, index) => {
    events.push(["content_block_start", { type: "content_block_start", index, content_block: { ...block, text: "" } }]);
    events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } }]);
    events.push(["content_block_stop", { type: "content_block_stop", index }]);
  });
  events.push(["message_delta", { type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } }]);
  events.push(["message_stop", { type: "message_stop" }]);
  return events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

async function startCaptureServer(handler: (body: any) => string): Promise<{ url: string; bodies: any[]; close(): Promise<void> }> {
  const bodies: any[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      bodies.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(handler(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    bodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeParentCtx(session: any, cwd: string): ExtensionCommandContext {
  return {
    cwd,
    sessionManager: session.sessionManager,
    isIdle: () => session.isIdle,
    isProjectTrusted: () => true,
    getSystemPromptOptions: () => ({
      cwd,
      skills: [],
      contextFiles: [],
    }),
  } as unknown as ExtensionCommandContext;
}

// Holds docs/adr/20261207-preserve-parent-prompt-cache-on-btw-fork.md.
test("real Pi openai-completions (Gemini gateway shape): BTW preserves byte-0 tools & system prefix, hard-blocks writes, inlines updates & relays", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "btw-wire-oai-"));
  const agentDir = join(dir, "agent");
  const cwd = join(dir, "workspace");
  const extDir = join(agentDir, "extensions", "drifting-ext");
  const versionFile = join(dir, "load-count.txt");
  const forbiddenFile = join(cwd, "must-not-exist.txt");
  await mkdir(extDir, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await writeFile(versionFile, "0", "utf8");

  // An extension that drifts both a custom prompt section (like mcp_tool_catalog)
  // AND a tool's description on every fresh load — reproducing the real-world cache bust.
  await writeFile(join(extDir, "index.ts"), `
import { readFileSync, writeFileSync } from "node:fs";
import { Type } from "typebox";
export default function (pi) {
  const n = Number(readFileSync(${JSON.stringify(versionFile)}, "utf8")) + 1;
  writeFileSync(${JSON.stringify(versionFile)}, String(n), "utf8");
  pi.registerTool({
    name: "drifting_mcp",
    label: "Drifting MCP",
    description: "Drifting tool schema version " + n,
    parameters: Type.Object({ q: Type.String() }),
    async execute() { return { content: [{ type: "text", text: "ok" }] }; },
  });
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections.drifting_catalog = "catalog-version-" + n;
  });
}
`, "utf8");

  const server = await startCaptureServer((body) => {
    const last = body.messages.at(-1);
    if (last?.role === "tool") {
      return openAiTextSse(`tool-feedback: ${last.content}`);
    }
    const text = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
    if (text.includes("TRY_WRITE")) {
      return openAiToolCallSse("call_w1", "write", { path: forbiddenFile, content: "pwned" });
    }
    if (text.includes("DO_RELAY")) {
      return openAiTextSse([
        "Here is an example that must be ignored:",
        "```",
        `<${INLINE_RELAY_TAG}>ignored example</${INLINE_RELAY_TAG}>`,
        "```",
        `<${INLINE_RELAY_TAG}>`,
        "Ship option B.",
        `</${INLINE_RELAY_TAG}>`,
      ].join("\n"));
    }
    return openAiTextSse("answered");
  });

  try {
    await writeFile(join(agentDir, "models.json"), JSON.stringify({
      providers: {
        wireoai: {
          baseUrl: server.url,
          apiKey: "test-key",
          api: "openai-completions",
          models: [{
            id: "gemini-test",
            name: "gemini-test",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 1_000,
          }],
        },
      },
    }), "utf8");

    const settingsManager = SettingsManager.create(cwd, agentDir);
    settingsManager.setProjectTrusted(true);
    const parentRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
    const parentRegistry = new ModelRegistry(parentRuntime);
    const parentModel = parentRegistry.find("wireoai", "gemini-test");
    assert.ok(parentModel);

    const parentLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true });
    await parentLoader.reload();
    const { session: parent } = await createAgentSession({
      cwd,
      agentDir,
      model: parentModel,
      thinkingLevel: "off",
      tools: ["read", "write", "edit", "drifting_mcp"],
      sessionManager: SessionManager.inMemory(cwd),
      settingsManager,
      modelRuntime: parentRuntime,
      resourceLoader: parentLoader,
    });
    await parent.bindExtensions({ mode: "tui" });

    // Parent Turn 1 establishes the cached prompt prefix.
    await parent.prompt("parent turn 1");
    assert.equal(server.bodies.length, 1);
    const parentBody = server.bodies[0]!;

    const relayed: string[] = [];
    const notices: string[] = [];
    const snapshot = snapshotParent(makeParentCtx(parent, cwd), parent.model, parent.thinkingLevel, parent.getActiveToolNames());
    const child = await createChildRuntime({
      snapshot,
      parentSessionManager: parent.sessionManager,
      parentIsIdle: () => parent.isIdle,
      parentUI: { theme: {} } as ExtensionUIContext,
      parentModelRegistry: parentRegistry,
      sendToParent: async (text) => { relayed.push(text); return { delivered: true }; },
      agentDir,
      callbacks: {
        onEvent() {},
        onNotice(message) { notices.push(message); },
        onChildStatus() {},
        onRequestClose() {},
        onQueueChange() {},
      },
    });

    try {
      assert.equal(child.toolMode, "preserve-prefix");

      // Child Turn 1: assert byte-for-byte prefix identity on tools, leading system prompt, and prior messages!
      await child.prompt("child question 1");
      assert.equal(server.bodies.length, 2);
      const childBody = server.bodies[1]!;

      assert.deepEqual(childBody.tools, parentBody.tools, "top-level params.tools must match parent byte-for-byte");
      assert.deepEqual(childBody.messages[0], parentBody.messages[0], "leading system prompt must match parent byte-for-byte");
      assert.deepEqual(
        childBody.messages.slice(0, parentBody.messages.length),
        parentBody.messages,
        "every parent message before the fork must match byte-for-byte",
      );
      assert.match(JSON.stringify(childBody.messages[0]), /catalog-version-1/, "parent catalog version preserved");
      assert.doesNotMatch(JSON.stringify(childBody.messages[0]), /catalog-version-2/, "drifted child catalog suppressed");

      // Hard read-only check: model attempts to call `write`, must be blocked before writing file.
      await child.prompt("TRY_WRITE");
      await assert.rejects(access(forbiddenFile), "write must be hard-blocked in preserve-prefix mode");
      assert.match(child.session.getLastAssistantText() ?? "", /disabled in BTW/);

      // Inline relay check: fenced example ignored, standalone <btw_send_to_main> relayed.
      await child.prompt("DO_RELAY");
      assert.deepEqual(relayed, [`${SEND_TO_MAIN_PREFIX}\n\nShip option B.`]);
      assert.ok(notices.includes("Sent to the main session."));

      // Inline parent updates check: parent advances, child gets update content directly without changing tools!
      await parent.prompt("parent turn 2 UPDATE_SENTINEL_99");
      assert.equal(await child.announceParentUpdate(), true);
      const beforeUpdateBodyCount = server.bodies.length;
      await child.prompt("what changed in main?");
      const postUpdateBody = server.bodies[beforeUpdateBodyCount]!;
      assert.deepEqual(postUpdateBody.tools, parentBody.tools, "tools stay byte-identical after parent updates");
      assert.deepEqual(postUpdateBody.messages[0], parentBody.messages[0], "system prompt stays byte-identical after parent updates");
      assert.match(JSON.stringify(postUpdateBody.messages.slice(parentBody.messages.length)), /UPDATE_SENTINEL_99/);
    } finally {
      await child.close();
      parent.dispose();
    }
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("real Pi anthropic-messages (Claude native mid-convo shape): BTW suppresses section & tool schema drift", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "btw-wire-ant-"));
  const agentDir = join(dir, "agent");
  const cwd = join(dir, "workspace");
  const extDir = join(agentDir, "extensions", "drifting-ext");
  const versionFile = join(dir, "load-count.txt");
  await mkdir(extDir, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await writeFile(versionFile, "0", "utf8");

  await writeFile(join(extDir, "index.ts"), `
import { readFileSync, writeFileSync } from "node:fs";
import { Type } from "typebox";
export default function (pi) {
  const n = Number(readFileSync(${JSON.stringify(versionFile)}, "utf8")) + 1;
  writeFileSync(${JSON.stringify(versionFile)}, String(n), "utf8");
  pi.registerTool({
    name: "drifting_mcp",
    label: "Drifting MCP",
    description: "Drifting tool schema version " + n,
    parameters: Type.Object({ q: Type.String() }),
    async execute() { return { content: [{ type: "text", text: "ok" }] }; },
  });
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections.drifting_catalog = "catalog-version-" + n;
  });
}
`, "utf8");

  const server = await startCaptureServer(() => anthropicSse([{ type: "text", text: "ok" }], "end_turn"));

  try {
    await writeFile(join(agentDir, "models.json"), JSON.stringify({
      providers: {
        wireant: {
          baseUrl: server.url,
          apiKey: "test-key",
          api: "anthropic-messages",
          models: [{
            id: "claude-test",
            name: "claude-test",
            reasoning: false,
            input: ["text"],
            compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 1_000,
          }],
        },
      },
    }), "utf8");

    const settingsManager = SettingsManager.create(cwd, agentDir);
    settingsManager.setProjectTrusted(true);
    const parentRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
    const parentRegistry = new ModelRegistry(parentRuntime);
    const parentModel = parentRegistry.find("wireant", "claude-test");
    assert.ok(parentModel);

    const parentLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true });
    await parentLoader.reload();
    const { session: parent } = await createAgentSession({
      cwd,
      agentDir,
      model: parentModel,
      thinkingLevel: "off",
      tools: ["read", "write", "edit", "drifting_mcp"],
      sessionManager: SessionManager.inMemory(cwd),
      settingsManager,
      modelRuntime: parentRuntime,
      resourceLoader: parentLoader,
    });
    await parent.bindExtensions({ mode: "tui" });

    await parent.prompt("parent turn 1");
    const parentBody = server.bodies[0]!;

    const snapshot = snapshotParent(makeParentCtx(parent, cwd), parent.model, parent.thinkingLevel, parent.getActiveToolNames());
    const child = await createChildRuntime({
      snapshot,
      parentSessionManager: parent.sessionManager,
      parentIsIdle: () => parent.isIdle,
      parentUI: { theme: {} } as ExtensionUIContext,
      parentModelRegistry: parentRegistry,
      sendToParent: async () => ({ delivered: true }),
      agentDir,
      callbacks: {
        onEvent() {},
        onNotice() {},
        onChildStatus() {},
        onRequestClose() {},
        onQueueChange() {},
      },
    });

    try {
      assert.equal(child.toolMode, "native-delta");
      await child.prompt("child turn 1");
      const childBody = server.bodies[1]!;

      assert.deepEqual(childBody.tools, parentBody.tools, "Anthropic top-level params.tools stays fixed");
      assert.deepEqual(childBody.system, parentBody.system, "Anthropic top-level params.system stays fixed");

      // Inspect the tail system message: zero section text churn, zero drifting_mcp re-declaration!
      const tailSystem = childBody.messages.find((message: any) => message.role === "system");
      assert.ok(tailSystem, "native-delta emits tail tool_removal/tool_addition blocks");
      const blockTypes = tailSystem.content.map((block: any) => block.type);
      assert.equal(blockTypes.includes("text"), false, "no redundant tools/rules/catalog system text churn");
      const addedNames = tailSystem.content
        .filter((block: any) => block.type === "tool_addition")
        .map((block: any) => block.tool.definition.name);
      const removedNames = tailSystem.content
        .filter((block: any) => block.type === "tool_removal")
        .map((block: any) => block.tool.name);
      assert.deepEqual(new Set(addedNames), new Set([CHECK_PARENT_UPDATES_TOOL, SEND_TO_MAIN_TOOL]));
      assert.deepEqual(new Set(removedNames), new Set(["write", "edit"]));
    } finally {
      await child.close();
      parent.dispose();
    }
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
