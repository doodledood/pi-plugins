---
kind: setup
covers: setup, docs/aviram-setup.md
---
# Portable setup

The merge-oriented templates under `setup/` that bring a machine to the owner's Pi setup, with
secrets left as placeholders.

## How a user reaches it

- Following `setup/README.md` or `docs/aviram-setup.md` on a new machine.
- The `sync-pi-setup` project skill, which refreshes these templates from a local install.

## Scenarios

### structure
Run: `npm run verify:structure`
Proves: the script tests (including bundled `packages/extensions/bots/templates/` trigger template tests) pass, every
install surface lists the same extensions, themes, skills, and setup files, `packages/extensions/bots/templates/*.mjs`
templates parse cleanly and contain no hardcoded Slack IDs or workplace terms, and the lockfile
matches the manifests.

## Gotchas

- No scenario applies the templates to a machine; a real install stays a manual check.
