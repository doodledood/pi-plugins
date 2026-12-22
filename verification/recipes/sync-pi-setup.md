---
kind: skill
covers: .agents/skills/sync-pi-setup
---
# Sync Pi setup skill

The project skill that brings a local Pi config back into the portable templates under `setup/`,
leaving out the shared instruction files.

## How a user reaches it

- Naming the skill in an agent session in this repository, such as `/sync-pi-setup`. An agent cannot
  choose it on its own.

## Scenarios

### structure
Run: `node scripts/verify-structure.mjs`
Proves: the skill names both companion files referenced by the portable agent instructions, and is
marked user-only for Claude Code, Pi and Codex.

## Gotchas

- This checks the published instructions only. Running a sync against a local install needs
  a separate, ask-first agent session.
