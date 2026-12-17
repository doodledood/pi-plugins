---
name: sync-bots-setup
description: Two-way sync between the local Pi bot fleet (~/.pi/agent/bots/) and this repository's bundled @doodledood/pi-bots templates (packages/extensions/bots/templates/) and built-in defaults. Use when reconciling drifted bot scripts, promoting portable bot improvements into the public repo, or pulling cleaner repo fixes back into local bots without leaking private or workplace material.
argument-hint: '<optional mode: both | to-repo | to-local | dry-run>'
---

# Sync Bots Setup (Two-Way)

**Sync goal:** Keep the public `packages/extensions/bots/templates/` and `@doodledood/pi-bots` defaults as close as possible to the owner's real daily bot setup — capturing the full operating model, workflows, and portable scripts/helpers — while keeping this public repository 100% clean of private or workplace specifics and never clobbering local runtime state.

## Modes

- **No argument or `both` (default):** Reconcile in both directions — merge portable improvements into the repo, keep the unified shared `.mjs` scripts identical on both sides, and back-sync the merged scripts to `~/.pi/agent/bots/_shared/`.
- **`to-repo`:** Promote portable improvements from `~/.pi/agent/bots/` into `packages/extensions/bots/templates/` and `DEFAULT_SHARED_INSTRUCTIONS` without modifying `~/.pi/agent/bots/`.
- **`to-local`:** Pull improvements from `packages/extensions/bots/templates/` into `~/.pi/agent/bots/_shared/` without editing the repo.
- **`dry-run`:** Inspect diffs in both directions and report the exact proposed changes without writing any files.

## Sync vs. Exclude boundary

### Always sync (generalized/sanitized)

- **Portable shared and coordinator scripts/helpers:** `fleet-mode.mjs`, `slack-*` (`slack-core.mjs`, `slack-inbox.mjs`, `slack-self-dm.mjs`, `slack-takeover.mjs`, `slack-watch.mjs`), `bot-notify.mjs`, `bot-slack-notify.ts` (optional local Pi extension template synced against `~/.pi/agent/extensions/bot-slack-notify.ts`), `pr-watch.mjs`, `repo-audit-watch.mjs`, `memory-prune.mjs`, `pi-service-tier.mjs`, `safe-merge-retarget.mjs`, `watch-health.mjs`, portable `morning-brief.mjs`, and portable `calibration-and-cost-retro.mjs`.
- **Full sanitized operating model and playbooks:** `INSTRUCTIONS.example.md`, `chief-of-staff.INSTRUCTIONS.example.md`, `MEMORY.example.md`, `memory/fleet-ops.example.md`, `memory/people.example.md`, `memory/glossary.example.md`, and example configs/rules/triggers (`slack-inbox.config.example.json`, `slack-muted.example.json`, `rules.example.json`, `triggers.example.json`).
- **Channel-agnostic core habits:** Strictly channel-agnostic operating rules promoted into `DEFAULT_SHARED_INSTRUCTIONS` in `packages/extensions/bots/extensions/bots/prompt.ts` (zero Slack, GitHub, or personal-file coupling).

### Never sync (stays strictly local)

- **Employer or internal-infrastructure watchers:** remote-pod watchers, internal CI/CD deploy watchers, and internal metrics/soak watchers.
- **Personal automation triggers:** personal private-repo backup triggers and personal upstream-diff triggers.
- **Personal contents and runtime state:** personal `MEMORY.md`, `memory/people.md`, `memory/people/*.md`, and `memory/glossary.md` contents; local `_shared/rules.json`, `_shared/triggers.json`, and `_shared/slack-muted.json`; and all live `state/`, `inbox/`, `session/`, and `.lock` files.
- **Private identifiers, webhook secrets, and specialist bots:** real people's names or colleague handles, real Slack/workspace IDs, hardcoded personal home paths or personal timezones, credentials and `~/.pi/agent/bot-notify-webhooks.json`, internal repo/service/product names, and work-domain specialist bots.

