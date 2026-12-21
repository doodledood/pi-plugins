# Fleet Operations Reference (Cold)

<!-- Setup agent: copy to ~/.pi/agent/bots/_shared/memory/fleet-ops.md, replace D_YOUR_SELF_DM_CHANNEL_ID
     (or delete Slack/PR sections the user does not use), and remove this comment. -->

Read on demand when changing fleet work mode, adding/removing watches, muting Slack threads, checking Slack logs, configuring Slack Workflow Webhook push notifications, configuring the morning brief or calibration & cost retro, checking fleet watch health, designing triggers, or creating/retiring bots.

## Fleet work mode (`_shared/mode.json`)

- Single authoritative file: `~/.pi/agent/bots/_shared/mode.json` (parsed and written via `_shared/fleet-mode.mjs`; missing, invalid, or past-`until` files deterministically auto-expire back to `normal`).
- **Schema:**
  ```json
  {
    "mode": "normal | focus | weekend | sick | vacation | custom",
    "notify": "all | p0_only | silent",
    "outbound": "normal | ooo_facts | silent",
    "execution": "normal | stage_only | frozen",
    "until": "<optional ISO-8601 UTC auto-expiry>",
    "dailySpendCapUsd": 20,
    "note": "<optional short context>",
    "bots": { "<bot-id>": { "notify": "all|p0_only|silent", "outbound": "normal|ooo_facts|silent", "execution": "normal|stage_only|frozen" } },
    "setAt": "<ISO-8601 UTC>",
    "setBy": "owner"
  }
  ```
  *(Optional `bots` map overrides individual dials for specific bots while non-normal; ignored once the base fleet mode is `normal` or expired, and preserved across dial-patch commands.)*
- **Presets (explicit dials override preset defaults):**
  | Preset | `notify` | `outbound` | `execution` |
  | --- | --- | --- | --- |
  | `normal` | `all` | `normal` | `normal` |
  | `focus` | `p0_only` | `normal` | `normal` |
  | `weekend` | `silent` | `silent` | `stage_only` |
  | `sick` | `p0_only` | `ooo_facts` | `stage_only` |
  | `vacation` | `silent` | `ooo_facts` | `frozen` |
- **Mechanical zero-token enforcement across triggers:**
  - `bot-notify.mjs`: suppresses self-DM push pings when `notify=silent` (unless `bypassQuiet: true` for direct owner-initiated self-DM replies) and allows only `urgent: true` / `bypassQuiet: true` when `notify=p0_only`; quiet audit logs (`logWebhookUrl`) stay active.
  - `slack-inbox.mjs`: suppresses periodic self-DM digests while `notify=silent|p0_only`; while `notify=silent` skips bursts at 0 tokens (allowing only active `botParticipated` human threads when `outbound=ooo_facts`); while `notify=p0_only` defers non-urgent/non-owned bursts into `pendingDigests`.
  - `slack-watch.mjs`: skips polling at 0 tokens (preserving cursors) when `notify=silent` + `execution=frozen` unless a watch explicitly sets `"allowWhileAway": true`; stays active with a `[FLEET MODE: ...]` wake banner during `stage_only`/`focus`/`sick`.
  - `pr-watch.mjs` and `repo-audit-watch.mjs`: return immediately at 0 tokens when `execution=frozen` (for `pr-watch.mjs`, individual watches may opt in with `"allowWhileAway": true` while non-opted watches stay skipped with state preserved; `repo-audit-watch.mjs` honors per-watch `ownerBot` overrides); run with `[FLEET MODE: ...]` banner when `stage_only` (holding merges/deploys).
  - `morning-brief.mjs`: skips while `notify=silent` or `mode=vacation` without stamping `lastSentDate`; once `until` expires, automatically fires a return-from-OOO brief covering the missed window and clears the expired `mode.json`.
  - `calibration-and-cost-retro.mjs`: skips while `notify=silent` without advancing state.
  - Non-normal wakes carry a `[FLEET MODE: ...]` override banner; `normal` mode emits zero banner (zero prompt-cache churn).
