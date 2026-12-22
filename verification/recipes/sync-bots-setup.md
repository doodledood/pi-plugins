---
kind: skill
covers: .agents/skills/sync-bots-setup
---
# Sync bots setup skill

The project skill that performs privacy-safe two-way sync between the owner's local bot fleet
(`~/.pi/agent/bots/`) and this repository's bundled `packages/extensions/bots/templates/` and
`@doodledood/pi-bots` defaults.

## How a user reaches it

- Naming the skill in an agent session in this repository, such as `/sync-bots-setup dry-run` (modes
  `both`, `to-repo`, `to-local` and `dry-run`). An agent cannot choose it on its own.

## Scenarios

### structure
Run: `node scripts/verify-structure.mjs`
Proves: the skill is marked user-only for Claude Code, Pi and Codex.

## Gotchas

- No scenario runs a sync: it would start an agent session against a live local bot fleet. The first
  change that needs one adds it, marked ask-first.
