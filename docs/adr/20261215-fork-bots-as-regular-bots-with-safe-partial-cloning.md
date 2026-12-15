# ADR: Fork bots as regular bots with safe partial cloning and in-tab kickoff

## Status
Accepted

## Area
bots

## Decided by
The user

## Context
Running a long multi-task orchestration inside an always-on `@doodledood/pi-bots` agent creates interference when a second parallel orchestration is needed or incoming triggers and messages interleave into the bot's single `session.jsonl`. Leaf `bot_session` workers cannot fill this gap because they run with `PI_BOT_WORKER=1` (no `<pi_bots>` instructions/memory, no bot rules, no `bot_session` orchestration tools, and only RPC console interaction). Manually creating a second bot via `bot_manage` is repetitive and error-prone: copying everything duplicates active `*-watches.json` files, standing bot-local schedules (such as morning briefs or backups), and temporary expiring `allow` rules (`expiresAt` per-thread opt-ins), while an identical `role` causes ambient routers (such as `slack-inbox.mjs`) to misroute traffic between the parent and the clone.

North Star check: directly removes daily multi-task orchestration friction for both the owner and outside Pi users installing `@doodledood/pi-bots` standalone, with no new runtime dependency or second session model.

## Decision
1. **Regular `Bot` with additive `forkedFrom` provenance:** A forked bot is a normal bot under `~/.pi/agent/bots/<id>/` with one optional additive field `forkedFrom?: string` in `bot.json` (validated via `assertValidBotId`, clearable via `bot_manage update` `forkedFrom: null` to promote a temporary fork to a standing bot). It keeps full bot capabilities (`bot_session`, `bot_trigger`, `bot_rule`, `bot_message`, `/resume_bot`, `/bots`) and retires via existing bot deletion (`/bots` delete or `bot_manage delete`), with `<pi_bots>` identity noting its parent so the bot knows where to fold durable learnings back on wrap-up.
2. **Safe partial cloning in one owning store operation (`store.forkBot`):** Runs under `_shared/state/.roster.lock` without acquiring `<source>/.lock` (so live running bots can be forked safely), staging all files into a dot-prefixed sibling directory (ignored by `listConfigsWithErrors`) and committing via atomic `renameSync` (cleaning up the staging directory on error and refusing any pre-existing destination path or symlink):
   - **Copies:** `cwd`, `model`, `thinking`, `inheritSharedRules`, `inheritSharedTriggers`, `INSTRUCTIONS.md`, `MEMORY.md` (replacing any `## Active` section body with the fork's focus while keeping durable facts and cold pointers intact; preserving files without `## Active` verbatim and prepending `## Active` only when a focus is given), regular files under `memory/**` (skipping symlinks and failing loud if depth `> 8` or file count `> 200` rather than silently truncating), and `rules.json` minus expired rules and minus expiring `allow` rules (`expiresAt`, while keeping all standing rules and all non-expired `ask`/`deny` guards). Refuses symlinks on copied top-level source files (`INSTRUCTIONS.md`, `MEMORY.md`, `rules.json`) and the source bot directory.
   - **Excludes:** `*-watches.json`, bot-local `triggers[]` and `triggers/*.mjs`, `inbox/`, `state/`, `.lock`, `session.jsonl`, and `session/workers/`.
   - **Starts fresh:** Creates a clean `session.jsonl` (not a copy of the source's live transcript) and scopes `role` to the fork's temporary focus so peer bots and ambient routers distinguish it from the source bot.
   - **Policy-widening guard with atomic commit verification:** When `bot_manage({ action: "fork" })` is invoked by an active bot with `allowSelfRuleEdit: false`, require owner confirmation (`confirmWideningChange`) whenever the forked bot's effective policy would widen beyond the caller (`inheritSharedRules: false`, `allowSelfRuleEdit: true`, looser `defaultEffect`, or copied `allow` rules), and pass the approved policy digest (`expectedPolicyDigest`) into `store.forkBot` so concurrent rule edits during approval fail closed inside the roster lock.
3. **Hybrid delivery — deterministic `/fork_bot` + in-tab self-tailoring kickoff + full tool/TUI parity:**
   - Expose `/fork_bot [source] [focus / tweaks]` (matching `/setup_bots` and `/resume_bot`), `bot_manage({ action: "fork", ... })`, and `f` in `/bots` (with a `fork:<source>` marker).
   - When `/fork_bot` runs from a **non-bot Pi tab**, create the fork deterministically and immediately switch that tab into `bp.session` via `ctx.switchSession(bp.session, { withSession })`. When focus or tweak instructions were supplied, send one kickoff prompt inside `withSession` (`nextCtx.sendUserMessage`) so the newly active forked bot applies any requested tweaks to itself live (via `<pi_bots_update>`, no `/reload`) and begins; with no focus, drop cleanly at the prompt at zero tokens.
   - When `/fork_bot` runs from an **active bot tab**, create the fork without calling `switchSession` (keeping the running bot's lock, triggers, inbox, and live workers online) and print `/resume_bot <id>`.

## Alternatives Considered
- **Quiet extra session lane inside the same bot (`<bot>/sessions/<lane>.jsonl`):** Avoids copying files and retirement cleanup, but shares one `MEMORY.md` (creating concurrent write and 4 KB hot-budget collisions), requires a second session-path and worker-supervisor model, and cannot arm its own task-scoped triggers or receive peer `bot_message` replies.
- **Pure LLM-driven `/fork-bot` skill (like `/setup_bots`):** Flexible for bespoke rewrites, but costs 15–45 s and LLM tokens on every fork, cannot enforce safe cloning invariants deterministically in code, and cannot auto-switch the current tab into the new bot (forcing a manual `/resume_bot` step).
- **Upgrading `bot_session` workers to inherit bot context:** Solves leaf-worker context gaps but not parallel multi-task orchestration, since workers cannot spawn/coordinate sub-workers or run in a full interactive Pi tab.
- **Force `inheritSharedTriggers: false` on forked bots:** Silences shared triggers but prevents a forked bot from immediately arming shared zero-token watch engines (`pr-watch`, `slack-watch`, `deploy-watch`, `soak-watch`), which are already silent no-ops until the fork writes its own `*-watches.json`.
- **Dedicated `/retire_bot` merge-and-cleanup command:** Adds new command surface before live use proves regular deletion plus `forkedFrom` prompt provenance is insufficient.

## Consequences

### Positive
- Parallel multi-task orchestrations start in one command with full bot brain, rules, worker orchestration, and optional task-scoped watches, while leaving the running source bot uninterrupted.
- Zero new runtime session mode: reuses existing bot locking, prompt caching, worker supervision, rules, triggers, and `INV-G4` `switchSession` safety unchanged.
- Exact cloning safety boundaries (no duplicated watches, no duplicated standing schedules, no leaked expiring `allow` rules, no symlink traversal) hold deterministically for both owner commands and bot-initiated forks.

### Negative
- Forked bots appear in the fleet roster until deleted; forgetting to delete old temporary forks adds visual clutter in `/bots` and peer rosters (mitigated by `fork:<source>` labeling and scoped `role`).
- Because `INSTRUCTIONS.md`, `MEMORY.md`, and `memory/*` are snapshotted at fork time, later edits on the source bot do not sync automatically into an open fork, and durable fork learnings must be merged back before deleting the fork.

## Enforced by
- `packages/extensions/bots/extensions/bots/store.test.ts` (safe partial cloning while source is locked, expiring `allow` rule filtering, `*-watches.json`/bot-local trigger/symlink exclusion, `## Active` reset vs verbatim preservation, unique id/name derivation, partial-failure cleanup, and `forkedFrom: null` promotion).
- `packages/extensions/bots/extensions/bots/rules.test.ts` (`isForkPolicyWidening` across shared detachment, `allowSelfRuleEdit`, looser defaults, extra `allow` rules, and non-widening self-fork).
- `packages/extensions/bots/extensions/bots/prompt.test.ts` (`forkedFrom` identity rendering, `parseBotPromptSectionParts` round-trip, and single `identity` tail delta on promotion).
- `packages/extensions/bots/extensions/bots/d1-core.test.ts` (real-Pi end-to-end `/fork_bot` non-bot auto-switch + kickoff, empty-focus zero-token switch, active-bot stay-online + `/resume_bot` notice, and `bot_manage` `fork` widening guard/list/promote).
- `packages/extensions/bots/extensions/bots/ui.test.ts` (`/bots` `fork:<source>` rendering + `f fork` dispatch at 60/100/140 cols, and active vs non-bot `fork_bot` panel actions).

## Source
- Session: 2026-12-15 figure-out investigation
- Related: 20261208-use-in-tab-rpc-worker-console-overlay, 20261210-freeze-bot-system-prompt-with-tail-deltas
