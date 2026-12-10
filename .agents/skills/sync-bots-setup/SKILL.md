---
name: sync-bots-setup
description: Two-way sync between the local Pi bot fleet (~/.pi/agent/bots/) and this repository's bundled @doodledood/pi-bots templates (packages/extensions/bots/templates/) and built-in defaults. Use when reconciling drifted bot scripts, promoting portable bot improvements into the public repo, or pulling cleaner repo fixes back into local bots without leaking private or workplace material.
argument-hint: '<optional mode: both | to-repo | to-local | dry-run>'
---

# Sync Bots Setup (Two-Way)

Keep the local bot fleet (`~/.pi/agent/bots/`) and this public repository (`packages/extensions/bots/templates/` + `packages/extensions/bots/extensions/bots/prompt.ts`) aligned without ever publishing private or workplace material and without clobbering local state.

## Modes

- **No argument or `both` (default):** Reconcile in both directions — merge portable improvements into the repo, keep the 10 shared `.mjs` scripts unified, and back-sync the merged scripts to `~/.pi/agent/bots/_shared/`.
- **`to-repo`:** Promote portable improvements from `~/.pi/agent/bots/` into `packages/extensions/bots/templates/` and `DEFAULT_SHARED_INSTRUCTIONS` without modifying `~/.pi/agent/bots/`.
- **`to-local`:** Pull improvements from `packages/extensions/bots/templates/` into `~/.pi/agent/bots/_shared/` without editing the repo.
- **`dry-run`:** Inspect diffs in both directions and report the exact proposed changes without writing any files.

## Privacy & sanitization boundary (hard floor)

- Never copy real people's names, colleague handles, real Slack/workspace IDs, internal repo/service/product/initiative names, recognizable real facts or incidents, employer/workplace terms, or credentials into this repository.
- Replace every real example with a clearly hypothetical one (`example-org/billing-api`, `Alice`, `U_YOUR_SLACK_USER_ID`, `D_YOUR_SELF_DM_CHANNEL_ID`, `https://YOUR-WORKSPACE.slack.com`).
- Never read or print raw secret values from `~/.pi/agent/auth.json`, `~/.pi/agent/mcp-adapter.json`, or `~/.pi/web-search.json`.
- Keep the public Slack autonomy default mechanically ask-first (`rules.example.json` gates all sends outside `D_YOUR_SELF_DM_CHANNEL_ID` behind `ask`; `replyPolicyMode: "ask-first"` by default; 3-tier mode stays opt-in via config).

## Three-tier file classification

1. **Unified shared `.mjs` scripts (byte-for-byte two-way merge):**
   `memory-prune.mjs`, `pr-watch.mjs`, `safe-merge-retarget.mjs`, `watch-health.mjs`, `slack-watch.mjs`, `slack-core.mjs`, `pi-service-tier.mjs`, `slack-takeover.mjs`, `slack-inbox.mjs`, `slack-self-dm.mjs`.
   - Always diff both directions before editing — never blindly copy one side over the other.
   - Keep caller-specific choices (such as `replyPolicyMode`, `triage.serviceTier`, `morningBrief`) in config — and keep `watch-health.mjs` auto-discovering `<kind>-watches.json` and `_shared/state/*-state.json` generically — rather than forking scripts so both sides stay byte-for-byte identical.
   - Preserve repo-side testability and hygiene (`resolveBotsRoot`, `ctx.now`, `ctx.manual`, `--no-extensions`, `?t=` hot-reload propagation, fail-loud config validation).

2. **Manual sanitized lesson promotion (never copied verbatim to repo; never overwritten locally):**
   - Local `_shared/INSTRUCTIONS.md`, `_shared/MEMORY.md`, `_shared/memory/fleet-ops.md`, coordinator `INSTRUCTIONS.md`, coordinator `morning-brief.mjs`, and structural keys of `_shared/slack-inbox.config.json`.
   - Treat these as review inputs only: extract portable lessons and manually author generalized, hypothetical-only edits in `packages/extensions/bots/templates/*.example.md`, `packages/extensions/bots/templates/morning-brief.mjs`, and `packages/extensions/bots/templates/slack-inbox.config.example.json`. Never copy local files verbatim into the repo and never overwrite the local originals.
   - Promote strictly channel-agnostic habits (zero Slack/GitHub/workplace coupling) into `DEFAULT_SHARED_INSTRUCTIONS` in `packages/extensions/bots/extensions/bots/prompt.ts` + `prompt.test.ts`. Because `packages/extensions/bots/templates/` lives inside `packages/extensions/bots/`, any repo-side edit under `packages/**` bumps `packages/extensions/bots/package.json` and root `package.json` together and regenerates `package-lock.json` (`npm install --package-lock-only --ignore-scripts`; remove `node_modules/` before committing).

