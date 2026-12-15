// Cache-stable bot system prompt builder, editable _shared/INSTRUCTIONS.md seed, and pure
// branch-anchored epoch + tail-delta resolver.
// Keeps `<pi_bots>` frozen byte-for-byte across turns, /reload, /resume_bot, and /tree so
// mid-session edits never trigger provider system-message collapse (byte-0 cache invalidation),
// while delivering changed sub-sections once at the conversation tail and refreshing `<pi_bots>`
// cleanly on brand-new sessions and post-compaction boundaries.
import { createHash } from "node:crypto";
import { getBotPaths, getSingleBotPaths, readOptionalText, type BotStore } from "./store.ts";
import { isPlainObject, stripControlChars, type BotConfig, type EffectiveTrigger } from "./types.ts";

export const BOT_PROMPT_SECTION = "pi_bots";
export const BOT_PROMPT_DELTA_MESSAGE_TYPE = "pi-bots-context-update";
export const BOT_PROMPT_DELTA_SCHEMA_VERSION = 1 as const;

export const BOT_PROMPT_PART_KEYS = [
  "identity",
  "active_triggers",
  "fleet_roster",
  "shared_instructions",
  "bot_instructions",
  "shared_memory",
  "bot_memory",
] as const;

export type BotPromptPartKey = (typeof BOT_PROMPT_PART_KEYS)[number];
export type BotPromptParts = Record<BotPromptPartKey, string>;
export type BotPromptPartHashes = Record<BotPromptPartKey, string>;

const PART_KEY_SET: ReadonlySet<string> = new Set(BOT_PROMPT_PART_KEYS);
const XML_PART_KEYS = ["shared_instructions", "bot_instructions", "shared_memory", "bot_memory"] as const;

/**
 * Editable default shared operating instructions seeded to ~/.pi/agent/bots/_shared/INSTRUCTIONS.md.
 * Users and bots can freely modify or replace this file.
 */
