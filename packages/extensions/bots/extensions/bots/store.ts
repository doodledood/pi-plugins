// Owning filesystem store for ~/.pi/agent/bots/ (following PI_CODING_AGENT_DIR).
// Every persisted write is atomic (temp file + rename). One owning site for bot paths,
// strict schema validation, rule/policy mutations, session.jsonl header cwd sync, and bot resolution.
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { nextCronTime, parseCronExpression } from "./cron.ts";
import { BotLockManager, type LockDeps } from "./locks.ts";
import { DEFAULT_SHARED_INSTRUCTIONS } from "./prompt.ts";
import { findRuleInsertIndex } from "./rules.ts";
import {
  assertNonEmptyString,
  assertOptionalBoolean,
  assertRuleEffect,
  assertThinkingLevel,
  assertValidBotId,
  assertValidTriggerId,
  isPlainObject,
  MAX_TRIGGER_HISTORY,
  SCHEMA_VERSION,
  SHARED_DIR,
  stripControlChars,
  ValidationError,
  type BotConfig,
  type BotRulesFile,
  type BotThinkingLevel,
  type BotTrigger,
  type EffectiveTrigger,
  type PolicyRule,
  type RuleEffect,
  type SharedRulesFile,
  type TriggerRuntimeState,
} from "./types.ts";

export interface BotPaths {
  root: string;
  sharedDir: string;
  sharedInstructions: string;
  sharedRules: string;
  sharedMemory: string;
  sharedTriggers: string;
  sharedStateDir: string;
}

export interface SingleBotPaths {
  dir: string;
  config: string;
  instructions: string;
  memory: string;
  rules: string;
  triggersDir: string;
  inboxDir: string;
  stateDir: string;
  lock: string;
  session: string;
  workersDir: string;
  workersRegistry: string;
}

export function writeFileAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  }
}

