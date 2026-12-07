// Sole policy evaluator over ~/.pi/agent/bots/<id>/rules.json and _shared/rules.json.
// Supports exact tool names, * and ? globs, optional full-string argument matching, strict
// widening classification across both bot and shared scopes, rules.json path protection,
// and canonical mcp:<server>/<tool> matching.
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { getBotPaths, isRuleExpired, normalizePath, type BotStore } from "./store.ts";
import {
  isPlainObject,
  type BotRulesFile,
  type PolicyRule,
  type RuleEffect,
  type SharedRulesFile,
} from "./types.ts";

export const MCP_RUNTIME_TOOL_CALL_EVENT = "pi-mcp-adapter:runtime-tool-call:v1";
export const MCP_TOOL_APPROVAL_REQUEST_EVENT = "pi-mcp-adapter:tool-approval-request";

export interface EffectivePolicy {
  botId: string;
  inheritSharedRules: boolean;
  defaultEffect: RuleEffect;
  allowSelfRuleEdit: boolean;
  botRules: BotRulesFile;
  sharedRules: SharedRulesFile;
}

export interface RuleDecision {
  effect: RuleEffect;
  source: "bot" | "shared" | "default";
  matchedRule?: PolicyRule;
}

const EFFECT_RANK: Record<RuleEffect, number> = {
  deny: 0,
  ask: 1,
  allow: 2,
};

export function isEffectWider(next: RuleEffect, prev: RuleEffect): boolean {
  return EFFECT_RANK[next] > EFFECT_RANK[prev];
}

export function globMatch(pattern: string, input: string): boolean {
  if (pattern === "*") return true;
  let regex = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") regex += "[\\s\\S]*";
    else if (ch === "?") regex += "[\\s\\S]";
    else if (/[.+^${}()|[\]\\]/.test(ch)) regex += `\\${ch}`;
    else regex += ch;
  }
  regex += "$";
  return new RegExp(regex).test(input);
}

export function extractMatchSubject(toolName: string, args: unknown): string {
  if (isPlainObject(args)) {
    if (toolName === "bash" && typeof args.command === "string") return args.command;
    if ((toolName === "read" || toolName === "write" || toolName === "edit") && typeof args.path === "string") {
      return args.path;
    }
    if ((toolName === "read" || toolName === "write" || toolName === "edit") && typeof args.file_path === "string") {
      return args.file_path;
    }
  }
  try {
    return JSON.stringify(args ?? {});
  } catch {
    return String(args ?? "");
  }
}

function ruleMatchesCall(rule: PolicyRule, candidateToolNames: readonly string[], args: unknown): boolean {
  const toolMatched = candidateToolNames.some((name) => globMatch(rule.tool, name));
  if (!toolMatched) return false;
  if (!rule.match) return true;
  const primaryTool = candidateToolNames[0] ?? "";
  const subject = extractMatchSubject(primaryTool, args);
  return globMatch(rule.match, subject);
}

export function loadEffectivePolicy(store: BotStore, botId: string): EffectivePolicy {
  const cfg = store.requireConfig(botId);
  const sharedRules = store.readSharedRules();
  const botRules = store.readBotRules(cfg.id);
  const inheritSharedRules = cfg.inheritSharedRules;
  const defaultEffect: RuleEffect =
    botRules.defaultEffect ?? (inheritSharedRules ? sharedRules.defaultEffect : "allow");
  const allowSelfRuleEdit: boolean =
    botRules.allowSelfRuleEdit ?? (inheritSharedRules ? sharedRules.allowSelfRuleEdit : false);

  return {
    botId: cfg.id,
    inheritSharedRules,
    defaultEffect,
    allowSelfRuleEdit,
    botRules,
    sharedRules,
  };
}

export function evaluatePolicy(
  policy: EffectivePolicy,
  candidateToolNames: readonly string[],
  args: unknown,
  nowMs = Date.now(),
): RuleDecision {
  for (const rule of policy.botRules.rules) {
    if (isRuleExpired(rule, nowMs)) continue;
    if (ruleMatchesCall(rule, candidateToolNames, args)) {
      return { effect: rule.effect, source: "bot", matchedRule: rule };
    }
  }
  if (policy.inheritSharedRules) {
    for (const rule of policy.sharedRules.rules) {
      if (isRuleExpired(rule, nowMs)) continue;
      if (ruleMatchesCall(rule, candidateToolNames, args)) {
        return { effect: rule.effect, source: "shared", matchedRule: rule };
      }
    }
  }
  return { effect: policy.defaultEffect, source: "default" };
}

export function formatMcpToolName(serverName: string, originalToolName: string): string {
  return `mcp:${serverName}/${originalToolName}`;
}

