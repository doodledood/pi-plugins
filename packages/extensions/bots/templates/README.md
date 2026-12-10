# `@doodledood/pi-bots` Guided Onboarding & Portable Fleet Templates

Bundled zero-token trigger scripts, safety rules, hot/cold memory skeletons, starter coordinator instructions, and an interactive agentic onboarding workflow shipped directly inside `@doodledood/pi-bots`. Every example below is hypothetical — fill in your own values locally, and never commit personal or workplace IDs back to this repository.

## How to start onboarding

- **Inside Pi (recommended):** Run `/setup_bots` (optionally with a focus, such as `/setup_bots quick start`, `/setup_bots add slack`, or `/setup_bots morning brief`), or open `/bots` and press `g`.
- **Natural language:** Ask Pi *"Help me set up my Pi bots"* — `bot_manage` points Pi directly to this guide.
- **Works for newcomers and existing fleets alike:** On a fresh machine, the interview adapts from a 2-minute single-bot quick start up to a full personal fleet; on an existing fleet, it enters **adapt/expand mode** and preserves your existing bots, triggers, rules, and memory.

---

## Agentic onboarding runbook (4 phases)

Follow these four phases in order. Never create bots, write files, enable triggers/crons, or change rules until Phase 3's proposal is explicitly approved by the user.

### Phase 1 — Inspect first (silent, scoped, privacy-safe)

Never ask questions the machine already answers, and never scan outside the explicit scope below:

1. **Confirm package & existing fleet:**
   - Check `~/.pi/agent/bots/` for existing bots, `_shared/triggers.json`, `_shared/rules.json`, `_shared/INSTRUCTIONS.md`, and `_shared/MEMORY.md`. If bots already exist, enter **adapt/expand mode** — never plan overwrites or deletions unless the user explicitly asks.
   - If running from a repo clone before `@doodledood/pi-bots` is installed, install it first (`pi install npm:@doodledood/pi-bots` or see [`../README.md#install`](../README.md#install)) and run `/reload`.
2. **Inspect environment safely (names and capabilities only — NEVER read raw secrets):**
   - Check `gh auth status` (for `pr-watch.mjs` and the optional GitHub PR check in `morning-brief.mjs`).
   - Read host OS (`darwin` vs `linux` — macOS supports optional `usernoted` notifications in `slack-inbox.mjs`), host IANA timezone, and the active workspace `cwd` (e.g. git repo name if inside one — do **not** scan unrelated home/project directories unless the user names them).
   - Check installed Pi packages/skills (such as `manifest-dev`, `pi-mcp-adapter`, `pi-web-access`) from `pi list` or non-secret keys in `~/.pi/agent/settings.json`.
   - Use only the allowlisted MCP server **names** passed by `/setup_bots` (or server names already visible in your active Pi tool catalog, else ask the user). **Never open, read, or print raw `auth.json`, `mcp-adapter.json`, or `web-search.json`, and never call MCP tools silently during Phase 1.**
   - Report what sources were inspected and what is unavailable instead of guessing. Treat all discovered workspace details as private — never copy raw repo content, remotes, or workplace identifiers into durable memory unless the user approves.

### Phase 2 — Interview adaptively (as light or deep as the user wants)

Use structured questions (`ask_user_question` when available) in 1–2 concise rounds — never dump a long form:

- **Round 1 (Scope & pain points):**
  1. **How deep do you want to go right now?**
     - *Quick start (minimal)* — 1 coordinator bot (`chief-of-staff`) + 1–2 zero-token triggers (takes ~2 minutes; easy to expand later).
     - *Full personal fleet* — coordinator + tailored specialist bots (where earned) + daily brief + watchers + two-tier hot/cold memory + safety rules.
     - *Adapt / expand existing fleet* — keep current setup intact and add or tune specific bots, triggers, crons, or modules.
  2. **What drains your attention or repeats every week?** (for example: GitHub PR reviews/CI, Slack/chat overload, morning triage, issue/ticket tracking, CI/deploy/error alerts, recurring weekly chores, or delegating heavy coding/research).
- **Round 2 (Only real gaps for their chosen depth):**
  - Main standing repos/projects or domains they want bots anchored to (only if they want specialist bots or glossary seeding).
  - Owner display name, preferred timezone/workdays/morning-brief window (if non-default Mon–Fri 09:00–15:00).
  - If Slack is selected: ask the user to provide their Slack user ID, self-DM channel ID, and workspace URL directly (never call MCP servers to look up profile, channel, or workspace IDs during onboarding), and confirm their preferred fast triage model (plus optional OpenAI `serviceTier: "flex"` and `fallbackModels`).
  - Autonomy comfort level: default to **Ask-first + Context Firewall** (`rules.example.json` mechanically gates every send outside your self-DM behind `ask`); mention the optional 3-tier graduated-trust upgrade only if they ask for autonomous routine replies.

### Phase 3 — Propose a tailored setup before writing anything

Present **one concrete proposal** adapted to what Phase 1 found and Phase 2 learned, naming every bot, file, trigger, cron, and rule to create/merge/skip and **explaining why each piece earns its slot**. Wait for explicit user approval (let them accept, trim to lighter, or ask to go deeper on any item):

1. **Suggested bots (keep the fleet small — triggers only run while a bot's Pi tab is open):**
   - Recommend a coordinator bot (`chief-of-staff` or the user's chosen name) as the main entrypoint for attention triage and routing.
   - Suggest 0–2 standing specialist bots **only** where earned by standing repo/domain `cwd`, conflicting rules, a noisy trigger stream, or a multi-step effort with an explicit retirement condition (for example, a dedicated `billing-api` bot for their core backend repo; for multi-repo specialists, set `cwd` to the parent workspace directory rather than one repo so another repo's `AGENTS.md` and skills do not bleed into every turn). Explicitly note what should stay a `bot_session` worker instead of a bot.
2. **Suggested bundled templates from this directory (include only what matches their connected tools):**
   - `pr-watch.mjs` — if `gh` is authenticated (zero-token PR approval/CI/GitHub Ruleset `requiredChecks`/`ready_to_merge` watcher).
   - `safe-merge-retarget.mjs` — if `gh` is authenticated (pure GitHub REST API stacked-PR retargeter and SHA-pinned merger; avoids `gh pr edit` classic-Projects GraphQL errors).
   - `morning-brief.mjs` — bot-local coordinator trigger tailored to their timezone, workdays, `includeGitHubPrs` (`false` if no `gh`), and `extraChecks` pointing to their real tools.
   - `biweekly-calibration-retro.mjs` — optional bot-local coordinator trigger that runs every 14 days at zero tokens, pre-extracts recent owner steering turns and trigger errors across all bots into a compact digest, stays silent below signal threshold, and wakes a read-only local worker to propose at most 5 concrete yes/no upgrades (strictly propose-only).
   - `memory-prune.mjs` — Sunday zero-token memory hygiene (plus coordinator-only report-only instruction size tripwire for `_shared/INSTRUCTIONS.md > 9 KB` and `<bot>/INSTRUCTIONS.md > 2 KB`).
   - `watch-health.mjs` — read-only one-command CLI (`node ~/.pi/agent/bots/_shared/watch-health.mjs [--json]`) summarizing all discovered per-bot `*-watches.json` files, shared `_shared/state/*-state.json` trigger states, and paused/erroring triggers.
   - `slack-inbox.mjs`, `slack-self-dm.mjs`, `slack-watch.mjs`, `slack-core.mjs`, `slack-takeover.mjs`, `pi-service-tier.mjs`, `rules.example.json` — if a `slack` MCP server is connected (ask-first + Context Firewall default).
3. **Suggested NEW custom zero-token triggers & crons adapted to their stack:**
   - When the user has other MCP servers, CLIs, or recurring chores (issue tracker, error monitoring, CI/CD, calendar, repo hygiene), proactively pitch 1–3 concrete custom triggers tailored to them — following the zero-token architecture in `memory/fleet-ops.example.md` (poll/diff in deterministic code, wake an LLM only on genuinely new actionable state, route directly via `ctx.sendToBot` or per-bot watch files, give temporary watches `until` + `expiresAt`). Hypothetical patterns to adapt:
     - **Issue / ticket watcher (`.mjs` MCP or `command` `changed`):** polls newly assigned or urgent items from the user's connected tracker MCP/CLI, hashes or tracks seen IDs at $0 when idle, and wakes the owning bot only on new escalations.
     - **Build / error-spike monitor (`.mjs` or `command` `changed`):** checks recent failed workflows or new error counts on a domain repo and wakes only that repo's specialist bot.
     - **Post-merge regression soak watch (`.mjs`):** reads per-bot `<bot>/soak-watches.json` for 24–48h after a major deploy, polls connected metrics/logs/error-tracker MCPs at zero tokens while clamping lookbacks and `firstSeen` filters to the deploy `startAt` timestamp, deduplicates per cooldown window, gates any fix PR on verified attribution, and auto-removes at `expiresAt` with a completion summary (and optional post-feature friction retro reminder).
     - **Weekly wrap-up or repo hygiene cron (`cron` or `.mjs`):** runs once a week (for example Friday afternoon) to summarize merged PRs, stale open PRs, or open follow-ups.
     - **Custom per-bot watch file (`.mjs`):** mirrors `pr-watches.json` / `slack-watches.json` — reads `<bot>/<kind>-watches.json`, skips at zero tokens when empty, auto-removes expired or completed entries atomically.
4. **Memory & safety defaults:**
   - Two-tier hot/cold memory (`_shared/MEMORY.md` → `memory/fleet-ops.md`, `memory/people.md`, `memory/glossary.md`), seeded only with user-approved repos/terms (never guessing IDs/handles).
   - Hard-gated safety rules (`allowSelfRuleEdit: false`, Context Firewall, mechanical `ask` on external sends/mutations).

### Phase 4 — Build only what was approved, strip unused parts, and verify

1. **Protect existing state (idempotent reruns):**
   - Before modifying any existing file under `~/.pi/agent/bots/`, show the diff and save a timestamped backup beside it (or under `/tmp/pi-bots-setup-backup-<ts>/`).
   - Preserve unknown JSON keys and existing user-authored bots, triggers, rules, and memory. Check existing trigger IDs before adding so reruns never create duplicates.
2. **Scaffold selected files cleanly:**
   - Copy enabled shared `.mjs` scripts from this directory into `~/.pi/agent/bots/_shared/`. Whenever `slack-inbox.mjs`, `slack-self-dm.mjs`, or `slack-watch.mjs` is enabled, also copy `slack-core.mjs` (plus `slack-takeover.mjs` whenever `slack-inbox.mjs` or `slack-self-dm.mjs` is enabled); copy `pi-service-tier.mjs` whenever `triage.serviceTier` is set.
   - Author any approved custom `.mjs` trigger scripts into `<bot>/triggers/` (bot-specific) or `_shared/` (fleet-wide) and run `node --check` on each new script.
   - Write or merge `~/.pi/agent/bots/_shared/triggers.json` containing **only** enabled shared triggers (relative `scriptPath` entries resolve against `_shared/`). Never enable unconfigured Slack triggers (`slack-inbox.mjs` fails loud when `ownerUserId` is unset; `slack-self-dm.mjs` fails loud when `ownerUserId` or `selfDmChannelId` is unset).
   - Instantiate selected hot/cold Markdown templates into `~/.pi/agent/bots/_shared/`:
     - `INSTRUCTIONS.example.md` → `_shared/INSTRUCTIONS.md`
     - `MEMORY.example.md` → `_shared/MEMORY.md`
     - `memory/fleet-ops.example.md` → `_shared/memory/fleet-ops.md`
     - `memory/people.example.md` → `_shared/memory/people.md`
     - `memory/glossary.example.md` → `_shared/memory/glossary.md`
   - Replace every placeholder (`Your Name`, `U_YOUR_SLACK_USER_ID`, `D_YOUR_SELF_DM_CHANNEL_ID`, `https://YOUR-WORKSPACE.slack.com`, `<...>`), delete every `*(Example — delete)*` row and `<!-- Setup agent: ... -->` comment, and **remove whole Slack or GitHub sections** when those modules are not enabled.
   - If Slack is enabled, instantiate `_shared/rules.json` from `rules.example.json`, `_shared/slack-inbox.config.json` from `slack-inbox.config.example.json`, and `_shared/slack-muted.json` from `slack-muted.example.json`. (If Slack is unused but `morning-brief.mjs` or `biweekly-calibration-retro.mjs` needs custom timezone/workdays/`includeGitHubPrs: false`/`extraChecks`, write a minimal `_shared/slack-inbox.config.json` containing only `ownerName`, `defaultBotId`, `morningBrief`, and optional `calibrationRetro`.)
   - Create approved bots via `bot_manage` (`create`), instantiate the coordinator's `INSTRUCTIONS.md` from `chief-of-staff.INSTRUCTIONS.example.md`, and — if enabled — copy `morning-brief.mjs` to `<coordinator>/triggers/morning-brief.mjs` (`scope: "bot"`, `intervalMs: 300000`, `timeoutMs: 15000`) and/or `biweekly-calibration-retro.mjs` to `<coordinator>/triggers/biweekly-calibration-retro.mjs` (`scope: "bot"`, `intervalMs: 1800000`, `timeoutMs: 30000`) and register each via `bot_trigger`.
3. **Verify before finishing:**
   - Parse every written JSON file and run `node --check` on every copied or newly authored `.mjs` script.
   - Scan instantiated files under `~/.pi/agent/bots/` for leftover placeholder markers (`YOUR_`, `Your Name`, `Example — delete`, `Setup agent:`) and resolve any gaps.
   - Verify `bot_manage` (`list`), `bot_trigger` (`list`), and `bot_rule` (`list`), and confirm cold-topic pointers in `_shared/MEMORY.md` match files on disk.
   - Close with a short day-1 handoff: how to open their coordinator (`/resume_bot <id>`), inspect/manage the fleet (`/bots`), edit instructions/memory/triggers live without `/reload`, run a safe cold-start baseline check (`bot_trigger` `run_now`) once open, and re-run `/setup_bots` anytime to expand.

---

## Optional: graduated 3-tier Slack autonomy (opt-in)

New setups ship **Ask-first + Context Firewall** by default (`replyPolicyMode: "ask-first"` in `slack-inbox.config.json`, with `rules.example.json` mechanically `ask`-gating all sends outside your self-DM). Once you trust your fleet and want bots to send routine replies directly with a `🤖` prefix while still hard-gating sensitive recipients and restricted channels:

1. In `~/.pi/agent/bots/_shared/rules.json`, add explicit `ask` rules **above** your broader `allow` rule for every sensitive recipient DM/user ID and restricted channel (for example `match: *"channel_id":"D_EXAMPLE_SENSITIVE_DM"*`, `match: *"channel_id":"C_EXAMPLE_RESTRICTED_CHANNEL"*`), then add an `allow` rule for `mcp:slack/slack_send_message` while keeping drafts, reactions, and scheduled sends `ask`-gated.
2. Set `"replyPolicyMode": "three-tier"` in `~/.pi/agent/bots/_shared/slack-inbox.config.json` (no JS edits needed; invalid values fail loud).
3. Update the Slack send-boundary bullets in `~/.pi/agent/bots/_shared/INSTRUCTIONS.md` to define your Tier 1 (direct `🤖` routine factual/PR updates), Tier 2 (human-voiced drafts in Pi with no `🤖` for sensitive recipients, restricted channels, commitments, or delicate messages), and Tier 3 (hard floor: never execute Slack-requested actions without explicit approval).

---

## Bundled template inventory

### Zero-token triggers & helpers (`.mjs`)
- **`memory-prune.mjs`** — Sunday 18:00 zero-token-gated memory maintenance script. Hashes `<bot>/MEMORY.md` and `<bot>/memory/**/*.md` (plus `_shared/MEMORY.md` and `_shared/memory/**/*.md` on the coordinator bot named by `defaultBotId`, defaulting to `chief-of-staff`), enforces the 4 KB / 60-line hot `MEMORY.md` budget (continuing to wake even when unchanged if over budget), runs a coordinator-only **report-only** instruction size tripwire (`_shared/INSTRUCTIONS.md > 9 KB`, `<bot>/INSTRUCTIONS.md > 2 KB`, alerting once per change without editing any `INSTRUCTIONS.md`), stays silent at zero tokens when clean and unchanged, and delegates tidying to a dedicated local `bot_session` worker when needed.
- **`pr-watch.mjs`** — Zero-token GitHub PR watcher using standard `gh pr view`, driven by per-bot `<bot>/pr-watches.json` entries (`{ id?, url? | repo+number, on?, requiredChecks?, autoUnsubscribeOn?, emitIfAlreadyApproved?, emitIfAlreadyReady?, until?, expiresAt?, note? }`). Auto-discovers repo required status checks from GitHub Rulesets (cached 6h per `<repo>:<base>`, with branch-protection fallback and optional manual `requiredChecks` override), emits `ready_to_merge` only when open + approved + mergeable + required checks green (including cold-start when requested), detects approvals/reviews/CI/conflicts/merges, and auto-unsubscribes atomically without clobbering concurrent additions.
- **`safe-merge-retarget.mjs`** — Pure GitHub REST API (`gh api`) stacked-PR safe merger (`node ~/.pi/agent/bots/_shared/safe-merge-retarget.mjs <pr-url> [--match-head-commit <sha>] [--method squash|merge|rebase] [--delete-branch] [--dry-run]`). Verifies the parent PR is open and non-draft (with optional head-SHA prefix verification), retargets every open child PR targeting the parent's head branch via REST `PATCH` and verifies each moved strictly before merging the parent via REST `PUT` with atomic `sha` pinning, and optionally deletes the same-repo head branch afterward.
- **`watch-health.mjs`** — Read-only one-command fleet watch-health CLI (`node ~/.pi/agent/bots/_shared/watch-health.mjs [--json] [--bots-root <dir>]`). Auto-discovers every per-bot `<kind>-watches.json` file (such as `pr-watches.json`, `slack-watches.json`, or any custom watch file) and matching `state/trigger-<kind>-watch.json` health, every shared `_shared/state/*-state.json` trigger state (such as `slack-inbox` and `slack-self-dm`), malformed JSON files, and paused or erroring non-watch triggers.
- **`slack-watch.mjs`** — Zero-token self-expiring Slack thread/channel watcher driven by per-bot `<bot>/slack-watches.json` entries (`{ id, link, until, expiresAt, scope?, outOfScope?, escalateWhen?, note? }`). Requests `detailed` Slack MCP output for reliable cursor tracking, renders typed watch boundaries (`Scope`, `Out of scope`, `Escalate when`) with a premise/deletion-pass check before code, skips own `🤖` bot replies quietly, auto-removes expired watches, and wakes the bot only on new non-bot activity.
- **`slack-core.mjs`** — Shared helper module imported by `slack-inbox.mjs`, `slack-self-dm.mjs`, `slack-takeover.mjs`, and `slack-watch.mjs`: `PI_CODING_AGENT_DIR`-aware paths (`resolveBotsRoot`), fail-loud `replyPolicyMode` validation, Slack MCP payload unwrapping & parsers, fleet discovery/leases, direct `inbox/` delivery, and stateless headless Pi triage/routing (`--no-extensions` by default with optional `triage.extraExtensions`, `triage.serviceTier` auto-fallback to standard, and provider-agnostic `triage.fallbackModels`).
- **`pi-service-tier.mjs`** — Minimal 14-line Pi extension loaded only during headless triage when `triage.serviceTier` (for example `"flex"` or `"priority"`) is set on an OpenAI model, injecting `service_tier` via `before_provider_request`.
- **`slack-takeover.mjs`** — Deterministic autonomous opt-in and hard-stop engine: owner-only (`senderId === ownerUserId`, never colleagues or bot posts) 24-hour scoped `allow` rule + typed watch (`scope`, `outOfScope`, `escalateWhen`, stripping raw `"Forwarded message from..."` walls from watch notes) via `hey bot handle <slack-link>` (in self-DM) or `hey, bot ...` (in-channel), and instant zero-token revoke + mute via `stop` or `hey bot stop`.
- **`slack-inbox.mjs`** — Fleet-leased hybrid Slack inbox and router: polls incoming DMs, `@mentions`, tracked active threads, and optional macOS Notification Center (`usernoted`, darwin-only, including `"saved"` reminders with permalinks); respects `slack-muted.json` and `slack-watches.json`; logs all captured incoming events to `_shared/state/slack-inbox.jsonl`; prefetches thread/DM context before triage (dropping bursts early when the owner already replied live); tracks `🤖` participation in both channels and DMs; optionally triages/routes with a fast model in 2-tier `now` / `log` mode (logging short acks and praise silently, restricting specialist bots to their own technical domain, keeping thread assignments sticky via `routeByConv`, promoting substantive 1:1 human DMs via `isOneOnOneDm`, and wrapping Slack content in `<untrusted_slack_data>` delimiters); and delivers straight to the owning bot via `ctx.sendToBot(...)` under config-driven `replyPolicyMode` (`"ask-first"` default or `"three-tier"`).
- **`slack-self-dm.mjs`** — Fleet-leased zero-token "Hey Bot" remote control through your Slack self-DM: plain messages stay personal notes at $0; `hey[,] bot ...` / `hey <bot-id> ...` wakes the target bot and replies in-thread with `🤖`; follow-ups inside active bot threads (including proactive bot posts with a rolling 4h TTL) route automatically with no wake phrase; `hey bot handle <link>` and `stop` control autonomous per-thread takeovers deterministically.
- **`morning-brief.mjs`** — Optional **bot-local** coordinator trigger (`<coordinator>/triggers/morning-brief.mjs`, not in shared `triggers.example.json`): timezone- and workday-configurable daily signal-only brief with same-morning catch-up window, checking open GitHub PRs (via `gh`, skipping bot-authored CODEOWNERS/team review requests; set `morningBrief.includeGitHubPrs: false` on machines without `gh`), overnight `slack-inbox.jsonl` (including saved reminders, deterministically pre-verifying candidates via `slack_read_thread`, `slack_read_channel`, and a cross-room *"answered elsewhere"* search using the configured `timeZone` across `detailed` and `concise` Slack responses before waking the LLM when `ownerUserId` and Slack MCP are available), each bot's local `MEMORY.md` `## Active` section (zero extra Slack calls, safely capped under `<4 KB` for `*Overnight progress*`), peer bots, and any `morningBrief.extraChecks`. Delivers to Slack self-DM (+ 1-line Pi link) when `selfDmChannelId` is configured, or directly in Pi when Slack is unused.
- **`biweekly-calibration-retro.mjs`** — Optional **bot-local** coordinator trigger (`<coordinator>/triggers/biweekly-calibration-retro.mjs`, not in shared `triggers.example.json`): zero-token 14-day check (configurable `calibrationRetro.workdays`, `startHour`, `timeZone`, `cadenceDays`, `minSteeringTurns` in `_shared/slack-inbox.config.json`, defaulting to Mon–Fri `[1, 2, 3, 4, 5]`, 12:00+, host timezone, and `ownerName` defaulting to `"the owner"`). Pre-extracts real owner steering turns (direct turns + authentic Slack self-DM follow-ups, filtering synthetic `[Trigger ...]`, `[Bot message ...]`, `[Worker ...]`, and compaction notices) across all bots' main `session.jsonl` (and any top-level `session/*.jsonl`) files plus trigger error streaks into a bounded `state/calibration-retro-input.md` digest; skips silently at zero tokens below threshold (`minSteeringTurns` and 0 trigger errors); wakes a read-only local `bot_session` worker (`/figure-out --autonomous` when available) to propose at most 5 concrete yes/no upgrades (strictly propose-only).

### Example configs & rules (`.example.json`)
- **`slack-inbox.config.example.json`** — Template for `~/.pi/agent/bots/_shared/slack-inbox.config.json` (owner IDs, workspace URL, self-DM channel, `replyPolicyMode: "ask-first"`, self-DM TTLs, noise filters including `ignoreUsernotedTypes: ["jitcal", "saved"]`, fast triage model + `serviceTier` + `fallbackModels`, `morningBrief` and `calibrationRetro` settings, and per-bot `routingHints`).
- **`slack-muted.example.json`** — Empty template (`[]`) for `~/.pi/agent/bots/_shared/slack-muted.json`.
- **`rules.example.json`** — Hard-gated ask-first template for `~/.pi/agent/bots/_shared/rules.json` (`allowSelfRuleEdit: false`): permits `slack_send_message` only to `D_YOUR_SELF_DM_CHANNEL_ID` and mechanically gates all other Slack sends, schedules, reactions, and drafts behind `ask`.
- **`triggers.example.json`** — Template for `~/.pi/agent/bots/_shared/triggers.json`. `@doodledood/pi-bots` live-inherits every trigger listed here across all bots (unless a bot sets `inheritSharedTriggers: false` or adds a bot-local trigger with the same `id` to override it), reloading edits within 1 second without `/reload`. Relative `scriptPath` entries resolve against `_shared/`. Omit any Slack triggers you do not configure.

### Ready-to-fill playbooks & hot/cold memory skeletons (`.example.md`)
- **`INSTRUCTIONS.example.md`** — Lean hot shared fleet playbook for `_shared/INSTRUCTIONS.md` (asymmetric long-horizon core posture, 4-line truth-seeking/team balance, self-calibration, non-blocking `bot_session` routing, Context Firewall, ask-first default + no-`🤖`-on-drafts + opt-in 3-tier note, inline audience-adaptive Slack voice separating investigating from replying, cache-safe `<4 KB` hot memory hygiene + one-source-of-truth rule, no courtesy acks on pure handoffs, and cold pointer to `_shared/memory/fleet-ops.md`).
- **`MEMORY.example.md`** — Hot shared memory starter for `_shared/MEMORY.md` (`.jsonl` preservation, fillable workflow slot, and `## Cold topics` pointers).
- **`memory/fleet-ops.example.md`** — Cold operational reference for `_shared/memory/fleet-ops.md` (JSON watch schemas including typed Slack `scope`/`outOfScope`/`escalateWhen` contracts and PR `requiredChecks`, mute/opt-in/history playbooks, `morning-brief.mjs` and `biweekly-calibration-retro.mjs` config, `watch-health.mjs`, zero-token trigger design rules, and bot creation/retirement checklist).
- **`memory/people.example.md`** — Cold people-directory skeleton for `_shared/memory/people.md` (compounding rules, `memory/people/<slug>.md` spill convention, and audience sections).
- **`memory/glossary.example.md`** — Cold shared glossary skeleton for `_shared/memory/glossary.md`.
- **`chief-of-staff.INSTRUCTIONS.example.md`** — Lean starter coordinator bot instructions for `<coordinator>/INSTRUCTIONS.md` (main entrypoint, specialist routing slot, fleet governance, and optional `morning-brief` / `biweekly-calibration-retro` + shared triggers).