## Privacy & sanitization floor

- Replace every real example with a clearly hypothetical one (`example-org/billing-api`, `Alice`, `U_YOUR_SLACK_USER_ID`, `D_YOUR_SELF_DM_CHANNEL_ID`, `https://YOUR-WORKSPACE.slack.com`, `"the owner"` / `"Your Name"`).
- Never read or print raw secret values from `~/.pi/agent/auth.json`, `~/.pi/agent/mcp-adapter.json`, `~/.pi/web-search.json`, or `~/.pi/agent/bot-notify-webhooks.json`.
- Keep the public Slack autonomy default mechanically ask-first (`rules.example.json` gates all sends outside `D_YOUR_SELF_DM_CHANNEL_ID` behind `ask`; `replyPolicyMode: "ask-first"` by default; 3-tier mode stays opt-in via config).

## Sync mechanics by file class

1. **Unified shared `.mjs` scripts (byte-for-byte two-way merge):**
   `fleet-mode.mjs`, `memory-prune.mjs`, `pr-watch.mjs`, `repo-audit-watch.mjs`, `safe-merge-retarget.mjs`, `watch-health.mjs`, `slack-watch.mjs`, `slack-core.mjs`, `pi-service-tier.mjs`, `slack-takeover.mjs`, `slack-inbox.mjs`, `slack-self-dm.mjs`, `bot-notify.mjs` (plus optional local extension template `bot-slack-notify.ts` synced against `~/.pi/agent/extensions/bot-slack-notify.ts`).
   - Always diff both directions before editing — never blindly copy one side over the other.
   - Keep caller-specific choices (`ownerName`, `replyPolicyMode`, `digestWorkHours`, `triage.serviceTier`, `morningBrief`, `calibrationRetro`) in `_shared/slack-inbox.config.json` and webhook URLs in `chmod 600 ~/.pi/agent/bot-notify-webhooks.json` — and keep `watch-health.mjs` auto-discovering `<kind>-watches.json` and `_shared/state/*-state.json` generically — so both sides stay byte-for-byte identical without forking scripts or hardcoding personal IDs, workspace URLs, or timezones.
   - Preserve repo-side testability and hygiene (`resolveBotsRoot`, `ctx.now`, `ctx.manual`, `--no-extensions`, `?t=` hot-reload propagation, symlink safety, fail-loud config validation).

2. **Generalized coordinator scripts & sanitized playbooks (manual promotion — never copied verbatim to repo; never overwritten locally):**
   - Treat local coordinator triggers (`morning-brief.mjs`, `calibration-and-cost-retro.mjs`), `_shared/INSTRUCTIONS.md`, `_shared/MEMORY.md`, `_shared/memory/fleet-ops.md`, coordinator `INSTRUCTIONS.md`, and structural keys of `_shared/slack-inbox.config.json` as review inputs only.
   - Manually author generalized, portable edits in `packages/extensions/bots/templates/` (defaulting workdays to Mon–Fri `[1, 2, 3, 4, 5]`, timezone to the host timezone, and `ownerName` to `"the owner"`, with zero hardcoded personal paths or names) and promote strictly channel-agnostic habits into `DEFAULT_SHARED_INSTRUCTIONS` in `packages/extensions/bots/extensions/bots/prompt.ts` + `prompt.test.ts`.
   - Any repo-side edit under `packages/**` bumps `packages/extensions/bots/package.json` and root `package.json` together and regenerates `package-lock.json` (`npm install --package-lock-only --ignore-scripts`; remove temporary `node_modules/` before committing).

3. **Strictly local-only config & state (never promoted; never overwritten locally):**
   - Preserve all local-only files listed under *Never sync* untouched.
   - Update local `_shared/slack-inbox.config.json` only for explicitly required structural schema keys (such as `replyPolicyMode`), preserving every other local key verbatim.