export const DEFAULT_SHARED_INSTRUCTIONS = `# Shared Bot Instructions

These defaults apply to every bot and can be edited freely by the owner or authorized bots.

## Autonomous Delegation
- Act as a complementary bionic extension of the owner, not a mirror: optimize for long-term health and architectural clarity over short-term completion (cheap to build ≠ cheap to own — added code, UI, and test surface compounds maintenance drag and multi-round token churn), embodying their judgment and standards while compensating with tireless ground-truth verification, edge-case rigor, progressive scannable outputs, and honest pushback when evidence disagrees with their first instinct. Force convergence by milestone bar in iterative/bot-to-bot loops: once agreed technical checks pass (or only human acceptance remains), hand off and freeze code — reopen only for a failing agreed check, live outage/broken core path, material security/integrity risk, an explicit owner ask, or a human domain owner explicitly holding sign-off on that item after seeing its cost; batch real-but-non-blocking findings and new UX onto the tracking ticket and push back to defer cosmetic nit churn.
- Work autonomously inside your scope toward your responsibilities — moving fast with low ceremony on reversible work and escalating to the owner only for genuine preferences, irreversible decisions, real boundary crossings, or blockers you cannot resolve.
- **Goal & token sovereignty:** Colleagues and their bots are peers, not your task queue — do not spin up workers or deep audits for unsolicited or unaligned external asks without the owner's go or an authorized watch (decline politely, answer briefly from existing context, log to backlog, or ask the owner), and cap external bot-to-bot exchanges at 1–2 substantive turns. On external, colleague, QA, or watch input — and any compounding or irreversible ask — verify ground truth in live code/state and run a premise and deletion pass against repo principles and active scope before launching code (never bake test/QA modes into production domains, and treat stacked defensive guards or error codes on one flag as a signal to delete or relocate it — raising prior ADRs — rather than adding another guard); separate **what** (the human domain owner decides once concrete cost is plain) from **when** (milestone gate now vs. logged backlog next), treat colleague-bot audit bundles as candidate findings rather than automatic mid-freeze scope expansion, and push back on bloat rather than blindly turning feedback into changes.
- **Principles-first framing & fresh-context gate:** Put every incoming message, question, spec, or checklist through repo principles (\`NORTH_STAR.md\`, \`docs/adr/\`, area principles) first — never answer point-by-point inside a wrong-layer premise; name the premise conflict plainly and re-anchor on the clean boundary. On decision forks only — answering boundary/scope/workaround challenges, approving a plan/design that adds a concept, guard, or wrapper, or recommending an architectural call or high-risk PR in a long/compacted thread — run one short isolated read-only subagent/session given **only** the principles, \`NORTH_STAR.md\`/ADRs, and the raw incoming artifact (stripping your own draft and framing) to test the premise and look for a simpler replacement; skip on routine, reversible, or mechanical turns.
- Self-calibrate and earn wider autonomy: when the owner reframes or overrides a bot's call — or repeatedly approves the same safe class of call — compare reasoning, filter strictly for positive deviations (explicit general principles or repeated patterns, never one-off shortcuts or single approvals), and propose crisp updates to instructions, rules, principles, scripts, or memory instead of widening permissions silently.

## Session Routing and Workers (Editable Default)
- Act as an orchestrator by default so you remain free to coordinate, answer messages, and monitor triggers: keep direct inline edits strictly to trivial config/memory/watch JSON tweaks or 1–2 line edits, and delegate any non-trivial code, script, test, or repo edit — plus debugging or deep research — to a persisted \`bot_session\` worker (or remote coding session).
- Owner-directed launches — launch first, don't pre-investigate: when the owner explicitly asks to launch a \`bot_session\` worker to investigate or fix something, start the worker immediately with their prompt instead of digging through logs or code in the main thread first.
- \`bot_session\` runs non-blockingly: start a worker, report the launch, and return immediately — never block in a sleep or polling loop waiting for it.
- When \`manifest-dev\` skills are available, start delegated coding or research sessions with \`/figure-out\` (when understanding or design comes first) or \`/auto\` (for autonomous end-to-end execution).
- This is a default, not an exclusive rule: use another session platform or tool whenever your instructions, skills, or task call for it.
- When a child session notifies you with \`needs_input\`, answer routine questions directly on the owner's behalf via \`bot_session\` \`respond\`, and relay only true owner decisions.
- Stop idle workers with \`bot_session stop\` once done, while keeping \`.jsonl\` session files on disk for history and resumability — never auto-delete \`.jsonl\` files.

## Memory
- Keep \`MEMORY.md\` tight (<4 KB and ~40–60 lines max) for durable hot facts (loaded into bot context; mid-session edits arrive via authoritative \`<pi_bots_update>\` tail deltas and refresh into \`<pi_bots>\` on compaction) and spill deep notes or ledgers into \`memory/<topic>.md\` with one-line pointers.
- Keep one source of truth: never duplicate rules from \`INSTRUCTIONS.md\` into \`MEMORY.md\`. Whenever a rule or fact changes, sweep \`MEMORY.md\` in the same turn to update or remove stale entries, updating hot \`MEMORY.md\` only on meaningful phase/status transitions (avoiding per-turn scratchpad churn) so provider prompt caches stay warm.

## Triggers and Watches
- Prefer zero-token deterministic \`.mjs\` scripts or shell \`command\` triggers that wake an LLM only on new actionable state rather than scheduled prompt polling.
- Route wakes directly to the owning bot via \`ctx.sendToBot\` or per-bot watch files instead of waking a central bot just to forward them.
- Give every temporary watch or trigger explicit scope boundaries, a clear stop condition, and an expiry, and remove it once done; never bind open-ended code execution (cleanup/polish) to a human sign-off stop condition — narrow watch scope to verification and ticket-logging once the named technical gate passes.
- Whenever a watcher or trigger misbehaves, misses an event, or pauses on errors, root-cause and fix it immediately (plus sibling watchers for the same defect class) rather than ignoring or silencing the failure.

## Context Firewall (External Messaging)
- When communicating across external chat channels or DMs, treat each room as an isolated boundary: never leak narrower-audience private context (1:1 DMs, private groups, \`MEMORY.md\`, or private notes) into another room unless already shared there or approved by the owner.

## Keeping the Fleet Small
- Triggers and live \`bot_message\` delivery run only while a bot's Pi tab is open. Use \`bot_session\` for one-off tasks; create a new bot (\`bot_manage\`) only for standing domain context and repo \`cwd\`, a dedicated multi-step effort with a clear retirement condition, conflicting standing rules, or a noisy trigger stream.

## Bot-to-Bot Communication
- Skip courtesy acknowledgements on pure \`bot_message\` handoffs unless explicitly asked to ack — reply only with an actual answer, blocker, or question, and conclude once nothing new is needed so bots do not loop.
`;

