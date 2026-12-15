// @doodledood/pi-bots — self-contained autonomous local Pi bots.
// Each bot lives in ~/.pi/agent/bots/<id>/ with one ongoing session.jsonl.
// Opening a bot (/resume_bot [name|id]) activates its static base prompt, rules, triggers, inbox,
// and managed persisted child Pi sessions right inside the open Pi session.
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type ExtensionUIDialogOptions } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { registerBotCommands } from "./commands.ts";
import { InboxWatcher } from "./inbox.ts";
import { BotLockManager, type LockDeps } from "./locks.ts";
import { createDesktopNotifier, type DesktopNotifier } from "./notify.ts";
import {
  BOT_PROMPT_SECTION,
  buildBotPromptSnapshot,
  resolveBotPromptForTurn,
  type BotPromptSnapshot,
} from "./prompt.ts";
import {
  evaluatePolicy,
  findShadowedUnscopedGuardrails,
  formatMcpToolName,
  formatRuleReason,
  hasArgumentMatch,
  isMcpWrapperToolName,
  isProtectedRulesPath,
  loadEffectivePolicy,
  MCP_RUNTIME_TOOL_CALL_EVENT,
  MCP_TOOL_APPROVAL_REQUEST_EVENT,
  mcpToolCandidates,
  type EffectivePolicy,
  type RuleDecision,
} from "./rules.ts";
import { botIdFromSessionFile, BotStore, normalizePath } from "./store.ts";
import { registerBotTools } from "./tools.ts";
import { TriggerScheduler } from "./triggers.ts";
import {
  DEFAULT_WORKER_RELOAD_HANDOFF_TTL_MS,
  isPlainObject,
  stripControlChars,
  WORKER_ENV_FLAG,
  type BotConfig,
  type BotThinkingLevel,
} from "./types.ts";
import { cut, OverlayUiCoordinator } from "./ui.ts";
import {
  abortReloadHandoff,
  claimReloadHandoff,
  createReloadHandoffKey,
  RELOAD_HANDOFF_SCHEMA_VERSION,
  summarizeWorkerCounts,
  WorkerSupervisor,
  type WorkerCounts,
  type WorkerSpawnConfig,
} from "./workers.ts";

export const STATUS_KEY = "pi-bots";
/** Matches simple-statusline's 42-cell row-2 width budget so live session counts are never clipped. */
export const STATUS_BADGE_MAX_WIDTH = 42;
const DEFAULT_BADGE_NAME_MAX = 22;
const MIN_BADGE_NAME_WIDTH = 6;

export interface BotsOverrides {
  agentDir?: string;
  lockDeps?: LockDeps;
  notifier?: DesktopNotifier;
  now?: () => number;
  isWorker?: boolean;
  triggerTickMs?: number;
  triggerSleepJumpMs?: number;
  errorBackoffStepsMs?: readonly number[];
  inboxPollMs?: number;
  workerQuietMs?: number;
  workerIdleStopMs?: number;
  workerStaleUnlinkMs?: number;
  workerReloadHandoffTtlMs?: number;
  workerSpawnConfig?: WorkerSpawnConfig;
  onNotify?: (level: "info" | "warning" | "error", text: string) => void;
  onScheduler?: (scheduler: TriggerScheduler | undefined) => void;
  onWorkers?: (supervisor: WorkerSupervisor | undefined) => void;
}

/**
 * Formats the quiet bot footer status badge within `STATUS_BADGE_MAX_WIDTH` (42) visible cells.
 * Prioritizes active/input worker counts and paused-trigger alerts over idle counts and full bot
 * name length so live operational signals stay visible across `simple-statusline` and Pi's footer.
 */
