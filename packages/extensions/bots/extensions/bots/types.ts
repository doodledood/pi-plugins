// Canonical schemas and strict runtime boundary validators for @doodledood/pi-bots.
// All persisted JSON files carry schemaVersion: 1 for forward compatibility.

export const SCHEMA_VERSION = 1 as const;
export const SHARED_DIR = "_shared";
export const WORKER_ENV_FLAG = "PI_BOT_WORKER";
export const MAX_TRIGGER_HISTORY = 20;
export const DEFAULT_TRIGGER_ERROR_PAUSE_STREAK = 5;
export const DEFAULT_TRIGGER_ERROR_BACKOFF_STEPS_MS: readonly number[] = [
  15 * 60 * 1000,
  30 * 60 * 1000,
  60 * 60 * 1000,
];
export const FAST_TRIGGER_ERROR_BACKOFF_STEPS_MS: readonly number[] = [
  2 * 60 * 1000,
  5 * 60 * 1000,
  15 * 60 * 1000,
  60 * 60 * 1000,
];
export const DEFAULT_TRIGGER_TIMEOUT_MS = 60_000;
export const DEFAULT_WORKER_QUIET_MS = 10 * 60 * 1000;
export const DEFAULT_WORKER_IDLE_STOP_MS = 30 * 60 * 1000;
export const DEFAULT_WORKER_STALE_UNLINK_MS = 3 * 24 * 60 * 60 * 1000;
export const DEFAULT_WORKER_RELOAD_HANDOFF_TTL_MS = 15_000;

export const VALID_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type BotThinkingLevel = (typeof VALID_THINKING_LEVELS)[number];

export type RuleEffect = "allow" | "ask" | "deny";
export const VALID_RULE_EFFECTS: readonly RuleEffect[] = ["allow", "ask", "deny"];

export type CommandTriggerMode = "exit" | "changed";
export type TriggerKind = "cron" | "interval" | "once" | "command" | "script";
export type TriggerSource = "bot" | "shared";

export interface EffectiveTrigger {
  trigger: BotTrigger;
  source: TriggerSource;
  /** True when this bot-local trigger overrides an inherited shared trigger of the same id. */
  overridesShared: boolean;
}

interface BotTriggerBase {
  id: string;
  name?: string;
  /** Optional trimmed single-line description of how a bot arms, configures, or uses this trigger. */
  usage?: string;
  enabled: boolean;
  timeoutMs?: number;
  pauseAfterErrors?: number;
  /** When true, only one open bot across the fleet runs this trigger per schedule window. */
  fleetLease?: boolean;
}

export type TriggerSchedule =
  | { cron: string; intervalMs?: never }
  | { intervalMs: number; cron?: never };

export type CronBotTrigger = BotTriggerBase & {
  kind: "cron";
  cron: string;
  prompt: string;
};

export type IntervalBotTrigger = BotTriggerBase & {
  kind: "interval";
  intervalMs: number;
  prompt: string;
};

export type OnceBotTrigger = BotTriggerBase & {
  kind: "once";
  runAt: string;
  prompt: string;
  completedAt?: string;
};

export type CommandBotTrigger = BotTriggerBase &
  TriggerSchedule & {
    kind: "command";
    command: string;
    mode?: CommandTriggerMode;
    prompt?: string;
  };

export type ScriptBotTrigger = BotTriggerBase &
  TriggerSchedule & {
    kind: "script";
    scriptPath: string;
    prompt?: string;
  };

export type BotTrigger =
  | CronBotTrigger
  | IntervalBotTrigger
  | OnceBotTrigger
  | CommandBotTrigger
  | ScriptBotTrigger;

export interface BotConfig {
  schemaVersion: typeof SCHEMA_VERSION;
  id: string;
  name: string;
  role: string;
  cwd: string;
  model?: string;
  thinking?: BotThinkingLevel;
  /** Source bot id when created via forkBot; optional provenance clearable via bot_manage update. */
  forkedFrom?: string;
  inheritSharedRules: boolean;
  inheritSharedTriggers?: boolean;
  triggers: BotTrigger[];
  createdAt: string;
  updatedAt: string;
}

export interface PolicyRule {
  id: string;
  tool: string;
  /** Optional full-string glob matched against bash command, file path, or serialized tool arguments. */
  match?: string;
  effect: RuleEffect;
  note?: string;
  /** Optional ISO-8601 UTC expiry timestamp; expired rules stop matching and are pruned on write. */
  expiresAt?: string;
}