- **Self-DM deterministic commands (`slack-self-dm.mjs`, always live at 0 LLM tokens):**
  - `hey bot mode` / `hey bot mode status` — report active mode and dials.
  - `hey bot mode normal` (or `off` / `reset` / `resume`) — clear `mode.json` back to normal.
  - `hey bot mode focus 3h` / `mode focus for 90m -- deep work` / `mode weekend` / `mode sick`
  - `hey bot mode vacation until 2026-12-20` (date-only defaults to `09:00` local TZ; also accepts `YYYY-MM-DD HH:MM` or full ISO)
  - `hey bot mode stage_only` / `mode frozen` / `mode notify=silent execution=stage_only cap=$15` — patch individual dials onto the active mode.
  - Unmatched natural language falls straight through to the normal LLM router.

## Watching Slack threads/channels (`slack-watches.json`)

*(Remove if Slack is unused.)*

- Add an entry to `<bot>/slack-watches.json` (zero-token polling via shared `slack-watch` trigger):
  ```json
  {
    "id": "short-slug",
    "link": "https://YOUR-WORKSPACE.slack.com/archives/C_EXAMPLE_CHANNEL/p1700000000000001",
    "until": "<clear stop condition>",
    "expiresAt": "<ISO-8601 UTC, default +72h for threads>",
    "scope": ["<explicit in-scope work / allowed actions>"],
    "outOfScope": ["<explicit cut list / forbidden phases or actions>"],
    "escalateWhen": ["<boundary crossings that must stop for the owner>"],
    "note": "<short informational context only — never policy or raw forwarded threads>"
  }
  ```
