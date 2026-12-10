# ADR: Freeze the bot `<pi_bots>` system section per cache epoch and deliver mid-session edits via tail deltas

## Status
Accepted

## Area
bots

## Decided by
The user, for freezing `<pi_bots>` across turns within a cache epoch and delivering mid-session edits once as tail deltas with compaction refreshes. An agent in an unattended run, with no review, for anchoring the frozen section and delivered per-section hashes directly to the active session branch across `/reload`, `/resume_bot`, and `/tree`, emitting compact changed-section deltas on all semantic edits (including self-edits), and canonicalizing active-trigger ordering.

## Context
Live session profiling across persistent `@doodledood/pi-bots` agents revealed severe warm prompt-cache invalidation (`67%` of Gemini input spend uncached, including `169` warm turns `<5 min` after the previous turn with `cacheRead = 0`).

Tracing the request pipeline across `@doodledood/pi-bots`, `@earendil-works/pi-coding-agent`, and `@earendil-works/pi-ai` identified the exact mechanism:

1. `packages/extensions/bots/extensions/bots/index.ts` called `syncActiveBotFromDisk()` inside `before_agent_start` on every turn, rebuilding `<pi_bots>` from `MEMORY.md`, `_shared/MEMORY.md`, `INSTRUCTIONS.md`, `_shared/INSTRUCTIONS.md`, `bot.json`, `_shared/triggers.json`, and peer bots, and writing the updated string into `event.systemPromptOptions.sections.pi_bots`.
2. Pi's `_preparePromptAndToolLoadout()` ran `diffSystemPromptSections()`, emitting a mid-conversation `{ role: "system", sections: { pi_bots: ... } }` patch whenever any of those files changed.
3. All Gemini transports (`google-generative-ai`, `google-vertex`, `google-interactions`), AWS Bedrock, and any provider without `supportsMidConvoSystemMessages: true` run `collapseSystemMessages()`, folding every later `system` message into message 0 (`systemInstruction` / leading system prompt). Every single `MEMORY.md` edit or `bot_trigger` call therefore mutated byte 0 of the LLM request and invalidated 100% of the 200K–980K cached conversation prefix. Even on native mid-conversation system-message providers, replacing `sections.pi_bots` re-emitted the entire `<pi_bots>` block for a single-line edit.
4. Rebuilding `<pi_bots>` unconditionally on `session_start` (`/reload` or `/resume_bot`) would produce the same byte-0 cache invalidation on already-active sessions, and `formatActiveTriggers()` emitted triggers in raw JSON array order rather than canonical sorted order.

North Star check: directly addresses the owner's daily Pi friction (cache breaks on persistent bots) while keeping `@doodledood/pi-bots` standalone and compatible with any Pi setup.

## Decision
1. **Branch-anchored frozen `<pi_bots>` epoch:** Derive the current epoch's frozen `<pi_bots>` system section and per-section delivered hashes purely from the active session branch (`ctx.sessionManager.getBranch()`), replaying compaction boundaries, `firstKeptEntryId` kept ranges, `context_edit` targets, and persisted delta entries.
   - On a brand-new session (no recorded `<pi_bots>` section on the active branch yet), emit the fresh disk snapshot directly into `event.systemPromptOptions.sections.pi_bots` with zero delta.
   - On every subsequent turn — including mid-session edits, `/reload`, `/resume_bot`, and `/tree` navigation — keep `event.systemPromptOptions.sections.pi_bots` frozen byte-for-byte to the active branch's recorded `<pi_bots>` section so `diffSystemPromptSections()` emits zero system patches and byte-0 provider prefixes remain identical.
2. **Changed-section-only hidden tail deltas (`pi-bots-context-update`):** Decompose `<pi_bots>` into 7 independently hashed sub-sections (`identity`, `active_triggers`, `fleet_roster`, `shared_instructions`, `bot_instructions`, `shared_memory`, `bot_memory`). Whenever 1+ sub-sections differ on disk from the branch's live hashes, enqueue one hidden (`display: false`) `custom_message` (`customType: "pi-bots-context-update"`, `details: { version: 1, botId, changedParts, partHashes }`) via `pi.sendMessage(..., { triggerTurn: false })` during `before_agent_start`. Pi flushes that hidden message immediately before `agent.prompt(messages)`, placing `<pi_bots_update>` right ahead of the user/trigger prompt at the conversation tail. Cleared files and empty trigger lists emit explicit empty-state markers; malformed `bot.json` or `_shared/triggers.json` warn loudly, retain the frozen `<pi_bots>` section, and emit no bogus delta or hash update.
3. **Compaction boundary refresh:** `session_compact` refreshes the in-memory disk snapshot while the branch's `compaction` entry marks the fresh cache epoch. On the first subsequent `before_agent_start` with zero post-compaction `user`, `assistant`, or bot-`system` activity (including if `/reload` runs between compaction and that turn), `<pi_bots>` refreshes cleanly to the latest disk state with zero redundant tail deltas (while handling the revert-before-compact kept-window edge case when a kept pre-compaction delta differs from the unchanged system prompt). Overflow `willRetry: true` retries already write a post-compaction assistant turn, so subsequent turns preserve that fresh post-compaction cache prefix and deliver any summarized-out delta at the tail.
4. **Canonical determinism and lifecycle hygiene:** Sort enabled triggers canonically (`bot` before `shared`, ASCII `id` ascending), sort peer bots by ASCII `id`, normalize `\r\n` → `\n` on read, and canonicalize parsed trigger lines when hashing so upgrading live `<= 0.17.0` sessions causes zero spurious delta and zero cache bust. Skip redundant `pi.setModel` / `pi.setThinkingLevel` calls in `activateForSession` when already matching `bot.json`, and register a `session_tree` handler for branch-navigation sync.