export interface SharedRulesFile {
  schemaVersion: typeof SCHEMA_VERSION;
  defaultEffect: RuleEffect;
  allowSelfRuleEdit: boolean;
  rules: PolicyRule[];
}

export interface BotRulesFile {
  schemaVersion: typeof SCHEMA_VERSION;
  defaultEffect?: RuleEffect;
  allowSelfRuleEdit?: boolean;
  rules: PolicyRule[];
}

export interface TriggerRunRecord {
  at: string;
  outcome: "woke" | "skipped" | "error";
  detail?: string;
  durationMs: number;
}

export interface TriggerRuntimeState {
  schemaVersion: typeof SCHEMA_VERSION;
  lastRunAt?: string;
  lastHash?: string;
  errorStreak: number;
  lastError?: string;
  pausedForErrors?: boolean;
  /** Number of consecutive auto-probe backoff steps entered (1 = first backoff, 2 = second, ...). */
  backoffAttempt?: number;
  /** ISO-8601 UTC timestamp of the next scheduled auto-probe retry while `pausedForErrors` is true. */
  nextRetryAt?: string;
  /** For non-leased shared `once` triggers, records the `runAt` timestamp already fired by this bot. */
  completedRunAt?: string;
  /** Arbitrary JSON state persisted by `.mjs` triggers via saveState(). */
  scriptState?: Record<string, unknown>;
  /** Bounded tail of recent execution records (at most MAX_TRIGGER_HISTORY). */
  history: TriggerRunRecord[];
}

export type SendMessageSender =
  | { fromKind: "bot"; fromId: string; fromName: string }
  | { fromKind: "session"; fromId: null; fromName: string };

export type InboxEnvelope = {
  schemaVersion: typeof SCHEMA_VERSION;
  id: string;
  ts: string;
  replyTo?: string;
  message: string;
} & SendMessageSender;

export type WorkerStatus = "working" | "waiting_input" | "idle" | "interrupted" | "stopped" | "error";
export type WorkerInterruptedFrom = "working" | "waiting_input";

export interface PendingWorkerDialog {
  requestId: string;
  method: "select" | "confirm" | "input" | "editor";
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  requestedAt: string;
}

export interface WorkerRecord {
  schemaVersion: typeof SCHEMA_VERSION;
  workerId: string;
  label?: string;
  cwd: string;
  model?: string;
  thinking?: BotThinkingLevel;
  sessionFile: string;
  status: WorkerStatus;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  lastAssistantText?: string;
  lastError?: string;
  pendingDialog?: PendingWorkerDialog;
  /** Active status prior to shutdown/crash interruption (present only while status === "interrupted"). */
  interruptedFrom?: WorkerInterruptedFrom;
  /** True once the post-restart notice for this interruption has been delivered (absent until delivered; cleared on leave). */
  interruptedNotified?: boolean;
}

export class ValidationError extends Error {
  override name = "ValidationError";
}

const BOT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TRIGGER_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const RESERVED_BOT_IDS = new Set([SHARED_DIR, ".", "..", "shared", "locks", "run", "policy"]);

export function assertValidBotId(id: unknown): string {
  if (typeof id !== "string" || !BOT_ID_PATTERN.test(id)) {
    throw new ValidationError(
      `Invalid bot id "${String(id)}": must match /^[a-z0-9][a-z0-9_-]{0,63}$/ (lowercase letters, digits, hyphens, underscores).`,
    );
  }
  if (RESERVED_BOT_IDS.has(id)) {
    throw new ValidationError(`Bot id "${id}" is reserved.`);
  }
  return id;
}

export function assertValidTriggerId(id: unknown): string {
  if (typeof id !== "string" || !TRIGGER_ID_PATTERN.test(id)) {
    throw new ValidationError(
      `Invalid trigger id "${String(id)}": must match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.`,
    );
  }
  return id;
}

export function assertRuleEffect(value: unknown, field = "effect"): RuleEffect {
  if (typeof value !== "string" || !(VALID_RULE_EFFECTS as readonly string[]).includes(value)) {
    throw new ValidationError(`Invalid ${field} "${String(value)}": expected one of allow, ask, deny.`);
  }
  return value as RuleEffect;
}

export function assertThinkingLevel(value: unknown): BotThinkingLevel {
  if (typeof value !== "string" || !(VALID_THINKING_LEVELS as readonly string[]).includes(value)) {
    throw new ValidationError(`Invalid thinking level "${String(value)}": expected one of ${VALID_THINKING_LEVELS.join(", ")}.`);
  }
  return value as BotThinkingLevel;
}