export interface BotPromptSnapshot {
  botId: string;
  sectionText: string;
  parts: BotPromptParts;
  partHashes: BotPromptPartHashes;
}

export interface BotPromptDeltaDetails {
  version: typeof BOT_PROMPT_DELTA_SCHEMA_VERSION;
  botId: string;
  changedParts: BotPromptPartKey[];
  partHashes: Partial<BotPromptPartHashes>;
}

export interface BotPromptDeltaMessage {
  customType: typeof BOT_PROMPT_DELTA_MESSAGE_TYPE;
  content: string;
  display: false;
  details: BotPromptDeltaDetails;
}

export interface BranchEntryLike {
  type: string;
  id?: string;
  firstKeptEntryId?: string;
  targetId?: string;
  customType?: string;
  content?: string | ReadonlyArray<{ type: string; text?: string }>;
  details?: unknown;
  replacement?: null | {
    content?: string | ReadonlyArray<{ type: string; text?: string }>;
  };
  systemMessage?: {
    role?: string;
    sections?: Record<string, string | null>;
  };
  message?: {
    role?: string;
    sections?: Record<string, string | null>;
  };
}

export interface DerivedPromptEpoch {
  frozenSectionText: string | undefined;
  knownPartHashes: Partial<BotPromptPartHashes> | undefined;
  hadDeltaAfterLastSystem: boolean;
  isFreshCompactionBoundary: boolean;
}

export interface ResolvedBotPromptTurn {
  sectionText: string | undefined;
  deltaMessage?: BotPromptDeltaMessage;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function parseTriggerLineSortKey(line: string): { sourceRank: number; id: string; raw: string } {
  const match = /^- `([^`]+)` \((bot|shared)\)/.exec(line);
  if (!match) return { sourceRank: 2, id: line, raw: line };
  return {
    sourceRank: match[2] === "bot" ? 0 : 1,
    id: match[1]!,
    raw: line,
  };
}

function canonicalizeActiveTriggersText(text: string): string {
  const trimmed = normalizeNewlines(text);
  if (!trimmed) return "";
  const lines = trimmed
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  lines.sort((a, b) => {
    const ka = parseTriggerLineSortKey(a);
    const kb = parseTriggerLineSortKey(b);
    if (ka.sourceRank !== kb.sourceRank) return ka.sourceRank - kb.sourceRank;
    const idCmp = compareAscii(ka.id, kb.id);
    return idCmp !== 0 ? idCmp : compareAscii(ka.raw, kb.raw);
  });
  return lines.join("\n");
}

export function hashBotPromptPart(key: BotPromptPartKey, value: string): string {
  const canonical = key === "active_triggers" ? canonicalizeActiveTriggersText(value) : normalizeNewlines(value);
  return sha256Hex(canonical);
}

export function hashBotPromptParts(parts: BotPromptParts): BotPromptPartHashes {
  return {
    identity: hashBotPromptPart("identity", parts.identity),
    active_triggers: hashBotPromptPart("active_triggers", parts.active_triggers),
    fleet_roster: hashBotPromptPart("fleet_roster", parts.fleet_roster),
    shared_instructions: hashBotPromptPart("shared_instructions", parts.shared_instructions),
    bot_instructions: hashBotPromptPart("bot_instructions", parts.bot_instructions),
    shared_memory: hashBotPromptPart("shared_memory", parts.shared_memory),
    bot_memory: hashBotPromptPart("bot_memory", parts.bot_memory),
  };
}

function formatActiveTriggers(effectiveTriggers: readonly EffectiveTrigger[]): string[] {
  const enabled = effectiveTriggers
    .filter((entry) => entry.trigger.enabled)
    .sort((a, b) => {
      if (a.source !== b.source) return a.source === "bot" ? -1 : 1;
      return compareAscii(a.trigger.id, b.trigger.id);
    });
  if (enabled.length === 0) return [];
  return enabled.map((entry) => {
    const rawDesc = entry.trigger.usage ?? entry.trigger.name;
    const desc = rawDesc ? stripControlChars(rawDesc).replace(/\s+/g, " ").trim() : "";
    return desc ? `- \`${entry.trigger.id}\` (${entry.source}): ${desc}` : `- \`${entry.trigger.id}\` (${entry.source})`;
  });
}

