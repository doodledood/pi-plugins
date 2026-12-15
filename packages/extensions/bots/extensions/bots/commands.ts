// Interactive slash commands (/setup_bots, /resume_bot, /fork_bot, /bots) and panel action dispatcher for @doodledood/pi-bots.
// Separated from index.ts so panel snapshots and actions can be tested directly without booting a full TUI.
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { BotLockManager } from "./locks.ts";
import {
  buildForkKickoffPrompt,
  buildGuidedSetupPrompt,
  getOnboardingGuidePath,
  getTemplatesDir,
  readConfiguredMcpServerNames,
} from "./onboarding.ts";
import { loadEffectivePolicy } from "./rules.ts";
import {
  defaultSharedRules,
  deriveForkIdentity,
  initPiSessionFile,
  isRuleExpired,
  parsePolicyRule,
  syncSessionHeaderCwd,
  type BotStore,
} from "./store.ts";
import type { TriggerScheduler } from "./triggers.ts";
import {
  BotsPanel,
  cut,
  OverlayUiCoordinator,
  PANEL_HEIGHT_PERCENT,
  type BotsPanelAction,
  type BotsPanelSnapshot,
  type OverlayHideHandle,
  type Paint,
} from "./ui.ts";
import {
  assertThinkingLevel,
  VALID_THINKING_LEVELS,
  type BotConfig,
  type BotThinkingLevel,
  type BotTrigger,
  type PendingWorkerDialog,
  type RuleEffect,
} from "./types.ts";
import {
  WORKER_CONSOLE_OVERLAY_OPTIONS,
  WorkerConsoleOverlay,
  type WorkerConsoleMode,
  type WorkerDialogAnswer,
} from "./worker-console.ts";
import {
  normalizeOfflineWorkerStatus,
  readWorkerRecords,
  unlinkOfflineWorkerRecord,
  type WorkerSupervisor,
} from "./workers.ts";

export interface BotCommandsHandle {
  store: BotStore;
  locks: BotLockManager;
  now: () => number;
  getActiveBotId: () => string | undefined;
  getTriggerScheduler: () => TriggerScheduler | undefined;
  getWorkerSupervisor: () => WorkerSupervisor | undefined;
  notify: (level: "info" | "warning" | "error", text: string, ctx?: ExtensionContext) => void;
  refreshStatusBadge: (ctx?: ExtensionContext) => void;
  syncActiveBot?: (ctx?: ExtensionContext) => Promise<void>;
  uiCoordinator?: OverlayUiCoordinator;
  isBotRunning?: () => boolean;
  startGuidedSetup?: (focus: string, ctx: ExtensionContext) => boolean;
}

export function launchGuidedBotSetup(
  pi: ExtensionAPI,
  handle: BotCommandsHandle,
  focus: string,
  ctx: ExtensionContext,
  overrides?: { templatesDir?: string; guidePath?: string },
): boolean {
  const templatesDir = overrides?.templatesDir ?? getTemplatesDir();
  const guidePath = overrides?.guidePath ?? getOnboardingGuidePath(templatesDir);
  if (!existsSync(guidePath)) {
    handle.notify(
      "error",
      `Bundled bot onboarding guide not found at ${guidePath}. Reinstall @doodledood/pi-bots or run \`pi update --extensions\`.`,
      ctx,
    );
    return false;
  }
  const prompt = buildGuidedSetupPrompt({
    templatesDir,
    guidePath,
    focus,
    existingBotCount: handle.store.listConfigs().length,
    mcpDiscovery: readConfiguredMcpServerNames(handle.store.agentDir),
  });
  try {
    // Follows docs/adr/20261022-steer-main-with-extension-sent-user-messages.md:
    // user-initiated extension prompts steer unconditionally (and start a turn when idle).
    pi.sendUserMessage(prompt, { deliverAs: "steer" });
    return true;
  } catch (error) {
    handle.notify("error", `Failed to start guided bot setup: ${(error as Error).message}`, ctx);
    return false;
  }
}

export function buildPanelSnapshot(handle: BotCommandsHandle): BotsPanelSnapshot {
  const { store, locks, now } = handle;
  const activeBotId = handle.getActiveBotId();
  const workerSupervisor = handle.getWorkerSupervisor();
  const nowMs = now();
  const notices: string[] = [];

  let sharedRules = defaultSharedRules();
  try {
    const rawShared = store.readSharedRules();
    sharedRules = { ...rawShared, rules: rawShared.rules.filter((r) => !isRuleExpired(r, nowMs)) };
  } catch (error) {
    notices.push(error instanceof Error ? error.message : String(error));
  }

  let sharedTriggers: BotTrigger[] = [];
  try {
    sharedTriggers = store.readSharedTriggers();
  } catch (error) {
    notices.push(error instanceof Error ? error.message : String(error));
  }

  const { corrupt } = store.listConfigsWithErrors();
  for (const c of corrupt) {
    notices.push(`Invalid bot.json for "${c.id}": ${c.error}`);
  }

  const summaries = store.listSummaries(locks);
  const bots = summaries.map((s) => {
    const effectiveTriggers = store.getEffectiveTriggers(s.config.id, sharedTriggers);
    const triggerStates: Record<string, ReturnType<typeof store.readTriggerState>> = {};
    for (const entry of effectiveTriggers) {
      triggerStates[entry.trigger.id] = store.readTriggerState(s.config.id, entry.trigger.id);
    }

    let botRules = [] as ReturnType<typeof store.readBotRules>["rules"];
    let effectiveDefaultEffect: RuleEffect = s.config.inheritSharedRules ? sharedRules.defaultEffect : "allow";
    let effectiveAllowSelfRuleEdit = s.config.inheritSharedRules ? sharedRules.allowSelfRuleEdit : false;
    let botDefaultEffectOverride: RuleEffect | undefined;
    let botAllowSelfRuleEditOverride: boolean | undefined;

    try {
      const policy = loadEffectivePolicy(store, s.config.id);
      botRules = policy.botRules.rules.filter((r) => !isRuleExpired(r, nowMs));
      effectiveDefaultEffect = policy.defaultEffect;
      effectiveAllowSelfRuleEdit = policy.allowSelfRuleEdit;
      botDefaultEffectOverride = policy.botRules.defaultEffect;
      botAllowSelfRuleEditOverride = policy.botRules.allowSelfRuleEdit;
    } catch (error) {
      notices.push(error instanceof Error ? error.message : String(error));
    }

    const workers =
      activeBotId === s.config.id && workerSupervisor
        ? workerSupervisor.listRecords()
        : readWorkerRecords(store, s.config.id, { isBotLive: s.active, now });

    return {
      config: s.config,
      active: s.active,
      isCurrent: activeBotId === s.config.id,
      ...(s.lockPid !== undefined ? { lockPid: s.lockPid } : {}),
      inboxCount: s.inboxCount,
      pausedTriggerCount: s.pausedTriggerCount,
      effectiveTriggers,
      triggerStates,
      workers,
      botRules,
      effectiveDefaultEffect,
      effectiveAllowSelfRuleEdit,
      ...(botDefaultEffectOverride !== undefined ? { botDefaultEffectOverride } : {}),
      ...(botAllowSelfRuleEditOverride !== undefined ? { botAllowSelfRuleEditOverride } : {}),
    };
  });

  return {
    bots,
    sharedRules,
    sharedTriggers,
    nowMs,
    ...(activeBotId ? { activeBotId } : {}),
    ...(notices.length > 0 ? { notice: { level: "error" as const, text: notices[0]! } } : {}),
  };
}

