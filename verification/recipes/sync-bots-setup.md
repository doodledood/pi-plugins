---
kind: skill
covers: .agents/skills/sync-bots-setup
---
# Sync bots setup skill

The project skill that performs privacy-safe two-way sync between the owner's local bot fleet
(`~/.pi/agent/bots/`) and this repository's bundled `packages/extensions/bots/templates/` and
`@doodledood/pi-bots` defaults.

## How a user reaches it

- Asking an agent in this repository to run `sync-bots-setup` (in `both`, `to-repo`, `to-local`, or
  `dry-run` mode).

## Scenarios

None yet: a scenario would start an agent session against a live local bot fleet, and the first
change to the skill that needs it adds one, marked ask-first.