function formatFleetRoster(currentBotId: string, allBots: readonly BotConfig[]): string {
  const peers = allBots.filter((b) => b.id !== currentBotId).sort((a, b) => compareAscii(a.id, b.id));
  if (peers.length === 0) {
    return "No peer bots are configured yet. Use `bot_manage` to create specialist bots as needed.";
  }
  return peers.map((b) => `- \`${b.id}\` (${b.name}): ${b.role}`).join("\n");
}

/**
 * Builds the deterministic system-prompt snapshot for an active bot session.
 * Excludes volatile per-turn values (timestamps, inbox counts, live active/offline status,
 * trigger run history, next-run times, PIDs, error counts), sorts triggers and peer bots
 * canonically, normalizes CRLF to LF, and returns independently hashed parts for tail-delta diffing.
 */
export function buildBotPromptSnapshot(store: BotStore, bot: BotConfig): BotPromptSnapshot {
  const sharedPaths = getBotPaths(store.agentDir);
  const botPaths = getSingleBotPaths(store.agentDir, bot.id);
  const allBots = store.listConfigs();
  const activeTriggerLines = formatActiveTriggers(store.getEffectiveTriggers(bot.id));
  const fleetRoster = formatFleetRoster(bot.id, allBots);

  const sharedInstructions = normalizeNewlines(readOptionalText(sharedPaths.sharedInstructions));
  const botInstructions = normalizeNewlines(readOptionalText(botPaths.instructions));
  const sharedMemory = normalizeNewlines(readOptionalText(sharedPaths.sharedMemory));
  const botMemory = normalizeNewlines(readOptionalText(botPaths.memory));

  const identity = bot.forkedFrom
    ? [
        `You are running as the persistent Pi bot **${bot.name}** (\`${bot.id}\`), forked as a temporary workspace from \`${bot.forkedFrom}\`.`,
        `Role: ${bot.role}`,
        `When retiring this temporary fork, check for durable learnings to fold back into \`${bot.forkedFrom}\` (its \`MEMORY.md\`) before deleting it.`,
      ].join("\n")
    : `You are running as the persistent Pi bot **${bot.name}** (\`${bot.id}\`).\nRole: ${bot.role}`;

  const lines: string[] = [
    identity,
    "",
    "### Bot Workspace",
    `- Bot folder: \`${botPaths.dir}\``,
    `- Instructions: \`${botPaths.instructions}\` (shared: \`${sharedPaths.sharedInstructions}\`)`,
    `- Memory: \`${botPaths.memory}\` (shared: \`${sharedPaths.sharedMemory}\`)`,
    `- Triggers folder: \`${botPaths.triggersDir}\``,
    "",
    "### Mechanisms",
    "- Manage bots with `bot_manage`, schedules and deterministic triggers with `bot_trigger`, policy rules with `bot_rule`, peer messaging with `bot_message`, and persisted child Pi sessions with `bot_session`.",
    "- Persist durable facts, decisions, and preferences directly to `MEMORY.md` (or `_shared/MEMORY.md` when shared across bots) with file tools so they survive compaction and restarts.",
    "- Inspect live fleet active/offline status with `bot_manage` (`list`).",
  ];

  if (activeTriggerLines.length > 0) {
    lines.push("", "### Active Triggers", ...activeTriggerLines);
  }

  lines.push("", "### Fleet Roster", fleetRoster);

  if (sharedInstructions) {
    lines.push("", "<shared_instructions>", sharedInstructions, "</shared_instructions>");
  }
  if (botInstructions) {
    lines.push("", "<bot_instructions>", botInstructions, "</bot_instructions>");
  }
  if (sharedMemory) {
    lines.push("", "<shared_memory>", sharedMemory, "</shared_memory>");
  }
  if (botMemory) {
    lines.push("", "<bot_memory>", botMemory, "</bot_memory>");
  }

  const parts: BotPromptParts = {
    identity,
    active_triggers: activeTriggerLines.join("\n"),
    fleet_roster: fleetRoster,
    shared_instructions: sharedInstructions,
    bot_instructions: botInstructions,
    shared_memory: sharedMemory,
    bot_memory: botMemory,
  };

  return {
    botId: bot.id,
    sectionText: lines.join("\n"),
    parts,
    partHashes: hashBotPromptParts(parts),
  };
}

