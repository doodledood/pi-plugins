---
kind: suite
covers: .
---
# Project checks

The checks this repository runs across the whole tree: the structure check, every workspace's
type check and every workspace's tests. Each scenario calls the root script `npm run verify`
runs, so there is still one definition of each check.

## How a user reaches it

- `npm run verify`, or its parts `npm run verify:structure`, `npm run typecheck` and `npm test`,
  which contributors call directly while iterating; the evidence a change rests on is a drive of
  this recipe.

## Scenarios

### structure
Run: `npm run verify:structure`
Proves: the script tests pass and every install surface lists the same extensions, themes,
skills and setup files, and the lockfile matches the manifests. No file holds private content: a
rule marked as one person's, a real home or checkout folder, a merge-rights file, a real Slack ID, or the owner's
name outside `LICENSE`. No commit that `origin/main` does not have yet holds a credential or
private content in its message, or a private name in its author or committer; without an
`origin/main` the run prints `commit messages: not checked`.

### types
Run: `npm run typecheck`
Proves: every workspace compiles with no type error.

### tests
Run: `npm test`
Proves: every workspace's tests pass.

## Gotchas

- Names this public repository cannot state, such as an employer's, come from the `PRIVATE_TERMS`
  environment variable, which CI fills from a repository secret. Without it the run prints
  `private terms: not checked`, so a local pass leaves that part to CI.
- It covers the whole tree, so `verify affected` names it for every change; it never counts as
  covering a path a user reaches, which the other recipes cover.
- A new workspace joins the root `test` and `typecheck` scripts by hand; until it does, these
  scenarios pass without running it.
- The tests need the workspace installed (`npm ci`; a bare checkout fails on `tsx: not found`) and
  `fd` and `rg` on `PATH`: the slack-companion helper tests run Pi's `find` and `grep` tools, which
  otherwise try to download those binaries and fail offline or behind a proxy with "fd is not
  available and could not be downloaded". On Debian or Ubuntu, `apt-get install fd-find ripgrep`
  and link `fdfind` as `fd`.
