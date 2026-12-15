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

export function isEffectStricter(next: RuleEffect, prev: RuleEffect): boolean {
  return EFFECT_RANK[next] < EFFECT_RANK[prev];
}

export function hasArgumentMatch(rule: Pick<PolicyRule, "match">): boolean {
  return Boolean(rule.match && rule.match !== "*");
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

/**
 * Exact non-empty language intersection test for two `*`/`?` glob patterns.
 * Returns true iff there exists at least one string matched by both `a` and `b`.
 */
export function globsOverlap(a: string, b: string): boolean {
  if (a === "*" || b === "*") return true;
  const n = a.length;
  const m = b.length;
  const memo = new Int8Array((n + 1) * (m + 1)); // 0 = unknown, 1 = false, 2 = true
  const stride = m + 1;

  const visit = (i: number, j: number): boolean => {
    const key = i * stride + j;
    const cached = memo[key]!;
    if (cached !== 0) return cached === 2;
    let res = false;
    if (i === n && j === m) {
      res = true;
    } else if (i < n && a[i] === "*") {
      res = visit(i + 1, j) || (j < m && visit(i, j + 1));
    } else if (j < m && b[j] === "*") {
      res = visit(i, j + 1) || (i < n && visit(i + 1, j));
    } else if (i < n && j < m && (a[i] === "?" || b[j] === "?" || a[i] === b[j])) {
      res = visit(i + 1, j + 1);
    }
    memo[key] = res ? 2 : 1;
    return res;
  };

  return visit(0, 0);
}

function expandToolPatternAliases(pattern: string): string[] {
  const out = [pattern];
  const canonical = /^mcp:([^/*?]+)\/([^/*?]+)$/.exec(pattern);
  if (canonical) {
    const [, server, tool] = canonical;
    out.push(tool!, `mcp__${server!}__${tool!}`);
    return out;
  }
  const wrapped = /^mcp__([^_*?]+)__([^/*?]+)$/.exec(pattern);
  if (wrapped) {
    const [, server, tool] = wrapped;
    out.push(`mcp:${server!}/${tool!}`, tool!);
  }
  return out;
}

/**
 * Returns true if two rule `tool` globs can match the same tool call, including canonical
 * `mcp:<server>/<tool>`, unprefixed `<tool>`, and `mcp__<server>__<tool>` alias forms.
 */
export function toolPatternsOverlap(patternA: string, patternB: string): boolean {
  const aliasesA = expandToolPatternAliases(patternA);
  const aliasesB = expandToolPatternAliases(patternB);
  for (const a of aliasesA) {
    for (const b of aliasesB) {
      if (globsOverlap(a, b)) return true;
    }
  }
  return false;
}

/**
 * Computes the insertion index for `next` in an existing rule list so that unscoped `allow`/`ask`
 * rules land AFTER any leading overlapping argument-scoped (`match`) stricter guards and BEFORE
 * any overlapping unscoped stricter fallback rule. Argument-scoped rules and `deny` rules insert
 * at index 0.
 */
export function findRuleInsertIndex(existingRules: readonly PolicyRule[], next: PolicyRule): number {
  if (hasArgumentMatch(next) || next.effect === "deny") return 0;
  let insertIdx = 0;
  for (let i = 0; i < existingRules.length; i++) {
    const cur = existingRules[i]!;
    if (!toolPatternsOverlap(cur.tool, next.tool)) continue;
    if (!isEffectStricter(cur.effect, next.effect)) continue;
    if (hasArgumentMatch(cur)) {
      insertIdx = i + 1;
    } else {
      // Stop before an overlapping unscoped stricter fallback (e.g. `mcp:service/* -> ask`)
      // so the new unscoped allow/ask still takes effect for unguarded targets.
      break;
    }
  }
  return insertIdx;
}

export interface ShadowedGuardrail {
  source: "bot" | "shared";
  rule: PolicyRule;
}

/**
 * Returns non-expired explicit unscoped stricter rules (`ask` or `deny`) that would be shadowed
 * if an unscoped `allow` rule matching `toolPatterns` were saved into `targetScope`.
 *
 * Argument-scoped (`match`) stricter rules are excluded because both `findRuleInsertIndex` and
 * `evaluatePolicy` keep them enforced even after an unscoped `allow`.
 */
export function findShadowedUnscopedGuardrails(
  policy: EffectivePolicy,
  targetScope: "bot" | "shared",
  toolPatterns: string | readonly string[],
  nowMs = Date.now(),
): ShadowedGuardrail[] {
  const patterns = typeof toolPatterns === "string" ? [toolPatterns] : toolPatterns;
  const scopes: Array<{ source: "bot" | "shared"; rules: readonly PolicyRule[] }> =
    targetScope === "shared"
      ? [{ source: "shared", rules: policy.sharedRules.rules }]
      : [
          { source: "bot", rules: policy.botRules.rules },
          ...(policy.inheritSharedRules ? [{ source: "shared" as const, rules: policy.sharedRules.rules }] : []),
        ];

  const shadowed: ShadowedGuardrail[] = [];
  for (const { source, rules } of scopes) {
    for (const rule of rules) {
      if (isRuleExpired(rule, nowMs)) continue;
      if (hasArgumentMatch(rule)) continue;
      if (!isEffectStricter(rule.effect, "allow")) continue;
      if (!patterns.some((pattern) => toolPatternsOverlap(rule.tool, pattern))) continue;
      shadowed.push({ source, rule });
    }
  }
  return shadowed;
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
  const scopes: Array<{ source: "bot" | "shared"; rules: readonly PolicyRule[] }> = [
    { source: "bot", rules: policy.botRules.rules },
  ];
  if (policy.inheritSharedRules) {
    scopes.push({ source: "shared", rules: policy.sharedRules.rules });
  }

  let unscopedMatch: RuleDecision | undefined;
  for (const { source, rules } of scopes) {
    for (const rule of rules) {
      if (isRuleExpired(rule, nowMs)) continue;
      if (!ruleMatchesCall(rule, candidateToolNames, args)) continue;

      if (!unscopedMatch) {
        // Argument-scoped rules and `deny` rules always win immediately on first match.
        // An unscoped `allow` or `ask` never silently shadows a stricter argument-scoped
        // guard below it (within the same scope or in inherited shared rules).
        if (hasArgumentMatch(rule) || rule.effect === "deny") {
          return { effect: rule.effect, source, matchedRule: rule };
        }
        unscopedMatch = { effect: rule.effect, source, matchedRule: rule };
        continue;
      }

      if (hasArgumentMatch(rule)) {
        // First matching argument-scoped rule below the unscoped match determines whether
        // a stricter guard applies (preserving scoped `allow` exceptions placed ahead of
        // scoped `ask`/`deny` guards while never letting a lower scoped `allow` weaken
        // an unscoped `ask`).
        if (isEffectStricter(rule.effect, unscopedMatch.effect)) {
          return { effect: rule.effect, source, matchedRule: rule };
        }
        return unscopedMatch;
      }
    }
  }

  if (unscopedMatch) return unscopedMatch;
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
 * Adding `"allow"` always widens, and adding `"ask"` conservatively widens whenever the target
 * scope defaults to `"deny"` OR holds any `"deny"` rule (closing both argument-scoped and
 * wildcard `"*"` bypasses).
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

/**
 * Classifies whether forking a bot from an active bot with `allowSelfRuleEdit === false` would
 * produce a bot with wider effective permissions than the calling bot.
 * Checks shared-rule detachment, `allowSelfRuleEdit` escalation, wider `defaultEffect`, and any
 * active copied `allow` (or `deny`-weakening `ask`) rule not already held by the caller.
 */
export function isForkPolicyWidening(
  callerPolicy: EffectivePolicy,
  forkTarget: {
    inheritSharedRules: boolean;
    botRules: BotRulesFile;
    sharedRules: SharedRulesFile;
  },
  nowMs = Date.now(),
): boolean {
  if (callerPolicy.inheritSharedRules && !forkTarget.inheritSharedRules) return true;
  const forkAllowSelfRuleEdit =
    forkTarget.botRules.allowSelfRuleEdit ?? (forkTarget.inheritSharedRules ? forkTarget.sharedRules.allowSelfRuleEdit : false);
  if (forkAllowSelfRuleEdit && !callerPolicy.allowSelfRuleEdit) return true;

  const forkDefaultEffect: RuleEffect =
    forkTarget.botRules.defaultEffect ?? (forkTarget.inheritSharedRules ? forkTarget.sharedRules.defaultEffect : "allow");
  if (isEffectWider(forkDefaultEffect, callerPolicy.defaultEffect)) return true;

  const callerActiveRules = callerPolicy.botRules.rules.filter((r) => !isRuleExpired(r, nowMs));
  const callerHasEquivalentRule = (candidate: PolicyRule): boolean =>
    callerActiveRules.some(
      (c) => c.effect === candidate.effect && c.tool === candidate.tool && (c.match ?? undefined) === (candidate.match ?? undefined),
    );
  const callerSnap = policyTargetSnapshot(callerPolicy, nowMs);

  for (const rule of forkTarget.botRules.rules) {
    if (isRuleExpired(rule, nowMs)) continue;
    if (callerHasEquivalentRule(rule)) continue;
    if (isRuleMutationWidening(callerSnap, { kind: "add", rule })) {
      return true;
    }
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