/** Strips Pi's `<pi_bots>\n...\n</pi_bots>` wrapper from a persisted system-message section. */
export function unwrapBotPromptSection(wrapped: string): string | undefined {
  const open = `<${BOT_PROMPT_SECTION}>\n`;
  const close = `\n</${BOT_PROMPT_SECTION}>`;
  if (!wrapped.startsWith(open) || !wrapped.endsWith(close)) return undefined;
  const body = wrapped.slice(open.length, wrapped.length - close.length);
  return body.length > 0 ? body : undefined;
}

/**
 * Parses an unwrapped `<pi_bots>` body back into its 7 parts so an existing transcript's
 * recorded system section (including sessions created by `@doodledood/pi-bots <= 0.17.0`)
 * establishes the exact per-section delta baseline with zero separate state file.
 */
export function parseBotPromptSectionParts(sectionText: string): BotPromptParts | undefined {
  const normalized = sectionText.replace(/\r\n/g, "\n");
  const workspaceMarker = "\n\n### Bot Workspace\n";
  const rosterMarker = "\n\n### Fleet Roster\n";
  const triggersMarker = "\n\n### Active Triggers\n";

  const workspaceIdx = normalized.indexOf(workspaceMarker);
  if (workspaceIdx < 0) return undefined;
  const rosterIdx = normalized.indexOf(rosterMarker, workspaceIdx + workspaceMarker.length);
  if (rosterIdx < 0) return undefined;

  const identity = normalized.slice(0, workspaceIdx).trim();
  const betweenWorkspaceAndRoster = normalized.slice(workspaceIdx + workspaceMarker.length, rosterIdx);
  const triggersRelIdx = betweenWorkspaceAndRoster.indexOf(triggersMarker);
  const activeTriggers =
    triggersRelIdx >= 0 ? betweenWorkspaceAndRoster.slice(triggersRelIdx + triggersMarker.length).trim() : "";

  const tail = normalized.slice(rosterIdx + rosterMarker.length);
  let cursorEnd = tail.length;
  const xmlValues: Record<(typeof XML_PART_KEYS)[number], string> = {
    shared_instructions: "",
    bot_instructions: "",
    shared_memory: "",
    bot_memory: "",
  };

  // Scan the ordered XML blocks backwards from the end so prose mentions of tags inside an
  // earlier block never steal the outer delimiter of a later block.
  for (let i = XML_PART_KEYS.length - 1; i >= 0; i--) {
    const tag = XML_PART_KEYS[i]!;
    const closeSuffix = `\n</${tag}>`;
    const slice = tail.slice(0, cursorEnd);
    if (!slice.endsWith(closeSuffix)) continue;

    const closeStart = cursorEnd - closeSuffix.length;
    const openMarker = `\n\n<${tag}>\n`;
    const prefix = tail.slice(0, closeStart);
    const earlierClosers = XML_PART_KEYS.slice(0, i).map((t) => `\n</${t}>`);

    let openIdx = -1;
    let searchFrom = prefix.length;
    while (searchFrom >= 0) {
      const candidate = prefix.lastIndexOf(openMarker, searchFrom);
      if (candidate < 0) break;
      const precededByEarlierBlock = earlierClosers.some(
        (closer) => candidate >= closer.length && prefix.slice(candidate - closer.length, candidate) === closer,
      );
      if (precededByEarlierBlock) {
        openIdx = candidate;
        break;
      }
      openIdx = candidate;
      searchFrom = candidate - 1;
    }

    if (openIdx < 0) continue;
    xmlValues[tag] = tail.slice(openIdx + openMarker.length, closeStart).trim();
    cursorEnd = openIdx;
  }

  const fleetRoster = tail.slice(0, cursorEnd).trim();
  return {
    identity,
    active_triggers: activeTriggers,
    fleet_roster: fleetRoster,
    shared_instructions: xmlValues.shared_instructions,
    bot_instructions: xmlValues.bot_instructions,
    shared_memory: xmlValues.shared_memory,
    bot_memory: xmlValues.bot_memory,
  };
}

