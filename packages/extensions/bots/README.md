# @doodledood/pi-bots

Self-contained autonomous local Pi bots: each bot is a local folder under `~/.pi/agent/bots/<id>/` paired with one ongoing Pi session (`session.jsonl`). Open a bot with `/resume_bot` to make it active in that Pi tab — no background daemon, no database, and no dependency on any other extension in `pi-plugins`.

While a bot's Pi tab is open, it runs its own crons and deterministic zero-token triggers (shell commands or `.mjs` scripts calling your `pi-mcp-adapter` MCP tools directly in-process), exchanges two-way messages with peer bots over atomic `inbox/` files, enforces flexible `allow`/`ask`/`deny` rules, and spins up proper persisted Pi worker sessions (`bot_session`) that notify it on `done`, `needs_input`, `problem`, `paused`, and `quiet` events.

## Install

Local clone:

```bash
pi install /absolute/path/to/pi-plugins/packages/extensions/bots
```

npm (after publication):

```bash
pi install npm:@doodledood/pi-bots
```

Only this extension from the Git bundle, in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "git:github.com/doodledood/pi-plugins@main",
      "extensions": ["packages/extensions/bots/extensions/bots/index.ts"],
      "skills": [],
      "prompts": [],
      "themes": []
    }
  ]
}
```

Prime Agent (deliberately ref-less so `prime-agent package update` keeps tracking `main`):

```json
{
  "packages": [
    {
      "source": "git:github.com/doodledood/pi-plugins",
      "extensions": ["packages/extensions/bots/extensions/bots/index.ts"],
      "skills": [],
      "prompts": [],
      "themes": []
    }
  ]
}
```

## Commands

| Command | What it does |
| --- | --- |
| `/setup_bots [focus]` | Launches an interactive agentic onboarding flow backed by the bundled [`templates/README.md`](templates/README.md) guide: inspects your environment safely, interviews you to whatever depth you want, proposes tailored bots, crons, bundled zero-token triggers, and new custom watchers, and builds only what you approve (works for both first-time setup and expanding an existing fleet). |
| `/resume_bot [name\|id]` | Switch the current Pi session into that bot's ongoing `session.jsonl` (and working directory). Opens an interactive picker when called with no argument or an ambiguous query. |
| `/fork_bot [source] [focus / tweaks]` | Clone an existing bot into an isolated temporary bot for parallel multi-task orchestration without duplicating `*-watches.json`, standing bot-local triggers, or temporary expiring (`expiresAt`) `allow` rules. Copies `cwd`, `model`, `thinking`, `inheritSharedRules`, `inheritSharedTriggers`, `INSTRUCTIONS.md`, `MEMORY.md` (with `## Active` reset for the fork's focus), `memory/**` (skipping symlinks), and standing `rules.json`, starts a fresh `session.jsonl`, and records `forkedFrom` provenance. From a non-bot Pi tab, auto-switches straight into the new fork (and kicks off a self-tailoring first turn when focus/tweaks are supplied; zero tokens when omitted); from an active bot tab, leaves the active bot running and prints `/resume_bot <id>`. |
| `/bots` | Interactive TUI panel to browse all bots (including `fork:<source>` badges), launch guided setup (`g`), inspect online/offline state, active/idle worker sessions, effective triggers (bot + shared), and rules, create, fork (`f`), or edit bots, open a live in-tab worker console overlay (without turning off the bot), abort/stop owned workers (`a`/`x`), unlink finished workers (`u` with target-named confirmation while keeping `.jsonl` files on disk), manage shared rules and triggers, and delete bots (with target-named confirmation). |

In an active bot session, Pi's status bar shows a quiet badge (`bot:<name>`, plus clear live worker session counts such as `2 active`, `2 active (1 input)`, `1 interrupted`, or `1 idle`, and paused-trigger alerts `<N> paused` when non-zero — bounded within 42 cells so `simple-statusline` never clips counts). Non-bot Pi sessions are completely untouched: no bot system prompt, no rule checks, no status badge, and no MCP approval interception.

### Live in-tab worker console

Press `w` on any bot in `/bots` (or open its `Workers` tab) and hit `Enter` on a worker to open the **Worker Console Overlay** right inside the current Pi tab — never calling `switchSession`, so the bot keeps its lock, triggers, inbox watcher, LLM turns, and sibling workers running continuously.