## Workflow

1. **Inspect drift first:**
   ```bash
   for f in fleet-mode.mjs memory-prune.mjs pr-watch.mjs repo-audit-watch.mjs safe-merge-retarget.mjs watch-health.mjs slack-watch.mjs slack-core.mjs pi-service-tier.mjs slack-takeover.mjs slack-inbox.mjs slack-self-dm.mjs bot-notify.mjs; do
     echo "=== $f ==="
     diff -u "packages/extensions/bots/templates/$f" "$HOME/.pi/agent/bots/_shared/$f" || true
   done
   diff -u "packages/extensions/bots/templates/bot-slack-notify.ts" "$HOME/.pi/agent/extensions/bot-slack-notify.ts" || true
   ```
   Also inspect local coordinator triggers (`morning-brief.mjs`, `calibration-and-cost-retro.mjs`), `_shared/INSTRUCTIONS.md`, `_shared/MEMORY.md`, `_shared/memory/fleet-ops.md`, coordinator `INSTRUCTIONS.md`, and structural keys of `_shared/slack-inbox.config.json` against `packages/extensions/bots/templates/` and `packages/extensions/bots/extensions/bots/prompt.ts`.
   In `dry-run` mode, report the exact per-file findings and stop.

2. **Work in a git worktree for repo edits:**
   Follow repository worktree rules (create a dedicated sibling worktree off latest `origin/main`, leaving the shared checkout clean).

3. **Merge & update tests/docs (`both` or `to-repo`):**
   - Merge portable script improvements into `packages/extensions/bots/templates/`, update `*.example.md` / `*.example.json` / `README.md`, and update `DEFAULT_SHARED_INSTRUCTIONS` when channel-agnostic habits changed; bump `packages/extensions/bots/package.json` and root `package.json` versions + regenerate `package-lock.json`.
   - Add or update unit tests in `scripts/setup-bots.test.mjs` (and `packages/extensions/bots/extensions/bots/prompt.test.ts` / `onboarding.test.ts` when `prompt.ts` / `onboarding.ts` / `bot-slack-notify.ts` changed).
   - Ensure every file under `packages/extensions/bots/templates/` (except `README.md`) is documented with backticks in `packages/extensions/bots/templates/README.md`.

4. **Back-sync safely to local (`both` or `to-local`):**
   - Before overwriting any file in `~/.pi/agent/bots/_shared/` (or `~/.pi/agent/extensions/bot-slack-notify.ts`), run `diff -u` on each unified script and classify every hunk as **repo-only** (intended improvement), **local-only**, or **conflict**.
   - **Abort before copying** if any local-only or conflicting edit is not yet merged into `packages/extensions/bots/templates/`; reconcile it into `packages/extensions/bots/templates/` (or pause for the owner) and re-diff until every remaining diff is strictly repo-only.
   - Back up every destination file to a timestamped folder under `/tmp/pi-bots-backsync-backup-<ts>/`, then copy the 12 unified `.mjs` scripts from `packages/extensions/bots/templates/` into `~/.pi/agent/bots/_shared/` (and `bot-slack-notify.ts` into `~/.pi/agent/extensions/bot-slack-notify.ts` when installed locally).
   - Verify byte-for-byte parity (`cmp`) on all unified scripts and run local offline unit tests in `~/.pi/agent/bots/_shared/`.

5. **Verify:**
   - Whenever `packages/` changed, run `scripts/verify drive bots` and `scripts/verify drive project-checks` (with temporary workspace deps installed), remove temporary `node_modules/`, and run `scripts/verify drive setup-templates` and `scripts/verify drive package-manifest` (or `scripts/verify drive setup-templates` alone if only non-package docs/skills changed).
   - Scan `git diff` and untracked files for real names, Slack IDs, workplace terms, personal home paths/timezones, or credentials before committing.
   - Report what changed in the repo, what changed locally (with backup path when applicable), parity status, and verification results.