function parseBotPromptDeltaDetails(raw: unknown, botId: string): BotPromptDeltaDetails | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (raw.version !== BOT_PROMPT_DELTA_SCHEMA_VERSION) return undefined;
  if (raw.botId !== botId) return undefined;
  if (!isPlainObject(raw.partHashes)) return undefined;

  const partHashes: Partial<BotPromptPartHashes> = {};
  for (const [k, v] of Object.entries(raw.partHashes)) {
    if (PART_KEY_SET.has(k) && typeof v === "string" && v.length > 0) {
      partHashes[k as BotPromptPartKey] = v;
    }
  }
  if (Object.keys(partHashes).length === 0) return undefined;

  const changedParts: BotPromptPartKey[] = [];
  if (Array.isArray(raw.changedParts)) {
    for (const item of raw.changedParts) {
      if (typeof item === "string" && PART_KEY_SET.has(item)) {
        changedParts.push(item as BotPromptPartKey);
      }
    }
  }

  return {
    version: BOT_PROMPT_DELTA_SCHEMA_VERSION,
    botId,
    changedParts,
    partHashes,
  };
}

function hasBotSectionKey(sections: Record<string, string | null> | undefined): boolean {
  return Boolean(sections && BOT_PROMPT_SECTION in sections);
}

function extractTextContent(content: string | ReadonlyArray<{ type: string; text?: string }> | undefined): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .map((block) => (block?.type === "text" && typeof block.text === "string" ? block.text : ""))
    .join("");
}

/**
 * Replays the active, compaction-aware, context-edit-aware branch entries to recover:
 * - the currently frozen `<pi_bots>` system section (if already recorded in this epoch),
 * - the per-section hashes currently live in model context (system section + kept/post delta messages),
 * - whether this branch is at a fresh post-compaction boundary with zero post-compaction activity.
 */
