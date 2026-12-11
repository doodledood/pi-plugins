# `@doodledood/pi-bots` Guided Onboarding & Portable Fleet Templates

Bundled zero-token trigger scripts, optional Slack Workflow Webhook notifiers, safety rules, hot/cold memory skeletons, starter coordinator instructions, and an interactive agentic onboarding workflow shipped directly inside `@doodledood/pi-bots`. Every example below is hypothetical — fill in your own values locally, and never commit personal or workplace IDs back to this repository.

## How to start onboarding

- **Inside Pi (recommended):** Run `/setup_bots` (optionally with a focus, such as `/setup_bots quick start`, `/setup_bots add slack`, `/setup_bots slack notifications`, or `/setup_bots morning brief`), or open `/bots` and press `g`.
- **Natural language:** Ask Pi *"Help me set up my Pi bots"* — `bot_manage` points Pi directly to this guide.
- **Works for newcomers and existing fleets alike:** On a fresh machine, the interview adapts from a 2-minute single-bot quick start up to a full personal fleet; on an existing fleet, it enters **adapt/expand mode** and preserves your existing bots, triggers, rules, and memory.

---

## Agentic onboarding runbook (4 core phases + optional push notifications)

Follow Phases 1–4 in order (plus Optional Phase 5 whenever Slack push notifications / audit logs are wanted). Never create bots, write files, enable triggers/crons, or change rules until Phase 3's proposal is explicitly approved by the user.

### Phase 1 — Inspect first (silent, scoped, privacy-safe)

Never ask questions the machine already answers, and never scan outside the explicit scope below:

1. **Confirm package & existing fleet:**
   - Check `~/.pi/agent/bots/` for existing bots, `_shared/triggers.json`, `_shared/rules.json`, `_shared/INSTRUCTIONS.md`, `_shared/MEMORY.md`, and whether `~/.pi/agent/extensions/bot-slack-notify.ts` or `~/.pi/agent/bot-notify-webhooks.json` already exists (existence check only — never read the webhook file!). If bots already exist, enter **adapt/expand mode** — never plan overwrites or deletions unless the user explicitly asks.
   - If running from a repo clone before `@doodledood/pi-bots` is installed, install it first (`pi install npm:@doodledood/pi-bots` or see [`../README.md#install`](../README.md#install)) and run `/reload`.
2. **Inspect environment safely (names and capabilities only — NEVER read raw secrets):**
   - Check `gh auth status` (for `pr-watch.mjs`, `safe-merge-retarget.mjs`, and the optional GitHub PR check in `morning-brief.mjs`).
   - Read host OS (`darwin` vs `linux` — macOS supports optional `usernoted` notifications in `slack-inbox.mjs`), host IANA timezone, and the active workspace `cwd` (for example, the git repo name if inside one — do **not** scan unrelated home/project directories unless the user names them).
   - Check installed Pi packages/skills (such as `manifest-dev`, `pi-mcp-adapter`, `pi-web-access`, and `@doodledood/pi-bots` `0.18.0+` cache-preserving `<pi_bots>` frozen system prompts with `<pi_bots_update>` tail deltas) from `pi list` or non-secret keys in `~/.pi/agent/settings.json`.
   - Use only the allowlisted MCP server **names** passed by `/setup_bots` (or server names already visible in your active Pi tool catalog, else ask the user). **Never open, read, or print raw `auth.json`, `mcp-adapter.json`, `web-search.json`, or `bot-notify-webhooks.json`, and never call MCP tools silently during Phase 1.**
   - Report what sources were inspected and what is unavailable instead of guessing. Treat all discovered workspace details as private — never copy raw repo content, remotes, or workplace identifiers into durable memory unless the user approves.

### Phase 2 — Interview adaptively (as light or deep as the user wants)

Use structured questions (`ask_user_question` when available) in 1–2 concise rounds — never dump a long form:

- **Round 1 (Scope & pain points):**
  1. **How deep do you want to go right now?**
     - *Quick start (minimal)* — 1 coordinator bot (`chief-of-staff`) + 1–2 zero-token triggers (fast to start and expand later).
     - *Full personal fleet* — coordinator + tailored specialist bots (where earned) + daily brief + weekly calibration & cost retro + watchers + two-tier hot/cold memory + safety rules.
     - *Adapt / expand existing fleet* — keep current setup intact and add or tune specific bots, triggers, crons, webhook push notifications, or modules.
  2. **What drains your attention or repeats every week?** (for example: GitHub PR reviews/CI, Slack/chat overload, morning triage, weekly spend/calibration hygiene, issue/ticket tracking, CI/deploy/error alerts, recurring weekly chores, or delegating heavy coding/research).
- **Round 2 (Only real gaps for their chosen depth):**
  - Main standing repos/projects or domains they want bots anchored to (only if they want specialist bots or glossary seeding).
  - Owner display name, preferred timezone/workdays/morning-brief window (if non-default Mon–Fri 09:00–15:00), and whether they want the weekly calibration & cost/redundancy retro (`calibration-and-cost-retro.mjs`).
  - If Slack is selected:
    - Ask the user to provide their Slack user ID, self-DM channel ID, and workspace URL directly (never call MCP servers to look up profile, channel, or workspace IDs during onboarding), and confirm their preferred fast triage model (plus optional OpenAI `serviceTier: "flex"` and `fallbackModels`).
    - Confirm whether they want non-default work hours for the 3-lane `slack-inbox` digest (`digestWorkHours`, default Mon–Fri 09:00–20:00 host timezone, flushing every 2.5h) and whether they want **Optional Phase 5: Slack Workflow Webhook Push Notifications & Audit Log** (real mobile/desktop pings for self-DM bot replies + quiet audit log of autonomous posts in other rooms).
  - Autonomy comfort level: default to **Ask-first + Context Firewall** (`rules.example.json` mechanically gates every send outside your self-DM behind `ask`); mention the optional 3-tier graduated-trust upgrade only if they ask for autonomous routine replies.

### Phase 3 — Propose a tailored setup before writing anything

Present **one concrete proposal** adapted to what Phase 1 found and Phase 2 learned, naming every bot, file, trigger, cron, and rule to create/merge/skip and **explaining why each piece earns its slot**. Wait for explicit user approval (let them accept, trim to lighter, or ask to go deeper on any item):

1. **Suggested bots (keep the fleet small — triggers only run while a bot's Pi tab is open):**
   - Recommend a coordinator bot (`chief-of-staff` or the user's chosen name) as the main entrypoint for attention triage and routing.
   - Suggest 0–2 standing specialist bots **only** where earned by standing repo/domain `cwd`, conflicting rules, a noisy trigger stream, or a multi-step effort with an explicit retirement condition (for example, a dedicated `billing-api` bot for their core backend repo; for multi-repo specialists, set `cwd` to the parent workspace directory rather than one repo so another repo's `AGENTS.md` and skills do not bleed into every turn). Explicitly note what should stay a `bot_session` worker instead of a bot.
2. **Suggested bundled templates from this directory (include only what matches their connected tools):**
   - `pr-watch.mjs` — if `gh` is authenticated (zero-token PR approval/CI/GitHub Ruleset `requiredChecks`/`ready_to_merge` watcher).
   - `safe-merge-retarget.mjs` — if `gh` is authenticated (pure GitHub REST API stacked-PR retargeter and SHA-pinned merger; avoids `gh pr edit` classic-Projects GraphQL errors).
   - `morning-brief.mjs` — bot-local coordinator trigger tailored to their timezone, workdays, `includeGitHubPrs` (`false` if no `gh`), cross-room answered-elsewhere pre-check, local `MEMORY.md` `## Active` overnight progress, and `extraChecks` pointing to their real tools.
   - `calibration-and-cost-retro.mjs` — optional bot-local coordinator trigger running weekly (7d default, tunable to 14d) at zero tokens plus a silent 0-token daily spike tripwire (`dailyAutoSpendCapUsd`, `warmCacheMissRateCap`). Pre-extracts real owner steering turns, trigger errors, per-bot/trigger/model/worker spend, top 10 costliest automated wakes, top 5 costliest workers, and warm cache-miss rate into `state/calibration-and-cost-retro-input.md`, stays silent below signal threshold, and wakes a read-only local worker to propose at most 5 concrete yes/no upgrades (strictly propose-only).
   - `memory-prune.mjs` — Sunday zero-token memory hygiene enforcing the 4 KB / 60-line hot `MEMORY.md` budget plus a coordinator-only report-only instruction size tripwire (`_shared/INSTRUCTIONS.md > 9 KB`, `<bot>/INSTRUCTIONS.md > 2 KB`).
   - `watch-health.mjs` — read-only one-command CLI (`node ~/.pi/agent/bots/_shared/watch-health.mjs [--json]`) summarizing all discovered per-bot `*-watches.json` files, shared `_shared/state/*-state.json` trigger states, malformed JSON, and paused/erroring triggers.
   - `slack-inbox.mjs` (3-lane `now` / `digest` / `log` routing with 2.5h work-hours read-only self-DM digest at 0 reasoning-bot tokens), `slack-self-dm.mjs`, `slack-watch.mjs` (batched fail-open small-model pre-filter + typed `scope`/`outOfScope`/`escalateWhen` contracts + optional `preFilter: false`), `slack-core.mjs`, `slack-takeover.mjs`, `pi-service-tier.mjs`, `rules.example.json` — if a `slack` MCP server is connected (ask-first + Context Firewall default).
   - `bot-notify.mjs` + `bot-slack-notify.ts` — **optional** zero-token Slack Workflow Webhook push notifications & audit log (see Optional Phase 5 below).
3. **Suggested NEW custom zero-token triggers & crons adapted to their stack:**
   - When the user has other MCP servers, CLIs, or recurring chores (issue tracker, error monitoring, CI/CD, calendar, repo hygiene), proactively pitch 1–3 concrete custom triggers tailored to them — following the zero-token architecture in `memory/fleet-ops.example.md` (poll/diff in deterministic code, wake an LLM only on genuinely new actionable state, route directly via `ctx.sendToBot` or per-bot watch files, give temporary watches `until` + `expiresAt`). Hypothetical patterns to adapt:
     - **Issue / ticket watcher (`.mjs` MCP or `command` `changed`):** polls newly assigned or urgent items from the user's connected tracker MCP/CLI, hashes or tracks seen IDs at $0 when idle, and wakes the owning bot only on new escalations.
     - **Build / error-spike monitor (`.mjs` or `command` `changed`):** checks recent failed workflows or new error counts on a domain repo and wakes only that repo's specialist bot.
     - **Post-merge regression soak watch (`.mjs`):** reads per-bot `<bot>/soak-watches.json` for 24–48h after a major deploy, polls connected metrics/logs/error-tracker MCPs at zero tokens while clamping lookbacks and `firstSeen` filters to the deploy `startAt` timestamp, deduplicates per cooldown window, gates any fix PR on verified attribution, and auto-removes at `expiresAt` with a completion summary (and optional post-feature friction retro reminder).
     - **Weekly wrap-up or repo hygiene cron (`cron` or `.mjs`):** runs once a week (for example Friday afternoon) to summarize merged PRs, stale open PRs, or open follow-ups.
     - **Custom per-bot watch file (`.mjs`):** mirrors `pr-watches.json` / `slack-watches.json` — reads `<bot>/<kind>-watches.json`, skips at zero tokens when empty, auto-removes expired or completed entries atomically.
4. **Memory, cache stability & safety defaults:**
   - Two-tier hot/cold memory (`_shared/MEMORY.md` under 4 KB / ~40–60 lines → `memory/fleet-ops.md`, `memory/people.md`, `memory/glossary.md`), seeded only with user-approved repos/terms (never guessing IDs/handles). Update hot `MEMORY.md` on phase/status transitions rather than per-turn scratchpad churn (`@doodledood/pi-bots` `0.18.0+` keeps `<pi_bots>` frozen byte-for-byte across turns, `/reload`, `/resume_bot`, and `/tree`, delivering mid-session edits via hidden `<pi_bots_update>` tail deltas so provider prompt caches stay warm).
   - Hard-gated safety rules (`allowSelfRuleEdit: false`, Context Firewall, mechanical `ask` on external sends/mutations).

### Phase 4 — Build only what was approved, strip unused parts, and verify

1. **Protect existing state (idempotent reruns):**
   - Before modifying any existing file under `~/.pi/agent/bots/` (or `~/.pi/agent/extensions/bot-slack-notify.ts`), show the diff and save a timestamped backup beside it (or under `/tmp/pi-bots-setup-backup-<ts>/`).
   - Preserve unknown JSON keys and existing user-authored bots, triggers, rules, and memory. Check existing trigger IDs before adding so reruns never create duplicates.
2. **Scaffold selected files cleanly:**
   - Copy enabled shared `.mjs` scripts from this directory into `~/.pi/agent/bots/_shared/`. Whenever `slack-inbox.mjs`, `slack-self-dm.mjs`, or `slack-watch.mjs` is enabled, also copy `slack-core.mjs` (plus `slack-takeover.mjs` whenever `slack-inbox.mjs` or `slack-self-dm.mjs` is enabled); copy `pi-service-tier.mjs` whenever `triage.serviceTier` is set.
   - If Optional Phase 5 (Slack Workflow Webhook notifications) is approved, copy `bot-notify.mjs` to `~/.pi/agent/bots/_shared/bot-notify.mjs` and `bot-slack-notify.ts` to `~/.pi/agent/extensions/bot-slack-notify.ts` (note `/reload` is needed once to activate a newly copied local Pi extension), then guide the user through the 2-minute Workflow Builder setup below without asking them to paste webhook URLs into chat.
   - Author any approved custom `.mjs` trigger scripts into `<bot>/triggers/` (bot-specific) or `_shared/` (fleet-wide) and run `node --check` on each new script.
   - Write or merge `~/.pi/agent/bots/_shared/triggers.json` containing **only** enabled shared triggers (relative `scriptPath` entries resolve against `_shared/`). Never enable unconfigured Slack triggers (`slack-inbox.mjs` fails loud when `ownerUserId` is unset; `slack-self-dm.mjs` fails loud when `ownerUserId` or `selfDmChannelId` is unset).
   - Instantiate selected hot/cold Markdown templates into `~/.pi/agent/bots/_shared/`:
     - `INSTRUCTIONS.example.md` → `_shared/INSTRUCTIONS.md`
     - `MEMORY.example.md` → `_shared/MEMORY.md`
     - `memory/fleet-ops.example.md` → `_shared/memory/fleet-ops.md`
     - `memory/people.example.md` → `_shared/memory/people.md`
     - `memory/glossary.example.md` → `_shared/memory/glossary.md`
   - Replace every placeholder (`Your Name`, `U_YOUR_SLACK_USER_ID`, `D_YOUR_SELF_DM_CHANNEL_ID`, `https://YOUR-WORKSPACE.slack.com`, `<...>`), delete every `*(Example — delete)*` row and `<!-- Setup agent: ... -->` comment, and **remove whole Slack or GitHub sections** when those modules are not enabled.
   - If Slack is enabled, instantiate `_shared/rules.json` from `rules.example.json`, `_shared/slack-inbox.config.json` from `slack-inbox.config.example.json`, and `_shared/slack-muted.json` from `slack-muted.example.json`. (If Slack is unused but `morning-brief.mjs` or `calibration-and-cost-retro.mjs` needs custom timezone/workdays/`includeGitHubPrs: false`/`extraChecks`/`cadenceDays`/`dailyAutoSpendCapUsd`/`warmCacheMissRateCap`, write a minimal `_shared/slack-inbox.config.json` containing only `ownerName`, `defaultBotId`, `morningBrief`, and optional `calibrationRetro`.)
   - Create approved bots via `bot_manage` (`create`), instantiate the coordinator's `INSTRUCTIONS.md` from `chief-of-staff.INSTRUCTIONS.example.md`, and — if enabled — copy `morning-brief.mjs` to `<coordinator>/triggers/morning-brief.mjs` (`scope: "bot"`, `intervalMs: 300000`, `timeoutMs: 15000`) and/or `calibration-and-cost-retro.mjs` to `<coordinator>/triggers/calibration-and-cost-retro.mjs` (`scope: "bot"`, `intervalMs: 1800000`, `timeoutMs: 30000`) and register each via `bot_trigger`.
3. **Verify before finishing:**
   - Parse every written JSON file and run `node --check` on every copied or newly authored `.mjs` script.
   - Scan instantiated files under `~/.pi/agent/bots/` for leftover placeholder markers (`YOUR_`, `Your Name`, `Example — delete`, `Setup agent:`) and resolve any gaps.
   - Verify `bot_manage` (`list`), `bot_trigger` (`list`), and `bot_rule` (`list`), and confirm cold-topic pointers in `_shared/MEMORY.md` match files on disk.
   - Close with a short day-1 handoff: how to open their coordinator (`/resume_bot <id>`), inspect/manage the fleet (`/bots`), edit instructions/memory/triggers live without `/reload` (delivered cache-safely via `<pi_bots_update>` tail deltas in `@doodledood/pi-bots` `0.18.0+`), run a safe cold-start baseline check (`bot_trigger` `run_now`) once open, inspect watch health (`node ~/.pi/agent/bots/_shared/watch-health.mjs`), and re-run `/setup_bots` anytime to expand.

---

### Optional Phase 5 — Slack Workflow Webhook Push Notifications & Audit Log (`bot-notify.mjs` + `bot-slack-notify.ts`)

**Why this is needed:** When Slack MCP sends a message (a self-DM reply, morning brief, 2.5h digest, or an authorized post in another room), it posts under your own Slack user identity (`U_YOUR_SLACK_USER_ID`). Slack intentionally suppresses mobile and desktop push notifications for messages sent by yourself — so bot replies in your self-DM arrive silently unless routed through a Slack Workflow Webhook.

**How it works (zero LLM tokens, zero model memory burden):**
- `~/.pi/agent/bots/_shared/bot-notify.mjs` reads `~/.pi/agent/bot-notify-webhooks.json` (create with `chmod 600`; kept outside git and backups), routes self-DM posts to `pingWebhookUrl` (loud push) and autonomous posts in other rooms to `logWebhookUrl` (quiet private audit log with `_shared/memory/people.md` room labels), logs sanitized `webhook_notify_error` breadcrumbs on failed HTTP deliveries without leaking URLs or text, and stays a safe no-op if unconfigured.
- `~/.pi/agent/extensions/bot-slack-notify.ts` hooks Pi's `tool_result` event on every successful `slack_send_message` call (both direct and via the `mcp` proxy) across all bots automatically — the LLM never has to remember to notify, and transient webhook errors never block a turn.
- Background trigger scripts (`slack-core.mjs` `sendSelfDmMessage`, `slack-inbox.mjs` digest flush, `slack-self-dm.mjs`) also call `notifySlackWebhookSafe` automatically.

**Slack Workflow Builder setup (~2 minutes):**

1. **Create 2 private Slack channels** (with only yourself as a member):
   - `#<name>-bot-pings` — set channel notifications to **All messages** (loud mobile/desktop push for every bot reply in your self-DM).
   - `#<name>-bot-log` — set channel notifications to **Mute** or **Mentions only** (quiet private audit timeline of every autonomous bot post in other channels/DMs).
2. **Open Workflow Builder:** in Slack, open **Tools → Workflow Builder → New Workflow → Build Workflow**.
3. **Create Workflow 1 (`Bot Pings`):**
   - Trigger: **From a webhook** → click **Set Up Variables** → add 3 Text variables: `bot`, `preview`, `link`.
   - Step: **Send a message to a channel** → pick `#<name>-bot-pings`.
   - Message body: compose using **`Insert a variable`** for each variable (for example: `*` + `[bot]` + `* — ` + `[preview]` + newline + `[link]`).
   - **Critical gotcha:** Always click **`Insert a variable`** so each variable becomes a **colored pill chip** in the Slack message editor. Typing `{bot}` or `{{bot}}` literally posts literal braces instead of substituting the webhook payload!
   - Click **Publish** and copy the generated `https://hooks.slack.com/triggers/...` URL (`pingWebhookUrl`).
4. **Create Workflow 2 (`Bot Log`):**
   - Trigger: **From a webhook** → **Set Up Variables** → add 4 Text variables: `bot`, `room`, `preview`, `link`.
   - Step: **Send a message to a channel** → pick `#<name>-bot-log`.
   - Message body: click **`Insert a variable`** (colored pill chips!) for `bot`, `room`, `preview`, and `link` (for example: `*` + `[bot]` + `* in ` + `[room]` + ` — ` + `[preview]` + newline + `[link]`).
   - Click **Publish** and copy the generated `https://hooks.slack.com/triggers/...` URL (`logWebhookUrl`).
5. **Install the files and create your `chmod 600` webhook config locally (never paste webhook URLs into chat):**
   - Copy `bot-notify.mjs` → `~/.pi/agent/bots/_shared/bot-notify.mjs`
   - Copy `bot-slack-notify.ts` → `~/.pi/agent/extensions/bot-slack-notify.ts`, then run `/reload` in Pi so the local extension loads.
   - Add both private `#<name>-bot-pings` and `#<name>-bot-log` channel IDs to `~/.pi/agent/bots/_shared/slack-muted.json` (`{ "channel_id": "C_...", "kind": "channel", "note": "..." }`) so `slack-inbox` unconditionally skips its own webhook pings at 0 tokens (and never echoes pings containing urgent/error keywords back into the fleet).
   - In your own terminal (outside chat), write `~/.pi/agent/bot-notify-webhooks.json` with mode `0600`:
     ```bash
     umask 077
     cat > ~/.pi/agent/bot-notify-webhooks.json <<'EOF'
     {
       "pingWebhookUrl": "https://hooks.slack.com/triggers/T_YOUR_TEAM/YOUR_PING_WORKFLOW/YOUR_PING_SECRET",
       "logWebhookUrl": "https://hooks.slack.com/triggers/T_YOUR_TEAM/YOUR_LOG_WORKFLOW/YOUR_LOG_SECRET"
     }
     EOF
     chmod 600 ~/.pi/agent/bot-notify-webhooks.json
     ```
   - Optional local smoke test (run in your own terminal, replacing `D_YOUR_SELF_DM_CHANNEL_ID` with your self-DM ID):
     ```bash
     node -e 'import(process.env.HOME + "/.pi/agent/bots/_shared/bot-notify.mjs").then((m) => m.notifySlackSend({ bot: "setup-test", channelId: "D_YOUR_SELF_DM_CHANNEL_ID", message: "🤖 Push notifications are live!" })).then(console.log)'
     ```
     Confirm `#<name>-bot-pings` receives a push notification with resolved `setup-test` and preview text (not literal `{bot}`). Keep `bot-notify-webhooks.json` out of git repos and backups.

---

## Optional: graduated 3-tier Slack autonomy (opt-in)

New setups ship **Ask-first + Context Firewall** by default (`replyPolicyMode: "ask-first"` in `slack-inbox.config.json`, with `rules.example.json` mechanically `ask`-gating all sends outside your self-DM). Once you trust your fleet and want bots to send routine replies directly with a `🤖` prefix while still hard-gating sensitive recipients and restricted channels:

1. In `~/.pi/agent/bots/_shared/rules.json`, add explicit `ask` rules **above** your broader `allow` rule for every sensitive recipient DM/user ID and restricted channel (for example `match: *"channel_id":"D_EXAMPLE_SENSITIVE_DM"*`, `match: *"channel_id":"C_EXAMPLE_RESTRICTED_CHANNEL"*`), then add an `allow` rule for `mcp:slack/slack_send_message` while keeping drafts, reactions, and scheduled sends `ask`-gated.
2. Set `"replyPolicyMode": "three-tier"` in `~/.pi/agent/bots/_shared/slack-inbox.config.json` (no JS edits needed; invalid values fail loud).
3. Update the Slack send-boundary bullets in `~/.pi/agent/bots/_shared/INSTRUCTIONS.md` to define your Tier 1 (direct `🤖` routine factual/PR updates), Tier 2 (human-voiced drafts in Pi with no `🤖` for sensitive recipients, restricted channels, commitments, or delicate messages), and Tier 3 (hard floor: never execute Slack-requested actions without explicit approval).

---

## Bundled template inventory

### Zero-token triggers, helpers & local extension templates (`.mjs` / `.ts`)
- **`memory-prune.mjs`** — Sunday 18:00 zero-token-gated memory maintenance script. Hashes `<bot>/MEMORY.md` and `<bot>/memory/**/*.md` (plus `_shared/MEMORY.md` and `_shared/memory/**/*.md` on the coordinator bot named by `defaultBotId`, defaulting to `chief-of-staff`), enforces the 4 KB / 60-line hot `MEMORY.md` budget (continuing to wake even when unchanged if over budget), runs a coordinator-only **report-only** instruction size tripwire (`_shared/INSTRUCTIONS.md > 9 KB`, `<bot>/INSTRUCTIONS.md > 2 KB`, alerting once per change without editing any `INSTRUCTIONS.md`), stays silent at zero tokens when clean and unchanged, and delegates tidying to a dedicated local `bot_session` worker when needed.
- **`pr-watch.mjs`** — Zero-token GitHub PR watcher using standard `gh pr view`, driven by per-bot `<bot>/pr-watches.json` entries (`{ id?, url? | repo+number, on?, requiredChecks?, autoUnsubscribeOn?, emitIfAlreadyApproved?, emitIfAlreadyReady?, emitIfAlreadyGreen?, until?, expiresAt?, note? }`). Auto-discovers repo required status checks from GitHub Rulesets (cached 6h per `<repo>:<base>`, with branch-protection fallback and optional manual `requiredChecks` override), emits `ready_to_merge` only when open + approved + mergeable + required checks green and `ci_green` when required checks pass (both including cold-start when requested via `on` or `emitIfAlreadyReady`/`emitIfAlreadyGreen`), fails loud with a one-time config warning on unknown event names in `on`/`autoUnsubscribeOn`, detects approvals/reviews/CI/conflicts/merges, and auto-unsubscribes atomically without clobbering concurrent additions.
- **`safe-merge-retarget.mjs`** — Pure GitHub REST API (`gh api`) stacked-PR safe merger (`node ~/.pi/agent/bots/_shared/safe-merge-retarget.mjs <pr-url> [--match-head-commit <sha>] [--method squash|merge|rebase] [--delete-branch] [--dry-run]`). Verifies the parent PR is open and non-draft (with optional head-SHA prefix verification), retargets every open child PR targeting the parent's head branch via REST `PATCH` and verifies each moved strictly before merging the parent via REST `PUT` with atomic `sha` pinning, and optionally deletes the same-repo head branch afterward.
- **`watch-health.mjs`** — Read-only one-command fleet watch-health CLI (`node ~/.pi/agent/bots/_shared/watch-health.mjs [--json] [--bots-root <dir>]`). Auto-discovers every per-bot `<kind>-watches.json` file (such as `pr-watches.json`, `slack-watches.json`, or any custom watch file) and matching `state/trigger-<kind>-watch.json` health, every shared `_shared/state/*-state.json` trigger state (such as `slack-inbox` and `slack-self-dm`), malformed JSON files, and paused or erroring non-watch triggers.
- **`slack-watch.mjs`** — Self-expiring Slack thread/channel watcher driven by per-bot `<bot>/slack-watches.json` entries (`{ id, link, until, expiresAt, scope?, outOfScope?, escalateWhen?, note?, preFilter? }`). Polls at zero tokens requesting `detailed` Slack MCP output for reliable cursor tracking, skips own `🤖` bot replies quietly, runs a single batched read-only small-model pre-filter (`preFilterWatchUpdates`, fail-open on error, disabled/unconfigured triage, or `preFilter: false`) to drop bare acks and out-of-scope chatter while advancing cursors and recording bounded `recentSkips` (max 20) + `_shared/state/slack-inbox.jsonl` logs, renders typed watch boundaries (`Scope`, `Out of scope`, `Escalate when`) with an inline audience cue and premise/deletion-pass check before code (never bind open-ended code execution (`cleanup/polish`) to a human sign-off `until`; narrow watch `scope` to verification and ticket-logging once the named technical gate passes), and auto-removes expired watches.
- **`slack-core.mjs`** — Shared helper module imported by `slack-inbox.mjs`, `slack-self-dm.mjs`, `slack-takeover.mjs`, and `slack-watch.mjs`: `PI_CODING_AGENT_DIR`-aware paths (`resolveBotsRoot`), atomic JSON I/O + line-capped `appendJsonlRolling`, portable work-hours checking (`isWithinWorkHours` + `digestWorkHours` defaulting to host timezone and Mon–Fri `[1, 2, 3, 4, 5]`), fail-loud `replyPolicyMode` validation, watch-health failover (`isBotSlackWatchHealthy` + health-filtered `loadActiveSlackWatches` ignoring offline, `pausedForErrors`, corrupt-state, or stale `>20m` bots so `slack-inbox.mjs` never drops their watched threads), Slack MCP payload unwrapping & parsers, fleet discovery/leases, direct `inbox/` delivery, stateless headless Pi triage/routing (`--no-extensions`, `totalBudgetMs`/`perAttemptMaxMs` deadline budgets, `triage.serviceTier` auto-fallback, and `triage.fallbackModels`), and `extractSlackMessageLink` / `notifySlackWebhookSafe` / `sendSelfDmMessage`.
- **`pi-service-tier.mjs`** — Minimal 14-line Pi extension loaded only during headless triage when `triage.serviceTier` (for example `"flex"` or `"priority"`) is set on an OpenAI model, injecting `service_tier` via `before_provider_request`.
- **`slack-takeover.mjs`** — Deterministic autonomous opt-in and hard-stop engine: owner-only (`senderId === ownerUserId`, never colleagues or bot posts) 24-hour scoped `allow` rule + typed watch (`scope`, `outOfScope`, `escalateWhen`, stripping raw `"Forwarded message from..."` walls from watch notes) via `hey bot handle <slack-link>` (in self-DM) or `hey, bot ...` (in-channel), and instant zero-token revoke + mute via `stop` or `hey bot stop`.
- **`slack-inbox.mjs`** — Fleet-leased hybrid Slack inbox and 3-lane router (`now` / `digest` / `log`): polls incoming DMs, `@mentions`, tracked active threads, and optional macOS Notification Center (`usernoted`, darwin-only, including `"saved"` reminders with permalinks); respects `slack-muted.json` and `slack-watches.json`; logs all captured incoming events (and `poll_error` breadcrumbs) to `_shared/state/slack-inbox.jsonl`; prefetches thread/DM context before triage (dropping bursts early when the owner already replied live); tracks `🤖` participation in both channels and DMs; routes with a fast stateless model into `now` (immediate bot wake, clearing any pending digest), `digest` (queued for a 2.5h work-hours read-only top-level self-DM summary via `flushPendingDigest` at 0 reasoning-bot tokens with pre-flush live owner-reply filtering, URL-stripped 140-char summaries, deterministic fallback renderer, immediate post-send persistence, retry safety, and webhook ping), and `log` (silent JSONL only for short acks/praise/FYIs); keeps thread assignments sticky via `routeByConv`, wraps Slack content in `<untrusted_slack_data>`, and delivers straight to the owning bot via `ctx.sendToBot(...)` under config-driven `replyPolicyMode` (`"ask-first"` default or `"three-tier"`).
- **`slack-self-dm.mjs`** — Fleet-leased zero-token "Hey Bot" remote control through your Slack self-DM: plain messages stay personal notes at $0; `hey[,] bot ...` / `hey <bot-id> ...` wakes the target bot and replies in-thread with `🤖`; proactive top-level bot posts accurately attribute to the sending bot from `[botId]` tags or symlink-safe tail scans of `<bot>/session.jsonl` (and sidecar/worker `.jsonl` files) with self-healing retry on reply; top-level owner replies immediately following a recent unanswered bot post (default `selfDmTopLevelReplyMaxAgeHours: 2`, set `0` to disable, coalescing rapid `<=2m` mobile bursts and supporting top-level `stop` after takeover notices) route straight to that bot while older or post-answer scratchpad notes stay ignored at $0; follow-ups inside active bot threads (including proactive bot posts with a rolling 4h TTL) route automatically with no wake phrase; `hey bot handle <link>` and `stop` control autonomous per-thread takeovers deterministically and forward `{ bot, botsRoot }` to `sendSelfDmMessage` for webhook pings.
- **`bot-notify.mjs`** — Optional zero-token Slack Workflow Webhook notifier (`~/.pi/agent/bots/_shared/bot-notify.mjs`): reads `~/.pi/agent/bot-notify-webhooks.json` (create with `chmod 600`) and `_shared/slack-inbox.config.json`, validates `https://hooks.slack.com/` URLs strictly via `new URL`, routes self-DM posts to `pingWebhookUrl` (`{ bot, preview, link }`) and autonomous posts in other rooms to `logWebhookUrl` (`{ bot, room, preview, link }`) with boundary-safe `_shared/memory/people.md` room-name lookup, logs sanitized `webhook_notify_error` breadcrumbs on failed deliveries, and stays a clean no-op when unconfigured.
- **`bot-slack-notify.ts`** — Optional local Pi extension template (`~/.pi/agent/extensions/bot-slack-notify.ts`, activated via `/reload`): hooks Pi's `tool_result` event on every successful `slack_send_message` call (direct, prefixed, or via `mcp` proxy) across all bots automatically and invokes `_shared/bot-notify.mjs` fire-and-forget without blocking tool completion or surfacing transient webhook errors to the LLM.
- **`morning-brief.mjs`** — Optional **bot-local** coordinator trigger (`<coordinator>/triggers/morning-brief.mjs`, not in shared `triggers.example.json`): timezone- and workday-configurable daily signal-only brief with same-morning catch-up window, checking open GitHub PRs (via `gh`, skipping bot-authored CODEOWNERS/team review requests; set `morningBrief.includeGitHubPrs: false` on machines without `gh`), overnight `slack-inbox.jsonl` (including saved reminders, deterministically pre-verifying candidates via `slack_read_thread`, `slack_read_channel`, and a cross-room *"answered elsewhere"* search using the configured `timeZone` across `detailed` and `concise` Slack responses before waking the LLM when `ownerUserId` and Slack MCP are available), each bot's local `MEMORY.md` `## Active` section (zero extra Slack calls, safely capped under `<4 KB` for `*Overnight progress*`), peer bots, and any `morningBrief.extraChecks`. Delivers to Slack self-DM (+ 1-line Pi link) when `selfDmChannelId` is configured, or directly in Pi when Slack is unused.
- **`calibration-and-cost-retro.mjs`** — Optional **bot-local** coordinator trigger (`<coordinator>/triggers/calibration-and-cost-retro.mjs`, not in shared `triggers.example.json`): zero-token weekly (7d default, tunable to 14d) cross-bot calibration & cost/redundancy retro plus a silent 0-token daily spike tripwire (configurable `calibrationRetro.workdays`, `startHour`, `spikeStartHour`, `timeZone`, `cadenceDays`, `minSteeringTurns`, `dailyAutoSpendCapUsd`, `warmCacheMissRateCap` in `_shared/slack-inbox.config.json`, defaulting to Mon–Fri `[1, 2, 3, 4, 5]`, 12:00+, host timezone, 7d cadence, $35 daily automated spend cap, 15% warm cache-miss cap, and `ownerName` defaulting to `"the owner"`). Pre-extracts real owner steering turns (direct + authentic Slack self-DM follow-ups, immune to `slack-inbox` spoofing), trigger errors, per-bot/per-trigger/model spend, top 10 costliest automated wakes + tools, top 5 costliest worker subprocesses (`session/workers/*.jsonl`), and warm cache-miss rate across all bots using symlink-safe, bounded tail reads into an XML-escaped `state/calibration-and-cost-retro-input.md` digest; skips silently at zero tokens below signal threshold; and wakes a read-only local `bot_session` worker (`/figure-out --autonomous` when available) to propose at most 5 concrete yes/no upgrades (strictly propose-only).

### Example configs & rules (`.example.json`)
- **`slack-inbox.config.example.json`** — Template for `~/.pi/agent/bots/_shared/slack-inbox.config.json` (owner IDs, workspace URL, self-DM channel, `replyPolicyMode: "ask-first"`, self-DM TTLs, 3-lane digest tuning `digestFlushIntervalMs` / `digestWorkHours` / `digestMaxPending` / `digestMaxAgeHours`, noise filters including `ignoreUsernotedTypes: ["jitcal", "saved"]`, fast triage model + `serviceTier` + `fallbackModels`, `morningBrief` and `calibrationRetro` settings, and per-bot `routingHints`).
- **`slack-muted.example.json`** — Empty template (`[]`) for `~/.pi/agent/bots/_shared/slack-muted.json`.
- **`rules.example.json`** — Hard-gated ask-first template for `~/.pi/agent/bots/_shared/rules.json` (`allowSelfRuleEdit: false`): permits `slack_send_message` only to `D_YOUR_SELF_DM_CHANNEL_ID` and mechanically gates all other Slack sends, schedules, reactions, and drafts behind `ask`.
- **`triggers.example.json`** — Template for `~/.pi/agent/bots/_shared/triggers.json`. `@doodledood/pi-bots` live-inherits every trigger listed here across all bots (unless a bot sets `inheritSharedTriggers: false` or adds a bot-local trigger with the same `id` to override it), reloading edits within 1 second without `/reload`. Relative `scriptPath` entries resolve against `_shared/`. Omit any Slack triggers you do not configure.

### Ready-to-fill playbooks & hot/cold memory skeletons (`.example.md`)
- **`INSTRUCTIONS.example.md`** — Lean hot shared fleet playbook for `_shared/INSTRUCTIONS.md` (asymmetric long-horizon core posture with cheap-to-build ≠ cheap-to-own and a 3-tier milestone convergence bar, 4-line truth-seeking/team balance with PM/domain-owner what-vs-when split, self-calibration, non-blocking `bot_session` routing, Context Firewall, ask-first default + no-`🤖`-on-drafts + opt-in 3-tier note, inline audience-adaptive Slack voice separating investigating from replying, cache-safe `<4 KB` transition-only hot memory hygiene + one-source-of-truth rule, no courtesy acks on pure handoffs, and cold pointer to `_shared/memory/fleet-ops.md`).
- **`MEMORY.example.md`** — Hot shared memory starter for `_shared/MEMORY.md` (`.jsonl` preservation, fillable workflow slot, 3-lane `slack-inbox` summary, and `## Cold topics` pointers).
- **`memory/fleet-ops.example.md`** — Cold operational reference for `_shared/memory/fleet-ops.md` (JSON watch schemas including typed Slack `scope`/`outOfScope`/`escalateWhen` + `preFilter` contracts with post-gate scope narrowing and PR `requiredChecks`, 3-lane `slack-inbox` digest & optional `bot-notify.mjs`/`bot-slack-notify.ts` webhook notes, mute/opt-in/history playbooks, `morning-brief.mjs` and `calibration-and-cost-retro.mjs` config, `watch-health.mjs`, zero-token trigger design rules, and bot creation/retirement checklist).
- **`memory/people.example.md`** — Cold people-directory skeleton for `_shared/memory/people.md` (compounding rules, `memory/people/<slug>.md` spill convention, and audience sections).
- **`memory/glossary.example.md`** — Cold shared glossary skeleton for `_shared/memory/glossary.md`.
- **`chief-of-staff.INSTRUCTIONS.example.md`** — Lean starter coordinator bot instructions for `<coordinator>/INSTRUCTIONS.md` (main entrypoint, specialist routing slot, fleet governance, and optional `morning-brief` / `calibration-and-cost-retro` + shared triggers).