export async function switchToBot(
  handle: BotCommandsHandle,
  bot: BotConfig,
  ctx: ExtensionCommandContext,
): Promise<boolean> {
  const { store, locks, notify } = handle;
  if (handle.getActiveBotId() === bot.id) {
    notify("info", `Already in bot "${bot.name}" (${bot.id}).`, ctx);
    return true;
  }
  const bp = store.botPaths(bot.id);
  const other = locks.heldByOther(bp.lock);
  if (other.held) {
    const who = other.holder ? `PID ${other.holder.pid}` : "another active session";
    notify("error", `Bot "${bot.name}" (${bot.id}) is already open in ${who}. Close that session first.`, ctx);
    return false;
  }
  if (!existsSync(bot.cwd)) {
    notify(
      "error",
      `Bot "${bot.name}" (${bot.id}) working directory does not exist: ${bot.cwd}. Update its cwd with bot_manage before resuming.`,
      ctx,
    );
    return false;
  }
  initPiSessionFile(bp.session, bot.cwd);
  syncSessionHeaderCwd(bp.session, bot.cwd);
  const result = await ctx.switchSession(bp.session);
  if (result.cancelled) {
    notify("info", `Switch to "${bot.name}" was cancelled.`, ctx);
    return false;
  }
  return true;
}

export type ParsedForkArgs =
  | { mode: "interactive" }
  | { mode: "source_only"; source: BotConfig }
  | { mode: "direct"; source: BotConfig; focus: string }
  | { mode: "ambiguous"; query: string; matches: BotConfig[]; focus?: string }
  | { mode: "not_found"; query: string };

/**
 * Parses `/fork_bot [source] [focus / tweaks]` cleanly:
 * - Empty -> interactive picker + id + focus prompts.
 * - Quoted leading source (`"My Bot" focus...` or `'My Bot' focus...`) -> resolves quoted source.
 * - Whole string resolves cleanly to a bot -> source-only (skips source picker, prompts id + focus).
 * - Multi-word exact bot display name prefix (`Chief of Staff focus...`) -> resolves that bot + rest.
 * - First whitespace token resolves to a bot -> direct one-liner fork with rest as `focus`.
 */
export function parseForkCommandArgs(rawArgs: string, store: BotStore): ParsedForkArgs {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { mode: "interactive" };

  // Support quoted multi-word bot names: /fork_bot "Chief of Staff" investigate retries
  const quote = trimmed[0];
  if (quote === '"' || quote === "'") {
    const closeIdx = trimmed.indexOf(quote, 1);
    if (closeIdx > 1) {
      const quotedSource = trimmed.slice(1, closeIdx).trim();
      const rest = trimmed.slice(closeIdx + 1).trim();
      const byQuoted = store.resolveBot(quotedSource, { allowPartial: true });
      if (byQuoted.kind === "exact") {
        return rest ? { mode: "direct", source: byQuoted.bot, focus: rest } : { mode: "source_only", source: byQuoted.bot };
      }
      if (byQuoted.kind === "ambiguous") {
        return { mode: "ambiguous", query: quotedSource, matches: byQuoted.matches, ...(rest ? { focus: rest } : {}) };
      }
      return { mode: "not_found", query: quotedSource };
    }
  }

  const whole = store.resolveBot(trimmed, { allowPartial: true });
  if (whole.kind === "exact") {
    return { mode: "source_only", source: whole.bot };
  }
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx < 0) {
    return whole.kind === "ambiguous"
      ? { mode: "ambiguous", query: trimmed, matches: whole.matches }
      : { mode: "not_found", query: trimmed };
  }

  // Check longest exact multi-word display name prefix (followed by whitespace) before falling back to first token.
  const lowerTrimmed = trimmed.toLowerCase();
  const multiWordMatches = store
    .listConfigs()
    .filter((b) => {
      const lowerName = b.name.trim().toLowerCase();
      return (
        lowerName.includes(" ") &&
        lowerTrimmed.startsWith(lowerName) &&
        trimmed.length > lowerName.length &&
        /\s/.test(trimmed[lowerName.length]!)
      );
    })
    .sort((a, b) => b.name.length - a.name.length);
  if (multiWordMatches.length > 0) {
    const best = multiWordMatches[0]!;
    const focus = trimmed.slice(best.name.trim().length).trim();
    return focus ? { mode: "direct", source: best, focus } : { mode: "source_only", source: best };
  }

  const firstToken = trimmed.slice(0, spaceIdx);
  const focus = trimmed.slice(spaceIdx).trim();
  const byFirst = store.resolveBot(firstToken, { allowPartial: true });
  if (byFirst.kind === "exact") {
    return focus ? { mode: "direct", source: byFirst.bot, focus } : { mode: "source_only", source: byFirst.bot };
  }
  if (byFirst.kind === "ambiguous") {
    return { mode: "ambiguous", query: firstToken, matches: byFirst.matches, ...(focus ? { focus } : {}) };
  }
  return { mode: "not_found", query: firstToken };
}