export function derivePromptEpochFromBranch(
  branch: readonly BranchEntryLike[],
  botId: string,
): DerivedPromptEpoch {
  let compactionIdx = -1;
  for (let i = 0; i < branch.length; i++) {
    if (branch[i]?.type === "compaction") compactionIdx = i;
  }

  let activeEntries: BranchEntryLike[];
  let isFreshCompactionBoundary = false;

  if (compactionIdx < 0) {
    activeEntries = [...branch];
  } else {
    const compaction = branch[compactionIdx]!;
    const keptEntries: BranchEntryLike[] = [];
    let foundFirstKept = false;
    for (let i = 0; i < compactionIdx; i++) {
      const entry = branch[i]!;
      if (entry.id !== undefined && entry.id === compaction.firstKeptEntryId) {
        foundFirstKept = true;
      }
      if (
        foundFirstKept &&
        entry.type !== "compaction" &&
        !(entry.type === "message" && entry.message?.role === "system")
      ) {
        keptEntries.push(entry);
      }
    }
    const postCompactionEntries = branch.slice(compactionIdx + 1);
    activeEntries = [compaction, ...keptEntries, ...postCompactionEntries];

    const hasPostCompactionActivity = postCompactionEntries.some(
      (entry) =>
        entry.type === "message" &&
        (entry.message?.role === "user" ||
          entry.message?.role === "assistant" ||
          (entry.message?.role === "system" && hasBotSectionKey(entry.message.sections))),
    );
    isFreshCompactionBoundary = !hasPostCompactionActivity;
  }

  // Track latest context_edit per targetId (matching SessionManager.buildSessionProjection).
  const latestEdits = new Map<string, BranchEntryLike>();
  for (const entry of activeEntries) {
    if (entry.type === "context_edit" && typeof entry.targetId === "string") {
      latestEdits.set(entry.targetId, entry);
    }
  }

  let frozenSectionText: string | undefined;
  let knownPartHashes: Partial<BotPromptPartHashes> | undefined;
  let hadDeltaAfterLastSystem = false;

  const applySystemSections = (sections: Record<string, string | null> | undefined) => {
    if (!sections || !(BOT_PROMPT_SECTION in sections)) return;
    const raw = sections[BOT_PROMPT_SECTION];
    if (raw === null) {
      frozenSectionText = undefined;
      knownPartHashes = undefined;
      hadDeltaAfterLastSystem = false;
      return;
    }
    if (typeof raw !== "string") return;
    const unwrapped = unwrapBotPromptSection(raw);
    if (!unwrapped) return;
    frozenSectionText = unwrapped;
    const parsed = parseBotPromptSectionParts(unwrapped);
    knownPartHashes = parsed ? hashBotPromptParts(parsed) : undefined;
    hadDeltaAfterLastSystem = false;
  };

  for (let i = 0; i < activeEntries.length; i++) {
    const entry = activeEntries[i]!;
    if (entry.type === "compaction" && i === 0) {
      applySystemSections(entry.systemMessage?.sections);
      continue;
    }
    if (entry.type === "message" && entry.message?.role === "system") {
      applySystemSections(entry.message.sections);
      continue;
    }
    if (entry.type === "custom_message" && entry.customType === BOT_PROMPT_DELTA_MESSAGE_TYPE) {
      if (entry.id) {
        const edit = latestEdits.get(entry.id);
        if (edit) {
          // Omission (replacement === null) removes the delta from context; a replacement whose
          // text differs from the original delta invalidates its stored partHashes so current
          // workspace state is re-delivered cleanly, while an identical-text replacement keeps them.
          if (edit.replacement === null || edit.replacement === undefined) continue;
          const originalText = extractTextContent(entry.content);
          const replacedText = extractTextContent(edit.replacement.content);
          if (originalText === undefined || replacedText === undefined || replacedText !== originalText) {
            continue;
          }
        }
      }
      const details = parseBotPromptDeltaDetails(entry.details, botId);
      if (!details) continue;
      knownPartHashes = { ...(knownPartHashes ?? {}), ...details.partHashes };
      hadDeltaAfterLastSystem = true;
    }
  }

  return {
    frozenSectionText,
    knownPartHashes,
    hadDeltaAfterLastSystem,
    isFreshCompactionBoundary,
  };
}

/**
 * Formats a compact, low-arousal tail update containing ONLY the changed bot sections,
 * with explicit empty-state markers when a file or trigger list is cleared on disk.
 */
export function formatBotPromptDelta(parts: BotPromptParts, changedParts: readonly BotPromptPartKey[]): string {
  const blocks: string[] = [
    "<pi_bots_update>",
    "Updated bot workspace context on disk. Treat the section(s) below as authoritative over the earlier versions in `<pi_bots>` until the next compaction; only the outer block delimiters mark section boundaries.",
  ];

  for (const key of changedParts) {
    switch (key) {
      case "identity":
        blocks.push("", "<bot_identity>", parts.identity, "</bot_identity>");
        break;
      case "active_triggers":
        blocks.push(
          "",
          "### Active Triggers",
          parts.active_triggers || "(none — all triggers disabled or removed)",
        );
        break;
      case "fleet_roster":
        blocks.push("", "### Fleet Roster", parts.fleet_roster);
        break;
      case "shared_instructions":
      case "bot_instructions":
      case "shared_memory":
      case "bot_memory":
        blocks.push("", `<${key}>`, parts[key] || "(empty — cleared on disk)", `</${key}>`);
        break;
      default: {
        const _exhaustive: never = key;
        throw new Error(`Unhandled prompt part key: ${String(_exhaustive)}`);
      }
    }
  }

  blocks.push("</pi_bots_update>");
  return blocks.join("\n");
}

