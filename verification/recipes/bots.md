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

- `/resume_bot [name|id]` to open or switch into a bot's ongoing session (opens a picker when omitted).
- `/bots` to browse the fleet, inspect triggers/workers/rules, create or delete bots, and open sessions.
- Five schema-enforcing tools: `bot_manage`, `bot_trigger`, `bot_rule`, `bot_message`, and `bot_session`.

## Scenarios

### tests
Run: `npm run test --workspace @doodledood/pi-bots`
Proves: the package works standalone (zero dependency on other `pi-plugins` packages) and with
`pi-mcp-adapter` across isolated temp `PI_CODING_AGENT_DIR` fixtures and scripted fake models:
- Store, single-owner locks (PID + `ps lstart` + `instanceId`, stale reclaim, protocol checks),
  cache-safe static base prompt, editable `_shared/INSTRUCTIONS.md`, `bot_manage` CRUD (including
  safe self-deletion), `/resume_bot` picker/switch, and quiet statusline badge.
- Rule engine (`<bot>/rules.json` over `_shared/rules.json`, `defaultEffect` allow/ask/deny,
  `allowSelfRuleEdit` false vs true, zero double-prompting with `pi-mcp-adapter`, zero interference
  in non-bot sessions).
- In-process crons/intervals/one-shots, single-flight shell (`exit`/`changed`) and `.mjs` MCP
  triggers (`outputGuard` spill files, `origin: "script"` policy, live reload, error backoff), and
  two-way bot-to-bot messaging (`inbox/` atomic claims, live & offline catch-up, no hop cutoff).
- Managed persisted Pi RPC worker sessions (`bot_session`: `start`, `send`, `respond`, `list`,
  `read`, `abort`, `stop`, `resume`, `done`/`needs_input`/`problem`/`paused`/`quiet` relays, clean
  shutdown).
- `/bots` interactive TUI overlay renders cleanly at 60, 100, and 140 columns with target-named
  delete confirmation.
Line: 3.1 s on darwin-arm64-12cpu

### types
Run: `npm run typecheck --workspace @doodledood/pi-bots`
Proves: the package compiles with no TypeScript errors.
Line: 3.1 s on darwin-arm64-12cpu

## Gotchas

- `test/run.mjs` isolates `TMPDIR` per run and removes it on exit; run a single test file from
  `packages/extensions/bots` via `node test/run.mjs extensions/bots/<file>.test.ts`.
- All tests use scripted fake providers and fake `pi-mcp-adapter` event listeners — zero network
  and zero paid API calls.