export function mcpToolCandidates(serverName: string, originalToolName: string, prefixedToolName?: string): string[] {
  const out = [formatMcpToolName(serverName, originalToolName), originalToolName];
  if (prefixedToolName && !out.includes(prefixedToolName)) out.push(prefixedToolName);
  return out;
}

export function isMcpWrapperToolName(toolName: string): boolean {
  return toolName === "mcp" || toolName.startsWith("mcp__");
}

/**
 * Returns true if `rawPath` resolves to any `rules.json` file under `<agentDir>/bots/`.
 * Used when `allowSelfRuleEdit` is false to stop direct `write`/`edit` mutations bypassing `bot_rule`.
 */
export function isProtectedRulesPath(agentDir: string, rawPath: string, cwd: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  const expanded = trimmed === "~" ? homedir() : trimmed.startsWith("~/") ? join(homedir(), trimmed.slice(2)) : trimmed;
  const resolved = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
  const target = normalizePath(resolved);
  const botsRoot = normalizePath(getBotPaths(agentDir).root);
  const prefix = botsRoot.endsWith("/") ? botsRoot : `${botsRoot}/`;
  if (!target.startsWith(prefix)) return false;
  const rel = target.slice(prefix.length);
  const parts = rel.split("/").filter(Boolean);
  return parts.length === 2 && parts[1] === "rules.json";
}

export interface PolicyTargetSnapshot {
  defaultEffect: RuleEffect;
  allowSelfRuleEdit: boolean;
  effectiveRules: readonly PolicyRule[];
}

export function policyTargetSnapshot(policy: EffectivePolicy, nowMs = Date.now()): PolicyTargetSnapshot {
  const combined = policy.inheritSharedRules
    ? [...policy.botRules.rules, ...policy.sharedRules.rules]
    : [...policy.botRules.rules];
  return {
    defaultEffect: policy.defaultEffect,
    allowSelfRuleEdit: policy.allowSelfRuleEdit,
    effectiveRules: combined.filter((r) => !isRuleExpired(r, nowMs)),
  };
}

export function sharedPolicySnapshot(shared: SharedRulesFile, nowMs = Date.now()): PolicyTargetSnapshot {
  return {
    defaultEffect: shared.defaultEffect,
    allowSelfRuleEdit: shared.allowSelfRuleEdit,
    effectiveRules: shared.rules.filter((r) => !isRuleExpired(r, nowMs)),
  };
}

/**
 * Classifies whether a `bot_rule` mutation widens permissions against the TARGET scope's policy
 * (requiring owner approval when the caller's `allowSelfRuleEdit` is false).
 *
 * Because `add` prepends (`unshift`) ahead of existing rules, adding `"allow"` always widens, and
 * adding `"ask"` widens whenever the target scope defaults to `"deny"` OR holds any `"deny"` rule
 * (closing both argument-scoped and wildcard `"*"` prepend bypasses).
 */
export function isRuleMutationWidening(
  target: PolicyTargetSnapshot | EffectivePolicy,
  mutation:
    | { kind: "add"; rule: PolicyRule }
    | { kind: "remove"; removedRule: PolicyRule }
    | { kind: "set_policy"; nextDefaultEffect?: RuleEffect; nextAllowSelfRuleEdit?: boolean },
): boolean {
  const snap: PolicyTargetSnapshot = "effectiveRules" in target ? target : policyTargetSnapshot(target);

  if (mutation.kind === "add") {
    if (mutation.rule.effect === "allow") return true;
    if (mutation.rule.effect === "ask") {
      if (snap.defaultEffect === "deny") return true;
      return snap.effectiveRules.some((r) => r.effect === "deny");
    }
    return false;
  }
  if (mutation.kind === "remove") {
    return mutation.removedRule.effect === "deny" || mutation.removedRule.effect === "ask";
  }
  if (mutation.kind === "set_policy") {
    if (mutation.nextAllowSelfRuleEdit === true && !snap.allowSelfRuleEdit) return true;
    if (mutation.nextDefaultEffect !== undefined && isEffectWider(mutation.nextDefaultEffect, snap.defaultEffect)) {
      return true;
    }
    return false;
  }
  return false;
}

export function formatRuleReason(toolLabel: string, decision: RuleDecision): string {
  if (decision.matchedRule) {
    const note = decision.matchedRule.note ? ` (${decision.matchedRule.note})` : "";
    return `Blocked by ${decision.source} rule "${decision.matchedRule.id}" (${decision.matchedRule.tool} -> ${decision.effect})${note} for ${toolLabel}.`;
  }
  return `Blocked by default bot policy (${decision.effect}) for ${toolLabel}.`;
}
