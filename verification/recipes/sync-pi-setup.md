---
kind: skill
covers: .agents/skills/sync-pi-setup
---
# Sync Pi setup skill

The project skill that copies the owner's local Pi setup back into the portable templates under
`setup/`.

## How a user reaches it

- Asking an agent in this repository to sync or refresh the setup from the local install.

## Scenarios

### structure
Run: `node scripts/verify-structure.mjs`
Proves: the skill names both companion files referenced by the portable agent instructions.

## Gotchas

- This checks the published instructions only. Running a sync against a local install needs
  a separate, ask-first agent session.