3. **Strictly local-only files (never promoted to repo; never overwritten locally):**
   - `~/.pi/agent/bots/_shared/rules.json`, `_shared/triggers.json`, `_shared/slack-muted.json`, real `memory/people.md`, `memory/people/*.md`, and `memory/glossary.md` content, domain specialist bots, workplace-specific or custom deploy/soak/remote-session watcher scripts, and all live `state/`, `inbox/`, `session.jsonl`, and `.lock` files.
   - Only update local `_shared/slack-inbox.config.json` for explicitly required schema/config keys (such as `replyPolicyMode`), preserving every other local key verbatim.

## Workflow

1. **Inspect drift first:**
   ```bash
   for f in memory-prune.mjs pr-watch.mjs safe-merge-retarget.mjs watch-health.mjs slack-watch.mjs slack-core.mjs pi-service-tier.mjs slack-takeover.mjs slack-inbox.mjs slack-self-dm.mjs; do
     echo "=== $f ==="
     diff -u "packages/extensions/bots/templates/$f" "$HOME/.pi/agent/bots/_shared/$f" || true
   done
   ```
   Also inspect local `_shared/INSTRUCTIONS.md`, `_shared/MEMORY.md`, `_shared/memory/fleet-ops.md`, coordinator `INSTRUCTIONS.md`, and structural keys of `_shared/slack-inbox.config.json` against `packages/extensions/bots/templates/` and `packages/extensions/bots/extensions/bots/prompt.ts`.
   In `dry-run` mode, report the exact per-file findings and stop.

2. **Work in a git worktree for repo edits:**
   Follow repository worktree rules (create a dedicated worktree off `origin/main`, leaving the shared checkout clean).

3. **Merge & update tests/docs (`both` or `to-repo`):**
   - Merge new portable features into `packages/extensions/bots/templates/` scripts, update `packages/extensions/bots/templates/*.example.md` / `*.example.json` / `README.md`, and update `DEFAULT_SHARED_INSTRUCTIONS` when channel-agnostic habits changed; bump `packages/extensions/bots/package.json` and root `package.json` versions + `package-lock.json`.
   - Add or update tests in `scripts/setup-bots.test.mjs` (and `packages/extensions/bots/extensions/bots/prompt.test.ts` if touched).
   - Ensure every file under `packages/extensions/bots/templates/` is listed in `packages/extensions/bots/templates/README.md`.

4. **Back-sync safely to local (`both` or `to-local`):**
   - Before overwriting any file in `~/.pi/agent/bots/_shared/`, run `diff -u` on each of the 10 scripts and classify every hunk as **repo-only** (intended improvement), **local-only**, or **conflict**.
   - **Abort before copying** if any local-only or conflicting edit is not yet merged into `packages/extensions/bots/templates/`; reconcile it into `packages/extensions/bots/templates/` (or pause for the user) and re-diff until every remaining diff is strictly repo-only.
   - Back up every destination file to a timestamped folder under `/tmp/pi-bots-backsync-backup-<ts>/`, then copy the 10 unified `.mjs` scripts from `packages/extensions/bots/templates/` into `~/.pi/agent/bots/_shared/`.
   - Verify byte-for-byte parity (`cmp`) on all 10 scripts and run local offline unit tests in `~/.pi/agent/bots/_shared/`.

5. **Verify:**
   - Run `scripts/verify drive setup-templates` (plus `scripts/verify drive bots` and `scripts/verify drive project-checks` whenever `packages/` changed).
   - Scan `git diff` and untracked files for real names, Slack IDs, workplace terms, or credentials before committing.
   - Report what changed in the repo, what changed locally (with backup path), parity status, and verification results.
