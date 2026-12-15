---
kind: extension
covers: packages/extensions/bots
---
# Bots

Self-contained autonomous local Pi bots: each bot lives under `~/.pi/agent/bots/<id>/` with one
ongoing `session.jsonl`, local instructions and memory, flexible `allow`/`ask`/`deny` rules,
in-process crons and zero-token deterministic shell or MCP `.mjs` triggers, two-way bot-to-bot
messaging via `inbox/`, and managed persisted Pi worker sessions (`bot_session`).

## How a user reaches it

- `/setup_bots [focus]` to launch the interactive agentic onboarding flow backed by bundled `templates/README.md`.
- `/resume_bot [name|id]` to open or switch into a bot's ongoing session (opens a picker when omitted).
- `/fork_bot [source] [focus / tweaks]` to safely clone an existing bot into an isolated temporary bot (auto-switching from non-bot tabs with optional self-tailoring kickoff; leaving active bot tabs uninterrupted).
- `/bots` to browse the fleet, launch guided setup (`g`), inspect triggers/workers/rules, create, fork (`f`), or delete bots, and open sessions.
- Five schema-enforcing tools: `bot_manage`, `bot_trigger`, `bot_rule`, `bot_message`, and `bot_session`.

## Scenarios

### tests
Run: `npm run test --workspace @doodledood/pi-bots`
Proves: the package works standalone (zero dependency on other `pi-plugins` packages) and with
`pi-mcp-adapter` across isolated temp `PI_CODING_AGENT_DIR` fixtures and scripted fake models:
- Store, single-owner locks (PID + `ps lstart` + `instanceId`, atomic same-PID `transferFrom`
  across `/reload`, stale reclaim, protocol checks),
  cache-stable frozen `<pi_bots>` system prompt (branch-anchored across turns, `/reload`,
  `/resume_bot`, and `/tree`, with canonical sorted `### Active Triggers`, zero volatile runtime
  state, static `bot_*` tool declarations, changed-section-only hidden `<pi_bots_update>` tail
  deltas delivered at most once with empty/cleared markers, fail-loud corrupt-file recovery,
  legacy `0.17.0` upgrade compatibility, and clean refresh on `session_compact`), editable
  `_shared/INSTRUCTIONS.md`, `bot_manage` CRUD & `fork` (including safe partial cloning while
  source is locked, `## Active` reset, symlink-skipping `memory/**` copy, expiring `allow` rule
  stripping, `forkedFrom` provenance & promotion via `forkedFrom: null`, policy-widening guard,
  and safe self-deletion), `/resume_bot` picker/switch, `/fork_bot` (non-bot auto-switch +
  optional self-tailoring kickoff vs active-bot stay-online), `/bots` `f` fork flow & `fork:<source>`
  rendering, and quiet statusline badge.
- Rule engine (`<bot>/rules.json` over `_shared/rules.json`, `defaultEffect` allow/ask/deny,
  `allowSelfRuleEdit` false vs true, zero double-prompting with `pi-mcp-adapter`, zero interference
  in non-bot sessions).
- In-process crons/intervals/one-shots, single-flight shell (`exit`/`changed`) and `.mjs` MCP
  triggers (`usage` single-line validation/CRUD, `outputGuard` spill files, `origin: "script"`
  policy, live reload, bounded self-healing exponential backoff `15m → 30m → 60m` cap preserving
  `pausedForErrors: true`, wake-from-sleep prompt recovery probe, manual `bot_trigger update` and
  on-disk state reset re-arming, one-shot terminal pause, honest `[backoff: ...]`/`[paused: ...]`
  status in `bot_trigger list` and `/bots`, bundled `templates/triggers.example.json` schema
  checks), and two-way bot-to-bot messaging (`inbox/` atomic claims, live & offline catch-up, no
  hop cutoff).
- Managed persisted Pi RPC worker sessions (`bot_session`: `start`, `send`, `respond`, `list`,
  `read`, `abort`, `stop`, `resume`, `delete`, `done`/`needs_input`/`problem`/`paused`/`quiet`
  relays, live `/reload` worker handoff via `Symbol.for("pi-bots:reload-handoff")` preserving
  identical OS PIDs, lossless mid-reload event buffering + UTF-8 framing, rapid double-reload
  preservation, ~15s `.unref()` safety fallback timer running `stopAll()` when unreclaimed,
  shutdown/crash `interrupted` state recording with once-per-interruption `session_start`
  surfacing, delivery-failure rollback, clear-on-resume/stop/delete, deferred self-delete on
  reload stopping workers immediately, 30m idle auto-stop keeping
  `working`/`waiting_input`/console-attached workers live, 3d stale non-live auto-unlink, clean
  shutdown, and strict `.jsonl` preservation on disk).
- Live in-tab worker console overlay (`worker-console.ts`) wired directly to `WorkerSupervisor`
  (fake + real `pi --mode rpc` delta streaming, `get_messages` hydration, steer/follow-up/dequeue,
  native dialog answering, explicit `Ctrl+X` abort, `Esc` returning to the bot without aborting,
  lazy-resume for stopped and interrupted workers, read-only live-tail + offline normalization for
  unowned/non-bot tabs, watch-vs-drive concurrency handback, serialized overlay-hide background
  approval coordination, clean UI teardown across `/reload` without killing the underlying worker
  process while forwarding held dialogs to the new closure, and clean teardown on
  `stopAll()`/`session_shutdown`).
- Unified active/needs-input/interrupted/idle worker session status across the 42-cell-bounded
  footer badge and all `/bots` surfaces (list header, bot row, triggers `usage` rendering,
  active-first `Workers` tab with `w`/`a`/`x`/`u` shortcuts including marking interrupted workers
  stopped, target-named worker unlink confirmation, stale-worker filtering, and bot delete
  confirmation), plus directory-wide static scans enforcing standalone operation, zero daemon/tab
  spawners, native mouse routing, and single-writer worker safety.
- `/bots` and worker console interactive TUI overlays render cleanly at 60, 100, and 140 columns
  with real ANSI paint and target-named delete confirmation.

### types
Run: `npm run typecheck --workspace @doodledood/pi-bots`
Proves: the package compiles with no TypeScript errors.

## Gotchas

- `test/run.mjs` isolates `TMPDIR` per run and removes it on exit; run a single test file from
  `packages/extensions/bots` via `node test/run.mjs extensions/bots/<file>.test.ts`.
- All tests use scripted fake providers and fake `pi-mcp-adapter` event listeners — zero network
  and zero paid API calls.
