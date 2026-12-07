import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import type {
  BuildSystemPromptOptions,
  ExtensionCommandContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";

export interface ForkSnapshot {
  cwd: string;
  entries: SessionEntry[];
  entryIds: string[];
  forkLeafId: string | null;
  model: Model<any>;
  thinkingLevel: ThinkingLevel;
  activeToolNames: string[];
  projectTrusted: boolean;
  systemPromptOptions: BuildSystemPromptOptions;
  parentSessionFile: string | undefined;
}

/**
 * Return the newest valid fork prefix of an active branch. SessionManager only
 * persists finalized entries, so everything in the branch is settled content —
 * including tool calls of a turn that is still running. The only shape a fork
 * must not end on is an assistant tool-use message whose tool results are not
 * all persisted yet: a user message after dangling tool calls is rejected by
 * providers. Trim that dangling suffix and keep everything else.
 */
export function selectForkBranch(
  entries: readonly SessionEntry[],
  isIdle = false,
): SessionEntry[] {
  // Once Pi is idle there is no pending model continuation: every persisted
  // entry on the active branch is settled, including a terminating tool-use
  // assistant/result batch and trailing extension context.
  if (isIdle) return [...entries];

  // Find the last assistant message that requested tool calls. Only that one
  // can still be awaiting tool results; earlier tool-use assistants already
  // have their results persisted after them.
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    if (entry.message.stopReason !== "toolUse") break;

    const pending = new Set(
      entry.message.content
        .filter((block) => block.type === "toolCall")
        .map((block) => block.id),
    );
    for (let rest = index + 1; rest < entries.length; rest += 1) {
      const later = entries[rest]!;
      if (later.type === "message" && later.message.role === "toolResult") {
        pending.delete(later.message.toolCallId);
      }
    }
    // Dangling tool calls: drop the requesting assistant and everything after
    // it (partial tool results, trailing context queued behind them).
    if (pending.size > 0) return entries.slice(0, index);
    break;
  }

  return [...entries];
}

/**
 * The entries a child session file starts from: the parent's conversation, without
 * the parent's extension runtime state. `custom` entries are extension-private
 * state that never reaches the model — goal-controller's active goal among them.
 * Carrying them over makes child extensions restore that state and act on it, so a
 * parent goal would resume and fire continuation turns inside the aside. Dropping
 * them leaves every model-visible entry in place; the path is re-chained the way
 * Pi's createBranchedSession re-chains around dropped labels, and a compaction
 * whose first kept entry was dropped keeps from the next retained entry instead.
 */
export function forkEntriesForChild(entries: readonly SessionEntry[]): SessionEntry[] {
  const kept: SessionEntry[] = [];
  const replacementById = new Map<string, string>();
  const pendingDroppedIds: string[] = [];
  let parentId: string | null = null;
  for (const entry of entries) {
    if (entry.type === "custom") {
      pendingDroppedIds.push(entry.id);
      continue;
    }
    for (const droppedId of pendingDroppedIds) replacementById.set(droppedId, entry.id);
    pendingDroppedIds.length = 0;
    kept.push(entry.type === "compaction"
      ? {
        ...entry,
        parentId,
        firstKeptEntryId: replacementById.get(entry.firstKeptEntryId) ?? entry.firstKeptEntryId,
      }
      : { ...entry, parentId });
    parentId = entry.id;
  }
  return kept;
}

/**
 * Drop entries strictly before the latest compaction's `firstKeptEntryId`, which
 * Pi's `buildSessionContext` never reads. Preserves the latest pre-slice
 * `model_change` and `thinking_level_change` when none exist in the active window,
 * so the restored session context (messages, model, thinking level) is identical
 * while multi-day compacted sessions shrink by an order of magnitude on fork.
 */
export function sliceActiveContextEntries(entries: readonly SessionEntry[]): SessionEntry[] {
  let lastCompactIdx = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]!.type === "compaction") {
      lastCompactIdx = index;
      break;
    }
  }
  if (lastCompactIdx < 0) return [...entries];

  const compaction = entries[lastCompactIdx]!;
  if (compaction.type !== "compaction") return [...entries];
  const firstKeptIdx = entries.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
  if (firstKeptIdx <= 0 || firstKeptIdx > lastCompactIdx) return [...entries];

  const active = entries.slice(firstKeptIdx);
  const needsModel = !active.some((entry) => entry.type === "model_change");
  const needsThinking = !active.some((entry) => entry.type === "thinking_level_change");
  const prefixIndices: number[] = [];
  if (needsModel) {
    for (let index = firstKeptIdx - 1; index >= 0; index -= 1) {
      if (entries[index]!.type === "model_change") {
        prefixIndices.push(index);
        break;
      }
    }
  }
  if (needsThinking) {
    for (let index = firstKeptIdx - 1; index >= 0; index -= 1) {
      if (entries[index]!.type === "thinking_level_change") {
        prefixIndices.push(index);
        break;
      }
    }
  }
  prefixIndices.sort((left, right) => left - right);

  const selected = [
    ...prefixIndices.map((index) => entries[index]!),
    ...active,
  ];
  let parentId: string | null = null;
  return selected.map((entry) => {
    const chained = { ...entry, parentId };
    parentId = entry.id;
    return chained;
  });
}

export function snapshotParent(
  ctx: ExtensionCommandContext,
  model: Model<any> | undefined,
  thinkingLevel: ThinkingLevel,
  activeToolNames: readonly string[],
): ForkSnapshot {
  if (!model) {
    throw new Error("BTW cannot open because the parent has no active model.");
  }

  const entries = selectForkBranch(ctx.sessionManager.getBranch(), ctx.isIdle());
  const forkLeafId = entries.at(-1)?.id ?? null;

  return {
    cwd: ctx.cwd,
    entries,
    entryIds: entries.map((entry) => entry.id),
    forkLeafId,
    model,
    thinkingLevel,
    activeToolNames: [...activeToolNames],
    projectTrusted: ctx.isProjectTrusted(),
    systemPromptOptions: ctx.getSystemPromptOptions(),
    parentSessionFile: ctx.sessionManager.getSessionFile(),
  };
}