/**
 * Opens a newly forked bot directly in a fresh (non-bot) Pi tab via `ctx.switchSession(bp.session, { withSession })`
 * — optionally kicking off a self-tailoring first turn when `focus` was supplied — while NEVER
 * switching away from an already-active bot tab (which would tear down its lock, triggers, and workers).
 */
export async function openOrAnnounceForkedBot(
  handle: BotCommandsHandle,
  forked: BotConfig,
  source: Pick<BotConfig, "id" | "name">,
  focus: string,
  ctx: ExtensionCommandContext,
): Promise<boolean> {
  const { store, notify } = handle;
  const trimmedFocus = focus.trim();
  const inActiveBotTab = Boolean(handle.getActiveBotId());
  if (inActiveBotTab || !ctx.hasUI || ctx.mode === "rpc") {
    notify(
      "info",
      `Forked "${source.name}" -> "${forked.name}" (${forked.id}). Open a new Pi tab and run /resume_bot ${forked.id}.`,
      ctx,
    );
    return true;
  }

  const bp = store.botPaths(forked.id);
  initPiSessionFile(bp.session, forked.cwd);
  syncSessionHeaderCwd(bp.session, forked.cwd);
  const switched = await ctx.switchSession(bp.session, {
    withSession: async (nextCtx) => {
      if (trimmedFocus) {
        const kickoff = buildForkKickoffPrompt({
          sourceId: source.id,
          sourceName: source.name,
          forkId: forked.id,
          forkName: forked.name,
          focus: trimmedFocus,
        });
        await nextCtx.sendUserMessage(kickoff);
      } else if (nextCtx.hasUI) {
        nextCtx.ui.notify(`Forked "${source.name}" -> "${forked.name}" (${forked.id}).`, "info");
      }
    },
  });
  if (switched.cancelled) {
    notify(
      "info",
      `Created fork "${forked.name}" (${forked.id}), but switching was cancelled. Run /resume_bot ${forked.id} when ready.`,
      ctx,
    );
    return false;
  }
  return true;
}

/**
 * Creates a fresh session file in Pi's normal sessions directory (strictly outside `<botsRoot>/<id>/`)
 * so deleting the active bot's directory never deletes the new session's parent folder.
 */
function createDetachedSessionFile(agentDir: string, cwd: string): string {
  const sessionsDir = join(agentDir, "sessions", "detached");
  mkdirSync(sessionsDir, { recursive: true });
  const file = join(sessionsDir, `${new Date().toISOString().replace(/[:.]/g, "-")}_${randomUUID()}.jsonl`);
  initPiSessionFile(file, cwd);
  return file;
}

const CANCEL_WORKER_DIALOG_OPTION = "Cancel / dismiss worker dialog";
const KEEP_WAITING_OPTION = "Keep waiting";
const CANCEL_INPUT_DIALOG_OPTION = "Cancel dialog in worker";
const READONLY_LOCK_RECHECK_MS = 10_000;

function statStamp(filePath: string): string {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return "missing";
  }
}

export async function answerWorkerDialogWithUi(
  ctx: ExtensionContext,
  workerLabel: string,
  dialog: PendingWorkerDialog,
  signal?: AbortSignal,
): Promise<WorkerDialogAnswer | undefined> {
  if (!ctx.hasUI || signal?.aborted) return undefined;
  const heading = `Worker ${workerLabel}: ${dialog.title ?? dialog.message ?? dialog.method}`;
  const fullPrompt = dialog.title && dialog.message ? `${heading}\n${dialog.message}` : heading;
  const dialogOpts = signal ? { signal } : undefined;

  if (dialog.method === "select") {
    const opts = dialog.options ?? [];
    const choices = [...opts, CANCEL_WORKER_DIALOG_OPTION];
    const picked = await ctx.ui.select(fullPrompt, choices, dialogOpts);
    if (picked === undefined || signal?.aborted) return undefined;
    if (picked === CANCEL_WORKER_DIALOG_OPTION) return { cancelled: true };
    return { value: picked };
  }

  if (dialog.method === "confirm") {
    const picked = await ctx.ui.select(fullPrompt, ["Yes", "No", CANCEL_WORKER_DIALOG_OPTION], dialogOpts);
    if (picked === undefined || signal?.aborted) return undefined;
    if (picked === CANCEL_WORKER_DIALOG_OPTION) return { cancelled: true };
    return { confirmed: picked === "Yes" };
  }

  if (dialog.method === "editor") {
    const text = await ctx.ui.editor(fullPrompt, dialog.prefill ?? "");
    if (signal?.aborted) return undefined;
    if (text !== undefined) return { value: text };
    const action = await ctx.ui.select(
      `Editor dialog dismissed for worker ${workerLabel}:`,
      [KEEP_WAITING_OPTION, CANCEL_INPUT_DIALOG_OPTION],
      dialogOpts,
    );
    return action === CANCEL_INPUT_DIALOG_OPTION ? { cancelled: true } : undefined;
  }

  const input = await ctx.ui.input(fullPrompt, dialog.placeholder ?? "", dialogOpts);
  if (signal?.aborted) return undefined;
  if (input !== undefined) return { value: input };
  const action = await ctx.ui.select(
    `Input dialog dismissed for worker ${workerLabel}:`,
    [KEEP_WAITING_OPTION, CANCEL_INPUT_DIALOG_OPTION],
    dialogOpts,
  );
  return action === CANCEL_INPUT_DIALOG_OPTION ? { cancelled: true } : undefined;
}

/**
 * Opens an in-tab live worker console overlay without calling `ctx.switchSession`, so the owning
 * bot tab keeps its lock, triggers, inbox, LLM turns, and sibling workers running uninterrupted.
 * Unowned workers (belonging to another bot or opened from a non-bot tab) open strictly read-only.
 */
