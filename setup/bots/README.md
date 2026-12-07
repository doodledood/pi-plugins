# Portable Bot Trigger Templates (`setup/bots/`)

Reusable, zero-token-first trigger scripts and example configs for `@doodledood/pi-bots`. Copy what you want into `~/.pi/agent/bots/_shared/` and fill in your local IDs — never commit filled-in personal or workplace IDs back to this repo.

## Included templates

- **`memory-prune.mjs`** — Sunday 18:00 zero-token-gated memory maintenance script. Hashes `<bot>/MEMORY.md` and `<bot>/memory/*.md` (plus `_shared/MEMORY.md` on `chief-of-staff`), stays completely silent at zero tokens when memory is empty or unchanged, and delegates tidying to a dedicated local `bot_session` worker when memory has changed.
- **`slack-watch.mjs`** — Zero-token self-expiring thread/channel watcher driven by per-bot `<bot>/slack-watches.json` entries (`{ id, link, until, expiresAt, note }`). Auto-removes expired watches and wakes the bot only on new replies.
- **`slack-inbox.mjs`** + **`slack-inbox.config.example.json`** — Fleet-leased hybrid Slack inbox & router: polls incoming DMs, `@mentions`, active threads (via your connected `slack` MCP server), and optionally macOS Notification Center (`usernoted`); logs 100% of events to `_shared/state/slack-inbox.jsonl`; coalesces bursts; optionally triages with a fast model; and delivers straight to the owning bot via `ctx.sendToBot(...)`.
- **`slack-self-dm.mjs`** — Fleet-leased zero-token "Hey Bot" remote control through your Slack self-DM: plain messages stay personal notes at $0, messages starting with `hey bot` / `hey <bot-id>` wake the target bot and reply in-thread with `🤖`, and follow-ups inside an active bot thread route automatically with no wake phrase.
- **`default-triggers.example.json`** — Template for `~/.pi/agent/bots/_shared/default-triggers.json`. When present, `@doodledood/pi-bots` auto-seeds every newly created bot with these triggers (using `fleetLease: true` so shared fleet pollers fail over cleanly across open tabs).

## Setup

1. Copy the `.mjs` scripts you want into `~/.pi/agent/bots/_shared/`.
2. If using `slack-inbox.mjs` or `slack-self-dm.mjs`, copy `slack-inbox.config.example.json` to `~/.pi/agent/bots/_shared/slack-inbox.config.json` and fill in `ownerUserId`, `ownerName`, `workspaceUrl`, `selfDmChannelId`, `triage.model`, and `routingHints`.
3. Optionally copy `default-triggers.example.json` to `~/.pi/agent/bots/_shared/default-triggers.json` and replace `/ABSOLUTE/PATH/TO/.pi/agent/bots/_shared` with your local path (`~/.pi/agent/bots/_shared`).
4. Add the triggers to any already-existing bots with `bot_trigger` (or edit their `bot.json` — `@doodledood/pi-bots` picks up changes live without `/reload`).
