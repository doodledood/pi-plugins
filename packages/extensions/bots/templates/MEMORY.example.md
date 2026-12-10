<!-- Setup agent: copy to ~/.pi/agent/bots/_shared/MEMORY.md, replace or remove optional bullets
     that do not apply, and delete these comments so the hot system prompt stays clean. -->

## Durable facts & traps
- **Preserve `.jsonl` session files:** Keep Pi and worker `.jsonl` session files on disk for history and resumability — stop idle worker processes (`bot_session stop`), never auto-delete `.jsonl` files.
- **Workflow & repo conventions:** *(Setup agent: add 1–3 concise, verified durable conventions for Your Name's main repos or tools, or delete this bullet until real facts accumulate.)*
- **Slack router (`slack-inbox`):** *(Remove if Slack is unused.)* Routes incoming Slack into 3 lanes (`now` immediate bot wake, `digest` work-hours read-only self-DM summary at 0 reasoning-bot tokens, `log` silent JSONL). Saved-for-later reminders (`usernoted` `"saved"`) log silently to `_shared/state/slack-inbox.jsonl` for morning-brief pickup instead of firing immediate wakes.

## Cold topics
- `memory/fleet-ops.md` — schemas and playbooks for `slack-watches.json`, `pr-watches.json`, `slack-muted.json`, `slack-inbox.jsonl`, `bot-notify.mjs` / `bot-slack-notify.ts`, `morning-brief.mjs`, `calibration-and-cost-retro.mjs`, `watch-health.mjs`, zero-token trigger design, and creating/retiring bots.
- `memory/people.md` (and linked `memory/people/<slug>.md`) — shared people and audience directory (Eng vs non-Eng vs External, Slack/DM/GitHub IDs, communication notes); read before messaging or drafting and update with verified facts.
- `memory/glossary.md` — shared glossary of repos, services, acronyms, and projects; read on demand and add newly encountered terms.