export function writeJsonAtomic(filePath: string, value: unknown): void {
  writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Resolves symlinks along the deepest existing ancestor of `path` and re-attaches non-existent
 * tail segments so multi-level uncreated paths under symlinked roots (e.g. /var -> /private/var)
 * normalize consistently.
 */
export function normalizePath(path: string): string {
  let cursor = resolve(path);
  const tail: string[] = [];
  while (true) {
    try {
      const real = realpathSync(cursor);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return resolve(path);
      tail.push(basename(cursor));
      cursor = parent;
    }
  }
}

export function getBotPaths(agentDir: string): BotPaths {
  const root = join(resolve(agentDir), "bots");
  const sharedDir = join(root, SHARED_DIR);
  return {
    root,
    sharedDir,
    sharedInstructions: join(sharedDir, "INSTRUCTIONS.md"),
    sharedRules: join(sharedDir, "rules.json"),
    sharedMemory: join(sharedDir, "MEMORY.md"),
    sharedTriggers: join(sharedDir, "triggers.json"),
    sharedStateDir: join(sharedDir, "state"),
  };
}

export function getSingleBotPaths(agentDir: string, botId: string): SingleBotPaths {
  const validId = assertValidBotId(botId);
  const dir = join(getBotPaths(agentDir).root, validId);
  return {
    dir,
    config: join(dir, "bot.json"),
    instructions: join(dir, "INSTRUCTIONS.md"),
    memory: join(dir, "MEMORY.md"),
    rules: join(dir, "rules.json"),
    triggersDir: join(dir, "triggers"),
    inboxDir: join(dir, "inbox"),
    stateDir: join(dir, "state"),
    lock: join(dir, ".lock"),
    session: join(dir, "session.jsonl"),
    workersDir: join(dir, "session", "workers"),
    workersRegistry: join(dir, "state", "workers.json"),
  };
}

/**
 * Given a Pi session file path, returns the owning bot ID if and only if the file is
 * `<botsRoot>/<botId>/session.jsonl`. Handles macOS symlink prefixes (/var -> /private/var).
 */
export function botIdFromSessionFile(agentDir: string, sessionFile: string | undefined): string | undefined {
  if (!sessionFile) return undefined;
  const root = normalizePath(getBotPaths(agentDir).root);
  const target = normalizePath(sessionFile);
  const prefix = root.endsWith("/") ? root : `${root}/`;
  if (!target.startsWith(prefix)) return undefined;
  const rel = target.slice(prefix.length);
  const parts = rel.split("/").filter(Boolean);
  if (parts.length !== 2 || parts[1] !== "session.jsonl") return undefined;
  const candidate = parts[0];
  try {
    return assertValidBotId(candidate);
  } catch {
    return undefined;
  }
}

export function defaultSharedRules(): SharedRulesFile {
  return {
    schemaVersion: SCHEMA_VERSION,
    defaultEffect: "allow",
    allowSelfRuleEdit: false,
    rules: [],
  };
}

export function defaultBotRules(): BotRulesFile {
  return {
    schemaVersion: SCHEMA_VERSION,
    rules: [],
  };
}

export function ensureSharedFiles(agentDir: string): BotPaths {
  const paths = getBotPaths(agentDir);
  mkdirSync(paths.sharedDir, { recursive: true });
  if (!existsSync(paths.sharedInstructions)) {
    writeFileAtomic(paths.sharedInstructions, DEFAULT_SHARED_INSTRUCTIONS);
  }
  if (!existsSync(paths.sharedRules)) {
    writeJsonAtomic(paths.sharedRules, defaultSharedRules());
  }
  if (!existsSync(paths.sharedMemory)) {
    writeFileAtomic(paths.sharedMemory, "");
  }
  return paths;
}

export function isRuleExpired(rule: PolicyRule, nowMs = Date.now()): boolean {
  if (!rule.expiresAt) return false;
  const expMs = Date.parse(rule.expiresAt);
  return !Number.isFinite(expMs) || expMs <= nowMs;
}

export function parsePolicyRule(raw: unknown): PolicyRule {
  if (!isPlainObject(raw)) throw new ValidationError("Rule must be an object.");
  const id = typeof raw.id === "string" && raw.id.trim().length > 0 ? raw.id.trim() : randomUUID().slice(0, 8);
  const tool = assertNonEmptyString(raw.tool, "tool");
  const effect = assertRuleEffect(raw.effect, "effect");
  const match = raw.match !== undefined ? assertNonEmptyString(raw.match, "match") : undefined;
  const note = raw.note !== undefined ? String(raw.note) : undefined;
  let expiresAt: string | undefined;
  if (raw.expiresAt !== undefined) {
    const trimmed = assertNonEmptyString(raw.expiresAt, "expiresAt");
    if (!Number.isFinite(Date.parse(trimmed))) {
      throw new ValidationError(`Invalid expiresAt timestamp "${trimmed}" (expected ISO-8601 timestamp).`);
    }
    expiresAt = trimmed;
  }
  return {
    id,
    tool,
    effect,
    ...(match !== undefined ? { match } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

export function parseSharedRulesFile(raw: unknown): SharedRulesFile {
  if (!isPlainObject(raw)) throw new ValidationError("Shared rules file must be a JSON object.");
  const defaultEffect = raw.defaultEffect !== undefined ? assertRuleEffect(raw.defaultEffect, "defaultEffect") : "allow";
  const allowSelfRuleEdit = assertOptionalBoolean(raw.allowSelfRuleEdit, "allowSelfRuleEdit") ?? false;
  if (raw.rules !== undefined && !Array.isArray(raw.rules)) {
    throw new ValidationError("Shared rules.rules must be an array.");
  }
  const rules = (raw.rules ?? []).map(parsePolicyRule);
  return { schemaVersion: SCHEMA_VERSION, defaultEffect, allowSelfRuleEdit, rules };
}

export function parseBotRulesFile(raw: unknown): BotRulesFile {
  if (!isPlainObject(raw)) throw new ValidationError("Bot rules file must be a JSON object.");
  const defaultEffect = raw.defaultEffect !== undefined ? assertRuleEffect(raw.defaultEffect, "defaultEffect") : undefined;
  const allowSelfRuleEdit = assertOptionalBoolean(raw.allowSelfRuleEdit, "allowSelfRuleEdit");
  if (raw.rules !== undefined && !Array.isArray(raw.rules)) {
    throw new ValidationError("Bot rules.rules must be an array.");
  }
  const rules = (raw.rules ?? []).map(parsePolicyRule);
  return {
    schemaVersion: SCHEMA_VERSION,
    ...(defaultEffect !== undefined ? { defaultEffect } : {}),
    ...(allowSelfRuleEdit !== undefined ? { allowSelfRuleEdit } : {}),
    rules,
  };
}

function validateCronHasMatch(expression: string, triggerId: string): string {
  const parsed = parseCronExpression(expression);
  if (nextCronTime(parsed, Date.now()) === undefined) {
    throw new ValidationError(`Trigger "${triggerId}": cron expression "${expression}" matches no calendar date.`);
  }
  return parsed.expression;
}

export function parseTrigger(raw: unknown): BotTrigger {
  if (!isPlainObject(raw)) throw new ValidationError("Trigger must be an object.");
  const id = assertValidTriggerId(raw.id);
  const kind = raw.kind;
  if (kind !== "cron" && kind !== "interval" && kind !== "once" && kind !== "command" && kind !== "script") {
    throw new ValidationError(`Invalid trigger kind "${String(kind)}": expected cron, interval, once, command, or script.`);
  }
  const enabled = assertOptionalBoolean(raw.enabled, `triggers[${id}].enabled`) ?? true;
  const name = raw.name !== undefined ? String(raw.name).trim() || undefined : undefined;
  let usage: string | undefined;
  if (raw.usage !== undefined) {
    if (typeof raw.usage !== "string") {
      throw new ValidationError(`Trigger "${id}": usage must be a string.`);
    }
    const normalizedUsage = stripControlChars(raw.usage).replace(/\s+/g, " ").trim();
    usage = normalizedUsage || undefined;
  }
  const cronRaw = raw.cron !== undefined ? String(raw.cron).trim() || undefined : undefined;
  const intervalMs = raw.intervalMs !== undefined ? Number(raw.intervalMs) : undefined;
  const runAt = raw.runAt !== undefined ? String(raw.runAt).trim() || undefined : undefined;
  const prompt = raw.prompt !== undefined ? String(raw.prompt) : undefined;
  const command = raw.command !== undefined ? String(raw.command) : undefined;
  const mode = raw.mode !== undefined ? raw.mode : undefined;
  const scriptPath = raw.scriptPath !== undefined ? String(raw.scriptPath).trim() || undefined : undefined;
  const timeoutMs = raw.timeoutMs !== undefined ? Number(raw.timeoutMs) : undefined;
  const pauseAfterErrors = raw.pauseAfterErrors !== undefined ? Number(raw.pauseAfterErrors) : undefined;
  const fleetLease = assertOptionalBoolean(raw.fleetLease, `Trigger "${id}": fleetLease`);
  const completedAt = typeof raw.completedAt === "string" && raw.completedAt.trim().length > 0 ? raw.completedAt : undefined;

  if (intervalMs !== undefined && (!Number.isFinite(intervalMs) || intervalMs < 100)) {
    throw new ValidationError(`Trigger "${id}": intervalMs must be a finite number >= 100.`);
  }
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 100)) {
    throw new ValidationError(`Trigger "${id}": timeoutMs must be a finite number >= 100.`);
  }
  if (pauseAfterErrors !== undefined && (!Number.isInteger(pauseAfterErrors) || pauseAfterErrors < 1)) {
    throw new ValidationError(`Trigger "${id}": pauseAfterErrors must be an integer >= 1.`);
  }
  if (mode !== undefined && mode !== "exit" && mode !== "changed") {
    throw new ValidationError(`Trigger "${id}": mode must be "exit" or "changed".`);
  }

  const base = {
    id,
    ...(name ? { name } : {}),
    ...(usage ? { usage } : {}),
    enabled,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(pauseAfterErrors !== undefined ? { pauseAfterErrors } : {}),
    ...(fleetLease ? { fleetLease: true } : {}),
  };

  if (kind === "cron") {
    if (!cronRaw) throw new ValidationError(`Trigger "${id}": kind "cron" requires cron expression.`);
    if (!prompt?.trim()) throw new ValidationError(`Trigger "${id}": kind "cron" requires prompt.`);
    const cron = validateCronHasMatch(cronRaw, id);
    return { ...base, kind: "cron", cron, prompt };
  }
  if (kind === "interval") {
    if (intervalMs === undefined) throw new ValidationError(`Trigger "${id}": kind "interval" requires intervalMs.`);
    if (!prompt?.trim()) throw new ValidationError(`Trigger "${id}": kind "interval" requires prompt.`);
    return { ...base, kind: "interval", intervalMs, prompt };
  }
  if (kind === "once") {
    if (!runAt || Number.isNaN(Date.parse(runAt))) {
      throw new ValidationError(`Trigger "${id}": kind "once" requires a valid ISO-8601 runAt timestamp.`);
    }
    if (!prompt?.trim()) throw new ValidationError(`Trigger "${id}": kind "once" requires prompt.`);
    return { ...base, kind: "once", runAt, prompt, ...(completedAt ? { completedAt } : {}) };
  }

  // command or script require exactly one schedule (cron or intervalMs; if both given, reject).
  if (cronRaw && intervalMs !== undefined) {
    throw new ValidationError(`Trigger "${id}": specify either cron or intervalMs, not both.`);
  }
  if (!cronRaw && intervalMs === undefined) {
    throw new ValidationError(`Trigger "${id}": kind "${kind}" requires either cron or intervalMs.`);
  }
  const schedule = cronRaw ? { cron: validateCronHasMatch(cronRaw, id) } : { intervalMs: intervalMs! };

  if (kind === "command") {
    if (!command?.trim()) throw new ValidationError(`Trigger "${id}": kind "command" requires command.`);
    return {
      ...base,
      ...schedule,
      kind: "command",
      command,
      ...(mode ? { mode } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
    };
  }
  if (!scriptPath) throw new ValidationError(`Trigger "${id}": kind "script" requires scriptPath.`);
  return {
    ...base,
    ...schedule,
    kind: "script",
    scriptPath,
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

export function parseBotConfig(raw: unknown): BotConfig {
  if (!isPlainObject(raw)) throw new ValidationError("bot.json must be a JSON object.");
  const id = assertValidBotId(raw.id);
  const name = assertNonEmptyString(raw.name, "name");
  const role = assertNonEmptyString(raw.role, "role");
  const cwd = assertNonEmptyString(raw.cwd, "cwd");
  const model = raw.model !== undefined && raw.model !== "" ? assertNonEmptyString(raw.model, "model") : undefined;
  const thinking = raw.thinking !== undefined && raw.thinking !== "" ? assertThinkingLevel(raw.thinking) : undefined;
  const forkedFrom = raw.forkedFrom !== undefined && raw.forkedFrom !== "" ? assertValidBotId(raw.forkedFrom) : undefined;
  const inheritSharedRules = assertOptionalBoolean(raw.inheritSharedRules, "inheritSharedRules") ?? true;
  const inheritSharedTriggers = assertOptionalBoolean(raw.inheritSharedTriggers, "inheritSharedTriggers") ?? true;
  if (raw.triggers !== undefined && !Array.isArray(raw.triggers)) {
    throw new ValidationError(`Bot "${id}": triggers must be an array.`);
  }
  const triggers = (raw.triggers ?? []).map(parseTrigger);
  const seenTriggerIds = new Set<string>();
  for (const trigger of triggers) {
    if (seenTriggerIds.has(trigger.id)) {
      throw new ValidationError(`Bot "${id}": duplicate trigger id "${trigger.id}".`);
    }
    seenTriggerIds.add(trigger.id);
  }
  const nowIso = new Date().toISOString();
  return {
    schemaVersion: SCHEMA_VERSION,
    id,
    name,
    role,
    cwd,
    ...(model !== undefined ? { model } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(forkedFrom !== undefined ? { forkedFrom } : {}),
    inheritSharedRules,
    inheritSharedTriggers,
    triggers,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : nowIso,
  };
}

export function initPiSessionFile(sessionFile: string, cwd: string, parentSession?: string): void {
  if (existsSync(sessionFile)) return;
  const header = {
    type: "session",
    version: 3,
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    cwd: resolve(cwd),
    ...(parentSession ? { parentSession: resolve(parentSession) } : {}),
  };
  writeFileAtomic(sessionFile, `${JSON.stringify(header)}\n`);
}

/**
 * Updates the v3 session header's `cwd` field atomically when `session.jsonl` already exists and
 * its header `cwd` differs from `nextCwd` (preserving all trailing entries byte-for-byte).
 */
export function syncSessionHeaderCwd(sessionFile: string, nextCwd: string): boolean {
  if (!existsSync(sessionFile)) return false;
  const targetCwd = resolve(nextCwd);
  const raw = readFileSync(sessionFile, "utf8");
  const nlIdx = raw.indexOf("\n");
  const firstLine = (nlIdx === -1 ? raw : raw.slice(0, nlIdx)).trim();
  if (!firstLine) return false;
  try {
    const header = JSON.parse(firstLine) as Record<string, unknown>;
    if (header.type !== "session") return false;
    if (header.cwd === targetCwd) return false;
    header.cwd = targetCwd;
    const rest = nlIdx === -1 ? "" : raw.slice(nlIdx + 1);
    writeFileAtomic(sessionFile, `${JSON.stringify(header)}\n${rest}`);
    return true;
  } catch {
    return false;
  }
}

export function readOptionalText(filePath: string): string {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

export interface BotSummary {
  config: BotConfig;
  active: boolean;
  lockPid?: number;
  inboxCount: number;
  effectiveTriggerCount: number;
  pausedTriggerCount: number;
  tombstoned: boolean;
}

export interface CorruptBotEntry {
  id: string;
  error: string;
}

export interface CreateBotInput {
  id: string;
  name: string;
  role: string;
  cwd: string;
  model?: string;
  thinking?: BotThinkingLevel;
  instructions?: string;
  memory?: string;
  inheritSharedRules?: boolean;
  inheritSharedTriggers?: boolean;
}

export interface UpdateBotInput {
  name?: string;
  role?: string;
  cwd?: string;
  model?: string | null;
  thinking?: BotThinkingLevel | null;
  forkedFrom?: string | null;
  instructions?: string;
  memory?: string;
  inheritSharedRules?: boolean;
  inheritSharedTriggers?: boolean;
}

export interface ForkBotInput {
  /** Source bot id or exact display name. */
  source: string;
  id?: string;
  name?: string;
  role?: string;
  /** Optional short description of the temporary task or requested tweaks; scopes role and MEMORY.md ## Active. */
  focus?: string;
  cwd?: string;
  model?: string;
  thinking?: BotThinkingLevel;
  instructions?: string;
  memory?: string;
  inheritSharedRules?: boolean;
  inheritSharedTriggers?: boolean;
  /**
   * Optional SHA-256 digest of the effective policy approved before an async confirmation dialog;
   * verified atomically inside the roster lock so concurrent rule edits fail closed.
   */
  expectedPolicyDigest?: string;
}

const MAX_FORK_MEMORY_DEPTH = 8;
const MAX_FORK_MEMORY_FILES = 200;
const MAX_FORK_ROLE_CHARS = 240;
const MAX_FORK_ID_LEN = 64;

function normalizeInlineText(text: string): string {
  return stripControlChars(text).replace(/\s+/g, " ").trim();
}

function assertNotSymlink(filePath: string, label: string): void {
  let st;
  try {
    st = lstatSync(filePath);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) {
    throw new ValidationError(`Refusing to follow symlink for ${label}: ${filePath}`);
  }
}

function pathExistsLstat(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Deterministic digest of the source/shared policy inputs checked before async fork approval. */
export function forkPolicyDigest(
  inheritSharedRules: boolean,
  filteredBotRules: BotRulesFile,
  sharedRules: SharedRulesFile,
): string {
  return createHash("sha256")
    .update(JSON.stringify({ inheritSharedRules, filteredBotRules, sharedRules }), "utf8")
    .digest("hex");
}

/**
 * Filters a source bot's `rules.json` for a forked bot: removes already-expired rules and drops
 * temporary expiring (`expiresAt`) `allow` rules (such as per-thread Slack opt-ins) while keeping
 * all standing rules and all non-expired `ask`/`deny` guards intact.
 */
export function filterRulesForFork(sourceRules: BotRulesFile, nowMs = Date.now()): BotRulesFile {
  return {
    schemaVersion: SCHEMA_VERSION,
    ...(sourceRules.defaultEffect !== undefined ? { defaultEffect: sourceRules.defaultEffect } : {}),
    ...(sourceRules.allowSelfRuleEdit !== undefined ? { allowSelfRuleEdit: sourceRules.allowSelfRuleEdit } : {}),
    rules: sourceRules.rules.filter((r) => {
      if (isRuleExpired(r, nowMs)) return false;
      if (r.effect === "allow" && r.expiresAt) return false;
      return true;
    }),
  };
}

/**
 * Prepares `MEMORY.md` for a forked bot: preserves durable facts and cold pointers while resetting
 * any `## Active` section to the fork's focus (preventing duplicate active items in briefs).
 * When the source `MEMORY.md` has no `## Active` heading, preserves it verbatim and prepends
 * `## Active` only when an explicit `focus` is supplied.
 */
export function buildForkedMemory(sourceMemory: string, sourceBotId: string, focus?: string): string {
  const normalized = sourceMemory.replace(/\r\n/g, "\n");
  const cleanFocus = focus ? normalizeInlineText(focus) : "";
  const activeBullet = cleanFocus ? `- ${cleanFocus}` : `- Temporary fork of \`${sourceBotId}\` — awaiting task.`;

  const lines = normalized.split("\n");
  const activeIdx = lines.findIndex((line) => /^## Active[ \t]*$/.test(line));
  if (activeIdx >= 0) {
    let nextHeadingIdx = lines.length;
    for (let i = activeIdx + 1; i < lines.length; i++) {
      if (/^## /.test(lines[i]!)) {
        nextHeadingIdx = i;
        break;
      }
    }
    const before = lines.slice(0, activeIdx + 1);
    const after = lines.slice(nextHeadingIdx);
    const replacement = after.length > 0 ? [activeBullet, ""] : [activeBullet];
    const joined = [...before, ...replacement, ...after].join("\n");
    return joined.endsWith("\n") ? joined : `${joined}\n`;
  }

  if (!cleanFocus) return normalized;
  const trimmed = normalized.trimStart();
  if (!trimmed) return `## Active\n${activeBullet}\n`;
  return `## Active\n${activeBullet}\n\n${trimmed}${trimmed.endsWith("\n") ? "" : "\n"}`;
}

/** Builds a concise, boundary-clear default `role` for a forked bot so routers and peers see its scope. */
export function buildForkedRole(source: Pick<BotConfig, "id" | "name">, focus?: string): string {
  const cleanFocus = focus ? normalizeInlineText(focus) : "";
  const tail = ` (general ${source.name} work stays on ${source.id})`;
  const prefix = cleanFocus
    ? `Temporary fork of ${source.name} (${source.id}) — focused on: `
    : `Temporary fork of ${source.name} (${source.id}) — isolated workspace`;
  if (!cleanFocus) {
    const full = `${prefix}${tail}`;
    return full.length <= MAX_FORK_ROLE_CHARS ? full : full.slice(0, MAX_FORK_ROLE_CHARS - 1).trimEnd() + "…";
  }
  const budget = Math.max(24, MAX_FORK_ROLE_CHARS - prefix.length - tail.length);
  const clippedFocus = cleanFocus.length <= budget ? cleanFocus : `${cleanFocus.slice(0, budget - 1).trimEnd()}…`;
  return `${prefix}${clippedFocus}${tail}`;
}

function slugWordsFromFocus(focus?: string): string {
  if (!focus) return "";
  const words = normalizeInlineText(focus)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3);
  if (words.length === 0) return "";
  let slug = "";
  for (const w of words) {
    const cand = slug ? `${slug}-${w}` : w;
    if (cand.length > 24) {
      if (!slug) slug = w.slice(0, 24);
      break;
    }
    slug = cand;
  }
  return slug.replace(/^-+|-+$/g, "");
}

/**
 * Derives a unique, schema-valid `(id, name)` pair for a forked bot against all existing bots and
 * pending self-delete tombstones. Uses explicit `requested.id` / `requested.name` when provided.
 */
export function deriveForkIdentity(
  source: Pick<BotConfig, "id" | "name">,
  existingBots: readonly Pick<BotConfig, "id" | "name">[],
  requested: { id?: string; name?: string; focus?: string } = {},
  reservedIds: ReadonlySet<string> = new Set(),
): { id: string; name: string } {
  const taken = new Set<string>();
  for (const b of existingBots) {
    taken.add(b.id.trim().toLowerCase());
    taken.add(b.name.trim().toLowerCase());
  }
  for (const r of reservedIds) {
    taken.add(r.trim().toLowerCase());
  }

  const slug = slugWordsFromFocus(requested.focus) || "fork";
  let id: string;
  let suffixLabel = slug;

  if (requested.id !== undefined && requested.id.trim().length > 0) {
    id = assertValidBotId(requested.id.trim());
    const prefix = `${source.id}-`;
    suffixLabel = id.startsWith(prefix) && id.length > prefix.length ? id.slice(prefix.length) : id;
  } else {
    const rawBase = `${source.id}-${slug}`.slice(0, MAX_FORK_ID_LEN - 5).replace(/[-_]+$/g, "");
    const base = assertValidBotId(rawBase || `${source.id.slice(0, 50)}-fork`);
    id = base;
    if (taken.has(id.toLowerCase())) {
      let found: string | undefined;
      for (let n = 2; n <= 999; n++) {
        const candidate = `${base}-${n}`;
        if (candidate.length <= MAX_FORK_ID_LEN && !taken.has(candidate.toLowerCase())) {
          found = candidate;
          suffixLabel = `${slug} ${n}`;
          break;
        }
      }
      if (!found) {
        throw new ValidationError(`Could not derive a unique fork id from "${source.id}"; pass an explicit id.`);
      }
      id = found;
    }
  }

  let name: string;
  if (requested.name !== undefined && requested.name.trim().length > 0) {
    name = assertNonEmptyString(requested.name, "name");
  } else {
    const baseName = `${source.name} (${suffixLabel})`;
    name = baseName;
    if (taken.has(name.toLowerCase()) || name.toLowerCase() === id.toLowerCase()) {
      let found: string | undefined;
      for (let n = 2; n <= 999; n++) {
        const candidate = `${source.name} (${suffixLabel} ${n})`;
        if (!taken.has(candidate.toLowerCase()) && candidate.toLowerCase() !== id.toLowerCase()) {
          found = candidate;
          break;
        }
      }
      if (!found) {
        throw new ValidationError(`Could not derive a unique fork name from "${source.name}"; pass an explicit name.`);
      }
      name = found;
    }
  }

  return { id, name };
}

function copyMemoryTreeSafe(srcDir: string, dstDir: string): void {
  if (!pathExistsLstat(srcDir)) return;
  let rootStat;
  try {
    rootStat = lstatSync(srcDir);
  } catch {
    return;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;

  let copiedFiles = 0;
  const walk = (fromDir: string, toDir: string, depth: number): void => {
    if (depth > MAX_FORK_MEMORY_DEPTH) {
      throw new ValidationError(
        `Source bot memory/ directory exceeds maximum nesting depth (${MAX_FORK_MEMORY_DEPTH}) at ${fromDir}; trim or pass explicit memory before forking.`,
      );
    }
    for (const entry of readdirSync(fromDir).sort()) {
      if (entry.startsWith(".")) continue;
      const srcPath = join(fromDir, entry);
      let st;
      try {
        st = lstatSync(srcPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      const dstPath = join(toDir, entry);
      if (st.isDirectory()) {
        walk(srcPath, dstPath, depth + 1);
      } else if (st.isFile()) {
        if (copiedFiles >= MAX_FORK_MEMORY_FILES) {
          throw new ValidationError(
            `Source bot memory/ directory exceeds maximum file count (${MAX_FORK_MEMORY_FILES}); prune cold memory files before forking.`,
          );
        }
        mkdirSync(toDir, { recursive: true });
        copyFileSync(srcPath, dstPath);
        copiedFiles++;
      }
    }
  };
  walk(srcDir, dstDir, 0);
}

export type ResolveBotResult =
  | { kind: "exact"; bot: BotConfig }
  | { kind: "ambiguous"; matches: BotConfig[] }
  | { kind: "none" };

const BOT_OWNED_ENTRIES = [
  "bot.json",
  "INSTRUCTIONS.md",
  "MEMORY.md",
  "rules.json",
  "triggers",
  "inbox",
  "state",
  ".lock",
  ".lock.reclaim",
  "session.jsonl",
  "session",
];

const DEFAULT_MUTATION_LOCK_TIMEOUT_MS = 2_000;
const MUTATION_LOCK_POLL_MS = 15;
const SLEEP_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  Atomics.wait(SLEEP_WAIT_ARRAY, 0, 0, ms);
}

export class BotStore {
  private readonly tombstones = new Set<string>();
  private readonly mutationLockDeps?: LockDeps;
  private readonly mutationLockTimeoutMs: number;
  private mutationLocks?: BotLockManager;

  constructor(
    readonly agentDir: string,
    private readonly now: () => number = Date.now,
    private readonly onCorrupt?: (message: string) => void,
    options: { lockDeps?: LockDeps; mutationLockTimeoutMs?: number } = {},
  ) {
    this.mutationLockDeps = options.lockDeps;
    this.mutationLockTimeoutMs = options.mutationLockTimeoutMs ?? DEFAULT_MUTATION_LOCK_TIMEOUT_MS;
  }

  private getMutationLocks(): BotLockManager {
    if (!this.mutationLocks) {
      this.mutationLocks = new BotLockManager({ now: this.now, ...this.mutationLockDeps });
    }
    return this.mutationLocks;
  }

  /**
   * Serializes read-check-commit mutations on shared fleet state (`_shared/triggers.json`,
   * bot roster identity) across concurrent Pi sessions via atomic link locks with bounded wait.
   */
  private withSharedLock<T>(lockName: string, fn: () => T): T {
    const lockPath = join(this.paths().sharedStateDir, `.${lockName}.lock`);
    const locks = this.getMutationLocks();
    const deadline = Date.now() + this.mutationLockTimeoutMs;

    while (true) {
      const acquired = locks.acquire(lockPath);
      if (acquired.ok) {
        try {
          return fn();
        } finally {
          locks.release(lockPath);
        }
      }
      if (Date.now() >= deadline) {
        const who = "holder" in acquired ? `PID ${acquired.holder.pid}` : "another active session";
        throw new ValidationError(
          `Timed out waiting for shared ${lockName} lock (held by ${who}). Retry shortly.`,
        );
      }
      sleepSyncMs(MUTATION_LOCK_POLL_MS);
    }
  }

  paths(): BotPaths {
    return getBotPaths(this.agentDir);
  }

  botPaths(botId: string): SingleBotPaths {
    return getSingleBotPaths(this.agentDir, botId);
  }

  ensureShared(): BotPaths {
    return ensureSharedFiles(this.agentDir);
  }

  markTombstoned(botId: string): void {
    this.tombstones.add(botId);
  }

  isTombstoned(botId: string): boolean {
    return this.tombstones.has(botId);
  }

  listConfigsWithErrors(): { bots: BotConfig[]; corrupt: CorruptBotEntry[] } {
    const root = this.paths().root;
    if (!existsSync(root)) return { bots: [], corrupt: [] };
    const bots: BotConfig[] = [];
    const corrupt: CorruptBotEntry[] = [];
    for (const entry of readdirSync(root)) {
      if (entry === SHARED_DIR || entry.startsWith(".")) continue;
      if (this.tombstones.has(entry)) continue;
      const cfgPath = join(root, entry, "bot.json");
      if (!existsSync(cfgPath)) continue;
      try {
        const parsed = parseBotConfig(JSON.parse(readFileSync(cfgPath, "utf8")));
        bots.push(parsed);
      } catch (error) {
        corrupt.push({ id: entry, error: error instanceof Error ? error.message : String(error) });
      }
    }
    bots.sort((a, b) => a.id.localeCompare(b.id));
    corrupt.sort((a, b) => a.id.localeCompare(b.id));
    return { bots, corrupt };
  }

  listConfigs(): BotConfig[] {
    return this.listConfigsWithErrors().bots;
  }

  getConfig(botId: string): BotConfig | undefined {
    const validId = assertValidBotId(botId);
    if (this.tombstones.has(validId)) return undefined;
    const cfgPath = this.botPaths(validId).config;
    if (!existsSync(cfgPath)) return undefined;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(cfgPath, "utf8"));
    } catch (error) {
      throw new ValidationError(`Bot "${validId}" has invalid JSON in ${cfgPath}: ${(error as Error).message}`);
    }
    return parseBotConfig(raw);
  }

  requireConfig(botId: string): BotConfig {
    const cfg = this.getConfig(botId);
    if (!cfg) throw new ValidationError(`Bot "${botId}" does not exist.`);
    return cfg;
  }

  resolveBot(query: string, options: { allowPartial?: boolean } = {}): ResolveBotResult {
    const allowPartial = options.allowPartial ?? true;
    const trimmed = query.trim();
    if (!trimmed) return { kind: "none" };
    const all = this.listConfigs();
    const lower = trimmed.toLowerCase();
    const byId = all.find((b) => b.id.toLowerCase() === lower);
    if (byId) return { kind: "exact", bot: byId };
    const byExactName = all.filter((b) => b.name.toLowerCase() === lower);
    if (byExactName.length === 1) return { kind: "exact", bot: byExactName[0]! };
    if (byExactName.length > 1) return { kind: "ambiguous", matches: byExactName };
    if (!allowPartial) return { kind: "none" };
    const partial = all.filter(
      (b) => b.id.toLowerCase().includes(lower) || b.name.toLowerCase().includes(lower),
    );
    if (partial.length === 1) return { kind: "exact", bot: partial[0]! };
    if (partial.length > 1) return { kind: "ambiguous", matches: partial };
    return { kind: "none" };
  }

  countInbox(botId: string): number {
    const dir = this.botPaths(botId).inboxDir;
    if (!existsSync(dir)) return 0;
    try {
      return readdirSync(dir).filter((f) => f.endsWith(".json") && !f.includes(".claiming.") && !f.includes(".tmp.")).length;
    } catch {
      return 0;
    }
  }

  triggerStatePath(botId: string, triggerId: string): string {
    const validBot = assertValidBotId(botId);
    const validTrigger = assertValidTriggerId(triggerId);
    return join(this.botPaths(validBot).stateDir, `trigger-${validTrigger}.json`);
  }

  readTriggerState(botId: string, triggerId: string): TriggerRuntimeState {
    const statePath = this.triggerStatePath(botId, triggerId);
    if (!existsSync(statePath)) {
      return { schemaVersion: SCHEMA_VERSION, errorStreak: 0, history: [] };
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(statePath, "utf8"));
      if (!isPlainObject(parsed)) {
        this.onCorrupt?.(`Resetting invalid trigger state file ${statePath}.`);
        return { schemaVersion: SCHEMA_VERSION, errorStreak: 0, history: [] };
      }
      const pausedForErrors = typeof parsed.pausedForErrors === "boolean" ? parsed.pausedForErrors : undefined;
      const validRetryAt =
        pausedForErrors === true &&
        typeof parsed.nextRetryAt === "string" &&
        Number.isFinite(Date.parse(parsed.nextRetryAt))
          ? parsed.nextRetryAt
          : undefined;
      const rawAttempt =
        pausedForErrors === true &&
        typeof parsed.backoffAttempt === "number" &&
        Number.isInteger(parsed.backoffAttempt) &&
        parsed.backoffAttempt >= 1
          ? parsed.backoffAttempt
          : undefined;
      // Preserve paired backoff invariant at the parse boundary: a valid nextRetryAt on a paused
      // trigger always carries backoffAttempt >= 1 (normalizing partial/legacy state files cleanly).
      const backoffAttempt = rawAttempt ?? (validRetryAt !== undefined ? 1 : undefined);
      return {
        schemaVersion: SCHEMA_VERSION,
        ...(typeof parsed.lastRunAt === "string" ? { lastRunAt: parsed.lastRunAt } : {}),
        ...(typeof parsed.lastHash === "string" ? { lastHash: parsed.lastHash } : {}),
        errorStreak: typeof parsed.errorStreak === "number" && Number.isFinite(parsed.errorStreak) ? parsed.errorStreak : 0,
        ...(typeof parsed.lastError === "string" ? { lastError: parsed.lastError } : {}),
        ...(pausedForErrors !== undefined ? { pausedForErrors } : {}),
        ...(backoffAttempt !== undefined ? { backoffAttempt } : {}),
        ...(validRetryAt !== undefined ? { nextRetryAt: validRetryAt } : {}),
        ...(typeof parsed.completedRunAt === "string" ? { completedRunAt: parsed.completedRunAt } : {}),
        ...(isPlainObject(parsed.scriptState) ? { scriptState: parsed.scriptState } : {}),
        history: Array.isArray(parsed.history) ? parsed.history.slice(-MAX_TRIGGER_HISTORY) : [],
      };
    } catch (error) {
      this.onCorrupt?.(`Corrupt trigger state file ${statePath} (${(error as Error).message}); resetting to empty state.`);
      return { schemaVersion: SCHEMA_VERSION, errorStreak: 0, history: [] };
    }
  }

  writeTriggerState(botId: string, triggerId: string, state: TriggerRuntimeState): void {
    const validBot = assertValidBotId(botId);
    const bp = this.botPaths(validBot);
    if (this.tombstones.has(validBot) || !existsSync(bp.dir)) return;
    const statePath = this.triggerStatePath(validBot, triggerId);
    const bounded: TriggerRuntimeState = {
      ...state,
      schemaVersion: SCHEMA_VERSION,
      history: state.history.slice(-MAX_TRIGGER_HISTORY),
    };
    writeJsonAtomic(statePath, bounded);
  }

  resetTriggerErrorState(botId: string, triggerId: string): void {
    const st = this.readTriggerState(botId, triggerId);
    this.writeTriggerState(botId, triggerId, {
      ...st,
      errorStreak: 0,
      pausedForErrors: false,
      lastError: undefined,
      backoffAttempt: undefined,
      nextRetryAt: undefined,
    });
  }

  listSummaries(locks: BotLockManager): BotSummary[] {
    let sharedTriggers: BotTrigger[] = [];
    try {
      sharedTriggers = this.readSharedTriggers();
    } catch (error) {
      this.onCorrupt?.(error instanceof Error ? error.message : String(error));
    }
    return this.listConfigs().map((config) => {
      const bp = this.botPaths(config.id);
      const lock = locks.inspect(bp.lock);
      const effective = this.getEffectiveTriggers(config.id, sharedTriggers);
      let pausedTriggerCount = 0;
      for (const entry of effective) {
        if (!entry.trigger.enabled) continue;
        const st = this.readTriggerState(config.id, entry.trigger.id);
        if (st.pausedForErrors) pausedTriggerCount++;
      }
      return {
        config,
        active: lock.locked,
        ...(lock.locked && lock.holder ? { lockPid: lock.holder.pid } : {}),
        inboxCount: this.countInbox(config.id),
        effectiveTriggerCount: effective.length,
        pausedTriggerCount,
        tombstoned: this.tombstones.has(config.id),
      };
    });
  }

  readSharedRules(): SharedRulesFile {
    this.ensureShared();
    const file = this.paths().sharedRules;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      throw new ValidationError(`Invalid JSON in ${file}: ${(error as Error).message}`);
    }
    try {
      return parseSharedRulesFile(raw);
    } catch (error) {
      throw new ValidationError(`Invalid schema in ${file}: ${(error as Error).message}`);
    }
  }

  writeSharedRules(rules: SharedRulesFile): void {
    this.ensureShared();
    writeJsonAtomic(this.paths().sharedRules, parseSharedRulesFile(rules));
  }

  readBotRules(botId: string): BotRulesFile {
    const file = this.botPaths(botId).rules;
    if (!existsSync(file)) return defaultBotRules();
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      throw new ValidationError(`Invalid JSON in ${file}: ${(error as Error).message}`);
    }
    try {
      return parseBotRulesFile(raw);
    } catch (error) {
      throw new ValidationError(`Invalid schema in ${file}: ${(error as Error).message}`);
    }
  }

  writeBotRules(botId: string, rules: BotRulesFile): void {
    this.requireConfig(botId);
    writeJsonAtomic(this.botPaths(botId).rules, parseBotRulesFile(rules));
  }

  /** Owning rule add helper shared by bot_rule, inline ask prompts, and /bots. */
  addRule(scope: "bot" | "shared", botId: string | undefined, rule: PolicyRule, nowMs = this.now()): PolicyRule {
    const parsed = parsePolicyRule(rule);
    if (scope === "shared") {
      const shared = this.readSharedRules();
      shared.rules = shared.rules.filter((r) => !isRuleExpired(r, nowMs));
      const insertIdx = findRuleInsertIndex(shared.rules, parsed);
      shared.rules.splice(insertIdx, 0, parsed);
      this.writeSharedRules(shared);
      return parsed;
    }
    if (!botId) throw new ValidationError("botId is required for bot-scoped rules.");
    const botRules = this.readBotRules(botId);
    botRules.rules = botRules.rules.filter((r) => !isRuleExpired(r, nowMs));
    const insertIdx = findRuleInsertIndex(botRules.rules, parsed);
    botRules.rules.splice(insertIdx, 0, parsed);
    this.writeBotRules(botId, botRules);
    return parsed;
  }

  /** Owning rule remove helper shared by bot_rule and /bots. */
  removeRule(scope: "bot" | "shared", botId: string | undefined, ruleId: string, nowMs = this.now()): PolicyRule {
    const trimmed = ruleId.trim();
    if (!trimmed) throw new ValidationError("Rule id is required.");
    if (scope === "shared") {
      const shared = this.readSharedRules();
      const idx = shared.rules.findIndex((r) => r.id === trimmed);
      if (idx < 0) throw new ValidationError(`Rule "${trimmed}" not found in shared rules.`);
      const [removed] = shared.rules.splice(idx, 1);
      shared.rules = shared.rules.filter((r) => !isRuleExpired(r, nowMs));
      this.writeSharedRules(shared);
      return removed!;
    }
    if (!botId) throw new ValidationError("botId is required for bot-scoped rules.");
    const botRules = this.readBotRules(botId);
    const idx = botRules.rules.findIndex((r) => r.id === trimmed);
    if (idx < 0) throw new ValidationError(`Rule "${trimmed}" not found in bot "${botId}" rules.`);
    const [removed] = botRules.rules.splice(idx, 1);
    botRules.rules = botRules.rules.filter((r) => !isRuleExpired(r, nowMs));
    this.writeBotRules(botId, botRules);
    return removed!;
  }

  /** Owning policy update helper shared by bot_rule and /bots. */
  updatePolicy(
    scope: "bot" | "shared",
    botId: string | undefined,
    patch: { defaultEffect?: RuleEffect; allowSelfRuleEdit?: boolean },
  ): SharedRulesFile | BotRulesFile {
    if (scope === "shared") {
      const shared = this.readSharedRules();
      if (patch.defaultEffect !== undefined) shared.defaultEffect = assertRuleEffect(patch.defaultEffect, "defaultEffect");
      if (patch.allowSelfRuleEdit !== undefined) shared.allowSelfRuleEdit = patch.allowSelfRuleEdit;
      this.writeSharedRules(shared);
      return shared;
    }
    if (!botId) throw new ValidationError("botId is required for bot-scoped policy.");
    const botRules = this.readBotRules(botId);
    if (patch.defaultEffect !== undefined) botRules.defaultEffect = assertRuleEffect(patch.defaultEffect, "defaultEffect");
    if (patch.allowSelfRuleEdit !== undefined) botRules.allowSelfRuleEdit = patch.allowSelfRuleEdit;
    this.writeBotRules(botId, botRules);
    return botRules;
  }

  private parseTriggerList(raw: unknown, sourceLabel: string): BotTrigger[] {
    if (!Array.isArray(raw)) {
      throw new ValidationError(`${sourceLabel} must be a JSON array of trigger definitions.`);
    }
    const triggers = raw.map(parseTrigger);
    const seen = new Set<string>();
    for (const t of triggers) {
      if (seen.has(t.id)) {
        throw new ValidationError(`Duplicate trigger id "${t.id}" in ${sourceLabel}.`);
      }
      seen.add(t.id);
    }
    return triggers;
  }

  readSharedTriggers(): BotTrigger[] {
    const file = this.paths().sharedTriggers;
    if (!existsSync(file)) return [];
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      throw new ValidationError(`Invalid JSON in ${file}: ${(error as Error).message}`);
    }
    return this.parseTriggerList(raw, file);
  }

  writeSharedTriggers(triggers: readonly BotTrigger[]): BotTrigger[] {
    return this.withSharedLock("shared-triggers", () => {
      const file = this.paths().sharedTriggers;
      const validated = this.parseTriggerList(triggers, file);
      this.ensureShared();
      writeJsonAtomic(file, validated);
      return validated;
    });
  }

  /**
   * Owning serialized read-modify-write helper for `_shared/triggers.json`.
   * Re-reads the latest file strictly inside `_shared/state/.shared-triggers.lock` so concurrent
   * bot sessions cannot silently clobber each other's shared trigger updates.
   */
  mutateSharedTriggers<T>(
    mutator: (current: BotTrigger[]) => { triggers: readonly BotTrigger[]; result: T } | { unchanged: true; result: T },
  ): T {
    return this.withSharedLock("shared-triggers", () => {
      const current = this.readSharedTriggers();
      const outcome = mutator([...current]);
      if ("unchanged" in outcome) {
        return outcome.result;
      }
      const file = this.paths().sharedTriggers;
      const validated = this.parseTriggerList(outcome.triggers, file);
      this.ensureShared();
      writeJsonAtomic(file, validated);
      return outcome.result;
    });
  }

  getEffectiveTriggers(botId: string, preloadedShared?: readonly BotTrigger[]): EffectiveTrigger[] {
    const cfg = this.requireConfig(botId);
    if (cfg.inheritSharedTriggers === false) {
      return cfg.triggers.map((trigger) => ({ trigger, source: "bot", overridesShared: false }));
    }
    const shared = preloadedShared ?? this.readSharedTriggers();
    const sharedIds = new Set(shared.map((t) => t.id));
    const botIds = new Set(cfg.triggers.map((t) => t.id));
    const botEntries: EffectiveTrigger[] = cfg.triggers.map((trigger) => ({
      trigger,
      source: "bot",
      overridesShared: sharedIds.has(trigger.id),
    }));
    const sharedEntries: EffectiveTrigger[] = shared
      .filter((t) => !botIds.has(t.id))
      .map((trigger) => ({
        trigger,
        source: "shared",
        overridesShared: false,
      }));
    return [...botEntries, ...sharedEntries];
  }

  /**
   * Enforces case-insensitive uniqueness across all bots' `id` and `name` (`trim().toLowerCase()`).
   * Pass `excludeBotId` on update so a bot may keep or re-case its own `name` (e.g. "ops" -> "OPS").
   */
  private assertUniqueBotIdentity(candidateId: string, candidateName: string, excludeBotId?: string): void {
    const normId = candidateId.trim().toLowerCase();
    const normName = candidateName.trim().toLowerCase();
    for (const other of this.listConfigs()) {
      if (excludeBotId && other.id === excludeBotId) continue;
      const otherId = other.id.trim().toLowerCase();
      const otherName = other.name.trim().toLowerCase();
      if (normId === otherId) {
        throw new ValidationError(`Bot "${candidateId}" already exists (conflicts with "${other.name}" (${other.id})).`);
      }
      if (normId === otherName) {
        throw new ValidationError(
          `Bot id "${candidateId}" collides with existing bot "${other.name}" (${other.id}). Pick a unique id.`,
        );
      }
      if (normName === otherName) {
        throw new ValidationError(
          `Bot name "${candidateName}" is already used by bot "${other.name}" (${other.id}). Pick a unique name.`,
        );
      }
      if (normName === otherId) {
        throw new ValidationError(
          `Bot name "${candidateName}" collides with existing bot id "${other.id}" ("${other.name}"). Pick a unique name.`,
        );
      }
    }
  }

  createBot(input: CreateBotInput): BotConfig {
    const id = assertValidBotId(input.id);
    if (this.tombstones.has(id)) {
      throw new ValidationError(
        `Bot "${id}" is currently pending self-deletion until its open session closes; pick another id or close that session first.`,
      );
    }
    const name = assertNonEmptyString(input.name, "name");
    const role = assertNonEmptyString(input.role, "role");
    const cwd = resolve(assertNonEmptyString(input.cwd, "cwd"));
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      throw new ValidationError(`Working directory "${cwd}" does not exist or is not a directory.`);
    }
    const model = input.model !== undefined && input.model !== "" ? assertNonEmptyString(input.model, "model") : undefined;
    const thinking = input.thinking !== undefined ? assertThinkingLevel(input.thinking) : undefined;
    const inheritSharedRules = assertOptionalBoolean(input.inheritSharedRules, "inheritSharedRules") ?? true;
    const inheritSharedTriggers = assertOptionalBoolean(input.inheritSharedTriggers, "inheritSharedTriggers") ?? true;

    this.ensureShared();
    const bp = this.botPaths(id);
    return this.withSharedLock("roster", () => {
      if (existsSync(bp.config)) {
        throw new ValidationError(`Bot "${id}" already exists.`);
      }
      this.assertUniqueBotIdentity(id, name);

      mkdirSync(bp.dir, { recursive: true });
      mkdirSync(bp.inboxDir, { recursive: true });
      mkdirSync(bp.stateDir, { recursive: true });
      mkdirSync(bp.triggersDir, { recursive: true });

      const nowIso = new Date(this.now()).toISOString();
      const config: BotConfig = {
        schemaVersion: SCHEMA_VERSION,
        id,
        name,
        role,
        cwd,
        ...(model !== undefined ? { model } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
        inheritSharedRules,
        inheritSharedTriggers,
        triggers: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      writeJsonAtomic(bp.config, config);
      const instructionsText = input.instructions !== undefined ? input.instructions : `# ${name}\n\nRole: ${role}\n`;
      writeFileAtomic(bp.instructions, instructionsText);
      writeFileAtomic(bp.memory, input.memory !== undefined ? input.memory : "");
      initPiSessionFile(bp.session, cwd);
      return config;
    });
  }

  updateBot(botId: string, patch: UpdateBotInput, locks?: BotLockManager): BotConfig {
    return this.withSharedLock("roster", () => {
      const current = this.requireConfig(botId);
      const bp = this.botPaths(current.id);

      const nextCwd = patch.cwd !== undefined ? resolve(assertNonEmptyString(patch.cwd, "cwd")) : current.cwd;
      if (patch.cwd !== undefined && (!existsSync(nextCwd) || !statSync(nextCwd).isDirectory())) {
        throw new ValidationError(`Working directory "${nextCwd}" does not exist or is not a directory.`);
      }

      const nextModel =
        patch.model === null
          ? undefined
          : patch.model !== undefined
            ? assertNonEmptyString(patch.model, "model")
            : current.model;
      const nextThinking =
        patch.thinking === null
          ? undefined
          : patch.thinking !== undefined
            ? assertThinkingLevel(patch.thinking)
            : current.thinking;
      const nextForkedFrom =
        patch.forkedFrom === null
          ? undefined
          : patch.forkedFrom !== undefined
            ? assertValidBotId(patch.forkedFrom)
            : current.forkedFrom;
      const nextInheritSharedRules =
        patch.inheritSharedRules !== undefined
          ? assertOptionalBoolean(patch.inheritSharedRules, "inheritSharedRules") ?? true
          : current.inheritSharedRules;
      const nextInheritSharedTriggers =
        patch.inheritSharedTriggers !== undefined
          ? assertOptionalBoolean(patch.inheritSharedTriggers, "inheritSharedTriggers") ?? true
          : (current.inheritSharedTriggers ?? true);

      const nextName = patch.name !== undefined ? assertNonEmptyString(patch.name, "name") : current.name;
      this.assertUniqueBotIdentity(current.id, nextName, current.id);

      const updated: BotConfig = {
        ...current,
        name: nextName,
        role: patch.role !== undefined ? assertNonEmptyString(patch.role, "role") : current.role,
        cwd: nextCwd,
        ...(nextModel !== undefined ? { model: nextModel } : {}),
        ...(nextThinking !== undefined ? { thinking: nextThinking } : {}),
        ...(nextForkedFrom !== undefined ? { forkedFrom: nextForkedFrom } : {}),
        inheritSharedRules: nextInheritSharedRules,
        inheritSharedTriggers: nextInheritSharedTriggers,
        updatedAt: new Date(this.now()).toISOString(),
      };
      if (nextModel === undefined) delete updated.model;
      if (nextThinking === undefined) delete updated.thinking;
      if (nextForkedFrom === undefined) delete updated.forkedFrom;

      writeJsonAtomic(bp.config, updated);
      if (patch.cwd !== undefined && (!locks || !locks.heldByOther(bp.lock).held)) {
        syncSessionHeaderCwd(bp.session, nextCwd);
      }
      if (patch.instructions !== undefined) {
        writeFileAtomic(bp.instructions, patch.instructions);
      }
      if (patch.memory !== undefined) {
        writeFileAtomic(bp.memory, patch.memory);
      }
      return updated;
    });
  }

  /**
   * Forks an existing bot into a new regular bot with `forkedFrom` provenance and safe partial
   * cloning (ADR `20261215-fork-bots-as-regular-bots-with-safe-partial-cloning`).
   * Never acquires the source bot's `.lock`, so live running bots can be forked safely.
   * Copies `cwd`, `model`, `thinking`, `inheritSharedRules`, `inheritSharedTriggers`,
   * `INSTRUCTIONS.md`, `MEMORY.md` (with `## Active` reset for the fork's focus), `memory/**`
   * (skipping symlinks), and `rules.json` minus expired rules and temporary expiring `allow` rules.
   * Excludes `*-watches.json`, bot-local `triggers[]` & `triggers/*.mjs`, `inbox/`, `state/`,
   * `.lock`, `session.jsonl`, and `session/workers/`. Cleans up partial directory on error.
   */
  forkBot(input: ForkBotInput): BotConfig {
    const sourceQuery = assertNonEmptyString(input.source, "source");
    this.ensureShared();
    return this.withSharedLock("roster", () => {
      const resolved = this.resolveBot(sourceQuery, { allowPartial: false });
      if (resolved.kind === "none") {
        throw new ValidationError(`Source bot "${sourceQuery}" does not exist.`);
      }
      if (resolved.kind === "ambiguous") {
        throw new ValidationError(
          `Source bot "${sourceQuery}" matches multiple bots (${resolved.matches.map((m) => m.id).join(", ")}); pass an exact bot id.`,
        );
      }
      const source = resolved.bot;
      const srcPaths = this.botPaths(source.id);

      const cwd = resolve(input.cwd !== undefined ? assertNonEmptyString(input.cwd, "cwd") : source.cwd);
      if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
        throw new ValidationError(`Working directory "${cwd}" does not exist or is not a directory.`);
      }

      const model =
        input.model !== undefined
          ? input.model === ""
            ? undefined
            : assertNonEmptyString(input.model, "model")
          : source.model;
      const thinking = input.thinking !== undefined ? assertThinkingLevel(input.thinking) : source.thinking;
      const inheritSharedRules =
        input.inheritSharedRules !== undefined
          ? assertOptionalBoolean(input.inheritSharedRules, "inheritSharedRules") ?? true
          : source.inheritSharedRules;
      const inheritSharedTriggers =
        input.inheritSharedTriggers !== undefined
          ? assertOptionalBoolean(input.inheritSharedTriggers, "inheritSharedTriggers") ?? true
          : (source.inheritSharedTriggers ?? true);

      const existing = this.listConfigs();
      const { id, name } = deriveForkIdentity(
        source,
        existing,
        {
          ...(input.id !== undefined ? { id: input.id } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.focus !== undefined ? { focus: input.focus } : {}),
        },
        this.tombstones,
      );
      if (this.tombstones.has(id)) {
        throw new ValidationError(
          `Bot "${id}" is currently pending self-deletion until its open session closes; pick another id or close that session first.`,
        );
      }

      const bp = this.botPaths(id);
      if (existsSync(bp.config) || pathExistsLstat(bp.dir)) {
        throw new ValidationError(`Bot "${id}" (or path "${bp.dir}") already exists.`);
      }
      this.assertUniqueBotIdentity(id, name);

      // Refuse symlinks on copied top-level source files so forking cannot exfiltrate external paths.
      assertNotSymlink(srcPaths.dir, `source bot directory "${source.id}"`);
      if (input.instructions === undefined) assertNotSymlink(srcPaths.instructions, `source "${source.id}" INSTRUCTIONS.md`);
      if (input.memory === undefined) assertNotSymlink(srcPaths.memory, `source "${source.id}" MEMORY.md`);
      assertNotSymlink(srcPaths.rules, `source "${source.id}" rules.json`);

      const role =
        input.role !== undefined ? assertNonEmptyString(input.role, "role") : buildForkedRole(source, input.focus);
      const sourceInstructions = readOptionalText(srcPaths.instructions);
      const instructionsText =
        input.instructions !== undefined
          ? input.instructions
          : sourceInstructions || `# ${name}\n\nRole: ${role}\n`;
      const sourceMemory = readOptionalText(srcPaths.memory);
      const memoryText =
        input.memory !== undefined ? input.memory : buildForkedMemory(sourceMemory, source.id, input.focus);

      const hasSourceRules = pathExistsLstat(srcPaths.rules);
      const filteredRules = hasSourceRules ? filterRulesForFork(this.readBotRules(source.id), this.now()) : undefined;

      if (input.expectedPolicyDigest !== undefined) {
        const liveDigest = forkPolicyDigest(
          inheritSharedRules,
          filteredRules ?? defaultBotRules(),
          this.readSharedRules(),
        );
        if (liveDigest !== input.expectedPolicyDigest) {
          throw new ValidationError(
            `Policy for source bot "${source.id}" or shared rules changed during approval; retry fork.`,
          );
        }
      }

      const nowIso = new Date(this.now()).toISOString();
      const config: BotConfig = {
        schemaVersion: SCHEMA_VERSION,
        id,
        name,
        role,
        cwd,
        ...(model !== undefined ? { model } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
        forkedFrom: source.id,
        inheritSharedRules,
        inheritSharedTriggers,
        triggers: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      // Stage all files in a dot-prefixed sibling dir (ignored by listConfigsWithErrors) and
      // commit via atomic renameSync so crashes or partial failures never leave a half-baked bot.
      const stagingDir = join(this.paths().root, `.fork-tmp-${id}-${randomUUID()}`);
      try {
        mkdirSync(stagingDir, { recursive: true });
        mkdirSync(join(stagingDir, "inbox"), { recursive: true });
        mkdirSync(join(stagingDir, "state"), { recursive: true });
        mkdirSync(join(stagingDir, "triggers"), { recursive: true });

        writeJsonAtomic(join(stagingDir, "bot.json"), config);
        writeFileAtomic(join(stagingDir, "INSTRUCTIONS.md"), instructionsText);
        writeFileAtomic(join(stagingDir, "MEMORY.md"), memoryText);
        copyMemoryTreeSafe(join(srcPaths.dir, "memory"), join(stagingDir, "memory"));
        if (filteredRules) {
          writeJsonAtomic(join(stagingDir, "rules.json"), filteredRules);
        }
        initPiSessionFile(join(stagingDir, "session.jsonl"), cwd);
        renameSync(stagingDir, bp.dir);
      } catch (error) {
        rmSync(stagingDir, { recursive: true, force: true });
        throw error;
      }

      return config;
    });
  }

  saveBotConfig(config: BotConfig): BotConfig {
    return this.withSharedLock("roster", () => {
      const validated = parseBotConfig({ ...config, updatedAt: new Date(this.now()).toISOString() });
      this.assertUniqueBotIdentity(validated.id, validated.name, validated.id);
      writeJsonAtomic(this.botPaths(validated.id).config, validated);
      return validated;
    });
  }

  /**
   * Owning serialized read-modify-write helper for `<bot>/bot.json`.
   * Re-reads the latest `bot.json` strictly inside `_shared/state/.roster.lock` so concurrent
   * `updateBot`, `bot_trigger`, `/bots`, and `once` completion writes never clobber each other.
   */
  mutateBotConfig<T>(
    botId: string,
    mutator: (current: BotConfig) => { config: BotConfig; result: T } | { unchanged: true; result: T },
  ): T {
    return this.withSharedLock("roster", () => {
      const current = this.requireConfig(botId);
      const outcome = mutator({ ...current, triggers: [...current.triggers] });
      if ("unchanged" in outcome) {
        return outcome.result;
      }
      const validated = parseBotConfig({ ...outcome.config, id: current.id, updatedAt: new Date(this.now()).toISOString() });
      this.assertUniqueBotIdentity(validated.id, validated.name, validated.id);
      writeJsonAtomic(this.botPaths(validated.id).config, validated);
      return outcome.result;
    });
  }

  /**
   * Delete a bot cleanly. Refuses if another live Pi session holds `.lock`.
   * If `currentBotId === botId` and `deferSelfDelete` is true, tombstones immediately so
   * `finalizeDeferredDelete` removes files cleanly on `session_shutdown`.
   */
  deleteBot(
    botId: string,
    locks: BotLockManager,
    options: { currentBotId?: string; deferSelfDelete?: boolean } = {},
  ): { deleted: boolean; deferred: boolean } {
    const validId = assertValidBotId(botId);
    if (this.tombstones.has(validId)) {
      return { deleted: false, deferred: true };
    }
    const bp = this.botPaths(validId);
    if (!existsSync(bp.dir)) {
      throw new ValidationError(`Bot "${validId}" does not exist.`);
    }
    const other = locks.heldByOther(bp.lock);
    if (other.held) {
      const detail = other.holder ? `PID ${other.holder.pid}` : "another active session";
      throw new ValidationError(
        `Cannot delete bot "${validId}" while it is open in ${detail}. Close that session first.`,
      );
    }
    if (options.currentBotId === validId && options.deferSelfDelete) {
      this.markTombstoned(validId);
      return { deleted: false, deferred: true };
    }
    locks.release(bp.lock);
    rmSync(bp.dir, { recursive: true, force: true });
    this.tombstones.delete(validId);
    return { deleted: true, deferred: false };
  }

  /**
   * Finalizes a deferred self-deletion on session_shutdown.
   * When `preserveDirIfTargetInside` is true (e.g. Pi's `/new` created a replacement session file
   * inside `<botsRoot>/<id>/`), removes all bot-owned files cleanly while preserving the parent
   * directory so Pi's new session file can persist without ENOENT.
   */
  finalizeDeferredDelete(
    botId: string,
    locks: BotLockManager,
    options: { preserveDirForNewSession?: boolean; preserveSessionFile?: boolean } = {},
  ): void {
    if (!this.tombstones.has(botId)) return;
    const bp = this.botPaths(botId);
    locks.release(bp.lock);
    if (options.preserveDirForNewSession || options.preserveSessionFile) {
      for (const entry of BOT_OWNED_ENTRIES) {
        if (options.preserveSessionFile && entry === "session.jsonl") continue;
        rmSync(join(bp.dir, entry), { recursive: true, force: true });
      }
      this.tombstones.delete(botId);
      return;
    }
    rmSync(bp.dir, { recursive: true, force: true });
    this.tombstones.delete(botId);
  }
}
