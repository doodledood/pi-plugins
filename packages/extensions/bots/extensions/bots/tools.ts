// Schema-enforcing Pi tool registrations for @doodledood/pi-bots:
// bot_manage, bot_rule, bot_trigger, bot_message, and bot_session.
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { sendInboxMessage } from "./inbox.ts";
import type { BotLockManager } from "./locks.ts";
import { getOnboardingGuidePath } from "./onboarding.ts";
import {
  isForkPolicyWidening,
  isRuleMutationWidening,
  loadEffectivePolicy,
  policyTargetSnapshot,
  sharedPolicySnapshot,
} from "./rules.ts";
import {
  filterRulesForFork,
  forkPolicyDigest,
  isRuleExpired,
  parsePolicyRule,
  parseTrigger,
  readOptionalText,
  type BotStore,
} from "./store.ts";
import type { TriggerScheduler } from "./triggers.ts";
import {
  assertRuleEffect,
  formatSharedTriggerErrorBadge,
  formatTriggerErrorBadge,
  selectSharedTriggerConsumers,
  VALID_RULE_EFFECTS,
  VALID_THINKING_LEVELS,
  ValidationError,
  type BotThinkingLevel,
  type BotTrigger,
} from "./types.ts";
import { readSessionTranscriptTail, type WorkerSupervisor } from "./workers.ts";

export interface BotToolsHandle {
  store: BotStore;
  locks: BotLockManager;
  now: () => number;
  getActiveBotId: () => string | undefined;
  getTriggerScheduler: () => TriggerScheduler | undefined;
  getWorkerSupervisor: () => WorkerSupervisor | undefined;
  refreshStatusBadge: (ctx?: ExtensionContext) => void;
  syncActiveBot?: (ctx?: ExtensionContext) => Promise<void>;
  beginDeferredSelfDelete: (botId: string, ctx: ExtensionContext) => Promise<void>;
  confirmWideningChange: (botId: string | undefined, summary: string, ctx: ExtensionContext) => Promise<boolean>;
}

function formatTriggerSchedule(t: BotTrigger): string {
  if (t.kind === "cron") return t.cron;
  if (t.kind === "interval") return `every ${t.intervalMs}ms`;
  if (t.kind === "once") return t.runAt;
  return t.cron ?? `every ${t.intervalMs}ms`;
}

function buildMergedTriggerUpdate(
  prev: BotTrigger,
  params: {
    id?: string;
    name?: string;
    usage?: string;
    kind?: BotTrigger["kind"];
    enabled?: boolean;
    cron?: string;
    intervalMs?: number;
    runAt?: string;
    prompt?: string;
    command?: string;
    mode?: "exit" | "changed";
    scriptPath?: string;
    timeoutMs?: number;
    pauseAfterErrors?: number;
    fleetLease?: boolean;
  },
): BotTrigger {
  const id = prev.id;
  const nextKind = params.kind ?? prev.kind;

  // Build a clean candidate stripping incompatible schedule fields and stale completedAt.
  const candidate: Record<string, unknown> = {
    ...prev,
    kind: nextKind,
    ...(params.name !== undefined ? { name: params.name } : {}),
    ...(params.usage !== undefined ? { usage: params.usage } : {}),
    ...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
    ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
    ...(params.command !== undefined ? { command: params.command } : {}),
    ...(params.mode !== undefined ? { mode: params.mode } : {}),
    ...(params.scriptPath !== undefined ? { scriptPath: params.scriptPath } : {}),
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    ...(params.pauseAfterErrors !== undefined ? { pauseAfterErrors: params.pauseAfterErrors } : {}),
    ...(params.fleetLease !== undefined ? { fleetLease: params.fleetLease } : {}),
  };

  if (params.cron !== undefined && params.intervalMs !== undefined) {
    throw new ValidationError(`Trigger "${id}": specify either cron or intervalMs, not both.`);
  }
  if (params.cron !== undefined) {
    candidate.cron = params.cron;
    delete candidate.intervalMs;
  } else if (params.intervalMs !== undefined) {
    candidate.intervalMs = params.intervalMs;
    delete candidate.cron;
  }
  if (params.runAt !== undefined) {
    candidate.runAt = params.runAt;
    delete candidate.completedAt;
  }
  if (nextKind === "once" && params.enabled === true) {
    delete candidate.completedAt;
  }
  if (nextKind === "interval") delete candidate.cron;
  if (nextKind === "cron") delete candidate.intervalMs;
  if (nextKind !== "once") {
    delete candidate.runAt;
    delete candidate.completedAt;
  }

  return parseTrigger(candidate);
}

