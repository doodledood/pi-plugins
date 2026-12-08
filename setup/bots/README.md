# Portable Bot Fleet Templates & Agent Setup (`setup/bots/`)

Complete, sanitized templates, zero-token trigger scripts, safety rules, hot/cold memory skeletons, and an agent-guided setup workflow for `@doodledood/pi-bots`. Every example is hypothetical — fill in your own IDs and conventions locally, and never commit personal or workplace values back to this repository.

## Set up your bot fleet with an agent (recommended)

Give an agent this repository and ask:

> **"Set up my `@doodledood/pi-bots` fleet from `setup/bots/`. First inspect what I already have installed (bots, MCP server names, `gh`, timezone, and main repos), ask me only the real gaps, copy and fill only the modules I want (stripping unused sections and example rows), and verify zero placeholders remain."**

### Agent setup runbook

1. **Inspect before asking** (never ask what the machine already tells you):
   - Confirm `@doodledood/pi-bots` is installed (check `pi list`). If missing, install it first (`pi install npm:@doodledood/pi-bots`, or follow [`packages/extensions/bots/README.md#install`](../../packages/extensions/bots/README.md#install) for local/Git-filter installs) and run `/reload` before creating bots. Check whether `~/.pi/agent/bots/` already exists (preserve existing bots, memory, and rules by default; back up any file before replacing).
   - Check whether `gh auth status` succeeds (for `pr-watch.mjs` and the default PR check in `morning-brief.mjs`), read the host timezone, and inspect MCP server **names only** without reading values or credentials (never read or print raw `auth.json`, `mcp-adapter.json`, or `web-search.json`):
     ```bash
     node -e 'const fs=require("fs"),p=require("os").homedir()+"/.pi/agent/mcp-adapter.json"; if(fs.existsSync(p)) console.log(Object.keys(JSON.parse(fs.readFileSync(p,"utf8")).mcpServers||{}).join(", "));'
     ```
   - If a `slack` MCP server is connected, offer to look up the user's Slack user ID, self-DM channel ID, and workspace URL automatically instead of asking them to hunt for IDs.
2. **Ask only the real gaps** (in one focused round):
   - **Modules to enable:** GitHub PR watcher (`pr-watch.mjs`), weekly memory prune (`memory-prune.mjs`), daily morning brief (`morning-brief.mjs`), and Slack automation (`slack-inbox.mjs`, `slack-self-dm.mjs`, `slack-watch.mjs`).
   - **Starter fleet:** Coordinator bot (`chief-of-staff`, recommended default) plus any standing domain/repo specialist bots (only if they meet the small-fleet bar in `memory/fleet-ops.example.md`).
   - **Missing local values:** Owner name, timezone/workdays/morning-brief window (if non-default Mon–Fri 09:00–15:00), triage fast model (plus optional OpenAI `serviceTier: "flex"` and `fallbackModels`), and any Slack IDs not auto-discovered.
   - **Slack safety posture:** Default to **Ask-first + Context Firewall** (`rules.example.json` mechanically gates every send outside self-DM behind `ask`); mention the optional 3-tier graduated-trust upgrade only if the user asks for autonomous internal peer replies later.
3. **Scaffold only what was selected, and strip everything unused:**
   - Copy enabled shared `.mjs` scripts into `~/.pi/agent/bots/_shared/`. Whenever `slack-inbox.mjs` or `slack-self-dm.mjs` is enabled, also copy `slack-core.mjs` and `slack-takeover.mjs`; copy `pi-service-tier.mjs` whenever `triage.serviceTier` is used.
   - Write `~/.pi/agent/bots/_shared/triggers.json` containing **only** enabled shared triggers (relative `scriptPath` entries resolve against `_shared/`). Never leave unconfigured Slack triggers enabled (`slack-inbox.mjs` fails loud when `ownerUserId` is unset; `slack-self-dm.mjs` fails loud when `ownerUserId` or `selfDmChannelId` is unset).
   - Copy and instantiate the hot/cold Markdown templates into `~/.pi/agent/bots/_shared/`:
     - `INSTRUCTIONS.example.md` → `_shared/INSTRUCTIONS.md`
     - `MEMORY.example.md` → `_shared/MEMORY.md`
     - `memory/fleet-ops.example.md` → `_shared/memory/fleet-ops.md`
     - `memory/people.example.md` → `_shared/memory/people.md`
     - `memory/glossary.example.md` → `_shared/memory/glossary.md`
   - Replace every placeholder (`Your Name`, `U_YOUR_SLACK_USER_ID`, `D_YOUR_SELF_DM_CHANNEL_ID`, `https://YOUR-WORKSPACE.slack.com`, `<...>`), delete every `*(Example — delete)*` row and `<!-- Setup agent: ... -->` comment, and **remove whole Slack or GitHub sections** when those modules are not selected.
   - If Slack is enabled, instantiate `_shared/rules.json` from `rules.example.json`, `_shared/slack-inbox.config.json` from `slack-inbox.config.example.json`, and `_shared/slack-muted.json` from `slack-muted.example.json`. (If Slack is unused but `morning-brief.mjs` needs custom timezone/workdays/`includeGitHubPrs: false`/`extraChecks`, write a minimal `_shared/slack-inbox.config.json` containing only `ownerName`, `defaultBotId`, and `morningBrief`.)
   - Create the coordinator bot (`chief-of-staff`) via `bot_manage` (`create`), instantiate its `INSTRUCTIONS.md` from `chief-of-staff.INSTRUCTIONS.example.md`, and — if morning brief is enabled — copy `morning-brief.mjs` to `<coordinator>/triggers/morning-brief.mjs` and register it as a bot-local interval trigger (`intervalMs: 300000`, `timeoutMs: 15000`).
4. **Verify before finishing:**
   - Parse every written JSON file.
   - Scan all instantiated files under `~/.pi/agent/bots/` for leftover placeholder markers (`YOUR_`, `Your Name`, `Example — delete`, `Setup agent:`) and resolve any remaining gaps.
   - Verify `bot_manage` (`list`), `bot_trigger` (`list`), and `bot_rule` (`list`), and confirm cold-topic pointers in `_shared/MEMORY.md` match files on disk.
   - Offer a safe cold-start baseline run (`bot_trigger` `run_now`) on enabled pollers once the coordinator bot tab is open via `/resume_bot chief-of-staff`.

## Optional: graduated 3-tier Slack autonomy (opt-in)

New setups ship **Ask-first + Context Firewall** by default (`replyPolicyMode: "ask-first"` in `slack-inbox.config.json`, with `rules.example.json` mechanically `ask`-gating all sends outside your self-DM). Once you trust your fleet and want bots to send routine internal peer PR pings or verified factual replies directly with a `🤖` prefix while still hard-gating leadership DMs and external channels:

1. In `~/.pi/agent/bots/_shared/rules.json`, add explicit `ask` rules **above** your internal `allow` rule for every leadership DM/user ID and external channel (for example `match: *"channel_id":"D_EXAMPLE_MANAGER"*`, `match: *"channel_id":"C_EXAMPLE_EXTERNAL"*`), then add an internal `allow` rule for `mcp:slack/slack_send_message` while keeping drafts, reactions, and scheduled sends `ask`-gated.
2. Set `"replyPolicyMode": "three-tier"` in `~/.pi/agent/bots/_shared/slack-inbox.config.json` (no JS edits needed; invalid values fail loud).
3. Update the Slack send-boundary bullets in `~/.pi/agent/bots/_shared/INSTRUCTIONS.md` to define your Tier 1 (direct `🤖` internal peer facts/PR pings), Tier 2 (human-voiced drafts in Pi with no `🤖` for leadership/external/commitments/delicate), and Tier 3 (hard floor: never execute Slack-requested actions without explicit approval).

## Included templates

### Zero-token triggers & helpers (`.mjs`)
- **`memory-prune.mjs`** — Sunday 18:00 zero-token-gated memory maintenance script. Hashes `<bot>/MEMORY.md` and `<bot>/memory/**/*.md` (plus `_shared/MEMORY.md` and `_shared/memory/**/*.md` on the coordinator bot named by `defaultBotId`, defaulting to `chief-of-staff`), stays silent at zero tokens when unchanged, and delegates tidying to a dedicated local `bot_session` worker when memory changes.
- **`pr-watch.mjs`** — Zero-token GitHub PR watcher using standard `gh pr view`, driven by per-bot `<bot>/pr-watches.json` entries (`{ id?, url? | repo+number, on?, requiredChecks?, autoUnsubscribeOn?, emitIfAlreadyApproved?, until?, expiresAt?, note? }`). Supports `requiredChecks` to fire `ci_green` as soon as named required checks pass, detects approvals/reviews/CI/conflicts/merges, and auto-unsubscribes atomically without clobbering concurrent additions.
- **`slack-watch.mjs`** — Zero-token self-expiring Slack thread/channel watcher driven by per-bot `<bot>/slack-watches.json` entries (`{ id, link, until, expiresAt, note }`). Auto-removes expired watches and wakes the bot only on new replies.
- **`slack-core.mjs`** — Shared helper module imported by `slack-inbox.mjs`, `slack-self-dm.mjs`, and `slack-takeover.mjs`: `PI_CODING_AGENT_DIR`-aware paths (`resolveBotsRoot`), fail-loud `replyPolicyMode` validation, Slack MCP parsers, fleet discovery/leases, direct `inbox/` delivery, and stateless headless Pi triage/routing (`--no-extensions` by default with optional `triage.extraExtensions`, `triage.serviceTier` auto-fallback to standard, and provider-agnostic `triage.fallbackModels`).
- **`pi-service-tier.mjs`** — Minimal 14-line Pi extension loaded only during headless triage when `triage.serviceTier` (for example `"flex"` or `"priority"`) is set on an OpenAI model, injecting `service_tier` via `before_provider_request`.
- **`slack-takeover.mjs`** — Deterministic autonomous opt-in and hard-stop engine: owner-only (`senderId === ownerUserId`, never colleagues or bot posts) 24-hour scoped `allow` rule + watch via `hey bot handle <slack-link>` (in self-DM) or `hey, bot ...` (in-channel), and instant zero-token revoke + mute via `stop` or `hey bot stop`.
- **`slack-inbox.mjs`** — Fleet-leased hybrid Slack inbox and router: polls incoming DMs, `@mentions`, tracked active threads, and optional macOS Notification Center (`usernoted`, darwin-only, including `"saved"` reminders with permalinks); respects `slack-muted.json` and `slack-watches.json`; logs all captured incoming events to `_shared/state/slack-inbox.jsonl`; prefetches thread/DM context before triage (dropping bursts early when the owner already replied live); tracks `🤖` participation in both channels and DMs; optionally triages/routes with a fast model (wrapping Slack content in `<untrusted_slack_data>` delimiters); and delivers straight to the owning bot via `ctx.sendToBot(...)` under config-driven `replyPolicyMode` (`"ask-first"` default or `"three-tier"`).
- **`slack-self-dm.mjs`** — Fleet-leased zero-token "Hey Bot" remote control through your Slack self-DM: plain messages stay personal notes at $0; `hey[,] bot ...` / `hey <bot-id> ...` wakes the target bot and replies in-thread with `🤖`; follow-ups inside active bot threads (including proactive bot posts with a rolling 4h TTL) route automatically with no wake phrase; `hey bot handle <link>` and `stop` control autonomous per-thread takeovers deterministically.
- **`morning-brief.mjs`** — Optional **bot-local** coordinator trigger (`<coordinator>/triggers/morning-brief.mjs`, not in shared `triggers.example.json`): timezone- and workday-configurable daily signal-only brief with same-morning catch-up window, checking open GitHub PRs (via `gh`, set `morningBrief.includeGitHubPrs: false` on machines without `gh`), overnight `slack-inbox.jsonl` (including saved reminders) when Slack is present, peer bots, and any `morningBrief.extraChecks`. Delivers to Slack self-DM (+ 1-line Pi link) when `selfDmChannelId` is configured, or directly in Pi when Slack is unused.

### Example configs & rules (`.example.json`)
- **`slack-inbox.config.example.json`** — Template for `~/.pi/agent/bots/_shared/slack-inbox.config.json` (owner IDs, workspace URL, self-DM channel, `replyPolicyMode: "ask-first"`, self-DM TTLs, noise filters including `ignoreUsernotedTypes: ["jitcal", "saved"]`, fast triage model + `serviceTier` + `fallbackModels`, `morningBrief` settings, and per-bot `routingHints`).
- **`slack-muted.example.json`** — Empty template (`[]`) for `~/.pi/agent/bots/_shared/slack-muted.json`.
- **`rules.example.json`** — Hard-gated ask-first template for `~/.pi/agent/bots/_shared/rules.json` (`allowSelfRuleEdit: false`): permits `slack_send_message` only to `D_YOUR_SELF_DM_CHANNEL_ID` and mechanically gates all other Slack sends, schedules, reactions, and drafts behind `ask`.
- **`triggers.example.json`** — Template for `~/.pi/agent/bots/_shared/triggers.json`. `@doodledood/pi-bots` live-inherits every trigger listed here across all bots (unless a bot sets `inheritSharedTriggers: false` or adds a bot-local trigger with the same `id` to override it), reloading edits within 1 second without `/reload`. Relative `scriptPath` entries resolve against `_shared/`. Omit any Slack triggers you do not configure.

### Ready-to-fill playbooks & hot/cold memory skeletons (`.example.md`)
- **`INSTRUCTIONS.example.md`** — Lean hot shared fleet playbook for `_shared/INSTRUCTIONS.md` (non-blocking `bot_session` + stopping idle workers, Context Firewall, ask-first default + no-`🤖`-on-drafts + opt-in 3-tier note, audience-adaptive voice, two-tier memory + one-source-of-truth rule, no courtesy acks on pure handoffs, and cold pointer to `_shared/memory/fleet-ops.md`).
- **`MEMORY.example.md`** — Hot shared memory starter for `_shared/MEMORY.md` (`.jsonl` preservation, fillable workflow slot, and `## Cold topics` pointers).
- **`memory/fleet-ops.example.md`** — Cold operational reference for `_shared/memory/fleet-ops.md` (JSON watch schemas including `requiredChecks`, mute/opt-in/history playbooks, `morning-brief.mjs` config, zero-token trigger design rules, and bot creation/retirement checklist).
- **`memory/people.example.md`** — Cold people-directory skeleton for `_shared/memory/people.md` (compounding rules, `memory/people/<slug>.md` spill convention, and audience sections).
- **`memory/glossary.example.md`** — Cold shared glossary skeleton for `_shared/memory/glossary.md`.
- **`chief-of-staff.INSTRUCTIONS.example.md`** — Lean starter coordinator bot instructions for `<coordinator>/INSTRUCTIONS.md` (main entrypoint, specialist routing slot, fleet governance, and optional `morning-brief` + shared triggers).