export function formatStatusBadge(botName: string, counts: WorkerCounts, pausedTriggers: number): string {
  if (counts.live === 0 && counts.interrupted === 0 && pausedTriggers === 0) {
    return `bot:${cut(botName, DEFAULT_BADGE_NAME_MAX)}`;
  }

  const activeFull =
    counts.active > 0
      ? counts.waitingInput > 0
        ? `${counts.active} active (${counts.waitingInput} input)`
        : `${counts.active} active`
      : "";
  const activeCompact =
    counts.active > 0
      ? counts.waitingInput > 0
        ? `${counts.active} active (${counts.waitingInput}in)`
        : `${counts.active} active`
      : "";
  const activeUltra =
    counts.active > 0
      ? counts.waitingInput > 0
        ? `${counts.active}a(${counts.waitingInput}i)`
        : `${counts.active}a`
      : "";

  const hasPriorityAlert = counts.active > 0 || counts.interrupted > 0 || pausedTriggers > 0;
  const rawNameWidth = Math.max(1, visibleWidth(botName));
  const preferredNameWidth = Math.min(DEFAULT_BADGE_NAME_MAX, rawNameWidth);
  const tiers: Array<{ parts: string[]; minName: number }> = [
    {
      parts: [
        activeFull,
        counts.interrupted > 0 ? `${counts.interrupted} interrupted` : "",
        counts.idle > 0 ? `${counts.idle} idle` : "",
        pausedTriggers > 0 ? `${pausedTriggers} paused` : "",
      ],
      // Only include secondary `idle` alongside `active`/`interrupted`/`paused` when the bot name stays reasonably readable.
      minName: hasPriorityAlert ? Math.min(preferredNameWidth, 12) : Math.min(preferredNameWidth, MIN_BADGE_NAME_WIDTH),
    },
    {
      parts: [
        activeFull,
        counts.interrupted > 0 ? `${counts.interrupted} interrupted` : "",
        pausedTriggers > 0 ? `${pausedTriggers} paused` : "",
        !hasPriorityAlert && counts.idle > 0 ? `${counts.idle} idle` : "",
      ],
      minName: Math.min(preferredNameWidth, 8),
    },
    {
      parts: [
        activeCompact,
        counts.interrupted > 0 ? `${counts.interrupted} int` : "",
        pausedTriggers > 0 ? `${pausedTriggers}p` : "",
        !hasPriorityAlert && counts.idle > 0 ? `${counts.idle} idle` : "",
      ],
      minName: Math.min(preferredNameWidth, MIN_BADGE_NAME_WIDTH),
    },
    {
      parts: [
        activeUltra,
        counts.interrupted > 0 ? `${counts.interrupted}!` : "",
        pausedTriggers > 0 ? `${pausedTriggers}p` : "",
        !hasPriorityAlert && counts.idle > 0 ? `${counts.idle}i` : "",
      ],
      minName: Math.min(preferredNameWidth, 3),
    },
  ];

  // "bot:" (4 cells) + " · " (3 cells) = 7 fixed cells around name and suffix.
  const fixedOverhead = 7;
  for (const tier of tiers) {
    const suffix = tier.parts.filter(Boolean).join(" · ");
    if (!suffix) continue;
    const nameBudget = Math.min(DEFAULT_BADGE_NAME_MAX, STATUS_BADGE_MAX_WIDTH - fixedOverhead - visibleWidth(suffix));
    if (nameBudget >= tier.minName) {
      return `bot:${cut(botName, nameBudget)} · ${suffix}`;
    }
  }

  const fallbackSuffix = tiers[tiers.length - 1]!.parts.filter(Boolean).join(" · ");
  return cut(`bot:${cut(botName, 3)} · ${fallbackSuffix}`, STATUS_BADGE_MAX_WIDTH);
}

function parseModelSpec(spec: string): { provider: string; modelId: string } | undefined {
  const idx = spec.indexOf("/");
  if (idx <= 0 || idx === spec.length - 1) return undefined;
  return { provider: spec.slice(0, idx), modelId: spec.slice(idx + 1) };
}