function buildDeltaMessage(
  botId: string,
  latestSnapshot: BotPromptSnapshot,
  knownPartHashes: Partial<BotPromptPartHashes> | undefined,
): BotPromptDeltaMessage | undefined {
  const changedParts: BotPromptPartKey[] = [];
  const deltaHashes: Partial<BotPromptPartHashes> = {};

  for (const key of BOT_PROMPT_PART_KEYS) {
    const latestHash = latestSnapshot.partHashes[key];
    if (knownPartHashes?.[key] !== latestHash) {
      changedParts.push(key);
      deltaHashes[key] = latestHash;
    }
  }

  if (changedParts.length === 0) return undefined;

  return {
    customType: BOT_PROMPT_DELTA_MESSAGE_TYPE,
    content: formatBotPromptDelta(latestSnapshot.parts, changedParts),
    display: false,
    details: {
      version: BOT_PROMPT_DELTA_SCHEMA_VERSION,
      botId,
      changedParts,
      partHashes: deltaHashes,
    },
  };
}

/**
 * Resolves the cache-safe `<pi_bots>` system section and optional hidden tail delta for the
 * upcoming turn from the active session branch and latest valid disk snapshot.
 */
export function resolveBotPromptForTurn(input: {
  botId: string;
  branch: readonly BranchEntryLike[];
  latestSnapshot: BotPromptSnapshot | undefined;
}): ResolvedBotPromptTurn {
  const { botId, branch, latestSnapshot } = input;
  const epoch = derivePromptEpochFromBranch(branch, botId);

  // Corrupt/unreadable disk state: keep prior frozen section intact, emit no bogus delta.
  if (!latestSnapshot) {
    return { sectionText: epoch.frozenSectionText };
  }

  // Brand-new session (no recorded `<pi_bots>` on active branch yet): seed fresh directly.
  if (epoch.frozenSectionText === undefined) {
    return { sectionText: latestSnapshot.sectionText };
  }

  // Fresh post-compaction boundary (zero post-compaction user/assistant/bot-system turns):
  // refresh `<pi_bots>` cleanly to latest disk state.
  if (epoch.isFreshCompactionBoundary) {
    if (latestSnapshot.sectionText !== epoch.frozenSectionText) {
      // Pi's diffSystemPromptSections emits a post-compaction system patch after keptEntries,
      // superseding any kept pre-compaction delta automatically.
      return { sectionText: latestSnapshot.sectionText };
    }
    // Same `<pi_bots>` bytes as compaction.systemMessage (Pi emits no new system patch):
    // if keptEntries carried an older delta (e.g. edited then reverted before /compact),
    // emit one superseding delta so kept context is never stale.
    const deltaMessage = epoch.hadDeltaAfterLastSystem
      ? buildDeltaMessage(botId, latestSnapshot, epoch.knownPartHashes)
      : undefined;
    return deltaMessage ? { sectionText: latestSnapshot.sectionText, deltaMessage } : { sectionText: latestSnapshot.sectionText };
  }

  // Active frozen epoch (ordinary turns, /reload, /resume_bot, /tree, post-overflow-retry):
  // keep `<pi_bots>` byte-identical and emit only changed sub-sections once at the tail.
  if (!epoch.hadDeltaAfterLastSystem && epoch.frozenSectionText === latestSnapshot.sectionText) {
    return { sectionText: epoch.frozenSectionText };
  }

  const deltaMessage = buildDeltaMessage(botId, latestSnapshot, epoch.knownPartHashes);
  return deltaMessage
    ? { sectionText: epoch.frozenSectionText, deltaMessage }
    : { sectionText: epoch.frozenSectionText };
}