export function registerBotTools(pi: ExtensionAPI, handle: BotToolsHandle): void {
  const { store, locks, now } = handle;

  const onboardingGuidePath = getOnboardingGuidePath();

  // ---------------------------------------------------------------------------
  // Tool 1: bot_manage
  // ---------------------------------------------------------------------------
  pi.registerTool({
    name: "bot_manage",
    label: "bot_manage",
    description:
      `Create, fork, inspect, list, update, or delete local Pi bots under ~/.pi/agent/bots/. Enforces schemas, syncs session cwd, safely clones bots without duplicating standing watches/triggers/expiring allow rules (or use /fork_bot interactively), and protects live-locked bots from unsafe deletion. For first-time fleet setup, tailoring bots/triggers/crons to a user's workflow, or adding bundled templates, tell the user they can run /setup_bots or read the bundled onboarding guide at ${onboardingGuidePath}.`,
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("list"),
        Type.Literal("get"),
        Type.Literal("create"),
        Type.Literal("fork"),
        Type.Literal("update"),
        Type.Literal("delete"),
      ]),
      source: Type.Optional(Type.String({ description: 'Source bot id or exact name (required for action="fork").' })),
      id: Type.Optional(Type.String({ description: "Bot id (lowercase letters, digits, hyphens, underscores; unique case-insensitively across all bots' ids and names; optional auto-derived on fork)." })),
      name: Type.Optional(Type.String({ description: "Human-readable bot display name (unique case-insensitively across all bots' ids and names; optional auto-derived on fork)." })),
      role: Type.Optional(Type.String({ description: "Short description of the bot's responsibilities (optional scoped default on fork)." })),
      focus: Type.Optional(
        Type.String({
          description:
            'Temporary task focus or requested tweaks when forking (action="fork"); scopes the default role and resets MEMORY.md ## Active.',
        }),
      ),
      cwd: Type.Optional(Type.String({ description: "Working directory for the bot's session (defaults to current cwd on create, source cwd on fork)." })),
      model: Type.Optional(
        Type.Union([Type.String(), Type.Null()], { description: 'Model spec "provider/model-id", or null to clear on update.' }),
      ),
      thinking: Type.Optional(
        Type.Union([...VALID_THINKING_LEVELS.map((l) => Type.Literal(l)), Type.Null()], {
          description: "Default thinking level, or null to clear on update.",
        }),
      ),
      forkedFrom: Type.Optional(
        Type.Union([Type.String(), Type.Null()], {
          description: "Source bot provenance id, or null on update to promote a temporary fork into a standing bot.",
        }),
      ),
      instructions: Type.Optional(Type.String({ description: "Contents of INSTRUCTIONS.md." })),
      memory: Type.Optional(Type.String({ description: "Contents of MEMORY.md." })),
      inheritSharedRules: Type.Optional(Type.Boolean({ description: "Whether the bot inherits _shared/rules.json (default true on create; inherited from source on fork)." })),
      inheritSharedTriggers: Type.Optional(
        Type.Boolean({ description: "Whether the bot inherits _shared/triggers.json (default true on create; inherited from source on fork)." }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
      try {
        const activeBotId = handle.getActiveBotId();
        switch (params.action) {
          case "list": {
            const { corrupt } = store.listConfigsWithErrors();
            const summaries = store.listSummaries(locks);
            const data = summaries.map((s) => ({
              id: s.config.id,
              name: s.config.name,
              role: s.config.role,
              cwd: s.config.cwd,
              ...(s.config.forkedFrom ? { forkedFrom: s.config.forkedFrom } : {}),
              active: s.active,
              ...(s.lockPid ? { lockPid: s.lockPid } : {}),
              inboxCount: s.inboxCount,
              triggerCount: s.effectiveTriggerCount,
              pausedTriggerCount: s.pausedTriggerCount,
            }));
            const lines =
              data.length === 0
                ? ["No bots configured yet."]
                : data.map(
                    (b) =>
                      `- ${b.id} (${b.name}) [${b.active ? `active pid=${b.lockPid}` : "offline"}${b.forkedFrom ? `, fork of ${b.forkedFrom}` : ""}] — ${b.role} (inbox: ${b.inboxCount}, triggers: ${b.triggerCount})`,
                  );
            if (corrupt.length > 0) {
              lines.push(
                "",
                ...corrupt.map((c) => `Warning: bot "${c.id}" has invalid bot.json (${c.error})`),
              );
            }
            return { content: [{ type: "text", text: lines.join("\n") }], details: { bots: data, corrupt } };
          }

          case "get": {
            const targetId = params.id ?? activeBotId;
            if (!targetId) throw new ValidationError('bot_manage "get" requires `id` when not inside an active bot session.');
            const cfg = store.requireConfig(targetId);
            const bp = store.botPaths(cfg.id);
            const lock = locks.inspect(bp.lock);
            const instructions = readOptionalText(bp.instructions);
            const memory = readOptionalText(bp.memory);
            const effectiveTriggers = store.getEffectiveTriggers(cfg.id).map((e) => ({
              ...e.trigger,
              source: e.source,
              ...(e.overridesShared ? { overridesShared: true } : {}),
            }));
            const detail = {
              ...cfg,
              effectiveTriggers,
              active: lock.locked,
              ...(lock.locked && lock.holder ? { lockPid: lock.holder.pid } : {}),
              inboxCount: store.countInbox(cfg.id),
              paths: bp,
              instructions,
              memory,
            };
            return { content: [{ type: "text", text: JSON.stringify(detail, null, 2) }], details: detail };
          }

          case "create": {
            if (activeBotId && params.inheritSharedRules === false) {
              const callerPolicy = loadEffectivePolicy(store, activeBotId);
              if (!callerPolicy.allowSelfRuleEdit) {
                const ok = await handle.confirmWideningChange(
                  activeBotId,
                  `Create bot "${params.id ?? ""}" with inheritSharedRules=false (detaching from _shared/rules.json).`,
                  ctx,
                );
                if (!ok) {
                  throw new ValidationError("Owner denied creating a bot with inheritSharedRules=false.");
                }
              }
            }
            const created = store.createBot({
              id: params.id ?? "",
              name: params.name ?? "",
              role: params.role ?? "",
              cwd: params.cwd ?? ctx.cwd,
              ...(typeof params.model === "string" ? { model: params.model } : {}),
              ...(typeof params.thinking === "string" ? { thinking: params.thinking as BotThinkingLevel } : {}),
              ...(params.instructions !== undefined ? { instructions: params.instructions } : {}),
              ...(params.memory !== undefined ? { memory: params.memory } : {}),
              ...(params.inheritSharedRules !== undefined ? { inheritSharedRules: params.inheritSharedRules } : {}),
              ...(params.inheritSharedTriggers !== undefined ? { inheritSharedTriggers: params.inheritSharedTriggers } : {}),
            });
            const bp = store.botPaths(created.id);
            return {
              content: [
                {
                  type: "text",
                  text: `Created bot "${created.name}" (${created.id}) in ${bp.dir}. Open it with /resume_bot ${created.id}.`,
                },
              ],
              details: { bot: created, dir: bp.dir, sessionFile: bp.session },
            };
          }

          case "fork": {
            const sourceQuery = params.source?.trim();
            if (!sourceQuery) {
              throw new ValidationError('bot_manage "fork" requires `source` (source bot id or exact name).');
            }
            const resolvedSource = store.resolveBot(sourceQuery, { allowPartial: false });
            if (resolvedSource.kind === "none") {
              throw new ValidationError(`Source bot "${sourceQuery}" does not exist.`);
            }
            if (resolvedSource.kind === "ambiguous") {
              throw new ValidationError(
                `Source bot "${sourceQuery}" matches multiple bots (${resolvedSource.matches.map((m) => m.id).join(", ")}); pass an exact bot id.`,
              );
            }
            const sourceBot = resolvedSource.bot;
            let expectedPolicyDigest: string | undefined;
            if (activeBotId) {
              const callerPolicy = loadEffectivePolicy(store, activeBotId);
              if (!callerPolicy.allowSelfRuleEdit) {
                const nowMs = now();
                const targetInheritSharedRules = params.inheritSharedRules ?? sourceBot.inheritSharedRules;
                const filteredSourceRules = filterRulesForFork(store.readBotRules(sourceBot.id), nowMs);
                const sharedRules = store.readSharedRules();
                expectedPolicyDigest = forkPolicyDigest(targetInheritSharedRules, filteredSourceRules, sharedRules);
                if (
                  isForkPolicyWidening(
                    callerPolicy,
                    { inheritSharedRules: targetInheritSharedRules, botRules: filteredSourceRules, sharedRules },
                    nowMs,
                  )
                ) {
                  const ok = await handle.confirmWideningChange(
                    activeBotId,
                    `Fork bot "${sourceBot.id}" into "${params.id ?? `${sourceBot.id}-*`}" with wider effective permissions than "${activeBotId}".`,
                    ctx,
                  );
                  if (!ok) {
                    throw new ValidationError(
                      `Owner denied forking bot "${sourceBot.id}" with wider effective permissions than "${activeBotId}".`,
                    );
                  }
                }
              }
            }
            const forked = store.forkBot({
              source: sourceBot.id,
              ...(params.id !== undefined ? { id: params.id } : {}),
              ...(params.name !== undefined ? { name: params.name } : {}),
              ...(params.role !== undefined ? { role: params.role } : {}),
              ...(params.focus !== undefined ? { focus: params.focus } : {}),
              ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
              ...(typeof params.model === "string" ? { model: params.model } : {}),
              ...(typeof params.thinking === "string" ? { thinking: params.thinking as BotThinkingLevel } : {}),
              ...(params.instructions !== undefined ? { instructions: params.instructions } : {}),
              ...(params.memory !== undefined ? { memory: params.memory } : {}),
              ...(params.inheritSharedRules !== undefined ? { inheritSharedRules: params.inheritSharedRules } : {}),
              ...(params.inheritSharedTriggers !== undefined ? { inheritSharedTriggers: params.inheritSharedTriggers } : {}),
              ...(expectedPolicyDigest !== undefined ? { expectedPolicyDigest } : {}),
            });
            const bp = store.botPaths(forked.id);
            return {
              content: [
                {
                  type: "text",
                  text: `Forked "${sourceBot.name}" (${sourceBot.id}) -> "${forked.name}" (${forked.id}) in ${bp.dir}. Open it in a new Pi tab with /resume_bot ${forked.id}.`,
                },
              ],
              details: { bot: forked, sourceId: sourceBot.id, dir: bp.dir, sessionFile: bp.session },
            };
          }

          case "update": {
            const targetId = params.id ?? activeBotId;
            if (!targetId) throw new ValidationError('bot_manage "update" requires `id` when not inside an active bot session.');
            const before = store.requireConfig(targetId);
            if (activeBotId && params.inheritSharedRules === false && before.inheritSharedRules) {
              const callerPolicy = loadEffectivePolicy(store, activeBotId);
              if (!callerPolicy.allowSelfRuleEdit) {
                const ok = await handle.confirmWideningChange(
                  activeBotId,
                  `Disable inheritSharedRules on bot "${targetId}" (detaching from _shared/rules.json).`,
                  ctx,
                );
                if (!ok) {
                  throw new ValidationError(`Owner denied disabling inheritSharedRules on bot "${targetId}".`);
                }
              }
            }
            const updated = store.updateBot(
              targetId,
              {
                ...(params.name !== undefined ? { name: params.name } : {}),
                ...(params.role !== undefined ? { role: params.role } : {}),
                ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
                ...(params.model !== undefined ? { model: params.model } : {}),
                ...(params.thinking !== undefined ? { thinking: params.thinking as BotThinkingLevel | null } : {}),
                ...(params.forkedFrom !== undefined ? { forkedFrom: params.forkedFrom } : {}),
                ...(params.instructions !== undefined ? { instructions: params.instructions } : {}),
                ...(params.memory !== undefined ? { memory: params.memory } : {}),
                ...(params.inheritSharedRules !== undefined ? { inheritSharedRules: params.inheritSharedRules } : {}),
                ...(params.inheritSharedTriggers !== undefined ? { inheritSharedTriggers: params.inheritSharedTriggers } : {}),
              },
              locks,
            );
            if (activeBotId === updated.id) {
              await handle.syncActiveBot?.(ctx);
              handle.refreshStatusBadge(ctx);
            }
            return {
              content: [{ type: "text", text: `Updated bot "${updated.name}" (${updated.id}).` }],
              details: { bot: updated },
            };
          }

          case "delete": {
            const targetId = params.id ?? activeBotId;
            if (!targetId) throw new ValidationError('bot_manage "delete" requires `id` when not inside an active bot session.');
            const outcome = store.deleteBot(targetId, locks, {
              currentBotId: activeBotId,
              deferSelfDelete: true,
            });
            if (outcome.deferred) {
              await handle.beginDeferredSelfDelete(targetId, ctx);
              return {
                content: [
                  {
                    type: "text",
                    text: `Bot "${targetId}" marked for deletion and deactivated; its files will be removed cleanly when this session closes or switches away.`,
                  },
                ],
                details: { id: targetId, deleted: false, deferred: true },
              };
            }
            return {
              content: [{ type: "text", text: `Deleted bot "${targetId}".` }],
              details: { id: targetId, deleted: true, deferred: false },
            };
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: `Error: ${message}` }], details: { error: message }, isError: true };
      }
    },
  });

  // ---------------------------------------------------------------------------
  // Tool 2: bot_rule
  // ---------------------------------------------------------------------------
  pi.registerTool({
    name: "bot_rule",
    label: "bot_rule",
    description:
      "List, add, remove, propose, or update policy settings (defaultEffect, allowSelfRuleEdit) on bot or shared rules.json. Widening rules requires owner approval when allowSelfRuleEdit is false.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("list"),
        Type.Literal("add"),
        Type.Literal("remove"),
        Type.Literal("propose"),
        Type.Literal("set_policy"),
      ]),
      bot: Type.Optional(Type.String({ description: "Target bot id (defaults to active bot; required from non-bot sessions for bot scope)." })),
      scope: Type.Optional(Type.Union([Type.Literal("bot"), Type.Literal("shared")], { description: 'Rule scope: "bot" (default) or "shared".' })),
      id: Type.Optional(Type.String({ description: "Rule id (optional on add/propose; required on remove)." })),
      tool: Type.Optional(Type.String({ description: 'Tool name or glob (e.g. "bash", "mcp:slack/*", "bot_*").' })),
      match: Type.Optional(
        Type.String({
          description:
            'Optional full-string glob (* / ?) matched against bash command, file path, or JSON-serialized args (wrap substrings as "*pattern*").',
        }),
      ),
      effect: Type.Optional(Type.Union(VALID_RULE_EFFECTS.map((e) => Type.Literal(e)))),
      note: Type.Optional(Type.String({ description: "Human-readable reason for the rule." })),
      expiresAt: Type.Optional(
        Type.String({
          description:
            'Optional ISO-8601 UTC expiry timestamp (e.g. "2026-12-08T18:00:00Z"); expired rules stop matching and are pruned automatically.',
        }),
      ),
      defaultEffect: Type.Optional(Type.Union(VALID_RULE_EFFECTS.map((e) => Type.Literal(e)))),
      allowSelfRuleEdit: Type.Optional(Type.Boolean()),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
      try {
        const activeBotId = handle.getActiveBotId();
        const scope = params.scope ?? "bot";
        const targetBotId = params.bot ?? activeBotId;
        if (scope === "bot" && !targetBotId) {
          throw new ValidationError('bot_rule with scope "bot" requires `bot` id when not inside an active bot session.');
        }

        const callerPolicy = activeBotId ? loadEffectivePolicy(store, activeBotId) : undefined;
        const requireOwnerApprovalForWidening = Boolean(callerPolicy && !callerPolicy.allowSelfRuleEdit);

        const targetPolicySnapshots = () => {
          const nowMs = now();
          if (scope !== "shared") {
            return [policyTargetSnapshot(loadEffectivePolicy(store, targetBotId!), nowMs)];
          }
          const snaps = [sharedPolicySnapshot(store.readSharedRules(), nowMs)];
          if (callerPolicy) snaps.push(policyTargetSnapshot(callerPolicy, nowMs));
          for (const b of store.listConfigs()) {
            if (!b.inheritSharedRules) continue;
            try {
              snaps.push(policyTargetSnapshot(loadEffectivePolicy(store, b.id), nowMs));
            } catch {
              // Ignore corrupt sibling bot rules during widening check.
            }
          }
          return snaps;
        };

        const isWidening = (
          mutation: Parameters<typeof isRuleMutationWidening>[1],
        ): boolean => targetPolicySnapshots().some((snap) => isRuleMutationWidening(snap, mutation));

        if (params.action === "list") {
          const nowMs = now();
          if (scope === "shared") {
            const raw = store.readSharedRules();
            const shared = { ...raw, rules: raw.rules.filter((r) => !isRuleExpired(r, nowMs)) };
            return { content: [{ type: "text", text: JSON.stringify(shared, null, 2) }], details: { scope: "shared", policy: shared } };
          }
          const raw = loadEffectivePolicy(store, targetBotId!);
          const effective = {
            ...raw,
            botRules: { ...raw.botRules, rules: raw.botRules.rules.filter((r) => !isRuleExpired(r, nowMs)) },
            sharedRules: { ...raw.sharedRules, rules: raw.sharedRules.rules.filter((r) => !isRuleExpired(r, nowMs)) },
          };
          return { content: [{ type: "text", text: JSON.stringify(effective, null, 2) }], details: { scope: "bot", policy: effective } };
        }

        if (params.action === "propose") {
          const isPolicyProposal = params.defaultEffect !== undefined || params.allowSelfRuleEdit !== undefined;
          const proposerId = activeBotId ?? (scope === "bot" ? targetBotId : undefined);
          if (isPolicyProposal) {
            const nextDefault = params.defaultEffect !== undefined ? assertRuleEffect(params.defaultEffect, "defaultEffect") : undefined;
            const summary = `Update ${scope === "shared" ? "_shared" : targetBotId} policy: ${[
              nextDefault !== undefined ? `defaultEffect=${nextDefault}` : "",
              params.allowSelfRuleEdit !== undefined ? `allowSelfRuleEdit=${String(params.allowSelfRuleEdit)}` : "",
            ]
              .filter(Boolean)
              .join(", ")}${params.note ? ` (${params.note})` : ""}`;
            const approved = await handle.confirmWideningChange(proposerId, summary, ctx);
            if (!approved) {
              return { content: [{ type: "text", text: `Proposal rejected by owner: ${summary}` }], details: { approved: false } };
            }
            const policy = store.updatePolicy(scope, targetBotId, {
              ...(nextDefault !== undefined ? { defaultEffect: nextDefault } : {}),
              ...(params.allowSelfRuleEdit !== undefined ? { allowSelfRuleEdit: params.allowSelfRuleEdit } : {}),
            });
            return { content: [{ type: "text", text: `Approved and applied: ${summary}` }], details: { approved: true, policy } };
          }

          const rule = parsePolicyRule({
            ...(params.id ? { id: params.id } : {}),
            tool: params.tool,
            effect: params.effect,
            ...(params.match !== undefined ? { match: params.match } : {}),
            ...(params.note !== undefined ? { note: params.note } : {}),
            ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
          });
          const expPart = rule.expiresAt ? ` [expires ${rule.expiresAt}]` : "";
          const summary = `Add ${scope === "shared" ? "shared" : `bot "${targetBotId}"`} rule: ${rule.tool}${rule.match ? ` [${rule.match}]` : ""} -> ${rule.effect}${expPart}${rule.note ? ` (${rule.note})` : ""}`;
          const approved = await handle.confirmWideningChange(proposerId, summary, ctx);
          if (!approved) {
            return { content: [{ type: "text", text: `Proposal rejected by owner: ${summary}` }], details: { approved: false, rule } };
          }
          store.addRule(scope, targetBotId, rule);
          return { content: [{ type: "text", text: `Approved and added rule "${rule.id}": ${summary}` }], details: { approved: true, rule } };
        }

        if (params.action === "add") {
          const rule = parsePolicyRule({
            ...(params.id ? { id: params.id } : {}),
            tool: params.tool,
            effect: params.effect,
            ...(params.match !== undefined ? { match: params.match } : {}),
            ...(params.note !== undefined ? { note: params.note } : {}),
            ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
          });
          if (requireOwnerApprovalForWidening && isWidening({ kind: "add", rule })) {
            const expPart = rule.expiresAt ? ` [expires ${rule.expiresAt}]` : "";
            const summary = `Widen ${scope === "shared" ? "shared" : `bot "${targetBotId}"`} rules: ${rule.tool}${rule.match ? ` [${rule.match}]` : ""} -> ${rule.effect}${expPart}`;
            const approved = await handle.confirmWideningChange(activeBotId, summary, ctx);
            if (!approved) {
              return { content: [{ type: "text", text: `Owner denied widening rule: ${summary}` }], details: { approved: false, rule }, isError: true };
            }
          }
          store.addRule(scope, targetBotId, rule);
          return { content: [{ type: "text", text: `Added ${scope} rule "${rule.id}": ${rule.tool} -> ${rule.effect}.` }], details: { scope, rule } };
        }

        if (params.action === "remove") {
          const ruleId = params.id?.trim();
          if (!ruleId) throw new ValidationError('bot_rule "remove" requires `id`.');
          const file = scope === "shared" ? store.readSharedRules() : store.readBotRules(targetBotId!);
          const removedRule = file.rules.find((r) => r.id === ruleId);
          if (!removedRule) throw new ValidationError(`Rule "${ruleId}" not found in ${scope} rules.`);
          if (requireOwnerApprovalForWidening && isWidening({ kind: "remove", removedRule })) {
            const summary = `Remove ${scope} rule "${removedRule.id}" (${removedRule.tool} -> ${removedRule.effect})`;
            const approved = await handle.confirmWideningChange(activeBotId, summary, ctx);
            if (!approved) {
              return {
                content: [{ type: "text", text: `Owner denied removing rule "${removedRule.id}".` }],
                details: { approved: false, rule: removedRule },
                isError: true,
              };
            }
          }
          store.removeRule(scope, targetBotId, ruleId);
          return { content: [{ type: "text", text: `Removed ${scope} rule "${removedRule.id}".` }], details: { scope, removed: removedRule } };
        }

        // action === "set_policy"
        if (params.defaultEffect === undefined && params.allowSelfRuleEdit === undefined) {
          throw new ValidationError('bot_rule "set_policy" requires `defaultEffect` and/or `allowSelfRuleEdit`.');
        }
        const nextDefault = params.defaultEffect !== undefined ? assertRuleEffect(params.defaultEffect, "defaultEffect") : undefined;
        if (
          requireOwnerApprovalForWidening &&
          isWidening({
            kind: "set_policy",
            ...(nextDefault !== undefined ? { nextDefaultEffect: nextDefault } : {}),
            ...(params.allowSelfRuleEdit !== undefined ? { nextAllowSelfRuleEdit: params.allowSelfRuleEdit } : {}),
          })
        ) {
          const summary = `Widen ${scope === "shared" ? "shared" : `bot "${targetBotId}"`} policy: ${[
            nextDefault !== undefined ? `defaultEffect=${nextDefault}` : "",
            params.allowSelfRuleEdit !== undefined ? `allowSelfRuleEdit=${String(params.allowSelfRuleEdit)}` : "",
          ]
            .filter(Boolean)
            .join(", ")}`;
          const approved = await handle.confirmWideningChange(activeBotId, summary, ctx);
          if (!approved) {
            return { content: [{ type: "text", text: `Owner denied policy widening: ${summary}` }], details: { approved: false }, isError: true };
          }
        }

        const updatedPolicy = store.updatePolicy(scope, targetBotId, {
          ...(nextDefault !== undefined ? { defaultEffect: nextDefault } : {}),
          ...(params.allowSelfRuleEdit !== undefined ? { allowSelfRuleEdit: params.allowSelfRuleEdit } : {}),
        });
        return {
          content: [
            {
              type: "text",
              text: `Updated ${scope === "shared" ? "shared" : `bot "${targetBotId}"`} policy.`,
            },
          ],
          details: { scope, policy: updatedPolicy },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: `Error: ${message}` }], details: { error: message }, isError: true };
      }
    },
  });

  // ---------------------------------------------------------------------------
  // Tool 3: bot_trigger
  // ---------------------------------------------------------------------------
  pi.registerTool({
    name: "bot_trigger",
    label: "bot_trigger",
    description:
      'List, add, update, remove, or run_now triggers (cron, interval, once, deterministic shell command, or .mjs MCP script) on bot scope (bot.json) or shared scope (_shared/triggers.json, live-inherited by all bots unless inheritSharedTriggers is false). Updates live timers immediately; run_now runs against effective triggers (including inherited shared triggers) on the currently active bot session.',
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("list"),
        Type.Literal("add"),
        Type.Literal("update"),
        Type.Literal("remove"),
        Type.Literal("run_now"),
      ]),
      bot: Type.Optional(
        Type.String({
          description:
            'Target bot id (defaults to active bot; required from non-bot sessions for scope "bot"; run_now requires active bot).',
        }),
      ),
      scope: Type.Optional(
        Type.Union([Type.Literal("bot"), Type.Literal("shared")], {
          description: 'Trigger scope: "bot" (default; bot.json + effective view on list) or "shared" (_shared/triggers.json).',
        }),
      ),
      id: Type.Optional(Type.String({ description: "Trigger id." })),
      name: Type.Optional(Type.String({ description: "Optional display name." })),
      usage: Type.Optional(
        Type.String({
          description:
            "Optional concise single-line description of how a bot arms, configures, or uses this trigger (shown in <pi_bots> Active Triggers and /bots). Pass empty string on update to clear.",
        }),
      ),
      kind: Type.Optional(
        Type.Union([
          Type.Literal("cron"),
          Type.Literal("interval"),
          Type.Literal("once"),
          Type.Literal("command"),
          Type.Literal("script"),
        ]),
      ),
      enabled: Type.Optional(Type.Boolean()),
      cron: Type.Optional(
        Type.String({ description: '5-field cron expression, e.g. "0 9 * * 1-5" (required for cron; optional schedule for command/script instead of intervalMs).' }),
      ),
      intervalMs: Type.Optional(
        Type.Number({ description: "Interval in milliseconds >= 100 (required for interval; optional schedule for command/script instead of cron)." }),
      ),
      runAt: Type.Optional(Type.String({ description: "ISO-8601 timestamp for one-shot triggers." })),
      prompt: Type.Optional(
        Type.String({ description: "Prompt delivered when triggered (required for cron/interval/once; optional prefix for command/script)." }),
      ),
      command: Type.Optional(Type.String({ description: 'Shell command for kind="command" (requires cron or intervalMs).' })),
      mode: Type.Optional(
        Type.Union([Type.Literal("exit"), Type.Literal("changed")], {
          description:
            'For kind="command": "changed" (default; wakes when non-empty trimmed stdout SHA-256 changes; any non-zero exit is an error) or "exit" (wakes on exit 0; exit 1 skips quietly; other non-zero exits are errors).',
        }),
      ),
      scriptPath: Type.Optional(
        Type.String({
          description:
            'Path to .mjs module for kind="script" (relative to <bot>/triggers/ for bot triggers, _shared/ for shared triggers, or absolute; requires cron or intervalMs). Must export default or named "run" async (ctx) => void with ctx = { bot, trigger, botsRoot, manual, force, state, saveState, mcp: { call(tool, args?, server?) }, emit(text), sendToBot(to, text, opts?), listBots(), signal }; call emit() to wake this bot or sendToBot() to route directly to another bot. Script MCP calls fail closed on "ask" rules (require an "allow" rule).',
        }),
      ),
      timeoutMs: Type.Optional(Type.Number({ description: "Execution timeout in ms (>= 100)." })),
      pauseAfterErrors: Type.Optional(Type.Number({ description: "Consecutive error count before pausing (default 5)." })),
      fleetLease: Type.Optional(
        Type.Boolean({
          description:
            "When true, coordinate across all open bots via an atomic shared lease so only one bot runs this trigger per schedule window and another open bot takes over automatically if the holder closes.",
        }),
      ),
    }),
    async execute(_toolCallId, params): Promise<AgentToolResult<Record<string, unknown>>> {
      try {
        const activeBotId = handle.getActiveBotId();
        const scope = params.scope ?? "bot";

        if (params.action === "run_now") {
          const id = params.id?.trim();
          if (!id) throw new ValidationError('bot_trigger "run_now" requires `id`.');
          const targetBotId = params.bot ?? activeBotId;
          if (!targetBotId) {
            throw new ValidationError('bot_trigger "run_now" requires an active bot session (open one with /resume_bot first).');
          }
          const cfg = store.requireConfig(targetBotId);
          const scheduler = handle.getTriggerScheduler();
          if (!activeBotId || activeBotId !== cfg.id || !scheduler) {
            throw new ValidationError(
              `Cannot run_now trigger "${id}" for bot "${cfg.id}" from another session; open "${cfg.id}" with /resume_bot ${cfg.id} first.`,
            );
          }
          const summary = await scheduler.runNow(id);
          return {
            content: [
              {
                type: "text",
                text: `Trigger "${summary.triggerId}" finished: ${summary.outcome}${summary.detail ? ` (${summary.detail})` : ""} (emitted: ${summary.emittedCount}).`,
              },
            ],
            details: { ...summary },
            ...(summary.outcome === "error" ? { isError: true } : {}),
          };
        }

        if (scope === "shared") {
          if (params.action === "list") {
            const nowMs = now();
            const shared = store.readSharedTriggers();
            const botViews = store.listConfigs().map((b) => ({
              botId: b.id,
              effectiveTriggers: store.getEffectiveTriggers(b.id, shared),
              getTriggerState: (triggerId: string) => store.readTriggerState(b.id, triggerId),
            }));
            const items = shared.map((t) => {
              const consumers = selectSharedTriggerConsumers(botViews, t.id);
              const errorBadge = t.enabled
                ? formatSharedTriggerErrorBadge(t, consumers, nowMs, activeBotId)
                : undefined;
              const backoffBots = consumers.filter((c) => Boolean(c.state.pausedForErrors)).map((c) => ({
                botId: c.botId,
                errorStreak: c.state.errorStreak,
                ...(c.state.nextRetryAt ? { nextRetryAt: c.state.nextRetryAt } : {}),
                ...(c.state.lastError ? { lastError: c.state.lastError } : {}),
              }));
              return { trigger: t, errorBadge, backoffBots };
            });
            const text =
              items.length === 0
                ? "No shared triggers configured in _shared/triggers.json."
                : items
                    .map(({ trigger: t, errorBadge }) => {
                      const sched = formatTriggerSchedule(t);
                      const status = !t.enabled ? "disabled" : errorBadge ?? "enabled";
                      const lease = t.fleetLease ? " · fleet-lease" : "";
                      const usagePart = t.usage ? ` — ${t.usage}` : "";
                      return `- ${t.id} (shared) [${t.kind} · ${sched}${lease}] [${status}]${usagePart}`;
                    })
                    .join("\n");
            return {
              content: [{ type: "text", text }],
              details: {
                scope: "shared",
                triggers: items.map(({ trigger, backoffBots }) => ({
                  ...trigger,
                  ...(backoffBots.length > 0 ? { backoffBots } : {}),
                })),
              },
            };
          }

          if (params.action === "add") {
            const trigger = parseTrigger({
              id: params.id,
              name: params.name,
              ...(params.usage !== undefined ? { usage: params.usage } : {}),
              kind: params.kind,
              enabled: params.enabled ?? true,
              cron: params.cron,
              intervalMs: params.intervalMs,
              runAt: params.runAt,
              prompt: params.prompt,
              command: params.command,
              mode: params.mode,
              scriptPath: params.scriptPath,
              timeoutMs: params.timeoutMs,
              pauseAfterErrors: params.pauseAfterErrors,
              ...(params.fleetLease !== undefined ? { fleetLease: params.fleetLease } : {}),
            });
            store.mutateSharedTriggers((shared) => {
              if (shared.some((t) => t.id === trigger.id)) {
                throw new ValidationError(`Shared trigger "${trigger.id}" already exists in _shared/triggers.json.`);
              }
              return { triggers: [...shared, trigger], result: undefined };
            });
            if (activeBotId) {
              handle.getTriggerScheduler()?.reload();
              handle.refreshStatusBadge();
            }
            return {
              content: [{ type: "text", text: `Added shared trigger "${trigger.id}" (${trigger.kind}) to _shared/triggers.json.` }],
              details: { scope: "shared", trigger },
            };
          }

          if (params.action === "update") {
            const id = params.id?.trim();
            if (!id) throw new ValidationError('bot_trigger "update" requires `id`.');
            const merged = store.mutateSharedTriggers((shared) => {
              const idx = shared.findIndex((t) => t.id === id);
              if (idx < 0) throw new ValidationError(`Shared trigger "${id}" not found in _shared/triggers.json.`);
              const nextTrigger = buildMergedTriggerUpdate(shared[idx]!, params);
              shared[idx] = nextTrigger;
              return { triggers: shared, result: nextTrigger };
            });
            if (merged.enabled) {
              for (const b of store.listConfigs()) {
                if (b.inheritSharedTriggers === false) continue;
                if (b.triggers.some((t) => t.id === merged.id)) continue;
                const st = store.readTriggerState(b.id, merged.id);
                if (st.pausedForErrors || st.errorStreak > 0 || st.backoffAttempt !== undefined || st.nextRetryAt !== undefined) {
                  store.resetTriggerErrorState(b.id, merged.id);
                }
              }
            }
            if (activeBotId) {
              handle.getTriggerScheduler()?.reload();
              handle.refreshStatusBadge();
            }
            return {
              content: [{ type: "text", text: `Updated shared trigger "${merged.id}" in _shared/triggers.json.` }],
              details: { scope: "shared", trigger: merged },
            };
          }

          // action === "remove" on shared scope
          const id = params.id?.trim();
          if (!id) throw new ValidationError('bot_trigger "remove" requires `id`.');
          store.mutateSharedTriggers((shared) => {
            const idx = shared.findIndex((t) => t.id === id);
            if (idx < 0) throw new ValidationError(`Shared trigger "${id}" not found in _shared/triggers.json.`);
            shared.splice(idx, 1);
            return { triggers: shared, result: undefined };
          });
          if (activeBotId) {
            handle.getTriggerScheduler()?.reload();
            handle.refreshStatusBadge();
          }
          return {
            content: [{ type: "text", text: `Removed shared trigger "${id}" from _shared/triggers.json.` }],
            details: { scope: "shared", removed: id },
          };
        }

        // scope === "bot"
        const targetBotId = params.bot ?? activeBotId;
        if (!targetBotId) {
          throw new ValidationError('bot_trigger with scope "bot" requires `bot` id when not inside an active bot session.');
        }
        const cfg = store.requireConfig(targetBotId);

        if (params.action === "list") {
          const nowMs = now();
          const effective = store.getEffectiveTriggers(cfg.id);
          const items = effective.map((entry) => ({
            ...entry.trigger,
            source: entry.source,
            overridesShared: entry.overridesShared,
            runtime: store.readTriggerState(cfg.id, entry.trigger.id),
          }));
          const text =
            items.length === 0
              ? `No triggers configured on bot "${cfg.id}"${cfg.inheritSharedTriggers === false ? " (inheritSharedTriggers=false)" : ""}.`
              : items
                  .map((t) => {
                    const sched = formatTriggerSchedule(t);
                    const errorBadge = t.enabled ? formatTriggerErrorBadge(t, t.runtime, nowMs) : undefined;
                    const status = !t.enabled ? "disabled" : errorBadge ?? "enabled";
                    const lease = t.fleetLease ? " · fleet-lease" : "";
                    const originTag =
                      t.source === "shared" ? "(shared)" : t.overridesShared ? "(bot) (override)" : "(bot)";
                    const usagePart = t.usage ? ` — ${t.usage}` : "";
                    const errTail = errorBadge && t.runtime.lastError ? ` (last error: ${t.runtime.lastError})` : "";
                    return `- ${t.id} ${originTag} [${t.kind} · ${sched}${lease}] [${status}]${usagePart}${errTail}`;
                  })
                  .join("\n");
          return {
            content: [{ type: "text", text }],
            details: {
              scope: "bot",
              bot: cfg.id,
              inheritSharedTriggers: cfg.inheritSharedTriggers !== false,
              triggers: items,
            },
          };
        }

        if (params.action === "add") {
          const trigger = parseTrigger({
            id: params.id,
            name: params.name,
            ...(params.usage !== undefined ? { usage: params.usage } : {}),
            kind: params.kind,
            enabled: params.enabled ?? true,
            cron: params.cron,
            intervalMs: params.intervalMs,
            runAt: params.runAt,
            prompt: params.prompt,
            command: params.command,
            mode: params.mode,
            scriptPath: params.scriptPath,
            timeoutMs: params.timeoutMs,
            pauseAfterErrors: params.pauseAfterErrors,
            ...(params.fleetLease !== undefined ? { fleetLease: params.fleetLease } : {}),
          });
          const { overridesShared } = store.mutateBotConfig(cfg.id, (latest) => {
            if (latest.triggers.some((t) => t.id === trigger.id)) {
              throw new ValidationError(`Trigger "${trigger.id}" already exists on bot "${latest.id}".`);
            }
            let overrides = false;
            if (latest.inheritSharedTriggers !== false) {
              try {
                overrides = store.readSharedTriggers().some((t) => t.id === trigger.id);
              } catch {
                // Allow adding a bot-local trigger even if _shared/triggers.json is currently broken.
              }
            }
            latest.triggers.push(trigger);
            return { config: latest, result: { overridesShared: overrides } };
          });
          if (activeBotId === cfg.id) {
            handle.getTriggerScheduler()?.reload();
            handle.refreshStatusBadge();
          }
          const overrideSuffix = overridesShared ? " (overrides shared trigger)" : "";
          return {
            content: [
              {
                type: "text",
                text: `Added trigger "${trigger.id}" (${trigger.kind}) to bot "${cfg.id}"${overrideSuffix}.`,
              },
            ],
            details: { scope: "bot", bot: cfg.id, trigger, overridesShared },
          };
        }

        if (params.action === "update") {
          const id = params.id?.trim();
          if (!id) throw new ValidationError('bot_trigger "update" requires `id`.');
          const merged = store.mutateBotConfig(cfg.id, (latest) => {
            const idx = latest.triggers.findIndex((t) => t.id === id);
            if (idx < 0) {
              if (latest.inheritSharedTriggers !== false && store.readSharedTriggers().some((t) => t.id === id)) {
                throw new ValidationError(
                  `Trigger "${id}" on bot "${latest.id}" is inherited from _shared/triggers.json and cannot be updated under scope "bot". Pass scope: "shared" to modify it for all bots, or use action: "add" with scope: "bot" and id: "${id}" to create a bot-local override.`,
                );
              }
              throw new ValidationError(`Trigger "${id}" not found on bot "${latest.id}".`);
            }
            const nextTrigger = buildMergedTriggerUpdate(latest.triggers[idx]!, params);
            latest.triggers[idx] = nextTrigger;
            return { config: latest, result: nextTrigger };
          });
          if (merged.enabled) {
            const st = store.readTriggerState(cfg.id, merged.id);
            if (st.pausedForErrors || st.errorStreak > 0 || st.backoffAttempt !== undefined || st.nextRetryAt !== undefined) {
              store.resetTriggerErrorState(cfg.id, merged.id);
            }
          }
          if (activeBotId === cfg.id) {
            handle.getTriggerScheduler()?.reload();
            handle.refreshStatusBadge();
          }
          return {
            content: [{ type: "text", text: `Updated trigger "${merged.id}" on bot "${cfg.id}".` }],
            details: { scope: "bot", bot: cfg.id, trigger: merged },
          };
        }

        // action === "remove" on bot scope
        const id = params.id?.trim();
        if (!id) throw new ValidationError('bot_trigger "remove" requires `id`.');
        const { revertedToShared } = store.mutateBotConfig(cfg.id, (latest) => {
          const idx = latest.triggers.findIndex((t) => t.id === id);
          if (idx < 0) {
            if (latest.inheritSharedTriggers !== false && store.readSharedTriggers().some((t) => t.id === id)) {
              throw new ValidationError(
                `Trigger "${id}" on bot "${latest.id}" is inherited from _shared/triggers.json and cannot be removed under scope "bot". Pass scope: "shared" to remove it for all bots, or add a disabled bot-local override (action: "add", scope: "bot", id: "${id}", enabled: false) — or disable inheritSharedTriggers on the bot.`,
              );
            }
            throw new ValidationError(`Trigger "${id}" not found on bot "${latest.id}".`);
          }
          latest.triggers.splice(idx, 1);
          let reverted = false;
          if (latest.inheritSharedTriggers !== false) {
            try {
              reverted = store.readSharedTriggers().some((t) => t.id === id);
            } catch {
              // Ignore corrupt shared file when reporting removal of a bot-local trigger.
            }
          }
          return { config: latest, result: { revertedToShared: reverted } };
        });
        if (activeBotId === cfg.id) {
          handle.getTriggerScheduler()?.reload();
          handle.refreshStatusBadge();
        }
        const suffix = revertedToShared ? " (inherited shared trigger is active again)" : "";
        return {
          content: [{ type: "text", text: `Removed trigger "${id}" from bot "${cfg.id}"${suffix}.` }],
          details: { scope: "bot", bot: cfg.id, removed: id, revertedToShared },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: `Error: ${message}` }], details: { error: message }, isError: true };
      }
    },
  });

  // ---------------------------------------------------------------------------
  // Tool 4: bot_message
  // ---------------------------------------------------------------------------
  pi.registerTool({
    name: "bot_message",
    label: "bot_message",
    description:
      "Send a message to another bot's inbox (live delivery if that bot is currently open, or queued in order until opened). Supports full two-way bot-to-bot conversations.",
    parameters: Type.Object({
      to: Type.String({ description: "Target bot id or exact name." }),
      message: Type.String({ description: "Message content to deliver." }),
      replyTo: Type.Optional(Type.String({ description: "Optional messageId being replied to." })),
    }),
    async execute(_toolCallId, params): Promise<AgentToolResult<Record<string, unknown>>> {
      try {
        const activeBotId = handle.getActiveBotId();
        const senderBot = activeBotId ? store.getConfig(activeBotId) : undefined;
        const sender = senderBot
          ? { fromKind: "bot" as const, fromId: senderBot.id, fromName: senderBot.name }
          : { fromKind: "session" as const, fromId: null, fromName: "Interactive session" };

        const result = sendInboxMessage(
          store,
          locks,
          {
            to: params.to,
            message: params.message,
            ...(params.replyTo ? { replyTo: params.replyTo } : {}),
            sender,
          },
          now,
        );
        const delivery = result.deliveredLive
          ? "delivered live (target bot is active)"
          : "queued in inbox (target bot is currently offline; will deliver when opened)";
        return {
          content: [
            {
              type: "text",
              text: `Sent message ${result.envelope.id} to ${result.targetBotName} (${result.targetBotId}): ${delivery}.`,
            },
          ],
          details: { ...result },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: `Error: ${message}` }], details: { error: message }, isError: true };
      }
    },
  });

  // ---------------------------------------------------------------------------
  // Tool 5: bot_session
  // ---------------------------------------------------------------------------
  pi.registerTool({
    name: "bot_session",
    label: "bot_session",
    description:
      "Active bot sessions only. Start, message, respond to input dialogs, inspect, pause (abort), stop, resume, or delete (unlink from workers.json while preserving the .jsonl file on disk) persisted child Pi worker sessions. Workers notify this bot automatically on done, needs_input, problem, paused, and quiet events; live workers survive /reload seamlessly while workers actively running during a tab exit, session switch, or crash are marked interrupted and surfaced once on restart (clear via resume, stop, or delete); idle worker processes auto-stop after 30 minutes and non-live records auto-unlink after 3 days (.jsonl files are never deleted).",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("start"),
        Type.Literal("send"),
        Type.Literal("respond"),
        Type.Literal("list"),
        Type.Literal("read"),
        Type.Literal("abort"),
        Type.Literal("stop"),
        Type.Literal("resume"),
        Type.Literal("delete"),
      ]),
      workerId: Type.Optional(
        Type.String({ description: "Worker session id (required for send, respond, read, abort, stop, resume, delete)." }),
      ),
      prompt: Type.Optional(Type.String({ description: "Initial prompt (start) or optional follow-up prompt (resume)." })),
      message: Type.Optional(Type.String({ description: "Message to send to the worker (send)." })),
      deliverAs: Type.Optional(Type.Union([Type.Literal("followUp"), Type.Literal("steer")])),
      cwd: Type.Optional(Type.String({ description: "Working directory for the new worker session (defaults to bot cwd)." })),
      label: Type.Optional(Type.String({ description: "Short human label for the worker session." })),
      model: Type.Optional(Type.String({ description: 'Optional model spec "provider/model-id".' })),
      thinking: Type.Optional(Type.Union(VALID_THINKING_LEVELS.map((l) => Type.Literal(l)))),
      requestId: Type.Optional(Type.String({ description: "Dialog requestId from a needs_input notification (respond)." })),
      value: Type.Optional(Type.String({ description: "Selected option or input text for select/input/editor dialogs (respond)." })),
      confirmed: Type.Optional(Type.Boolean({ description: "Yes/no decision for confirm dialogs (respond)." })),
      cancelled: Type.Optional(Type.Boolean({ description: "Cancel/dismiss the waiting dialog (respond)." })),
      tailLines: Type.Optional(Type.Number({ description: "Number of recent messages to read (default 10)." })),
    }),
    async execute(_toolCallId, params): Promise<AgentToolResult<Record<string, unknown>>> {
      try {
        const activeBotId = handle.getActiveBotId();
        const workerSupervisor = handle.getWorkerSupervisor();
        if (!activeBotId || !workerSupervisor) {
          throw new ValidationError("bot_session is available only inside an active bot session (open a bot with /resume_bot first).");
        }
        switch (params.action) {
          case "start": {
            const record = await workerSupervisor.startWorker({
              prompt: params.prompt ?? "",
              ...(params.cwd ? { cwd: params.cwd } : {}),
              ...(params.label ? { label: params.label } : {}),
              ...(params.model ? { model: params.model } : {}),
              ...(params.thinking ? { thinking: params.thinking as BotThinkingLevel } : {}),
            });
            return {
              content: [
                {
                  type: "text",
                  text: `Started worker session ${record.workerId}${record.label ? ` ("${record.label}")` : ""} in ${record.cwd}. Session file: ${record.sessionFile}`,
                },
              ],
              details: { worker: record },
            };
          }

          case "send": {
            const id = params.workerId?.trim();
            if (!id) throw new ValidationError('bot_session "send" requires `workerId`.');
            const record = await workerSupervisor.sendToWorker(id, params.message ?? "", params.deliverAs ?? "followUp");
            return {
              content: [{ type: "text", text: `Sent message to worker ${record.workerId} (status: ${record.status}).` }],
              details: { worker: record },
            };
          }

          case "respond": {
            const id = params.workerId?.trim();
            const requestId = params.requestId?.trim();
            if (!id || !requestId) throw new ValidationError('bot_session "respond" requires `workerId` and `requestId`.');
            const record = await workerSupervisor.respondToDialog(id, requestId, {
              ...(params.value !== undefined ? { value: params.value } : {}),
              ...(params.confirmed !== undefined ? { confirmed: params.confirmed } : {}),
              ...(params.cancelled !== undefined ? { cancelled: params.cancelled } : {}),
            });
            return {
              content: [{ type: "text", text: `Delivered dialog response (${requestId}) to worker ${record.workerId}.` }],
              details: { worker: record },
            };
          }

          case "list": {
            const workers = workerSupervisor.listRecords();
            const text =
              workers.length === 0
                ? "No worker sessions recorded for this bot."
                : workers
                    .map((w) => {
                      const statusLabel =
                        w.status === "interrupted" && w.interruptedFrom
                          ? `interrupted; was ${w.interruptedFrom}`
                          : w.status;
                      return `- ${w.workerId}${w.label ? ` (${w.label})` : ""} [${statusLabel}] cwd=${w.cwd}${w.pendingDialog ? ` · waiting:${w.pendingDialog.method}(${w.pendingDialog.requestId})` : ""}`;
                    })
                    .join("\n");
            return { content: [{ type: "text", text }], details: { workers } };
          }

          case "read": {
            const id = params.workerId?.trim();
            if (!id) throw new ValidationError('bot_session "read" requires `workerId`.');
            const record = workerSupervisor.getRecord(id);
            if (!record) throw new ValidationError(`Worker "${id}" not found.`);
            const messages = readSessionTranscriptTail(record.sessionFile, params.tailLines ?? 10);
            return {
              content: [{ type: "text", text: JSON.stringify({ worker: record, recentMessages: messages }, null, 2) }],
              details: { worker: record, recentMessages: messages },
            };
          }

          case "abort": {
            const id = params.workerId?.trim();
            if (!id) throw new ValidationError('bot_session "abort" requires `workerId`.');
            const record = await workerSupervisor.abortWorker(id);
            return { content: [{ type: "text", text: `Aborted current turn on worker ${record.workerId}.` }], details: { worker: record } };
          }

          case "stop": {
            const id = params.workerId?.trim();
            if (!id) throw new ValidationError('bot_session "stop" requires `workerId`.');
            const record = await workerSupervisor.stopWorker(id);
            return {
              content: [{ type: "text", text: `Stopped worker ${record.workerId}; session preserved at ${record.sessionFile}.` }],
              details: { worker: record },
            };
          }

          case "resume": {
            const id = params.workerId?.trim();
            if (!id) throw new ValidationError('bot_session "resume" requires `workerId`.');
            const record = await workerSupervisor.resumeWorker(id, params.prompt);
            return { content: [{ type: "text", text: `Resumed worker ${record.workerId} (status: ${record.status}).` }], details: { worker: record } };
          }

          case "delete": {
            const id = params.workerId?.trim();
            if (!id) throw new ValidationError('bot_session "delete" requires `workerId`.');
            const removed = await workerSupervisor.deleteWorker(id, "bot");
            return {
              content: [
                {
                  type: "text",
                  text: `Unlinked worker ${removed.workerId}${removed.label ? ` ("${removed.label}")` : ""} from workers.json; session file preserved on disk at ${removed.sessionFile}.`,
                },
              ],
              details: {
                worker: removed,
                unlinked: true,
                sessionFile: removed.sessionFile,
                sessionFilePreserved: true,
              },
            };
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: `Error: ${message}` }], details: { error: message }, isError: true };
      }
    },
  });
}
