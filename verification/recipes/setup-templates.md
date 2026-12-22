---
kind: setup
covers: setup
---
# Portable setup

The merge-oriented templates under `setup/` that bring a machine to this repository's Pi setup, with
secrets left as placeholders.

## How a user reaches it

- Following `setup/README.md` on a new machine.
- The `sync-pi-setup` project skill, which a person starts to refresh these templates from a local
  install. It leaves out the instruction files, which are edited here.

## Scenarios

### structure
Run: `npm run verify:structure`
Proves: the script tests (including bundled `packages/extensions/bots/templates/` trigger template tests) pass, every
install surface lists the same extensions, themes, skills, and setup files, `packages/extensions/bots/templates/*.mjs`
templates parse cleanly and contain no hardcoded Slack IDs, the instruction files hold no private
content (`project-checks` says which kinds), and the lockfile matches the manifests.

## Gotchas

- No scenario applies the templates to a machine; a real install stays a manual check.