## Alternatives Considered
- **Rebuild `<pi_bots>` from disk on every `session_start` (`/reload` and `/resume_bot`):** Rejected — `/reload` reopens the exact same warm `session.jsonl` in milliseconds; mutating `<pi_bots>` on `/reload` triggers `collapseSystemMessages()` and busts the warm 200K–980K prefix cache (including immediately after deploying extension updates), whereas branch anchoring preserves the cache across `/reload`, `/resume_bot`, and `/tree` while delivering any offline/pre-reload changes once at the tail.
- **Suppress tail deltas for bot self-edits (`write`/`edit` on `MEMORY.md`, `bot_trigger`, `bot_manage`) via `tool_result` tracking:** Rejected — tail deltas preserve 100% of the cached prefix (~150–800 suffix tokens per edit), give the model authoritative replacement text over the frozen `<pi_bots>` header, and avoid path-aliasing, aborted-turn, concurrent-external-edit, and shared-trigger override-reversion staleness bugs while keeping all epoch state purely derived from the session branch.
- **Keep `<pi_bots>` frozen forever across `session_compact`:** Rejected — compaction already replaces conversation history with `<summary>` (forcing a fresh cache write on the next turn anyway), so refreshing `<pi_bots>` on compaction is free and prevents pre-compaction stale headers and re-emitted deltas from accumulating across epochs.
- **Return `{ message }` from `before_agent_start` instead of `pi.sendMessage(..., { triggerTurn: false })`:** Rejected — `{ message }` appends `<pi_bots_update>` *after* the user/trigger prompt rather than ahead of it; `pi.sendMessage(..., { triggerTurn: false })` during `before_agent_start` is flushed by Pi immediately before `agent.prompt(messages)`, giving natural context-before-prompt ordering while keeping the triggering user message last.

## Consequences

### Positive
- Mid-session edits to `MEMORY.md`, `_shared/MEMORY.md`, `INSTRUCTIONS.md`, `_shared/INSTRUCTIONS.md`, `bot.json`, `_shared/triggers.json`, and peer bots preserve byte-0 prompt prefixes across Gemini, Anthropic, OpenAI, and Bedrock, eliminating warm full-prefix cache misses while keeping live zero-reload updates.
- Zero separate on-disk epoch ledger: branch derivation is idempotent, crash-safe, survives `/reload`, `/resume_bot`, `/tree`, `context_edit`, and seamless `0.17.0 → 0.18.0` upgrades, and rolls back cleanly with no migration.
- Compaction starts every new cache epoch with an up-to-date `<pi_bots>` section and zero stale deltas.

### Negative
- Within an active epoch, `<pi_bots>` at message 0 reflects the epoch's starting snapshot until the next compaction, while newer edits live in hidden `<pi_bots_update>` tail messages.
- Each mid-session semantic edit spends a small suffix (~150–1,000 tokens for the changed sub-section only) on the next turn even when the bot itself performed the edit.

## Enforced by
- `packages/extensions/bots/extensions/bots/prompt.test.ts` (canonical trigger/CRLF invariance, `parseBotPromptSectionParts` round-trip with nested XML-tag prose, and `resolveBotPromptForTurn` coverage across brand-new, active-epoch, single-delivery, revert, legacy `0.17.0` upgrade, compaction, revert-before-compact kept-window, overflow `willRetry`, `context_edit`, and corrupt fallback cases).
- `packages/extensions/bots/extensions/bots/d1-core.test.ts` (real-Pi `AgentSessionRuntime` + `@earendil-works/pi-ai` `collapseSystemMessages` test proving byte-identical collapsed byte-0 system prompts and static tool declarations across mid-session edits, `bot_trigger`, `/reload`, `/tree`, `/resume_bot`, corrupt `bot.json`, and real `session.compact()` refresh).

## Source
- Related: 20260706-cache-optimization-extension, 20261207-preserve-parent-prompt-cache-on-btw-fork, 20261208-hand-off-live-bot-workers-across-reload