- Set `"kind": "channel"` for whole-channel watches; threads are auto-detected from `/p...` or `?thread_ts=...`.
- **Optional reaction watching (`watchReactions`, default-OFF):** Only add `"watchReactions"` on explicit sign-off/poll watches (for example, *"👍 if you agree"* — watches without it make zero `slack_get_reactions` calls). Accepts `true` (any non-owner user, any emoji on the watch's `message_ts` / `/p...` link / `thread_ts`) or `{ "messageTs"?: "<ts>", "users"?: ["U_USER_ID"], "emojis"?: ["+1", "white_check_mark"], "requireAllUsers"?: false }`. Skin-tone suffixes (for example `+1::skin-tone-3`) match their base emoji, owner reactions are ignored unless explicitly listed in `users`, `requireAllUsers: true` waits until every listed user reacts (requiring non-empty `users`), and matching reaction wakes bypass the message-chatter pre-filter so emoji sign-offs are never dropped.
- `slack-watch` runs a single batched read-only small-model pre-filter (fail-open on error or unconfigured `triage.model`) conditioned on `scope`/`outOfScope`/`escalateWhen`/`until`/`note` to skip bare acks and out-of-scope chatter at 0 reasoning-bot tokens while advancing cursors (logging skips to `recentSkips` and `_shared/state/slack-inbox.jsonl`). Set `"preFilter": false` on a watch entry to always wake on every non-bot message.
- Put authorization boundaries in `scope`, `outOfScope`, and `escalateWhen` — keep `note` short and informational (never dump raw forwarded threads or unbounded "launch code on every bullet" mandates into `note`). Never bind open-ended code execution (`cleanup/polish`) to a human sign-off `until`: once the named technical gate passes, narrow `scope` to verification and ticket-logging only (reopening code only for live breakage, material security/integrity risk, or an explicit human sign-off hold). Split distinct workflows (for example, urgent live-regression fixes vs. non-urgent QA ticket intake) into separate watches.
- Always set `until` and `expiresAt`, and remove the entry immediately once `until` is met (or `bot_trigger remove` for one-off triggers).

## Watching GitHub PRs (`pr-watches.json`)

*(Remove if GitHub PR watching is unused.)*

- Add an entry to `<bot>/pr-watches.json` (zero-token polling via shared `pr-watch` trigger, `_shared/pr-watch.mjs`):
  ```json
  {
    "id": "billing-api-42",
    "url": "https://github.com/example-org/billing-api/pull/42",
    "on": ["ready_to_merge", "ci_failed", "changes_requested", "conflict", "merged", "closed"],
    "autoUnsubscribeOn": ["merged", "closed"],
    "until": "merged",
    "expiresAt": "<ISO-8601 UTC>",
    "note": "Notify owner once approved, mergeable, and required checks pass"
  }
  ```
- `on`, `requiredChecks`, `autoUnsubscribeOn`, `emitIfAlreadyApproved`, `emitIfAlreadyReady`, `emitIfAlreadyGreen`, `until`, `expiresAt`, and `note` are optional.
- Valid event names for `on` / `autoUnsubscribeOn`: `merged`, `closed`, `state_change`, `review_change`, `approved`, `changes_requested`, `ci_change`, `ci_green`, `ci_failed`, `mergeability_change`, `conflict`, `base_or_head_change`, `ready_to_merge`. Unknown event names emit a one-time config warning instead of silently missing transitions.
- `pr-watch` automatically discovers each repo's required status checks from GitHub Rulesets (cached 6h per `<repo>:<base>`, with classic branch-protection fallback and optional manual `requiredChecks` override) — so slow optional checks never stall `ci_green` or `ready_to_merge`.
- `ready_to_merge` fires only when `OPEN` + `APPROVED` + `MERGEABLE` (no conflicts/draft) + required checks green (including on cold start when `on` includes `"ready_to_merge"` or `emitIfAlreadyReady: true`); `ci_green` also fires on cold start when `on` includes `"ci_green"` or `emitIfAlreadyGreen: true`.
- Default `autoUnsubscribeOn` is `["merged", "closed"]`; add `"ready_to_merge"`, `"ci_green"`, or `"approved"` for one-shot watches.
- **Safe stacked-PR merging (`safe-merge-retarget.mjs`, never `gh pr edit`):** Run `node ~/.pi/agent/bots/_shared/safe-merge-retarget.mjs <pr-url> --match-head-commit <sha>` (optional `--method squash|merge|rebase`, `--delete-branch`, `--dry-run`) to retarget every open child PR via GitHub REST `PATCH` and verify each moved strictly before merging the parent via REST `PUT` with atomic `sha` pinning.

## Velocity-triggered whole-repo architectural audits (`repo-audit-watches.json`)

*(Remove if GitHub repo velocity auditing is unused.)*

- Configure tracked repos in `<bot>/repo-audit-watches.json` (`{ id, repo, branch?, thresholdPrs?, minNonTestLoc?, cooldownHours?, ownerBot?, principlesHint?, note? }`) polled on a twice-daily cron (for example `"0 10,16 * * 1-5"`) via `_shared/repo-audit-watch.mjs` at zero tokens when idle.
- Cold start seeds `lastAuditedSha` silently from default-branch HEAD; subsequent ticks compare `lastAuditedSha...<branch>` (excluding automated release/version-bump commits, with merged-PR fallback on force-pushed bases) and route a read-only audit wake straight to `ownerBot` via `ctx.sendToBot` once `mergedCount >= thresholdPrs` (and optional `minNonTestLoc`, respecting `cooldownHours`).
- Audits stay strictly read-only (one `bot_session` worker running `/figure-out --autonomous` + `deletion-pass` across the 5 diff-invisible whole-repo questions → `<=1-page` Ranked Read for owner go/no-go; never auto-open refactor PRs without approval).
- Once an audit finishes, advance the watermark with `node ~/.pi/agent/bots/_shared/repo-audit-watch.mjs --advance <id> [sha] --bot chief-of-staff`.

## Muting Slack, per-thread takeovers & reading Slack history

*(Remove if Slack is unused.)*

- **Mute a thread or channel:** Append `{ "id": "slug", "channel_id": "C_EXAMPLE", "thread_ts": "1700000000.000001", "note": "..." }` (or `"link": "..."`, optional `"expiresAt"`) to `~/.pi/agent/bots/_shared/slack-muted.json`, and remove any matching entry from `slack-watches.json`. Both MCP polling and macOS `usernoted` capture respect `slack-muted.json`.
- **Per-thread opt-in / hard stop:** The owner can opt a thread in via `hey bot handle <link>` / `hey <bot> handle <link>` in `D_YOUR_SELF_DM_CHANNEL_ID` or `hey, bot ...` in-thread (24h bot-scoped `allow` rule + watch). `stop` or `hey bot stop` revokes the rule, removes the watch, and mutes the thread.
- **Daily activity lookup ("what happened on Slack today?"):** Read `~/.pi/agent/bots/_shared/state/slack-inbox.jsonl` directly. `slack-inbox` routes incoming Slack into 3 lanes (`log` silent JSONL, `digest` queued for a read-only 2.5h work-hours self-DM summary with 0 reasoning-bot wakes until replied to, `now` immediate bot wake). Tune `digestFlushIntervalMs`, `digestWorkHours`, `digestMaxPending`, and `digestMaxAgeHours` in `_shared/slack-inbox.config.json`.
- **Optional Slack Workflow Webhook push notifications & audit log (`bot-notify.mjs` + `bot-slack-notify.ts`):** Slack suppresses mobile/desktop notifications for messages sent via MCP under your own user. Install `_shared/bot-notify.mjs`, `~/.pi/agent/extensions/bot-slack-notify.ts` (hooks every successful `slack_send_message` tool call automatically), and `~/.pi/agent/bot-notify-webhooks.json` (create with `chmod 600`; `pingWebhookUrl` for self-DM pushes, `logWebhookUrl` for autonomous posts in other rooms with `_shared/memory/people.md` room labels). See `/setup_bots` (`templates/README.md`) for the Slack Workflow Builder setup steps.

## Morning brief (`morning-brief.mjs`)

- Install `morning-brief.mjs` as a **bot-local** trigger on your coordinator bot (default `chief-of-staff`) rather than in shared `_shared/triggers.json`, polling every 5 minutes (`intervalMs: 300000`).
- Configure timezone, workdays, window, and custom checks under `"morningBrief"` in `_shared/slack-inbox.config.json`:
  - `timeZone`: IANA timezone (empty = host local timezone)
  - `workdays`: array of weekday numbers `0` (Sun) through `6` (Sat); defaults to `[1, 2, 3, 4, 5]` (Mon–Fri)
  - `startHour` / `catchupEndHour`: morning fire window (defaults to `9`–`15`, firing at most once per calendar day)
  - `includeGitHubPrs`: set `false` on machines without `gh` CLI (defaults to `true`)
  - `extraChecks`: optional strings appended to the brief's checklist (for example, your issue tracker)
- When `ownerUserId` and Slack MCP are available, `morning-brief.mjs` deterministically pre-verifies overnight `slack-inbox.jsonl` candidates via `slack_read_thread`, `slack_read_channel`, and a lightweight cross-room *"answered elsewhere"* search (`from:<@owner> with:<@sender> after:<day>` resolved in the configured `timeZone`) to drop already-answered threads/DMs before waking the LLM (retaining saved reminders and failing safe on lookup errors).
- Also reads each bot's local `<bot>/MEMORY.md` `## Active` section (zero extra Slack calls, safely bounded per bot and under the `<4 KB` hot memory contract) to populate a crisp `*Overnight progress*` section when active efforts exist.
- Delivers to Slack self-DM (+ 1-line Pi link) when `selfDmChannelId` is configured, or directly in the Pi bot tab when Slack is not configured.

## Calibration & cost/redundancy retro (`calibration-and-cost-retro.mjs`)

- Install `calibration-and-cost-retro.mjs` as an optional **bot-local** trigger on your coordinator bot (default `chief-of-staff`) rather than in shared `_shared/triggers.json`, polling every 30 minutes (`intervalMs: 1800000`).
- Configure schedule, thresholds, and spike tripwires under optional `"calibrationRetro"` in `_shared/slack-inbox.config.json`:
  - `timeZone`: IANA timezone (empty = falls back to `morningBrief.timeZone`, then host local timezone)
  - `workdays`: array of weekday numbers `0` (Sun) through `6` (Sat); defaults to `morningBrief.workdays` or `[1, 2, 3, 4, 5]` (Mon–Fri)
  - `startHour`: earliest local hour for the scheduled retro (default `12`; `spikeStartHour` defaults to `10`)
  - `cadenceDays`: minimum days between retros (default `7`, tunable to `14` once fleet spend stabilizes)
  - `minSteeringTurns`: minimum captured real owner turns required to wake when spend and trigger errors are below threshold (default `5`)
  - `dailyAutoSpendCapUsd`: 24h automated non-owner spend cap for the silent 0-token daily spike tripwire (default `35`)
  - `warmCacheMissRateCap`: 24h warm cache-miss rate (`<5m` gap, `>30K` uncached input across `>= 20` warm turns) cap for the daily spike tripwire (default `0.15`)
- Pre-extracts real owner steering turns (direct turns + authentic Slack self-DM follow-ups, filtering synthetic turns and spoofed Slack payloads), trigger error streaks, per-bot/per-trigger/model spend, top 10 costliest automated wakes + tools, top 5 costliest worker subprocesses (`session/workers/*.jsonl`), and warm cache-miss rate into `<coordinator>/state/calibration-and-cost-retro-input.md` (strictly bounded, symlink-safe, XML-escaped).
- Stays silent at zero tokens below signal threshold (`turns < minSteeringTurns`, `0` trigger issues, and `< $5` automated/worker spend). When signal meets threshold, wakes a read-only local `bot_session` worker (`/figure-out --autonomous` when available) to propose no more than 5 concrete yes/no upgrades across cost/redundancy cuts, judgment calibration, autonomy widening, and trigger reliability (strictly propose-only — never edits instructions, rules, or principles automatically). Also runs a silent 0-token daily spike check (once per workday, 24h alert cooldown) for runaway automated spend or warm cache-miss regressions.

## Checking fleet watch health (`watch-health.mjs`)

- Run `node ~/.pi/agent/bots/_shared/watch-health.mjs` (or add `--json` / `--bots-root <dir>`) for a read-only summary across every bot and shared poller:
  - Auto-discovers every per-bot `<kind>-watches.json` file (such as `pr-watches.json`, `slack-watches.json`, or any custom watch file you add) along with its `state/trigger-<kind>-watch.json` tick age, error streak, and paused status.
  - Auto-discovers shared trigger states under `_shared/state/*-state.json` (such as `slack-inbox` and `slack-self-dm`, falling back to `lease-<id>.meta.json` when needed).
  - Surfaces malformed watch/state JSON (`INVALID_JSON`) and any paused or erroring non-watch triggers explicitly without modifying any files.

## Designing triggers & monitors (token efficiency)

- **Zero tokens when idle:** Use deterministic `.mjs` scripts or `command` triggers that poll, filter, dedup, and coalesce in plain code — wake an LLM only on genuinely new actionable state (never scheduled prompt polling).
- **Direct routing, no coordinator hop:** Route wakes directly to the owning bot via `ctx.sendToBot` (for shared `fleetLease: true` pollers) or per-bot watch files (`slack-watches.json`, `pr-watches.json`) instead of waking `chief-of-staff` just to forward them.
- **Cheap stateless routing when needed:** When a fleet trigger needs semantic triage, call a fast stateless model (`triage.model` + optional `triage.serviceTier` and `triage.fallbackModels`, zero session history) inside the script rather than waking a full reasoning bot.
- **Bounded lifecycle:** Every temporary watch or trigger carries a stop condition and `expiresAt`, and auto-unsubscribes once done.
- **Post-merge soak monitors (when observability tools are connected):** Clamp metric/log lookback windows and error-tracker `firstSeen` filters to the deploy `startAt` timestamp (eliminating pre-deploy false positives), deduplicate alerts per cooldown window, gate any fix PR on verified attribution to the landed change, and auto-remove at `expiresAt` with a completion summary (clean vs. trip count) prompting a post-feature friction retro for major multi-PR launches.

## Project channel & review handoff hygiene

- **Separate engineering chatter from stakeholder handoffs:** Keep multi-PR review and merge coordination inside one engineering thread, and post one clean top-level plain-English handoff when ready for QA/PM (working preview/staging URL, exact test steps, single tracking link).

## Growing & retiring bots

Keep the fleet small — triggers and live `bot_message` delivery run only while a bot's Pi tab is open.
- **Create a bot ONLY when** the work needs at least one of:
  1. Standing domain context and repo `cwd` (for example, a dedicated `payments-api` bot),
  2. A dedicated multi-PR / multi-repo effort with its own watches, release state, and an explicit retirement condition,
  3. Conflicting standing rules or permissions, or
  4. A noisy trigger stream that would clutter your coordinator bot.
- **Do NOT create a bot** for one-off tasks, single PRs, or raw coding/research — use a local `bot_session` worker.
- **Setup checklist:**
  - Write a sharp, distinct `role` in `bot.json` (used automatically by `slack-inbox` and `slack-self-dm` routing).
  - Shared triggers live-inherit from `_shared/triggers.json` — do not hand-copy them into `bot.json`.
  - Add a `routingHints.<id>` entry in `_shared/slack-inbox.config.json` when the bot owns specific Slack channels or topics.
  - For temporary effort bots, state the retirement condition in `INSTRUCTIONS.md` and propose `bot_manage delete <id>` once shipped.