- **Owned live worker:** Hydrates history via RPC `get_messages` plus in-flight streaming deltas, shows live parent-bot status in the header, and supports `Enter` (prompt/steer, or answer `input`/`editor` dialogs directly), `Alt+Enter` (follow-up), `Alt+Up` (dequeue), `Enter` on empty prompt / `Ctrl+R` (answer pending worker dialog via Pi's native UI), `Ctrl+X` (explicit abort), `Ctrl+O` (expand/collapse tool output), wheel/`PgUp`/`PgDn` scrolling, and `Esc` (return to the bot without aborting or stopping the worker). While passively watching, `needs_input` is held for owner first-dibs (flushed to the bot on close if unanswered) while `done`/`problem`/`paused` flow normally; once you intervene, competing `bot_session` mutations on that worker are rejected with an owner-interacting notice and the bot receives one handback summary when you close. Background bot approval prompts automatically hide and restore the overlay cleanly.
- **Owned stopped/interrupted/errored worker:** Displays the persisted `.jsonl` transcript immediately without spawning a process (with an `○ interrupted` warning header when interrupted by a tab exit, session switch, or crash); typing a message lazily resumes the worker on the same `.jsonl` and clears the interrupted state.
- **Unowned worker (opened from another bot tab or a non-bot tab):** Opens strictly read-only (with lightweight live `.jsonl` tailing when the owning bot is active in another tab) so two processes never write the same `.jsonl`.

## Tools (full owner/bot parity)

Every setup and lifecycle action available in `/bots` is also exposed to bots through five schema-enforcing tools — so an autonomous `builder` bot can spin up, configure, wire triggers for, message, and delete specialist bots on its own:

- **`bot_manage`** (`list | get | create | fork | update | delete`) — validates schemas, IDs, and case-insensitive uniqueness across all bots' `id` and `name`, initializes `bot.json` (with `inheritSharedRules` and `inheritSharedTriggers` defaulting to `true` and `triggers: []`), `INSTRUCTIONS.md`, `MEMORY.md`, and a valid Pi v3 `session.jsonl` with the configured `cwd`, safely forks live or offline bots (`action: "fork"`, recording optional `forkedFrom` provenance clearable via `forkedFrom: null` on `update` and gating policy-widening forks when `allowSelfRuleEdit: false`), and refuses to delete a bot locked by another live Pi session.
- **`bot_trigger`** (`list | add | update | remove | run_now`) — manages 5-field `cron`, `interval`, `once`, deterministic shell `command` (`exit` / `changed` SHA-256), and `.mjs` `script` triggers (with optional single-line `usage` descriptions shown in `<pi_bots>` `### Active Triggers` and `/bots`, `ctx.mcp.call`, `ctx.sendToBot`, `ctx.listBots`, `ctx.botsRoot`, `ctx.manual`/`ctx.force`, native ESM live hot-reload, and optional `fleetLease: true` single-runner failover across open bots) on either `scope: "bot"` (default; bot-local triggers and overrides in `bot.json`) or `scope: "shared"` (`_shared/triggers.json`, live-inherited by every bot unless `inheritSharedTriggers: false`). Reloads live timers immediately (and within 1 second across other open tabs when `bot.json` or `_shared/triggers.json` changes on disk); `run_now` runs any effective trigger (including inherited shared triggers) on the active bot.
  - **Self-healing error backoff & honest status:** When a recurring trigger (`cron`, `interval`, `command`, or `script`) reaches `pauseAfterErrors` consecutive errors (default `5`), it keeps `pausedForErrors: true` (so external health monitors and the bundled `slack-core.mjs` watch-health safety net see the outage) and enters bounded exponential auto-probe backoff, notifying once on entry without per-retry spam: fast interval triggers (`intervalMs * 4 < 15m`) adapt starting at `max(intervalMs * 4, 2m)` through `2m` → `5m` → `15m` → `60m` cap (so a 25s interactive poller recovers in 2 minutes instead of a 15-minute blackout), while slower interval triggers (`>= 3m45s`) and `cron` triggers keep `max(intervalMs, 15m)` → `30m` → `60m` cap. For `fleetLease: true` triggers, outage-episode LLM wakes are deduplicated across the fleet via `_shared/state/lease-<id>.meta.json` (`lastHealthyAt`, `lastBackoffAlertAt`, `lastBackoffAlertBotId`) so peer bots still fail over and back off locally without triggering duplicate LLM wakes until any bot completes a healthy run. The first healthy probe (`woke` or quiet `skipped`) self-heals completely — resetting `errorStreak: 0`, `pausedForErrors: false`, clearing `backoffAttempt`/`nextRetryAt`, resuming normal cadence immediately, and emitting one concise info recovery notice. On laptop wake from sleep (`sleepJumpMs`), backing-off recurring triggers schedule a prompt recovery probe (`<= 5s`) instead of waiting out the backoff window; manual `bot_trigger update` (bot or shared scope) or resetting `state/trigger-<id>.json` on disk also clears backoff and re-arms immediately. One-shot `once` triggers stay permanently paused without retries after `pauseAfterErrors`. Both `bot_trigger list` (bot and shared scopes) and `/bots` display `[backoff: N errors, retry in Xm]` (or `[paused: N errors]` for one-shots) whenever `pausedForErrors` is true rather than plain `[enabled]`/`on`.
- **`bot_rule`** (`list | add | remove | propose | set_policy`) — manages `allow` / `ask` / `deny` rules (including optional ISO-8601 UTC `expiresAt` temporary rules) plus `defaultEffect` and `allowSelfRuleEdit` on both per-bot and `_shared` scopes.
- **`bot_message`** (`{ to, message, replyTo? }`) — sends atomic messages to any peer bot's `inbox/` (delivered live if open, or queued in chronological order until opened). No artificial hop limit or cooldown; loop etiquette lives in editable `_shared/INSTRUCTIONS.md`.
- **`bot_session`** (`start | send | respond | list | read | abort | stop | resume | delete`) — spawns and orchestrates real persisted `pi --mode rpc --session` worker sessions stored as sidecar sessions under `<bot>/session/workers/<workerId>.jsonl` (so session-tree cost accounting such as `simple-statusline` counts worker spend automatically). Streams `done`, `needs_input` (including `ask_user_question` dialogs), `problem`, `paused`, and `quiet` events back to the bot, and manages worker lifecycle automatically:
  - **Seamless `/reload` handoff:** Running `/reload` inside an active bot tab keeps all live `bot_session` worker processes running uninterrupted (same OS PID, zero abort, zero lost tokens, zero `interrupted` notice). During the reload window, live child processes and `<bot>/.lock` are parked on `globalThis[Symbol.for("pi-bots:reload-handoff")]` keyed by `(agentDir, botId, sessionFile)`, any open worker console overlay closes cleanly without killing the worker, and in-flight RPC events (`done`, `needs_input`, `problem`, exit) are buffered losslessly in memory and delivered to the freshly loaded extension closure on `session_start`. If the reloaded session does not reclaim the bundle within ~15s (for example if `@doodledood/pi-bots` was disabled before `/reload` or reload failed), a `.unref()` safety fallback timer cleanly runs `stopAll()`, terminates the parked children, marks active `working`/`waiting_input` workers `interrupted`, and releases `.lock` so zero orphan processes leak. Real shutdowns (tab exit, `/new`, session switch) and deferred self-deletion (`bot_manage delete`) always stop workers immediately.
  - **Shutdown / crash interruption recovery:** If a bot closes, switches away, crashes, or fails to reclaim a `/reload` handoff while workers are actively `working` or `waiting_input`, those workers are recorded with `status: "interrupted"` (distinct from `idle` or intentionally `stopped` workers). On the next `session_start`, unnotified interrupted workers surface **once** via a UI warning notice and a single concise startup notification to the bot (never blind-resuming work and never re-spamming across subsequent turns or reloads), stand out across `bot_session list`, `/bots` (with `x` to mark stopped, `u` to unlink, or `Enter` to view/resume), the worker console, and the status badge, and clear once resumed, manually stopped, or unlinked.
  - **Idle auto-stop (30 min default):** After a worker stays `idle` for 30 minutes (and is not open in the worker console overlay), its child RPC process stops automatically to free RAM and its record transitions silently to `status: "stopped"` while keeping both the `workers.json` record and `.jsonl` file intact for `resume`. `working` and `waiting_input` workers are never auto-stopped. (Live child processes in `error` state also stop after 30 minutes while keeping `status: "error"` and `lastError`.)
  - **Stale record auto-unlink (3 days default):** Non-live (`stopped`, `interrupted`, and `error`) records older than 3 days automatically unlink from `workers.json` on active-bot startup, periodic sweeps, `bot_session list`, and registry writes, and are filtered read-only from `/bots` for offline or other-tab bots (without mutating another session's registry) so worker lists stay bounded.
  - **Explicit `delete` (unlink-only):** `bot_session({ action: "delete", workerId })` stops an `idle` (or live `error`) child process if running, refuses `working`, `waiting_input`, or console-attached workers until explicitly stopped/closed, removes the entry from `workers.json`, and reports the preserved `.jsonl` file path.
  - **`.jsonl` preservation guarantee:** Worker lifecycle cleanup — parent shutdown, idle auto-stop, stale auto-unlink, `bot_session stop`, `bot_session delete`, and `/bots` worker unlink (`u`) — **never deletes `<bot>/session/workers/<workerId>.jsonl` files on disk**; transcripts remain intact for history, manual inspection, and session-tree cost accounting.

## Local files and environment variables

All state lives under `$PI_CODING_AGENT_DIR/bots/` (default `~/.pi/agent/bots/`):

- **`PI_CODING_AGENT_DIR`** — overrides the base Pi agent directory (default `~/.pi/agent`).
- **`PI_BOT_WORKER=1`** — set automatically by `bot_session` on spawned child Pi RPC worker processes so workers run as normal Pi sessions without re-registering top-level bot commands, tools, or background loops.

```text
~/.pi/agent/bots/
  _shared/
    INSTRUCTIONS.md          # Editable default shared guidance (seed includes non-exclusive
                             # bot_session + /figure-out / /auto defaults when manifest-dev exists)
    rules.json               # Shared baseline policy (defaultEffect, allowSelfRuleEdit, rules[])
    MEMORY.md                # Durable shared facts across all bots (auto-injected into prompt)
    triggers.json            # Optional JSON array of BotTrigger specs live-inherited by all bots
                             # (unless a bot sets inheritSharedTriggers: false or overrides by id)
  <bot-id>/
    bot.json                 # Schema-validated bot metadata and bot-local triggers[] (schemaVersion: 1)
    INSTRUCTIONS.md          # Bot-specific responsibilities and operating guidance
    MEMORY.md                # Bot-specific durable memory (auto-injected; optional memory/*.md read on demand)
    rules.json               # Optional per-bot rule overrides (evaluated before _shared/rules.json)
    triggers/*.mjs           # Optional custom deterministic JS trigger scripts
    inbox/*.json             # Atomic message envelopes from peer bots or interactive sessions
    state/*.json             # Persisted trigger cursors, hashes, bounded history, worker registry
    .lock                    # Single-owner PID + start-time + instance lock while open
    session.jsonl            # This bot's one ongoing Pi session
    session/workers/*.jsonl  # Persisted sidecar Pi sessions spawned via bot_session
```

Changes to `INSTRUCTIONS.md`, `_shared/INSTRUCTIONS.md`, `MEMORY.md`, `_shared/MEMORY.md`, `bot.json` (`name`, `role`, `model`, `thinking`, `inheritSharedTriggers`, `triggers`), `_shared/triggers.json`, `rules.json`, `.mjs` triggers, or the peer bot roster are picked up automatically without `/reload` (including when a bot edits itself; `_shared/triggers.json` edits reload across every open bot tab within 1 second). Relative `scriptPath` entries resolve against `<bot>/triggers/` for bot-local triggers and `_shared/` for shared triggers (absolute paths work for both). Active bots receive a compact, canonically sorted `### Active Triggers` section inside `<pi_bots>` listing enabled effective triggers (`- \`<id>\` (<shared|bot>): <usage or name>`, bot triggers before shared, sorted by ASCII ID, omitted when zero enabled triggers exist) with zero volatile runtime state (no timestamps, next-run times, PIDs, or error counts).

**Prompt-cache prefix stability:** Once `<pi_bots>` is recorded on a bot session's active branch, `@doodledood/pi-bots` keeps `event.systemPromptOptions.sections.pi_bots` **frozen byte-for-byte** across turns, `/reload`, `/resume_bot`, and `/tree` navigation (and keeps all five `bot_*` tool declarations static) so provider prompt caches — including Gemini, Bedrock, Anthropic, and OpenAI transports that collapse mid-conversation system messages into byte 0 — stay warm instead of busting on every `MEMORY.md` or `bot_trigger` edit. Any mid-session disk change to identity, active triggers, fleet roster, instructions, or memory is delivered **once** as a hidden (`display: false`) tail `custom_message` (`<pi_bots_update>`, `customType: "pi-bots-context-update"`) containing only the changed sub-section(s) immediately ahead of the next turn's prompt, with per-section hashes persisted in `details` so unchanged turns never re-inject deltas. On `session_compact`, the first post-compaction turn refreshes `<pi_bots>` cleanly to the latest disk state and resets the delta baseline with zero stale deltas. Changing `cwd` applies immediately to new `bot_session` workers and triggers, and takes effect for the active tab's built-in file/shell tools on the next `/resume_bot` or `/reload`.

Single-instance guarantee: opening a bot acquires an atomic link-published `<bot-id>/.lock` (`pid` + process start time + instance ID). Only one active Pi session per bot can run at a time on a machine; stale locks from crashed processes are reclaimed automatically, while a second live tab is refused cleanly so two tabs never race on `session.jsonl` or duplicate triggers. Every `/resume_bot <name|id>` always resumes that bot's single continuous `session.jsonl`.

## Rules & autonomy

Rules live solely in `_shared/rules.json` and optional per-bot `<id>/rules.json`, evaluated in order (per-bot rules → `_shared` rules when `inheritSharedRules: true` → `defaultEffect`). Unscoped `allow`/`ask` rules (including rules saved by choosing `"Always allow"` in an approval prompt) never shadow stricter argument-scoped (`match`) `ask`/`deny` guards on the same or overlapping tool — both on insertion (`addRule` places unscoped `allow`/`ask` rules after overlapping stricter `match` guards) and at evaluation time across bot and shared scopes. Choosing `"Always allow for this bot"` or `"Always allow for all bots"` in an approval prompt also requires an explicit confirmation naming any existing unscoped `ask`/`deny` guardrail rule(s) it would override (while prompts from `defaultEffect: "ask"` stay one-click).

- **Fresh-install defaults:** `defaultEffect: "allow"` and `allowSelfRuleEdit: false`. Bots run autonomously out of the box without constant nagging, while any `ask` or `deny` rule you add holds against silent self-widening (widening rules or disabling `inheritSharedRules` prompts you inline, and direct `write`/`edit` to `rules.json` is blocked).
- **Full autonomy:** Set `allowSelfRuleEdit: true` on `_shared/rules.json` or a trusted bot (such as a `builder` bot) via `/bots` or `bot_rule` so it can edit rules and policies without prompting.
- **Strict mode:** Set `defaultEffect: "ask"` or `"deny"` on a bot and add scoped `allow` rules (for example `mcp:slack/slack_read_*` or `bash` with `match: "git status*"`).
- **Temporary auto-expiring rules (`expiresAt`):** Any rule in `bot_rule` (`add` or `propose`) or `rules.json` may carry an optional ISO-8601 UTC `expiresAt` timestamp (for example a 24-hour scoped opt-in). Once `expiresAt` passes, the rule immediately stops matching, is hidden from `bot_rule list` and `/bots`, and is pruned automatically on the next rule write. Active expiring rules show `[exp YYYY-MM-DD HH:MMZ]` in `/bots`.
- **Trigger MCP calls (`origin: "script"`):** Background `.mjs` trigger calls to `ctx.mcp.call(...)` respect the exact same rule engine: `allow` runs silently, `deny` fails with the rule reason, and `ask` fails closed with an actionable error naming the rule to allow (never blocking a background timer on an interactive modal).

## Optional integrations

- **Bundled fleet templates & guided onboarding (`templates/`):** Ships right inside this package with hot/cold playbooks and memory skeletons, ask-first Slack safety rules, 3-lane Slack inbox digest (`now`/`digest`/`log`) with `slack-core.mjs` watch-health failover (automatically lifting watch suppression whenever a watching bot is offline, in error backoff, or stale `>20m`), small-model pre-filtered Slack watches, optional Slack Workflow Webhook push notifications & audit log (`bot-notify.mjs` + `bot-slack-notify.ts`), GitHub PR watcher + stacked-PR safe merger, morning brief, weekly calibration & cost/redundancy retro + daily spike tripwire, memory prune + instruction size tripwire, watch health CLI, and an interactive consultative onboarding runbook. Run `/setup_bots` (or press `g` in `/bots`, or read [`templates/README.md`](templates/README.md)) to adapt a fleet to your stack — as light or deep as you want.
- **[pi-mcp-adapter](https://github.com/nicobailon/pi-mcp-adapter):** Enables zero-token `ctx.mcp.call(tool, args, server?)` inside `.mjs` triggers (through `pi-mcp-adapter:runtime-tool-call:v1`) and single-evaluation MCP rule brokering (`pi-mcp-adapter:tool-approval-request`). Without `pi-mcp-adapter`, everything else — bots, crons, shell triggers, rules on built-in tools, bot-to-bot messaging, and `bot_session` — works standalone.
- **`manifest-dev`:** Editable `_shared/INSTRUCTIONS.md` recommends starting heavy coding/research `bot_session` runs with `/figure-out` or `/auto` *when `manifest-dev` is available*. This is an editable, non-exclusive default: bots remain free to use other session platforms or tools whenever instructed or appropriate.
- **Coexistence with `slack-companion`:** `@doodledood/pi-bots` has zero coupling to `slack-companion`. If you install both packages and attach a custom Slack watcher trigger to a bot, avoid watching the same Slack thread in `slack-companion` at the same time so both do not reply to the same message.

## Deterministic trigger recipes

### 1. Shell `changed` watcher (zero tokens while output is unchanged)

Add via `bot_trigger`:

```json
{
  "action": "add",
  "id": "watch-prs",
  "kind": "command",
  "intervalMs": 300000,
  "mode": "changed",
  "command": "gh pr list --state open --json number,title,reviewDecision",
  "prompt": "Open PR status changed — check whether any PR needs attention:"
}
```

Runs `gh pr list` every 5 minutes, hashes trimmed stdout with SHA-256, and wakes the bot **only** when the output changes.

### 2. Zero-token `.mjs` MCP channel/thread watcher (no webhooks, no Slack App)

Save to `~/.pi/agent/bots/<bot-id>/triggers/watch-channel.mjs` (requires `pi-mcp-adapter` with a Slack MCP server configured; if your bot uses `defaultEffect: "ask"`, add an `allow` rule for `mcp:slack/slack_read_channel`):

```js
// Polls a Slack channel every minute at zero LLM tokens and wakes the bot only on new messages.
export default async function (ctx) {
  const channelId = "C0123456789";
  const args = { channel_id: channelId, limit: 20 };
  if (ctx.state.lastCursor) args.oldest = ctx.state.lastCursor;

  const raw = await ctx.mcp.call("slack_read_channel", args, "slack");
  const timestamps = [...raw.matchAll(/\b(\d{10}\.\d{6})\b/g)].map((m) => m[1]);
  const newest = timestamps.sort().at(-1);
  if (!newest || newest === ctx.state.lastCursor) return;

  ctx.saveState({ ...ctx.state, lastCursor: newest });
  ctx.emit(`New activity in Slack channel ${channelId} (up to ts ${newest}):\n\n${raw}`);
}
```

Register it with `bot_trigger`:

```json
{
  "action": "add",
  "id": "slack-channel",
  "kind": "script",
  "intervalMs": 60000,
  "scriptPath": "watch-channel.mjs",
  "prompt": "Review new channel messages and respond if they belong to your responsibilities."
}
```

Edits to `watch-channel.mjs` (or sibling `.mjs` files in the same directory) take effect automatically on the next tick via a `?t=<token>` cache-buster. Because Node's ESM loader caches bare static `import ... from "./helper.mjs"` paths for the lifetime of the process, multi-file triggers that want live hot-reload across helper edits should import sibling `.mjs` helpers dynamically while propagating `?t=` from `import.meta.url` (for example `const bust = new URL(import.meta.url).searchParams.get("t"); const helper = await import(\`./helper.mjs\${bust ? \`?t=\${bust}\` : ""}\`);`), or run `/reload`. Manual `run_now` executions pass `ctx.manual = true` and `ctx.force = true` so scripts with internal poll cooldowns can bypass them on demand.

## Verify

```bash
npm run typecheck --workspace @doodledood/pi-bots
npm run test --workspace @doodledood/pi-bots
```

Or through the repository verification harness:

```bash
scripts/verify drive bots
```

All tests run locally in isolated temporary directories with scripted fake models and fake MCP event listeners — zero network calls and zero API spend.

## Uninstall

Remove the package the way you installed it (`pi remove <source>`, or delete its entry from `~/.pi/agent/settings.json`). Your local bot definitions and sessions remain untouched under `~/.pi/agent/bots/` until you delete that folder explicitly.
