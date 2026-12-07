import type { Model, Tool } from "@earendil-works/pi-ai";
import type { NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";

export type ChildToolMode = "native-delta" | "preserve-prefix";

export const INLINE_RELAY_TAG = "btw_send_to_main";

const SYSTEM_PROMPT_SECTION_NAME = /^[a-z][a-z0-9_-]*$/;

/**
 * Whether Pi's wire transport for `model` appends mid-conversation system and
 * tool changes at the tail instead of folding them into byte-0 request fields
 * (`params.tools` / `system`). Models that return false must keep their forked
 * top-level `tools` and leading `system` prompt byte-identical to hit the
 * parent session's prompt cache on Turn 1.
 */
export function supportsNativeMidConvoToolChanges(model: Model<any>): boolean {
  const compat = model.compat as Record<string, unknown> | undefined;
  if (!compat || compat.supportsMidConvoSystemMessages !== true) return false;
  if (model.api === "anthropic-messages") {
    return compat.supportsMidConvoToolChanges === true;
  }
  if (
    model.api === "openai-responses" ||
    model.api === "openai-codex-responses" ||
    model.api === "azure-openai-responses"
  ) {
    return compat.supportsAdditionalTools === true;
  }
  return false;
}

/**
 * Choose how BTW shapes its child tool list against the parent's declared tools.
 *
 * - `native-delta`: the model supports tail-appended tool removals/additions
 *   (or the parent has no declared tools yet), so BTW withholds `edit`/`write`/`goal`
 *   and adds `check_parent_updates`/`send_to_main` without breaking the cached prefix.
 * - `preserve-prefix`: the parent already has declared tools on a provider that
 *   sends `getCurrentTools()` at byte 0 (`params.tools`). Keeping the parent's
 *   exact tool declarations preserves the prompt cache on Turn 1; BTW hard-blocks
 *   withheld tools at execution, inlines parent updates, and relays via
 *   `<btw_send_to_main>` blocks or `/send`.
 */
export function selectChildToolMode(
  model: Model<any>,
  parentTranscriptTools: readonly Tool[],
): ChildToolMode {
  if (parentTranscriptTools.length > 0 && !supportsNativeMidConvoToolChanges(model)) {
    return "preserve-prefix";
  }
  return "native-delta";
}

/**
 * Strip Pi's `<name>\n...\n</name>` wrapper from a rendered system-prompt section.
 * Returns undefined if the name or wrapper shape does not match Pi's section format.
 */
export function unwrapSystemSection(name: string, wrapped: string): string | undefined {
  if (!SYSTEM_PROMPT_SECTION_NAME.test(name) || name === "preamble") return undefined;
  const open = `<${name}>\n`;
  const close = `\n</${name}>`;
  if (!wrapped.startsWith(open) || !wrapped.endsWith(close)) return undefined;
  const body = wrapped.slice(open.length, wrapped.length - close.length);
  // Pi's buildSystemPromptSections omits falsy section bodies, so an empty body
  // cannot round-trip to `<name>\n\n</name>`.
  return body.length > 0 ? body : undefined;
}

/**
 * Pin `before_agent_start`'s prompt options so Pi's `buildSystemPromptSections`
 * reproduces `targetSections` verbatim and `diffSystemPromptSections` returns
 * undefined (zero system-message churn on Turn 1, preventing both cache-write
 * bloat on native models and byte-0 prompt-cache invalidation on collapsed ones).
 *
 * Leaves `selectedTools` and tool metadata untouched so Pi's live tool loadout
 * remains authoritative. Validates every section atomically before mutating.
 */
export function pinSystemPromptToSections(
  options: NormalizedBuildSystemPromptOptions,
  targetSections: Record<string, string | null>,
): boolean {
  const preamble = targetSections.preamble;
  if (typeof preamble !== "string" || preamble.length === 0) return false;
  // Pi's buildSystemPromptSections unconditionally emits `cwd`, so pinning without
  // a matching `cwd` entry in the transcript would still produce a `cwd` diff.
  if (typeof targetSections.cwd !== "string") return false;

  const unwrapped: Record<string, string> = {};
  for (const [name, wrapped] of Object.entries(targetSections)) {
    if (name === "preamble" || wrapped === null) continue;
    const body = unwrapSystemSection(name, wrapped);
    if (body === undefined) return false;
    unwrapped[name] = body;
  }

  options.customPrompt = preamble;
  options.appendSystemPrompt = "";
  options.contextFiles = [];
  options.skills = [];
  options.sections = unwrapped;
  return true;
}

export function withheldToolReason(toolName: string): string {
  return `Tool "${toolName}" is disabled in BTW (read-only side conversation). Leave files and goals untouched here; offer to relay changes to the main session instead.`;
}

/**
 * Extract standalone `<btw_send_to_main>...</btw_send_to_main>` relay payloads
 * from an assistant response in `preserve-prefix` mode. Ignores occurrences
 * inside fenced code blocks (``` or ~~~) and inline backtick spans so discussing
 * or quoting BTW's own protocol never triggers an unintended relay.
 */
export function extractInlineRelays(text: string): string[] {
  const openTag = `<${INLINE_RELAY_TAG}>`;
  const closeTag = `</${INLINE_RELAY_TAG}>`;
  if (!text.includes(openTag)) return [];

  const relays: string[] = [];
  const lines = text.split(/\r?\n/);
  let fenceChar: "`" | "~" | undefined;
  let fenceLen = 0;
  let collecting: string[] | undefined;

  for (const line of lines) {
    if (!collecting) {
      const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
      if (fenceMatch) {
        const marker = fenceMatch[1]!;
        const ch = marker[0] as "`" | "~";
        if (!fenceChar) {
          fenceChar = ch;
          fenceLen = marker.length;
          continue;
        }
        if (fenceChar === ch && marker.length >= fenceLen && /^\s*$/.test(line.slice(fenceMatch[0].length))) {
          fenceChar = undefined;
          fenceLen = 0;
          continue;
        }
      }
      if (fenceChar) continue;

      const trimmed = line.trim();
      if (trimmed.startsWith(openTag)) {
        if (trimmed.endsWith(closeTag) && trimmed.length >= openTag.length + closeTag.length) {
          const body = trimmed.slice(openTag.length, trimmed.length - closeTag.length).trim();
          if (body) relays.push(body);
          continue;
        }
        const rest = trimmed.slice(openTag.length);
        collecting = rest ? [rest] : [];
        continue;
      }
      continue;
    }

    const trimmed = line.trim();
    if (trimmed.endsWith(closeTag)) {
      const before = trimmed.slice(0, trimmed.length - closeTag.length);
      if (before) collecting.push(before);
      const body = collecting.join("\n").trim();
      if (body) relays.push(body);
      collecting = undefined;
      continue;
    }
    collecting.push(line);
  }

  return relays;
}
