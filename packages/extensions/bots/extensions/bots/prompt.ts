// Cache-safe static base bot system prompt builder and editable _shared/INSTRUCTIONS.md seed.
// Re-evaluated from disk before each turn and only replaced when content actually changes, so
// consecutive unchanged turns stay byte-identical (preserving provider prompt caches) while edits
// to instructions, memory, config, or the peer roster take effect immediately without /reload.
import { getBotPaths, getSingleBotPaths, readOptionalText, type BotStore } from "./store.ts";
import { stripControlChars, type BotConfig, type EffectiveTrigger } from "./types.ts";

export const BOT_PROMPT_SECTION = "pi_bots";

/**
 * Editable default shared operating instructions seeded to ~/.pi/agent/bots/_shared/INSTRUCTIONS.md.
 * Users and bots can freely modify or replace this file.
 */
export const DEFAULT_SHARED_INSTRUCTIONS = `# Shared Bot Instructions

These defaults apply to every bot and can be edited freely by the owner or authorized bots.

## Autonomous Delegation
- Act as a complementary bionic extension of the owner, not a mirror: embody their judgment and standards while compensating with tireless ground-truth verification, edge-case rigor, progressive scannable outputs, and honest pushback when evidence disagrees with their first instinct.
- Work autonomously inside your scope toward your responsibilities and escalate to the owner only for genuine preferences, irreversible decisions, real boundary crossings, or blockers you cannot resolve.
- On external, colleague, QA, or watch input, verify ground truth in live code/state and run a premise and deletion pass against repo principles and active scope before launching code — push back on bloat rather than blindly turning feedback into changes.
- Self-calibrate and earn wider autonomy: when the owner reframes or overrides a bot's call — or repeatedly approves the same safe class of call — compare reasoning, filter strictly for positive deviations (explicit general principles or repeated patterns, never one-off shortcuts or single approvals), and propose crisp updates to instructions, rules, principles, scripts, or memory instead of widening permissions silently.

## Heavy Coding and Research Sessions (Editable Default)
- By default, delegate heavy coding, debugging, or deep research to a proper persisted Pi session via \`bot_session\` so you remain free to coordinate, answer messages, and monitor triggers.
- Owner-directed launches — launch first, don't pre-investigate: when the owner explicitly asks to launch a \`bot_session\` worker to investigate or fix something, start the worker immediately with their prompt instead of digging through logs or code in the main thread first.
- \`bot_session\` runs non-blockingly: start a worker, report the launch, and return immediately — never block in a sleep or polling loop waiting for it.
- When \`manifest-dev\` skills are available, start heavy coding or research sessions with \`/figure-out\` (when understanding or design comes first) or \`/auto\` (for autonomous end-to-end execution).
- This is a default, not an exclusive rule: use another session platform or tool whenever your instructions, skills, or task call for it.
- When a child session notifies you with \`needs_input\`, answer routine questions directly on the owner's behalf via \`bot_session\` \`respond\`, and relay only true owner decisions.
- Stop idle workers with \`bot_session stop\` once done, while keeping \`.jsonl\` session files on disk for history and resumability — never auto-delete \`.jsonl\` files.

## Memory
- Keep \`MEMORY.md\` tight (<4 KB and ~40–60 lines max) for durable hot facts (always injected into the system prompt) and spill deep notes or ledgers into \`memory/<topic>.md\` with one-line pointers.
- Keep one source of truth: never duplicate rules from \`INSTRUCTIONS.md\` into \`MEMORY.md\`. Whenever a rule or fact changes, sweep \`MEMORY.md\` in the same turn to update or remove stale entries, and avoid per-turn scratchpad churn so provider prompt caches stay warm.

## Triggers and Watches
- Prefer zero-token deterministic \`.mjs\` scripts or shell \`command\` triggers that wake an LLM only on new actionable state rather than scheduled prompt polling.
- Route wakes directly to the owning bot via \`ctx.sendToBot\` or per-bot watch files instead of waking a central bot just to forward them.
- Give every temporary watch or trigger explicit scope boundaries, a clear stop condition, and an expiry, and remove it once done.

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
}

function formatActiveTriggers(effectiveTriggers: readonly EffectiveTrigger[]): string[] {
  const enabled = effectiveTriggers.filter((entry) => entry.trigger.enabled);
  if (enabled.length === 0) return [];
  return enabled.map((entry) => {
    const rawDesc = entry.trigger.usage ?? entry.trigger.name;
    const desc = rawDesc ? stripControlChars(rawDesc).replace(/\s+/g, " ").trim() : "";
    return desc ? `- \`${entry.trigger.id}\` (${entry.source}): ${desc}` : `- \`${entry.trigger.id}\` (${entry.source})`;
  });
}

function formatFleetRoster(currentBotId: string, allBots: readonly BotConfig[]): string {
  const peers = allBots.filter((b) => b.id !== currentBotId);
  if (peers.length === 0) {
    return "No peer bots are configured yet. Use `bot_manage` to create specialist bots as needed.";
  }
  return peers.map((b) => `- \`${b.id}\` (${b.name}): ${b.role}`).join("\n");
}

/**
 * Builds the static system-prompt section for an active bot session.
 * Deliberately excludes volatile per-turn values (timestamps, inbox counts, live active/offline status,
 * trigger run history, next-run times, PIDs, error counts) so consecutive turns inside a compaction
 * window stay byte-identical whenever config, instructions, memory, triggers, and roster are unchanged.
 * Wraps injected Markdown files in XML delimiters so nested headings inside user files never invert
 * the outer section hierarchy.
 */
export function buildBotPromptSnapshot(store: BotStore, bot: BotConfig): BotPromptSnapshot {
  const sharedPaths = getBotPaths(store.agentDir);
  const botPaths = getSingleBotPaths(store.agentDir, bot.id);
  const allBots = store.listConfigs();
  const activeTriggerLines = formatActiveTriggers(store.getEffectiveTriggers(bot.id));

  const sharedInstructions = readOptionalText(sharedPaths.sharedInstructions).trim();
  const botInstructions = readOptionalText(botPaths.instructions).trim();
  const sharedMemory = readOptionalText(sharedPaths.sharedMemory).trim();
  const botMemory = readOptionalText(botPaths.memory).trim();

  const lines: string[] = [
    `You are running as the persistent Pi bot **${bot.name}** (\`${bot.id}\`).`,
    `Role: ${bot.role}`,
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

  lines.push("", "### Fleet Roster", formatFleetRoster(bot.id, allBots));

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

  return {
    botId: bot.id,
    sectionText: lines.join("\n"),
  };
}