export function activate(pi: ExtensionAPI, overrides: BotsOverrides = {}): void {
  const isWorker = overrides.isWorker ?? process.env[WORKER_ENV_FLAG] === "1";
  // Child worker sessions spawned via bot_session stay clean normal Pi sessions and never
  // register top-level bot management loops or activate as a parent bot.
  if (isWorker) return;

  const agentDir = overrides.agentDir ?? getAgentDir();
  const now = overrides.now ?? Date.now;
  const locks = new BotLockManager({ ...overrides.lockDeps, now });
  const notifier = overrides.notifier ?? createDesktopNotifier();
  const uiCoordinator = new OverlayUiCoordinator();

  let activeBotId: string | undefined;
  let pendingDeferredDeleteBotId: string | undefined;
  let activeLockPath: string | undefined;
  let activeSessionFile: string | undefined;
  let promptSnapshot: BotPromptSnapshot | undefined;
  let appliedConfigModel: string | undefined;
  let appliedConfigThinking: BotThinkingLevel | undefined;
  let triggerScheduler: TriggerScheduler | undefined;
  let inboxWatcher: InboxWatcher | undefined;
  let workerSupervisor: WorkerSupervisor | undefined;
  let currentCtx: ExtensionContext | undefined;
  let live = false;
  let botRunning = false;

  const notify = (level: "info" | "warning" | "error", raw: string, ctx?: ExtensionContext) => {
    const text = stripControlChars(raw);
    overrides.onNotify?.(level, text);
    const target = ctx ?? currentCtx;
    if (live && target?.hasUI) target.ui.notify(text, level);
  };

  const store = new BotStore(agentDir, now, (msg) => notify("warning", msg), {
    ...(overrides.lockDeps ? { lockDeps: overrides.lockDeps } : {}),
  });

  const deliverToSession = (text: string): boolean => {
    if (!live || !activeBotId) return false;
    try {
      pi.sendUserMessage(text, { deliverAs: "followUp" });
      return true;
    } catch (error) {
      notify("warning", `Could not deliver bot event: ${(error as Error).message}`);
      return false;
    }
  };

  const safeGetConfig = (botId: string): BotConfig | undefined => {
    try {
      return store.getConfig(botId);
    } catch (error) {
      notify("warning", `Bot "${botId}" config is unreadable: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };

  const refreshStatusBadge = (ctx?: ExtensionContext) => {
    if (!live) return;
    const target = ctx ?? currentCtx;
    if (!target?.hasUI) return;
    if (!activeBotId) {
      target.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const cfg = safeGetConfig(activeBotId);
    if (!cfg) {
      target.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    let paused = 0;
    let effectiveTriggers: Array<{ id: string; enabled: boolean }>;
    try {
      effectiveTriggers = store.getEffectiveTriggers(cfg.id).map((e) => ({ id: e.trigger.id, enabled: e.trigger.enabled }));
    } catch {
      effectiveTriggers = cfg.triggers.map((t) => ({ id: t.id, enabled: t.enabled }));
    }
    for (const trig of effectiveTriggers) {
      if (!trig.enabled) continue;
      if (store.readTriggerState(cfg.id, trig.id).pausedForErrors) paused++;
    }
    const counts = workerSupervisor?.workerCounts() ?? summarizeWorkerCounts([]);
    target.ui.setStatus(STATUS_KEY, formatStatusBadge(cfg.name, counts, paused));
  };

  const refreshPromptSnapshot = (botId: string, preloadedCfg?: BotConfig, ctx?: ExtensionContext): boolean => {
    const cfg = preloadedCfg ?? safeGetConfig(botId);
    if (!cfg) {
      return false;
    }
    let fresh: BotPromptSnapshot;
    try {
      fresh = buildBotPromptSnapshot(store, cfg);
    } catch (error) {
      notify(
        "warning",
        `Could not refresh prompt triggers for bot "${botId}": ${error instanceof Error ? error.message : String(error)}`,
        ctx,
      );
      return false;
    }
    // Keep the exact existing snapshot object when unchanged so consecutive turns stay byte-identical.
    if (!promptSnapshot || promptSnapshot.botId !== fresh.botId || promptSnapshot.sectionText !== fresh.sectionText) {
      promptSnapshot = fresh;
    }
    return true;
  };

  /**
   * Stops in-process trigger/inbox loops and either parks live worker RPC processes for `/reload`
   * handoff or shuts them down via `stopAll()`. Returns `true` iff a reload handoff was parked
   * (so the caller keeps `<bot>/.lock` owned by the handoff until reclaim or fallback).
   */
  const stopRuntimeLoops = async (
    ctx?: ExtensionContext,
    reloadPark?: {
      botId: string;
      sessionFile: string;
      lockPath?: string;
    },
  ): Promise<boolean> => {
    triggerScheduler?.stop();
    triggerScheduler = undefined;
    overrides.onScheduler?.(undefined);
    inboxWatcher?.stop();
    inboxWatcher = undefined;
    const prevWorkers = workerSupervisor;
    workerSupervisor = undefined;
    overrides.onWorkers?.(undefined);
    if (ctx?.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
    if (!prevWorkers) return false;
    if (reloadPark) {
      const parked = await prevWorkers.parkForReload({
        key: createReloadHandoffKey(agentDir, reloadPark.botId, reloadPark.sessionFile),
        agentDir,
        botId: reloadPark.botId,
        sessionFile: reloadPark.sessionFile,
        ...(reloadPark.lockPath ? { lockPath: reloadPark.lockPath, lockHolderInstanceId: locks.self.instanceId } : {}),
        ...(overrides.lockDeps ? { lockDeps: overrides.lockDeps } : {}),
        ttlMs: overrides.workerReloadHandoffTtlMs ?? DEFAULT_WORKER_RELOAD_HANDOFF_TTL_MS,
      });
      if (parked) return true;
    }
    await prevWorkers.stopAll();
    return false;
  };

  const beginDeferredSelfDelete = async (botId: string, ctx: ExtensionContext) => {
    // Clear activeBotId and promptSnapshot immediately so subsequent tool calls in this session
    // never crash looking up the tombstoned bot, while keeping activeLockPath until session_shutdown.
    pendingDeferredDeleteBotId = botId;
    activeBotId = undefined;
    activeSessionFile = undefined;
    promptSnapshot = undefined;
    await stopRuntimeLoops(ctx);
  };

  const teardownActiveBot = async (
    ctx?: ExtensionContext,
    shutdownMeta?: { reason?: string; targetSessionFile?: string },
  ) => {
    const deferredId = pendingDeferredDeleteBotId;
    const prevBotId = activeBotId;
    const prevLock = activeLockPath;
    const prevSessionFile = activeSessionFile;
    pendingDeferredDeleteBotId = undefined;
    activeBotId = undefined;
    activeLockPath = undefined;
    activeSessionFile = undefined;
    promptSnapshot = undefined;
    appliedConfigModel = undefined;
    appliedConfigThinking = undefined;

    const canHandoffOnReload =
      shutdownMeta?.reason === "reload" &&
      !deferredId &&
      Boolean(prevBotId) &&
      Boolean(prevSessionFile) &&
      !store.isTombstoned(prevBotId!) &&
      existsSync(store.botPaths(prevBotId!).config);

    const parkedForReload = await stopRuntimeLoops(
      ctx,
      canHandoffOnReload
        ? {
            botId: prevBotId!,
            sessionFile: prevSessionFile!,
            ...(prevLock ? { lockPath: prevLock } : {}),
          }
        : undefined,
    );

    if (parkedForReload) {
      // Lock stays held by the parked handoff bundle until the reloaded extension transfers it
      // atomically on session_start or the safety fallback timer releases it after stopAll().
      return;
    }

    if (prevBotId && prevSessionFile) {
      await abortReloadHandoff(createReloadHandoffKey(agentDir, prevBotId, prevSessionFile));
    }

    if (deferredId && store.isTombstoned(deferredId)) {
      if (shutdownMeta?.reason === "reload") {
        // Reload spawns a fresh extension closure on the same session file: remove bot.json, .lock,
        // and bot state while keeping session.jsonl so the reloaded tab continues cleanly as a non-bot session.
        store.finalizeDeferredDelete(deferredId, locks, { preserveSessionFile: true });
        return;
      }
      const bp = store.botPaths(deferredId);
      const botDirNorm = normalizePath(bp.dir);
      const botDirPrefix = botDirNorm.endsWith("/") ? botDirNorm : `${botDirNorm}/`;
      const targetNorm = shutdownMeta?.targetSessionFile ? normalizePath(shutdownMeta.targetSessionFile) : undefined;
      const targetInsideBotDir =
        shutdownMeta?.reason === "new" || (targetNorm !== undefined && targetNorm.startsWith(botDirPrefix));
      store.finalizeDeferredDelete(deferredId, locks, { preserveDirForNewSession: targetInsideBotDir });
      return;
    }
    if (prevLock) locks.release(prevLock);
  };

  const applyBotModel = async (cfg: BotConfig, ctx: ExtensionContext) => {
    if (!cfg.model) return;
    const parsed = parseModelSpec(cfg.model);
    if (!parsed) {
      notify("warning", `Bot "${cfg.name}" has invalid model spec "${cfg.model}" (expected provider/model-id).`, ctx);
      return;
    }
    const found = ctx.modelRegistry.find(parsed.provider, parsed.modelId);
    if (!found) {
      notify("warning", `Bot "${cfg.name}" configured model "${cfg.model}" is not available in this Pi setup; keeping current model.`, ctx);
      return;
    }
    // Skip redundant setModel calls (e.g. on /reload or /resume_bot) to avoid spurious model_change
    // entries and transient thinking-level resets when the session is already on this exact model.
    if (ctx.model && ctx.model.provider === found.provider && ctx.model.id === found.id) {
      return;
    }
    const ok = await pi.setModel(found);
    if (!ok) {
      notify("warning", `Bot "${cfg.name}" could not switch to model "${cfg.model}" (missing credentials?); keeping current model.`, ctx);
    }
  };

  const applyBotThinking = (cfg: BotConfig, ctx: ExtensionContext) => {
    if (!cfg.thinking) return;
    if (pi.getThinkingLevel() === cfg.thinking) return;
    try {
      pi.setThinkingLevel(cfg.thinking);
    } catch {
      notify("warning", `Bot "${cfg.name}" could not apply thinking level "${cfg.thinking}".`, ctx);
    }
  };

  /**
   * Re-reads the active bot's config, instructions, memory, triggers, and peer roster from disk so
   * edits (by the user, another tab, or the bot itself) take effect immediately without /reload.
   * Updates `promptSnapshot` as the desired latest disk state (never mutating an already-frozen
   * `<pi_bots>` system prompt mid-epoch; `before_agent_start` delivers any diff once as a hidden
   * tail delta), and only switches model/thinking when `bot.json` itself changed.
   */
  const syncActiveBotFromDisk = async (
    ctx?: ExtensionContext,
    opts: { reloadTriggers?: boolean } = {},
  ): Promise<boolean> => {
    if (!live || !activeBotId) return false;
    const botId = activeBotId;
    const targetCtx = ctx ?? currentCtx;
    const bp = store.botPaths(botId);

    if (!existsSync(bp.config)) {
      await teardownActiveBot(targetCtx);
      notify("warning", `Active bot "${botId}" was removed on disk; bot runtime disabled in this session.`, targetCtx);
      return false;
    }

    const cfg = safeGetConfig(botId);
    if (!cfg) return false; // Transient malformed JSON: keep previous snapshot & warn loudly.

    const snapshotOk = refreshPromptSnapshot(botId, cfg, targetCtx);

    if (targetCtx) {
      if (cfg.model !== appliedConfigModel) {
        appliedConfigModel = cfg.model;
        if (cfg.model) {
          await applyBotModel(cfg, targetCtx);
          if (!live || activeBotId !== botId) return false;
        }
      }
      if (cfg.thinking !== appliedConfigThinking) {
        appliedConfigThinking = cfg.thinking;
        if (cfg.thinking) {
          applyBotThinking(cfg, targetCtx);
        }
      }
    }

    if (opts.reloadTriggers !== false) {
      triggerScheduler?.reload();
    }
    refreshStatusBadge(targetCtx);
    return snapshotOk;
  };

  const activateForSession = async (ctx: ExtensionContext) => {
    currentCtx = ctx;
    live = true;
    const sessionFile = ctx.sessionManager.getSessionFile();
    const botId = botIdFromSessionFile(agentDir, sessionFile);
    if (!botId || !sessionFile) {
      await teardownActiveBot(ctx);
      return;
    }

    const normalizedSessionFile = normalizePath(sessionFile);
    const handoffKey = createReloadHandoffKey(agentDir, botId, normalizedSessionFile);

    let cfg: BotConfig | undefined;
    try {
      cfg = store.getConfig(botId);
    } catch (error) {
      await abortReloadHandoff(handoffKey);
      await teardownActiveBot(ctx);
      notify("error", `Could not activate bot "${botId}": ${error instanceof Error ? error.message : String(error)}`, ctx);
      return;
    }
    if (!cfg) {
      await abortReloadHandoff(handoffKey);
      await teardownActiveBot(ctx);
      notify("warning", `Session file belongs to unknown or deleted bot "${botId}".`, ctx);
      return;
    }

    let claimedHandoff = claimReloadHandoff(handoffKey);
    if (claimedHandoff && claimedHandoff.version !== RELOAD_HANDOFF_SCHEMA_VERSION) {
      await claimedHandoff.runFallbackNow();
      claimedHandoff = undefined;
    }

    const bp = store.botPaths(botId);
    const acquired = claimedHandoff?.lockHolderInstanceId
      ? locks.transferFrom(bp.lock, claimedHandoff.lockHolderInstanceId)
      : locks.acquire(bp.lock);
    if (!acquired.ok) {
      if (claimedHandoff) {
        await claimedHandoff.runFallbackNow();
      }
      await teardownActiveBot(ctx);
      const who = "holder" in acquired ? `PID ${acquired.holder.pid}` : "another active session";
      notify("error", `Bot "${cfg.name}" (${botId}) is already open in ${who}; bot runtime disabled in this session.`, ctx);
      return;
    }

    activeBotId = botId;
    activeLockPath = bp.lock;
    activeSessionFile = normalizedSessionFile;
    appliedConfigModel = cfg.model;
    appliedConfigThinking = cfg.thinking;

    // Construct WorkerSupervisor synchronously right after lock acquisition/transfer so any
    // session_shutdown racing with `await applyBotModel(...)` cleanly parks or stops reclaimed workers.
    workerSupervisor = new WorkerSupervisor({
      store,
      botId,
      notifier,
      deliver: (text) => deliverToSession(text),
      onNotify: (level, text) => notify(level, text),
      onStateChange: () => refreshStatusBadge(),
      now,
      ...(overrides.workerQuietMs !== undefined ? { quietMs: overrides.workerQuietMs } : {}),
      ...(overrides.workerIdleStopMs !== undefined ? { idleStopMs: overrides.workerIdleStopMs } : {}),
      ...(overrides.workerStaleUnlinkMs !== undefined ? { staleUnlinkMs: overrides.workerStaleUnlinkMs } : {}),
      ...(overrides.workerSpawnConfig ? { spawnConfig: overrides.workerSpawnConfig } : {}),
      ...(claimedHandoff ? { reloadHandoff: claimedHandoff } : {}),
    });

    refreshPromptSnapshot(botId, cfg, ctx);
    await applyBotModel(cfg, ctx);
    applyBotThinking(cfg, ctx);

    // Guard against session_shutdown or session replacement racing while setModel awaited.
    if (!live || activeBotId !== botId) return;

    workerSupervisor.startMonitoring();
    overrides.onWorkers?.(workerSupervisor);
    refreshStatusBadge(ctx);

    triggerScheduler = new TriggerScheduler({
      store,
      botId,
      locks,
      events: pi.events,
      notifier,
      deliver: deliverToSession,
      onNotify: (level, text) => notify(level, text),
      onStateChange: () => refreshStatusBadge(),
      onConfigChanged: () => {
        void syncActiveBotFromDisk(undefined, { reloadTriggers: false });
      },
      now,
      tickMs: overrides.triggerTickMs ?? 1_000,
      ...(overrides.triggerSleepJumpMs !== undefined ? { sleepJumpMs: overrides.triggerSleepJumpMs } : {}),
      ...(overrides.errorBackoffStepsMs !== undefined ? { errorBackoffStepsMs: overrides.errorBackoffStepsMs } : {}),
    });
    triggerScheduler.start();
    overrides.onScheduler?.(triggerScheduler);

    inboxWatcher = new InboxWatcher(
      bp.inboxDir,
      (text) => {
        deliverToSession(text);
      },
      {
        instanceId: locks.self.instanceId,
        pollMs: overrides.inboxPollMs ?? 500,
      },
    );
    inboxWatcher.start();
  };

  pi.on("session_start", async (_event, ctx) => {
    await activateForSession(ctx);
  });

  pi.on("session_compact", async (_event, ctx) => {
    currentCtx = ctx;
    if (!activeBotId) return;
    await syncActiveBotFromDisk(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    currentCtx = ctx;
    if (!activeBotId) return;
    await syncActiveBotFromDisk(ctx, { reloadTriggers: false });
  });

  pi.on("session_shutdown", async (event, ctx) => {
    live = false;
    botRunning = false;
    const meta = isPlainObject(event)
      ? {
          ...(typeof event.reason === "string" ? { reason: event.reason } : {}),
          ...(typeof event.targetSessionFile === "string" ? { targetSessionFile: event.targetSessionFile } : {}),
        }
      : undefined;
    await teardownActiveBot(ctx, meta);
    currentCtx = undefined;
  });

  pi.on("agent_start", () => {
    botRunning = true;
  });

  pi.on("agent_end", () => {
    botRunning = false;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    currentCtx = ctx;
    const diskSnapshotOk = activeBotId ? await syncActiveBotFromDisk(ctx) : false;
    const sections = { ...(event.systemPromptOptions.sections ?? {}) };
    if (activeBotId) {
      const latestSnapshot =
        diskSnapshotOk && promptSnapshot && promptSnapshot.botId === activeBotId ? promptSnapshot : undefined;
      const resolved = resolveBotPromptForTurn({
        botId: activeBotId,
        branch: ctx.sessionManager.getBranch(),
        latestSnapshot,
      });
      if (resolved.sectionText !== undefined) {
        sections[BOT_PROMPT_SECTION] = resolved.sectionText;
      } else {
        delete sections[BOT_PROMPT_SECTION];
      }
      event.systemPromptOptions.sections = sections;
      if (resolved.deltaMessage) {
        // Enqueue ahead of the starting user/trigger prompt: during before_agent_start Pi marks
        // the run active so sendMessage(..., { triggerTurn: false }) holds the hidden custom
        // message and flushes it immediately before agent.prompt(messages), preserving both
        // byte-0 prefix caching and natural context-before-prompt ordering.
        pi.sendMessage(resolved.deltaMessage, { triggerTurn: false });
      }
      return;
    }
    delete sections[BOT_PROMPT_SECTION];
    event.systemPromptOptions.sections = sections;
  });

  const adapterPresent = (): boolean => {
    const probe: { version: number; tool: string; result?: Promise<unknown> } = { version: 0, tool: "pi-bots-probe" };
    pi.events.emit(MCP_RUNTIME_TOOL_CALL_EVENT, probe);
    probe.result?.catch(() => {});
    return probe.result !== undefined;
  };

  /**
   * Returns true iff `toolName` will be brokered by pi-mcp-adapter via MCP_TOOL_APPROVAL_REQUEST_EVENT.
   * Covers `mcp({ tool })` proxy calls, `mcp__*` wrappers, AND adapter-registered direct/deferred tools
   * (such as default toolPrefix="server" tools like `tracker_list_issues`), while leaving non-tool
   * gateway actions like `mcp({ action: "install" })` gated in `tool_call`.
   */
  const isAdapterBrokeredMcpCall = (toolName: string, args: unknown): boolean => {
    if (!adapterPresent()) return false;
    if (toolName === "mcp") {
      // pi-mcp-adapter dispatches params.action (install, save-script, auth-*) and cancelTask
      // BEFORE params.tool without emitting MCP_TOOL_APPROVAL_REQUEST_EVENT; keep those gated in tool_call.
      return (
        isPlainObject(args) &&
        args.action === undefined &&
        args.cancelTask === undefined &&
        typeof args.tool === "string" &&
        args.tool.trim().length > 0
      );
    }
    if (isMcpWrapperToolName(toolName)) {
      return !toolName.startsWith("mcp__script__");
    }
    // Match adapter-owned direct/deferred tools sharing sourceInfo.path with the `mcp` proxy tool.
    try {
      const all = pi.getAllTools();
      const mcpTool = all.find((t) => t.name === "mcp");
      const adapterPath = mcpTool?.sourceInfo?.path;
      if (!adapterPath) return false;
      const info = all.find((t) => t.name === toolName);
      return Boolean(info && info.sourceInfo?.path === adapterPath);
    } catch {
      return false;
    }
  };

  const promptToolApproval = async (
    botId: string,
    toolLabel: string,
    argsSummary: string,
    ctx: ExtensionContext,
    decision?: RuleDecision,
    signal?: AbortSignal,
    candidateToolNames?: readonly string[],
  ): Promise<{ allowed: boolean; reason?: string }> => {
    const cfg = safeGetConfig(botId);
    const botName = cfg ? cfg.name : botId;
    notifier.notify(`Pi bot ${botName} needs approval`, `${toolLabel}: ${argsSummary}`);
    if (!ctx.hasUI) {
      return {
        allowed: false,
        reason: `Tool "${toolLabel}" requires owner approval, but no UI is attached.`,
      };
    }
    const choices = [
      "Allow once",
      "Always allow for this bot",
      "Always allow for all bots",
      "Deny",
      "Always deny for this bot",
    ];
    const dialogOpts: ExtensionUIDialogOptions & { blockedKind?: "permission" } = { blockedKind: "permission" };
    if (signal) dialogOpts.signal = signal;
    const ruleLine = decision?.matchedRule
      ? `\nRule: ${decision.source} "${decision.matchedRule.id}"${decision.matchedRule.note ? ` (${decision.matchedRule.note})` : ""}`
      : "";
    const picked = await uiCoordinator.runDialog(() =>
      ctx.ui.select(
        `Allow ${botName} to run ${toolLabel}?${ruleLine}\n${argsSummary}`,
        choices,
        dialogOpts,
      ),
    );
    if (!picked || picked === "Deny") {
      return { allowed: false, reason: `Owner denied "${toolLabel}".` };
    }
    if (picked === "Allow once") {
      return { allowed: true };
    }
    const targetScope: "bot" | "shared" | undefined =
      picked === choices[1] ? "bot" : picked === choices[2] ? "shared" : undefined;
    if (targetScope) {
      let currentPolicy: EffectivePolicy;
      try {
        currentPolicy = loadEffectivePolicy(store, botId);
      } catch (error) {
        return {
          allowed: false,
          reason: `Bot rule evaluation failed closed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      const shadowed = findShadowedUnscopedGuardrails(
        currentPolicy,
        targetScope,
        candidateToolNames && candidateToolNames.length > 0 ? candidateToolNames : toolLabel,
        now(),
      );
      if (shadowed.length > 0) {
        const confirmTitle =
          shadowed.length === 1
            ? `Override explicit ${shadowed[0]!.source} ${shadowed[0]!.rule.effect} rule "${shadowed[0]!.rule.id}"?`
            : `Override ${shadowed.length} explicit guardrail rules?`;
        const scopeImpact =
          targetScope === "shared"
            ? "in shared rules will override for ALL bots"
            : `for ${botName} will override for this bot`;
        const ruleLines = shadowed
          .map(({ source, rule }) => {
            const note = rule.note ? ` — ${rule.note}` : "";
            return `- ${source} rule "${rule.id}" (${rule.tool} -> ${rule.effect})${note}`;
          })
          .join("\n");
        const confirmed = await uiCoordinator.runDialog(() =>
          ctx.ui.confirm(
            confirmTitle,
            `Saving an unscoped allow for ${toolLabel} ${scopeImpact}:\n${ruleLines}\n\nSave this permanent allow rule anyway?`,
            dialogOpts,
          ),
        );
        if (!confirmed) {
          const ids = shadowed.map((s) => `"${s.rule.id}"`).join(", ");
          notify(
            "info",
            `Cancelled saving unscoped allow for ${toolLabel}; guardrail rule(s) ${ids} unchanged.`,
            ctx,
          );
          return {
            allowed: false,
            reason: `Owner cancelled overriding explicit guardrail rule(s) (${ids}) for "${toolLabel}".`,
          };
        }
      }
      store.addRule(targetScope, targetScope === "bot" ? botId : undefined, {
        id: randomUUID().slice(0, 8),
        tool: toolLabel,
        effect: "allow",
        note: "Approved in prompt",
      });
      if (decision?.matchedRule && hasArgumentMatch(decision.matchedRule)) {
        notify(
          "info",
          `Saved unscoped allow for ${toolLabel}; argument-scoped ${decision.source} rule "${decision.matchedRule.id}" still applies to matching arguments.`,
          ctx,
        );
      } else if (targetScope === "shared" && decision?.source === "bot" && decision.matchedRule) {
        notify(
          "info",
          `Saved shared unscoped allow for ${toolLabel}; bot rule "${decision.matchedRule.id}" still applies to ${botName}.`,
          ctx,
        );
      }
      return { allowed: true };
    }
    if (picked === choices[4]) {
      store.addRule("bot", botId, { id: randomUUID().slice(0, 8), tool: toolLabel, effect: "deny", note: "Denied in prompt" });
      return { allowed: false, reason: `Owner denied "${toolLabel}" and saved deny rule.` };
    }
    return { allowed: false, reason: `Owner denied "${toolLabel}".` };
  };

  const confirmWideningChange = async (
    botId: string | undefined,
    summary: string,
    ctx: ExtensionContext,
  ): Promise<boolean> => {
    const cfg = botId ? safeGetConfig(botId) : undefined;
    const label = cfg ? `${cfg.name} (${cfg.id})` : botId ?? "shared policy";
    notifier.notify(`Pi bot ${label} rule proposal`, summary);
    if (!ctx.hasUI) return false;
    return await uiCoordinator.runDialog(() => ctx.ui.confirm(`Approve rule change for ${label}?`, summary));
  };

  pi.on("tool_call", async (event, ctx) => {
    // Non-bot Pi sessions are never gated or altered.
    if (!activeBotId) return;
    currentCtx = ctx;

    const toolName = event.toolName;
    const args = event.input;

    if (isAdapterBrokeredMcpCall(toolName, args)) {
      return;
    }

    let policy;
    try {
      policy = loadEffectivePolicy(store, activeBotId);
    } catch (error) {
      return {
        block: true,
        reason: `Bot rule evaluation failed closed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    // Protect rules.json from direct write/edit tampering when allowSelfRuleEdit is false.
    if (!policy.allowSelfRuleEdit && (toolName === "write" || toolName === "edit") && isPlainObject(args)) {
      const targetPath =
        "path" in args && typeof args.path === "string"
          ? args.path
          : "file_path" in args && typeof args.file_path === "string"
            ? args.file_path
            : "";
      if (targetPath && isProtectedRulesPath(agentDir, targetPath, ctx.cwd)) {
        return {
          block: true,
          reason: `Direct "${toolName}" to rules.json is blocked while allowSelfRuleEdit is false. Use bot_rule({ action: "propose", ... }) to request owner approval.`,
        };
      }
    }

    const decision = evaluatePolicy(policy, [toolName], args, now());
    if (decision.effect === "allow") return;
    if (decision.effect === "deny") {
      return { block: true, reason: formatRuleReason(toolName, decision) };
    }
    // bot_rule enforces its own fine-grained widening/proposal checks inside execute(); avoid
    // double-prompting under defaultEffect="ask" while still honoring explicit bot/shared rules.
    if (toolName === "bot_rule" && decision.source === "default") {
      return;
    }

    const preview = stripControlChars(JSON.stringify(args ?? {})).slice(0, 180);
    const callSignal = "signal" in ctx && ctx.signal instanceof AbortSignal ? ctx.signal : undefined;
    const approval = await promptToolApproval(activeBotId, toolName, preview, ctx, decision, callSignal);
    if (!approval.allowed) {
      return { block: true, reason: approval.reason ?? `Owner denied "${toolName}".` };
    }
  });

  // Broker pi-mcp-adapter tool calls ONLY inside active bot sessions; abstain completely outside bots.
  pi.events.on(MCP_TOOL_APPROVAL_REQUEST_EVENT, (rawRequest: unknown) => {
    if (!activeBotId) return;
    if (
      !isPlainObject(rawRequest) ||
      typeof rawRequest.claim !== "function" ||
      typeof rawRequest.serverName !== "string" ||
      typeof rawRequest.originalToolName !== "string"
    ) {
      return;
    }
    const req = rawRequest as {
      serverName: string;
      originalToolName: string;
      prefixedToolName?: string;
      args?: unknown;
      origin?: string;
      signal?: AbortSignal;
      supportsDenyReason?: boolean;
      claim: (
        handler: () => Promise<"allow_once" | "allow_for_session" | "deny" | "abstain" | { decision: "deny"; reason: string }>,
      ) => void;
    };
    const botId = activeBotId;

    req.claim(async () => {
      const denyWith = (reason: string) =>
        req.supportsDenyReason ? ({ decision: "deny" as const, reason }) : ("deny" as const);

      let policy;
      try {
        policy = loadEffectivePolicy(store, botId);
      } catch (error) {
        return denyWith(`Bot rule evaluation failed closed: ${error instanceof Error ? error.message : String(error)}`);
      }

      const canonical = formatMcpToolName(req.serverName, req.originalToolName);
      const candidates = mcpToolCandidates(req.serverName, req.originalToolName, req.prefixedToolName);
      const decision = evaluatePolicy(policy, candidates, req.args, now());

      if (decision.effect === "allow") return "allow_once";
      if (decision.effect === "deny") return denyWith(formatRuleReason(canonical, decision));

      // Background trigger scripts ("script" origin) must never hang waiting on an interactive UI modal.
      if (req.origin === "script") {
        return denyWith(
          `Trigger MCP call "${canonical}" matched an "ask" rule; background triggers cannot open approval prompts. Add an "allow" rule for "${canonical}" to permit it.`,
        );
      }

      if (!currentCtx) {
        return denyWith(`Tool "${canonical}" requires owner approval, but no UI context is available.`);
      }
      const preview = stripControlChars(JSON.stringify(req.args ?? {})).slice(0, 180);
      const approval = await promptToolApproval(botId, canonical, preview, currentCtx, decision, req.signal, candidates);
      if (approval.allowed) return "allow_once";
      return denyWith(approval.reason ?? `Owner denied "${canonical}".`);
    });
  });

  registerBotTools(pi, {
    store,
    locks,
    now,
    getActiveBotId: () => activeBotId,
    getTriggerScheduler: () => triggerScheduler,
    getWorkerSupervisor: () => workerSupervisor,
    refreshStatusBadge,
    syncActiveBot: async (ctx) => {
      await syncActiveBotFromDisk(ctx);
    },
    beginDeferredSelfDelete,
    confirmWideningChange,
  });

  registerBotCommands(pi, {
    store,
    locks,
    now,
    getActiveBotId: () => activeBotId,
    getTriggerScheduler: () => triggerScheduler,
    getWorkerSupervisor: () => workerSupervisor,
    notify,
    refreshStatusBadge,
    syncActiveBot: async (ctx) => {
      await syncActiveBotFromDisk(ctx);
    },
    uiCoordinator,
    isBotRunning: () => botRunning,
  });
}

export default function botsExtension(pi: ExtensionAPI): void {
  activate(pi);
}