export async function openWorkerConsole(
  handle: BotCommandsHandle,
  botId: string,
  workerId: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const { store, locks, now, notify } = handle;
  const cfg = store.getConfig(botId);
  if (!cfg) {
    notify("error", `Bot "${botId}" not found.`, ctx);
    return;
  }

  const activeBotId = handle.getActiveBotId();
  const supervisor = handle.getWorkerSupervisor();
  const isOwned = Boolean(activeBotId === cfg.id && supervisor);
  const bp = store.botPaths(cfg.id);

  const initialLock = isOwned ? undefined : locks.inspect(bp.lock);
  const workerRecord = isOwned
    ? supervisor!.getRecord(workerId)
    : readWorkerRecords(store, cfg.id, { isBotLive: Boolean(initialLock?.locked), now }).find(
        (w) => w.workerId === workerId,
      );

  if (!workerRecord) {
    notify("error", `Worker "${workerId}" not found on bot "${cfg.name}" (${cfg.id}).`, ctx);
    return;
  }

  if (!ctx.hasUI || ctx.mode === "rpc") {
    notify(
      "info",
      `Worker ${workerRecord.workerId}${workerRecord.label ? ` (${workerRecord.label})` : ""} [${workerRecord.status}] — ${workerRecord.sessionFile}`,
      ctx,
    );
    return;
  }

  const coordinator = handle.uiCoordinator ?? new OverlayUiCoordinator();
  const label = workerRecord.label ?? workerRecord.workerId;

  // Lightweight cached read-only poll: avoids per-second `ps` subprocesses and redundant workers.json
  // reads by gating on lock/registry stat changes and cheap PID liveness checks.
  let cachedOwnerActive = Boolean(initialLock?.locked);
  let cachedHolderPid = initialLock?.holder?.pid;
  let cachedLockStamp = statStamp(bp.lock);
  let lastFullLockCheckAt = now();
  let cachedRegistryStamp = statStamp(bp.workersRegistry);
  let cachedWorkerRecord = workerRecord;

  const mode: WorkerConsoleMode = isOwned
    ? {
        kind: "owned",
        supervisor: supervisor!,
        botName: cfg.name,
        isBotRunning: handle.isBotRunning ?? (() => !ctx.isIdle()),
        onAnswerDialog: async (dialog, signal) =>
          await coordinator.runDialog(() => answerWorkerDialogWithUi(ctx, label, dialog, signal)),
      }
    : {
        kind: "readonly",
        ownerBotId: cfg.id,
        ownerBotName: cfg.name,
        ownerBotActive: cachedOwnerActive,
        onPollRecord: () => {
          const curNow = now();
          const lockStamp = statStamp(bp.lock);
          if (lockStamp === "missing") {
            cachedOwnerActive = false;
            cachedHolderPid = undefined;
            cachedLockStamp = lockStamp;
          } else if (lockStamp !== cachedLockStamp || curNow - lastFullLockCheckAt >= READONLY_LOCK_RECHECK_MS) {
            const inspected = locks.inspect(bp.lock);
            cachedOwnerActive = inspected.locked;
            cachedHolderPid = inspected.holder?.pid;
            cachedLockStamp = lockStamp;
            lastFullLockCheckAt = curNow;
          } else if (cachedOwnerActive && cachedHolderPid !== undefined) {
            try {
              process.kill(cachedHolderPid, 0);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== "EPERM") {
                cachedOwnerActive = false;
                cachedHolderPid = undefined;
              }
            }
          }

          const regStamp = statStamp(bp.workersRegistry);
          if (regStamp !== cachedRegistryStamp || !cachedOwnerActive) {
            cachedRegistryStamp = regStamp;
            const latest = readWorkerRecords(store, cfg.id, { isBotLive: cachedOwnerActive, now }).find(
              (w) => w.workerId === workerId,
            );
            if (latest) {
              cachedWorkerRecord = latest;
            } else if (!cachedOwnerActive) {
              const prevStatus = cachedWorkerRecord.status;
              const nextStatus = normalizeOfflineWorkerStatus(prevStatus);
              cachedWorkerRecord = {
                ...cachedWorkerRecord,
                status: nextStatus,
                ...(nextStatus === "interrupted" && (prevStatus === "working" || prevStatus === "waiting_input")
                  ? { interruptedFrom: prevStatus }
                  : {}),
                pendingDialog: undefined,
              };
            }
          }
          return { record: cachedWorkerRecord, ownerBotActive: cachedOwnerActive };
        },
      };

  let unregisterOverlay: (() => void) | undefined;
  let consoleComponent: WorkerConsoleOverlay | undefined;
  try {
    await ctx.ui.custom<void>(
      (tui, theme, kb, done) => {
        consoleComponent = new WorkerConsoleOverlay({
          worker: workerRecord,
          mode,
          tui,
          theme,
          keybindings: kb,
          onClose: () => done(undefined),
          now,
        });
        return consoleComponent;
      },
      {
        overlay: true,
        overlayOptions: WORKER_CONSOLE_OVERLAY_OPTIONS,
        onHandle: (h: OverlayHideHandle) => {
          unregisterOverlay = coordinator.registerOverlay(h);
        },
      },
    );
  } finally {
    unregisterOverlay?.();
    consoleComponent?.dispose();
    handle.refreshStatusBadge(ctx);
  }
}

export interface PanelActionResult {
  close?: boolean;
  postClose?: () => Promise<void>;
  feedback?: { level: "info" | "warning" | "error"; text: string };
}