export function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ValidationError(`Field "${field}" must be a non-empty string.`);
  }
  return value.trim();
}

export function assertOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new ValidationError(`Field "${field}" must be a boolean.`);
  }
  return value;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stripControlChars(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

export function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "<1s";
  if (ms < 60_000) return `${Math.max(1, Math.ceil(ms / 1000))}s`;
  const mins = Math.ceil(ms / 60_000);
  if (mins <= 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins === 0 ? `${hrs}h` : `${hrs}h${remMins}m`;
}

/**
 * Formats a trigger's error-backoff or terminal-pause status token (without outer brackets)
 * shared by `bot_trigger list` and `/bots` so both surfaces report honest status consistently.
 */
export function formatTriggerErrorBadge(
  trigger: Pick<BotTrigger, "kind">,
  state: Pick<TriggerRuntimeState, "errorStreak" | "pausedForErrors" | "nextRetryAt">,
  nowMs: number,
): string | undefined {
  if (!state.pausedForErrors) return undefined;
  const n = state.errorStreak;
  const errWord = n === 1 ? "error" : "errors";
  if (trigger.kind === "once") {
    return `paused: ${n} ${errWord}`;
  }
  const retryMs = state.nextRetryAt ? Date.parse(state.nextRetryAt) : Number.NaN;
  if (Number.isFinite(retryMs)) {
    return `backoff: ${n} ${errWord}, retry in ${formatDurationCompact(retryMs - nowMs)}`;
  }
  return `backoff: ${n} ${errWord}`;
}

export interface SharedTriggerConsumerState {
  botId: string;
  state: Pick<TriggerRuntimeState, "errorStreak" | "pausedForErrors" | "nextRetryAt" | "lastError">;
}

/**
 * Single owning projection selecting inheriting, non-overridden bots and their runtime states
 * for a shared trigger, shared by `bot_trigger list` and `/bots` so both surfaces never drift.
 */
export function selectSharedTriggerConsumers(
  bots: ReadonlyArray<{
    botId: string;
    effectiveTriggers: readonly EffectiveTrigger[];
    getTriggerState: (
      triggerId: string,
    ) => Pick<TriggerRuntimeState, "errorStreak" | "pausedForErrors" | "nextRetryAt" | "lastError">;
  }>,
  triggerId: string,
): SharedTriggerConsumerState[] {
  const consumers: SharedTriggerConsumerState[] = [];
  for (const bot of bots) {
    if (!bot.effectiveTriggers.some((e) => e.source === "shared" && e.trigger.id === triggerId)) continue;
    consumers.push({ botId: bot.botId, state: bot.getTriggerState(triggerId) });
  }
  return consumers;
}

/**
 * Aggregates per-bot runtime error-backoff state for an enabled shared trigger across all
 * inheriting bots so shared views never display plain `enabled`/`on` while any consumer is backing off.
 */
export function formatSharedTriggerErrorBadge(
  trigger: Pick<BotTrigger, "kind">,
  consumers: readonly SharedTriggerConsumerState[],
  nowMs: number,
  activeBotId?: string,
): string | undefined {
  const failing = consumers.filter((c) => Boolean(c.state.pausedForErrors));
  if (failing.length === 0) return undefined;

  if (activeBotId) {
    const own = failing.find((c) => c.botId === activeBotId);
    if (own) {
      const base = formatTriggerErrorBadge(trigger, own.state, nowMs);
      if (!base) return undefined;
      const others = failing.length - 1;
      return others > 0 ? `${base} (+${others} other)` : base;
    }
  }

  const sorted = [...failing].sort((a, b) => {
    const ams = a.state.nextRetryAt ? Date.parse(a.state.nextRetryAt) : Number.POSITIVE_INFINITY;
    const bms = b.state.nextRetryAt ? Date.parse(b.state.nextRetryAt) : Number.POSITIVE_INFINITY;
    const aNorm = Number.isFinite(ams) ? ams : Number.POSITIVE_INFINITY;
    const bNorm = Number.isFinite(bms) ? bms : Number.POSITIVE_INFINITY;
    return aNorm !== bNorm ? aNorm - bNorm : a.botId.localeCompare(b.botId);
  });
  const lead = sorted[0]!;
  const base = formatTriggerErrorBadge(trigger, lead.state, nowMs);
  if (!base) return undefined;
  const others = sorted.length - 1;
  return others > 0 ? `${base} on ${lead.botId} (+${others} other)` : `${base} on ${lead.botId}`;
}
