import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type PiThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;

// Pi's own union is the source of truth for which thinking levels exist. `satisfies` rejects a level Pi
// does not know, and the assertion below stops typechecking when Pi gains a level this list lacks, so the
// list cannot silently go stale (a missing level would otherwise be rejected at runtime, or lose its styling).
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly PiThinkingLevel[];
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
type AssertNoneMissing<T extends never> = T;
export type PiLevelsAreAllListed = AssertNoneMissing<Exclude<PiThinkingLevel, ThinkingLevel>>;

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

export type GoalStatus = "active" | "checking" | "waiting_for_user" | "paused" | "blocked" | "budget_limited" | "complete" | "cleared";
export type CheckerMode = "llm";
export type CheckerModelSetting = "inherit" | string;
export type CheckerThinkingSetting = "inherit" | ThinkingLevel;

export interface CheckerTrustedModelBootstrapPackage {
  packageName: string;
  extensionPathSuffixes?: string[];
}

export interface CheckerSessionContext {
  sessionFormat: "pi-jsonl-tree";
  sessionFile?: string;
  sessionUnavailableReason?: "in_memory_or_not_persisted";
  currentLeafId: string | null;
  branchEntryCount: number;
  branchMessageCount: number;
  latestTurn: {
    messageCount: number;
    assistantMessageCount: number;
    toolCallCount: number;
    toolResultCount: number;
    toolNames: string[];
    hadToolUse: boolean;
    finalAssistantStopReason?: string;
    finalAssistantErrorMessage?: string;
  };
}

export interface GoalControllerConfig {
  defaultTokenBudget?: number;
  defaultTurnBudget?: number;
  defaultTimeBudgetSeconds?: number;
  checker: {
    mode: CheckerMode;
    model: CheckerModelSetting;
    thinking: CheckerThinkingSetting;
    timeoutMs: number;
    bootstrapExtensions: string[];
    trustedModelBootstrapPackages: CheckerTrustedModelBootstrapPackage[];
  };
  continuation: {
    noToolContinuationLimit: number;
  };
}

export interface CheckerRequirementVerdict {
  requirement: string;
  status: "satisfied" | "unsatisfied" | "unclear" | "not_applicable";
  evidence?: string;
}

export type CheckerDecision = "complete" | "continue" | "waiting_for_user" | "blocked";

export interface CheckerVerdict {
  decision: CheckerDecision;
  complete: boolean;
  blocked?: boolean;
  reason: string;
  nextTurnGuidance?: string;
  evidence?: string[];
  unmetRequirements?: string[];
  requirements?: CheckerRequirementVerdict[];
}

export interface CheckerHistoryEntry extends CheckerVerdict {
  checkedAt: number;
  iteration: number;
}

export interface BudgetUsage {
  tokens: number;
  turns: number;
  timeSeconds: number;
}

export interface ActiveGoal {
  id: string;
  goal: string;
  status: GoalStatus;
  startedAt: number;
  updatedAt: number;
  iteration: number;
  checkerIteration: number;
  baselineTokens: number;
  tokensUsed: number;
  turnsUsed: number;
  timeUsedSeconds: number;
  tokenBudget?: number;
  turnBudget?: number;
  timeBudgetSeconds?: number;
  /**
   * Lifetime usage at the start of the current budget window. Budgets measure
   * usage since this point; resuming a budget-limited goal opens a new window
   * while the lifetime counters above keep accumulating. Absent = goal start.
   */
  budgetWindowStart?: BudgetUsage;
  lastCheckerVerdict?: CheckerHistoryEntry;
  checkerHistory: CheckerHistoryEntry[];
  awaitingContinuationTurn: boolean;
  consecutiveNoToolContinuations: number;
  lastTransitionReason?: string;
}

export interface GoalStateEntryData {
  goal?: ActiveGoal | null;
}

export interface StartGoalAccepted {
  ok: true;
  goal: ActiveGoal;
}

export interface StartGoalRejected {
  ok: false;
  error: "empty_goal" | "active_goal_exists";
  message: string;
  activeGoal?: ActiveGoal;
}

export type StartGoalResult = StartGoalAccepted | StartGoalRejected;

export interface TextBlockLike {
  type: "text";
  text: string;
}

export interface ToolCallBlockLike {
  type: "toolCall";
  name: string;
  id?: string;
  arguments?: unknown;
}

export interface MessageLike {
  role?: string;
  content?: unknown;
  stopReason?: string;
  errorMessage?: string;
  usage?: unknown;
  model?: string;
}

export interface SessionEntryLike {
  type?: string;
  id?: string;
  parentId?: string | null;
  customType?: string;
  data?: unknown;
  message?: MessageLike;
}