export async function executePanelAction(
  handle: BotCommandsHandle,
  action: BotsPanelAction,
  ctx: ExtensionCommandContext,
  withOverlayHidden: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<PanelActionResult> {
  const { store, locks, notify } = handle;
  const activeBotId = handle.getActiveBotId();
  const triggerScheduler = handle.getTriggerScheduler();
  const workerSupervisor = handle.getWorkerSupervisor();

  switch (action.kind) {
    case "resume_bot": {
      const cfg = store.requireConfig(action.botId);
      return {
        close: true,
        postClose: async () => {
          await switchToBot(handle, cfg, ctx);
        },
      };
    }

    case "open_worker": {
      return {
        close: true,
        postClose: async () => {
          await openWorkerConsole(handle, action.botId, action.workerId, ctx);
        },
      };
    }

    case "abort_worker": {
      if (activeBotId !== action.botId || !workerSupervisor) {
        const other = locks.heldByOther(store.botPaths(action.botId).lock);
        return {
          feedback: {
            level: "warning" as const,
            text: other.held
              ? `Bot "${action.botId}" is open in another session (PID ${other.holder?.pid ?? "?"}); switch to that tab to abort its workers.`
              : `Open bot "${action.botId}" with o first to abort its workers.`,
          },
        };
      }
      await workerSupervisor.abortWorker(action.workerId, "owner");
      handle.refreshStatusBadge(ctx);
      return {
        feedback: {
          level: "info" as const,
          text: `Abort requested for worker "${action.workerId}".`,
        },
      };
    }

    case "stop_worker": {
      if (activeBotId !== action.botId || !workerSupervisor) {
        const other = locks.heldByOther(store.botPaths(action.botId).lock);
        return {
          feedback: {
            level: "warning" as const,
            text: other.held
              ? `Bot "${action.botId}" is open in another session (PID ${other.holder?.pid ?? "?"}); switch to that tab to stop its workers.`
              : `Open bot "${action.botId}" with o first to stop its workers.`,
          },
        };
      }
      const wasInterrupted = workerSupervisor.getRecord?.(action.workerId)?.status === "interrupted";
      await workerSupervisor.stopWorker(action.workerId, "owner");
      handle.refreshStatusBadge(ctx);
      return {
        feedback: {
          level: "info" as const,
          text: wasInterrupted
            ? `Marked interrupted worker "${action.workerId}" as stopped; session preserved on disk.`
            : `Stopped worker "${action.workerId}"; session preserved on disk.`,
        },
      };
    }

    case "unlink_worker": {
      const removed =
        activeBotId === action.botId && workerSupervisor
          ? await workerSupervisor.deleteWorker(action.workerId, "owner")
          : unlinkOfflineWorkerRecord(store, action.botId, action.workerId, locks, { now: handle.now });
      handle.refreshStatusBadge(ctx);
      return {
        feedback: {
          level: "info" as const,
          text: `Unlinked worker "${removed.workerId}"; .jsonl preserved at ${removed.sessionFile}.`,
        },
      };
    }

    case "create_bot": {
      return await withOverlayHidden(async () => {
        const idRaw = await ctx.ui.input('New bot id (lowercase, digits, -/_; e.g. "feature-bot"):', "feature-bot");
        if (idRaw === undefined) return { feedback: { level: "info" as const, text: "Create cancelled." } };
        const id = idRaw.trim();
        if (!id) return { feedback: { level: "info" as const, text: "Create cancelled." } };

        const nameRaw = await ctx.ui.input(`Display name (empty for "${id}"):`, id);
        if (nameRaw === undefined) return { feedback: { level: "info" as const, text: "Create cancelled." } };
        const name = nameRaw.trim() || id;

        const roleRaw = await ctx.ui.input('Role / responsibility (empty for "Autonomous assistant"):', "Autonomous assistant");
        if (roleRaw === undefined) return { feedback: { level: "info" as const, text: "Create cancelled." } };
        const role = roleRaw.trim() || "Autonomous assistant";

        const cwdRaw = await ctx.ui.input(`Working directory (empty for "${ctx.cwd}"):`, ctx.cwd);
        if (cwdRaw === undefined) return { feedback: { level: "info" as const, text: "Create cancelled." } };
        const cwd = cwdRaw.trim() || ctx.cwd;

        const created = store.createBot({ id, name, role, cwd });
        return { feedback: { level: "info" as const, text: `Created bot "${created.name}" (${created.id}).` } };
      });
    }

    case "fork_bot": {
      const source = store.requireConfig(action.botId);
      const outcome = await withOverlayHidden(async () => {
        const suggested = deriveForkIdentity(source, store.listConfigs());
        const idRaw = await ctx.ui.input(
          `New fork id from "${source.name}" (empty for "${suggested.id}"):`,
          suggested.id,
        );
        if (idRaw === undefined) return { cancelled: true as const };

        const focusRaw = await ctx.ui.input(
          `Focus / tweaks for this temp fork (optional — empty to start quietly):`,
          "",
        );
        if (focusRaw === undefined) return { cancelled: true as const };

        const focus = focusRaw.trim();
        const trimmedId = idRaw.trim();
        const useExplicitId = trimmedId.length > 0 && trimmedId !== suggested.id;
        const forked = store.forkBot({
          source: source.id,
          ...(useExplicitId ? { id: trimmedId } : {}),
          ...(focus ? { focus } : {}),
        });
        return { cancelled: false as const, forked, focus };
      });
      if (outcome.cancelled) {
        return { feedback: { level: "info" as const, text: "Fork cancelled." } };
      }
      if (activeBotId) {
        return {
          feedback: {
            level: "info" as const,
            text: `Forked "${source.name}" -> "${outcome.forked.name}" (${outcome.forked.id}). Open a new tab and run /resume_bot ${outcome.forked.id}.`,
          },
        };
      }
      return {
        close: true,
        postClose: async () => {
          await openOrAnnounceForkedBot(handle, outcome.forked, source, outcome.focus, ctx);
        },
      };
    }

    case "edit_bot": {
      return await withOverlayHidden(async () => {
        const cfg = store.requireConfig(action.botId);
        const roleRaw = await ctx.ui.input(`Role for ${cfg.name} (empty to keep "${cut(cfg.role, 40)}"):`, cfg.role);
        if (roleRaw === undefined) return { feedback: { level: "info" as const, text: "Edit cancelled." } };

        const modelRaw = await ctx.ui.input(
          `Model (current: ${cfg.model ?? "default"}; empty to keep, "-" to clear):`,
          cfg.model ?? "",
        );
        if (modelRaw === undefined) return { feedback: { level: "info" as const, text: "Edit cancelled." } };

        const keepLabel = `Keep current (${cfg.thinking ?? "default"})`;
        const clearLabel = "Clear (use Pi default)";
        const thinkingChoice = await ctx.ui.select(`Thinking level for ${cfg.name}:`, [
          keepLabel,
          ...VALID_THINKING_LEVELS,
          clearLabel,
        ]);
        if (thinkingChoice === undefined) return { feedback: { level: "info" as const, text: "Edit cancelled." } };

        const patch: { role?: string; model?: string | null; thinking?: BotThinkingLevel | null } = {};
        const role = roleRaw.trim();
        if (role && role !== cfg.role) patch.role = role;
        const modelTrimmed = modelRaw.trim();
        if (modelTrimmed === "-") patch.model = null;
        else if (modelTrimmed.length > 0 && modelTrimmed !== cfg.model) patch.model = modelTrimmed;

        if (thinkingChoice === clearLabel) {
          patch.thinking = null;
        } else if (thinkingChoice !== keepLabel) {
          patch.thinking = assertThinkingLevel(thinkingChoice);
        }

        if (Object.keys(patch).length > 0) {
          store.updateBot(cfg.id, patch, locks);
          if (activeBotId === cfg.id) {
            await handle.syncActiveBot?.(ctx);
          }
          return { feedback: { level: "info" as const, text: `Updated "${cfg.name}".` } };
        }
        return { feedback: { level: "info" as const, text: "No changes made." } };
      });
    }

    case "delete_bot": {
      if (activeBotId === action.botId) {
        const botIdToDelete = action.botId;
        const detachedFile = createDetachedSessionFile(store.agentDir, ctx.cwd);
        return {
          close: true,
          postClose: async () => {
            // Switch into a fresh session strictly OUTSIDE <botsRoot>/<id>/ so deleting the bot
            // directory never removes SessionManager's active sessionDir (no ENOENT on next prompt),
            // and notify through nextCtx inside withSession per Pi's replacement lifecycle contract.
            const switched = await ctx.switchSession(detachedFile, {
              withSession: async (nextCtx) => {
                try {
                  store.deleteBot(botIdToDelete, locks);
                  if (nextCtx.hasUI) nextCtx.ui.notify(`Deleted bot "${botIdToDelete}".`, "info");
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  if (nextCtx.hasUI) nextCtx.ui.notify(`Could not delete "${botIdToDelete}": ${msg}`, "error");
                }
              },
            });
            if (switched.cancelled) {
              notify("info", `Deletion of "${botIdToDelete}" cancelled.`, ctx);
            }
          },
        };
      }
      store.deleteBot(action.botId, locks);
      return { feedback: { level: "info" as const, text: `Deleted bot "${action.botId}".` } };
    }

    case "toggle_trigger": {
      const toggled = store.mutateBotConfig(action.botId, (cfg) => {
        const idx = cfg.triggers.findIndex((t) => t.id === action.triggerId);
        if (idx < 0) return { unchanged: true as const, result: false };
        cfg.triggers[idx] = { ...cfg.triggers[idx]!, enabled: action.enabled };
        return { config: cfg, result: true };
      });
      if (toggled) {
        if (action.enabled) {
          store.resetTriggerErrorState(action.botId, action.triggerId);
        }
        if (activeBotId === action.botId) {
          triggerScheduler?.reload();
          handle.refreshStatusBadge(ctx);
        }
      }
      return {
        feedback: {
          level: "info" as const,
          text: `Trigger "${action.triggerId}" ${action.enabled ? "enabled" : "disabled"}.`,
        },
      };
    }

    case "unpause_trigger": {
      store.requireConfig(action.botId);
      store.resetTriggerErrorState(action.botId, action.triggerId);
      if (activeBotId === action.botId) {
        triggerScheduler?.reload();
        handle.refreshStatusBadge(ctx);
      }
      return {
        feedback: {
          level: "info" as const,
          text: `Trigger "${action.triggerId}" unpaused on "${action.botId}".`,
        },
      };
    }

    case "toggle_shared_trigger": {
      const found = store.mutateSharedTriggers((shared) => {
        const idx = shared.findIndex((t) => t.id === action.triggerId);
        if (idx < 0) return { unchanged: true as const, result: false };
        shared[idx] = { ...shared[idx]!, enabled: action.enabled };
        return { triggers: shared, result: true };
      });
      if (!found) {
        return {
          feedback: {
            level: "error" as const,
            text: `Shared trigger "${action.triggerId}" not found in _shared/triggers.json.`,
          },
        };
      }
      if (action.enabled) {
        for (const b of store.listConfigs()) {
          if (b.inheritSharedTriggers === false) continue;
          if (b.triggers.some((t) => t.id === action.triggerId)) continue;
          const st = store.readTriggerState(b.id, action.triggerId);
          if (st.pausedForErrors || st.errorStreak > 0 || st.backoffAttempt !== undefined || st.nextRetryAt !== undefined) {
            store.resetTriggerErrorState(b.id, action.triggerId);
          }
        }
      }
      if (activeBotId) {
        triggerScheduler?.reload();
        handle.refreshStatusBadge(ctx);
      }
      return {
        feedback: {
          level: "info" as const,
          text: `Shared trigger "${action.triggerId}" ${action.enabled ? "enabled" : "disabled"}.`,
        },
      };
    }

    case "unpause_shared_trigger": {
      const shared = store.readSharedTriggers();
      if (!shared.some((t) => t.id === action.triggerId)) {
        return {
          feedback: {
            level: "error" as const,
            text: `Shared trigger "${action.triggerId}" not found in _shared/triggers.json.`,
          },
        };
      }
      let resetCount = 0;
      for (const b of store.listConfigs()) {
        if (b.inheritSharedTriggers === false) continue;
        if (b.triggers.some((t) => t.id === action.triggerId)) continue;
        const st = store.readTriggerState(b.id, action.triggerId);
        if (st.pausedForErrors || st.errorStreak > 0 || st.backoffAttempt !== undefined || st.nextRetryAt !== undefined) {
          store.resetTriggerErrorState(b.id, action.triggerId);
          resetCount++;
        }
      }
      if (activeBotId) {
        triggerScheduler?.reload();
        handle.refreshStatusBadge(ctx);
      }
      return {
        feedback: {
          level: "info" as const,
          text:
            resetCount > 0
              ? `Unpaused shared trigger "${action.triggerId}" across ${resetCount} ${resetCount === 1 ? "bot" : "bots"}.`
              : `Shared trigger "${action.triggerId}" has no paused bots.`,
        },
      };
    }

    case "remove_shared_trigger": {
      const found = store.mutateSharedTriggers((shared) => {
        const idx = shared.findIndex((t) => t.id === action.triggerId);
        if (idx < 0) return { unchanged: true as const, result: false };
        shared.splice(idx, 1);
        return { triggers: shared, result: true };
      });
      if (!found) {
        return {
          feedback: {
            level: "error" as const,
            text: `Shared trigger "${action.triggerId}" not found in _shared/triggers.json.`,
          },
        };
      }
      if (activeBotId) {
        triggerScheduler?.reload();
        handle.refreshStatusBadge(ctx);
      }
      return {
        feedback: {
          level: "info" as const,
          text: `Removed shared trigger "${action.triggerId}" from _shared/triggers.json.`,
        },
      };
    }

    case "toggle_inherit_shared_triggers": {
      store.updateBot(action.botId, { inheritSharedTriggers: action.enabled }, locks);
      if (activeBotId === action.botId) {
        triggerScheduler?.reload();
        handle.refreshStatusBadge(ctx);
      }
      return {
        feedback: {
          level: "info" as const,
          text: `${action.botId}: inherit shared triggers -> ${action.enabled ? "yes" : "no"}.`,
        },
      };
    }

    case "run_trigger": {
      if (activeBotId !== action.botId || !triggerScheduler) {
        return {
          feedback: {
            level: "warning" as const,
            text: `Open bot "${action.botId}" with o first to run its triggers live.`,
          },
        };
      }
      const summary = await triggerScheduler.runNow(action.triggerId);
      return {
        feedback: {
          level: summary.outcome === "error" ? ("error" as const) : ("info" as const),
          text: `Trigger "${summary.triggerId}": ${summary.outcome}${summary.detail ? ` (${summary.detail})` : ""}.`,
        },
      };
    }

    case "cycle_default_effect": {
      const order: RuleEffect[] = ["allow", "ask", "deny"];
      if (action.scope === "shared") {
        const shared = store.readSharedRules();
        const next = order[(order.indexOf(shared.defaultEffect) + 1) % order.length]!;
        store.updatePolicy("shared", undefined, { defaultEffect: next });
        return { feedback: { level: "info" as const, text: `Shared default -> ${next}.` } };
      }
      const eff = loadEffectivePolicy(store, action.botId);
      const next = order[(order.indexOf(eff.defaultEffect) + 1) % order.length]!;
      store.updatePolicy("bot", action.botId, { defaultEffect: next });
      return { feedback: { level: "info" as const, text: `${action.botId} default -> ${next}.` } };
    }

    case "toggle_self_rule_edit": {
      if (action.scope === "shared") {
        const shared = store.readSharedRules();
        const next = !shared.allowSelfRuleEdit;
        store.updatePolicy("shared", undefined, { allowSelfRuleEdit: next });
        return { feedback: { level: "info" as const, text: `Shared self-edit -> ${next ? "on" : "off"}.` } };
      }
      const eff = loadEffectivePolicy(store, action.botId);
      const next = !eff.allowSelfRuleEdit;
      store.updatePolicy("bot", action.botId, { allowSelfRuleEdit: next });
      return { feedback: { level: "info" as const, text: `${action.botId} self-edit -> ${next ? "on" : "off"}.` } };
    }

    case "add_rule": {
      return await withOverlayHidden(async () => {
        const toolRaw = await ctx.ui.input('Tool name or glob (e.g. "bash", "mcp:slack/*"):', "bash");
        if (toolRaw === undefined) return { feedback: { level: "info" as const, text: "Add rule cancelled." } };
        const tool = toolRaw.trim();
        if (!tool) return { feedback: { level: "info" as const, text: "Add rule cancelled." } };

        const effectChoice = await ctx.ui.select(`Effect for "${tool}":`, ["allow", "ask", "deny"]);
        if (effectChoice === undefined) return { feedback: { level: "info" as const, text: "Add rule cancelled." } };

        const matchRaw = await ctx.ui.input('Optional full-string argument glob (empty for any, e.g. "*rm -rf*"):', "");
        if (matchRaw === undefined) return { feedback: { level: "info" as const, text: "Add rule cancelled." } };
        const match = matchRaw.trim();

        const rule = parsePolicyRule({ tool, effect: effectChoice, ...(match ? { match } : {}) });
        store.addRule(action.scope, action.scope === "bot" ? action.botId : undefined, rule);
        return { feedback: { level: "info" as const, text: `Added ${action.scope} rule: ${rule.tool} -> ${rule.effect}.` } };
      });
    }

    case "remove_rule": {
      store.removeRule(action.scope, action.scope === "bot" ? action.botId : undefined, action.ruleId);
      return { feedback: { level: "info" as const, text: `Removed rule "${action.ruleId}".` } };
    }

    case "setup_bots":
      return {
        close: true,
        postClose: async () => {
          handle.startGuidedSetup?.("", ctx);
        },
      };
  }
}

export function formatResumePickerOption(
  bot: BotConfig,
  state: string,
  inboxCount: number,
  maxRoleChars = 42,
): string {
  const inboxPart = inboxCount > 0 ? ` · ${inboxCount} inbox` : "";
  const roleShort = cut(bot.role, maxRoleChars);
  return `${bot.name} (${bot.id}) [${state}${inboxPart}] — ${roleShort}`;
}

export function registerBotCommands(pi: ExtensionAPI, handle: BotCommandsHandle): void {
  const commandHandle: BotCommandsHandle = handle.startGuidedSetup
    ? handle
    : { ...handle, startGuidedSetup: (focus, cmdCtx) => launchGuidedBotSetup(pi, handle, focus, cmdCtx) };
  const { store, locks, notify } = commandHandle;
  const coordinator = commandHandle.uiCoordinator ?? new OverlayUiCoordinator();

  async function pickBot(
    candidates: readonly BotConfig[],
    ctx: ExtensionCommandContext,
    title: string,
  ): Promise<BotConfig | undefined> {
    if (!ctx.hasUI) {
      notify("warning", "Cannot open bot picker without a UI; pass a bot id or name: /resume_bot <id>.", ctx);
      return undefined;
    }
    if (candidates.length === 0) {
      notify("info", "No bots configured yet. Run /setup_bots for guided setup, or open /bots.", ctx);
      return undefined;
    }
    const activeBotId = handle.getActiveBotId();
    const options = candidates.map((bot) => {
      const bp = store.botPaths(bot.id);
      const lock = locks.inspect(bp.lock);
      const inbox = store.countInbox(bot.id);
      const state = lock.locked ? (activeBotId === bot.id ? "here" : "online") : "offline";
      return formatResumePickerOption(bot, state, inbox);
    });
    const picked = await coordinator.runDialog(() => ctx.ui.select(title, options));
    if (!picked) return undefined;
    const index = options.indexOf(picked);
    return index >= 0 ? candidates[index] : undefined;
  }

  pi.registerCommand("setup_bots", {
    description: "Interactive guided onboarding to set up, tailor, or expand your Pi bot fleet (/setup_bots [focus])",
    handler: async (args, ctx) => {
      commandHandle.startGuidedSetup?.(args, ctx);
    },
  });

  pi.registerCommand("resume_bot", {
    description: "Open or switch to a bot's ongoing Pi session (/resume_bot [name|id])",
    handler: async (args, ctx) => {
      const query = args.trim();
      if (!query) {
        const picked = await pickBot(store.listConfigs(), ctx, "Resume bot:");
        if (picked) await switchToBot(handle, picked, ctx);
        return;
      }
      const resolved = store.resolveBot(query, { allowPartial: true });
      if (resolved.kind === "exact") {
        await switchToBot(handle, resolved.bot, ctx);
        return;
      }
      if (resolved.kind === "ambiguous") {
        const picked = await pickBot(resolved.matches, ctx, `Multiple bots match "${query}":`);
        if (picked) await switchToBot(handle, picked, ctx);
        return;
      }
      notify("error", `No bot found matching "${query}". Run /resume_bot to pick from configured bots.`, ctx);
    },
  });

  pi.registerCommand("fork_bot", {
    description:
      "Fork an existing bot into a temporary isolated bot (/fork_bot [source] [focus / tweaks]); auto-switches from non-bot tabs",
    handler: async (args, ctx) => {
      const parsed = parseForkCommandArgs(args, store);

      if (parsed.mode === "not_found") {
        notify("error", `No bot found matching "${parsed.query}". Run /fork_bot to pick from configured bots.`, ctx);
        return;
      }

      if (parsed.mode === "direct") {
        try {
          const forked = store.forkBot({ source: parsed.source.id, focus: parsed.focus });
          await openOrAnnounceForkedBot(handle, forked, parsed.source, parsed.focus, ctx);
        } catch (error) {
          notify("error", error instanceof Error ? error.message : String(error), ctx);
        }
        return;
      }

      if (!ctx.hasUI || ctx.mode === "rpc") {
        if (parsed.mode === "source_only") {
          try {
            const forked = store.forkBot({ source: parsed.source.id });
            await openOrAnnounceForkedBot(handle, forked, parsed.source, "", ctx);
          } catch (error) {
            notify("error", error instanceof Error ? error.message : String(error), ctx);
          }
          return;
        }
        notify("warning", "Cannot open bot picker without a UI; pass a source bot id: /fork_bot <source> [focus].", ctx);
        return;
      }

      let source: BotConfig | undefined;
      let presetFocus: string | undefined;
      if (parsed.mode === "source_only") {
        source = parsed.source;
      } else if (parsed.mode === "ambiguous") {
        source = await pickBot(parsed.matches, ctx, `Multiple bots match "${parsed.query}" — fork which bot?`);
        presetFocus = parsed.focus;
      } else {
        source = await pickBot(store.listConfigs(), ctx, "Fork which bot?");
      }
      if (!source) return;

      if (presetFocus !== undefined) {
        try {
          const forked = store.forkBot({ source: source.id, focus: presetFocus });
          await openOrAnnounceForkedBot(handle, forked, source, presetFocus, ctx);
        } catch (error) {
          notify("error", error instanceof Error ? error.message : String(error), ctx);
        }
        return;
      }

      const suggested = deriveForkIdentity(source, store.listConfigs());
      const idRaw = await coordinator.runDialog(() =>
        ctx.ui.input(`New fork id from "${source.name}" (empty for "${suggested.id}"):`, suggested.id),
      );
      if (idRaw === undefined) {
        notify("info", "Fork cancelled.", ctx);
        return;
      }
      const focusRaw = await coordinator.runDialog(() =>
        ctx.ui.input("Focus / tweaks for this temp fork (optional — empty to start quietly):", ""),
      );
      if (focusRaw === undefined) {
        notify("info", "Fork cancelled.", ctx);
        return;
      }

      const focus = focusRaw.trim();
      const trimmedId = idRaw.trim();
      const useExplicitId = trimmedId.length > 0 && trimmedId !== suggested.id;
      try {
        const forked = store.forkBot({
          source: source.id,
          ...(useExplicitId ? { id: trimmedId } : {}),
          ...(focus ? { focus } : {}),
        });
        await openOrAnnounceForkedBot(handle, forked, source, focus, ctx);
      } catch (error) {
        notify("error", error instanceof Error ? error.message : String(error), ctx);
      }
    },
  });

  pi.registerCommand("bots", {
    description: "Manage local Pi bots, triggers, worker sessions, and rules (/bots)",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI || ctx.mode === "rpc") {
        const summaries = store.listSummaries(locks);
        const text =
          summaries.length === 0
            ? "No bots configured."
            : summaries.map((s) => `${s.config.id} (${s.config.name}) [${s.active ? "online" : "offline"}] — ${s.config.role}`).join("\n");
        notify("info", text, ctx);
        return;
      }

      let pendingPostClose: (() => Promise<void>) | undefined;
      let unregisterOverlay: (() => void) | undefined;

      const withOverlayHidden = async <T,>(fn: () => Promise<T>): Promise<T> =>
        await coordinator.runDialog(fn);

      try {
        await ctx.ui.custom<void>(
          (tui, theme, _kb, done) => {
            const paint: Paint = {
              fg: (color, text) => theme.fg(color, text),
              bold: (text) => theme.bold(text),
            };
            const getMaxRows = () => Math.max(8, Math.floor((tui.terminal.rows * PANEL_HEIGHT_PERCENT) / 100));

            return new BotsPanel(
              () => buildPanelSnapshot(commandHandle),
              async (action) => {
                const res = await executePanelAction(commandHandle, action, ctx, withOverlayHidden);
                if (res.postClose) pendingPostClose = res.postClose;
                return { ...(res.close ? { close: true } : {}), ...(res.feedback ? { feedback: res.feedback } : {}) };
              },
              () => done(undefined),
              paint,
              () => tui.requestRender(),
              getMaxRows,
            );
          },
          {
            overlay: true,
            overlayOptions: { width: "86%", minWidth: 56, maxHeight: `${PANEL_HEIGHT_PERCENT}%`, anchor: "center" },
            onHandle: (h: OverlayHideHandle) => {
              unregisterOverlay = coordinator.registerOverlay(h);
            },
          },
        );
      } finally {
        unregisterOverlay?.();
      }

      if (pendingPostClose) {
        await pendingPostClose();
      }
    },
  });
}
