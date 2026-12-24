# pi-plugins repo guidance

- Keep every shareable resource individually installable: each extension and theme lives in its own package under `packages/`; global skills are intentionally excluded.
- Keep the root `package.json` Pi manifest in sync with all included extension/theme resource paths so Git package filters can select individual resources from this repo.
- Do not commit live Pi runtime state, credentials, OAuth material, session logs, caches, `node_modules`, raw `auth.json`, or unredacted API keys.
- Put the portable setup in top-level `setup/`; make it merge-oriented and template secrets/placeholders.
- Write everything here for any reader. This repository is public, people seed their own setups from it, and it is used on work machines. Leave out what is true only of its owner or their employer: names, merge rights, home folders and checkout layouts, other repositories, accounts, alert routes, and rules marked as one person's. That material stays in the owner's private configuration repository. In `npm run verify:structure`, `scripts/private-content.mjs` checks the files and `scripts/commit-messages.mjs` checks every commit message and author, and CI also checks both for a private list of names. CI sees a branch only once it is public, so a maintainer who holds that list sets `PRIVATE_TERMS` to it and runs the check before pushing.
- Nothing copies agent rules into or out of this repository automatically. When a person asks to bring a rule in, rewrite it for any reader instead of copying the file. Never add a schedule, hook or agent-chosen step that copies them. Reasons: `docs/adr/20261222-keep-this-repository-a-general-seed-that-nothing-copies-into.md`.
- Verify changes through `scripts/verify` (see *Project surfaces*); its `project-checks` recipe runs the structure check, every typecheck and every test.

## Fixing a fault

Before fixing a fault, write down what in the design allows it, every earlier fix to that part, and the design where it can't happen. If it isn't the first of its kind, build that design and remove the earlier fixes; add a check only for what no design can hold. A true one-off gets a small fix.

## Sync checklist for resource changes

When adding, removing, renaming, or moving an extension/theme, keep all install surfaces in sync in the same change:

- Root `package.json`: `workspaces` and `pi.extensions` / `pi.themes` paths.
- The resource package `package.json`: `name`, `description`, `keywords`, `pi.*`, `files`, `repository.directory`, version, and publish metadata.
- Package README: local install, future npm install, Git package-filter path, config/local-state notes.
- Root docs: `README.md` and `docs/installing.md` examples and resource lists.
- Setup templates: `setup/settings.local.example.json`, `setup/settings.example.json`, relevant `configs/*.json`, and `mcp-adapter.example.json` when MCP categories change.
- `scripts/verify-structure.mjs`: expected extension/theme lists and structural checks.
- `package-lock.json`: regenerate with `npm install --package-lock-only --ignore-scripts` when package metadata/workspaces change; remove `node_modules/` afterward.

If an extension starts reading or writing local files, env vars, credentials, browser profiles, caches, or generated state, document that in its package README and add/verify matching `.gitignore` coverage. Do not leave stale install paths such as `~/.pi/agent/extensions/<name>` unless that is truly the supported install mode.

## Project surfaces

<!-- setup-project surfaces v50 -->

This project keeps its direction, vocabulary, and decision memory in the repo — shared
ground for every contributor and agent, regardless of tooling. Read `NORTH_STAR.md` and
`CONTEXT.md` at the start of every session.

- **NORTH_STAR.md** — what this project is for and for whom, the principles it holds, how it
  measures progress, and the bets it rests on. Anchor on it scope, priority, outward claims, and
  any call the work's own contract does not settle — a mid-run pivot, whether to act on a
  review comment, what to leave alone. The choices made along the way live in `docs/adr/`,
  never in it. Each position carries a dated state
  (evidence / hypothesis / ruled / empty): new evidence may lower a state, but a
  position changes only by an authorized ruling, recorded with its decider and any explicit
  delegation. Owner-retained ends and bounds stay with the owner. A line gives grounds for a
  second look, not a veto: before it cuts an option, check that it covers the case. Where it
  does, a person decides; a run with no person present follows it and raises the challenge. The full form is `docs/NORTH_STAR_CONVENTIONS.md` — it is self-contained.
- **Scoped instructions** — coordinating Tickets in this repository follows
  `tickets/store-config.md`, which names the venue, the automation identity unattended runs
  need, and the escalation recipient. These apply within assigned work; they do not start work.
  Personal restrictions stay in the existing private instructions.
- **CONTEXT.md** — what words mean here. It is not optional reading: it exists to stop silent
  misreading, and nobody looks up a term they already believe they understand. Read it before
  naming things; add a term when the project settles one.
- **Working practice** — load the `working-practice-principles` skill (`.agents/skills/working-practice-principles/SKILL.md`) before deciding on or changing anything in the project.
- **Code work** — load the `code-principles` skill (`.agents/skills/code-principles/SKILL.md`) before deciding on, planning, designing, building or reviewing it.
- **Architecture work** — load the `architecture-principles` skill (`.agents/skills/architecture-principles/SKILL.md`) before deciding on, planning, designing, building or reviewing it.
- **Agent behavior work** — load the `agent-principles` skill (`.agents/skills/agent-principles/SKILL.md`) before deciding on, planning, designing, building or reviewing it.
- **Design work** — load the `design-principles` skill (`.agents/skills/design-principles/SKILL.md`) before deciding on, planning, designing, building or reviewing it.
- **Product work** — load the `product-principles` skill (`.agents/skills/product-principles/SKILL.md`) before deciding on, planning, designing, building or reviewing it.
- **Security and privacy work** — load the `security-principles` skill (`.agents/skills/security-principles/SKILL.md`) before deciding on, planning, designing, building or reviewing it.
- **Writing work** — load the `writing-principles` skill (`.agents/skills/writing-principles/SKILL.md`) before deciding on, planning, designing, building or reviewing it.
- **docs/adr/** — why decisions went the way they did. Open `docs/adr/README.md` before
  deciding a question a record may already cover, and when a change contradicts or narrows
  one. A record gives grounds, not a veto: follow it where its reasons still hold, and reopen
  it where a premise no longer holds or a need it did not weigh makes sense. A run with no
  person present never reopens a record a person holds — a person's decision or rejection, a
  `Strategy` record, or one whose `Decided by` does not plainly say an agent decided with no person's review — unless its assignment explicitly delegates that decision; it raises one to that person, citing it, only on a strong case that
  something material changed; a record an agent decided with no person's review it may reopen,
  listing each first in its report and pull request. A held record binds its reason and the
  trade-off it settled, not a specific it names only as one way to meet them: a run may change that
  specific while the reason holds, naming the record and the reason it kept, unless a person
  plainly chose it; a rejection or a `Strategy` record binds whole.
  Before proposing work, check the records for a rejection that covers it. Spending more money
  is a person's decision. Write new records per
  `docs/adr/CONVENTIONS.md` — it is self-contained, and writing one is one act: the
  record, the restatus of what it changes, and the index rebuild together.
- **Verification** — `scripts/verify`: how this project checks that its work still does its job.
  Run it before saying a change works, when reproducing a reported problem, and when a change
  touches something one of its recipes covers (`scripts/verify list` shows them); a change that
  needs a check no recipe has — or cannot directly observe what it changes — extends the
  harness with reusable checks or model-readable views (keeping generated captures
  uncommitted). Every change deletes throwaway scripts and keeps checks it meets sound and
  clean without weakening coverage or editing frozen scoring suites, reporting an overhaul
  that is a project of its own or unrelated edits barred by project rules instead. Every check this project keeps is a recipe, the checks it
  runs across the whole tree among them: call their commands directly while iterating, and drive the recipe for the
  evidence a change rests on. Recipes without the ask-first mark are free: run them as often as
  they help.
  Recipes marked ask-first cost money, quota, load on shared systems or effects outside the
  repository: run those only when a person runs them or has agreed. `scripts/verify --help` gives the
  rest.

## Version and install-ref policy

Pi clients install this repo via a Git source tracking the `main` branch (`git:github.com/doodledood/pi-plugins@main`), so installs and `pi update --extensions` always follow the latest version — no doc reference needs to move on release. Tags are not published for new versions; a few old `vX.Y.Z` tags remain as frozen historical snapshots.

- All Pi install snippets in docs (`README.md`, `docs/installing.md`, package READMEs, setup templates) reference `@main`. Do not reintroduce `@vX.Y.Z` pins into install examples.
- Prime Agent install snippets are deliberately ref-less (`git:github.com/doodledood/pi-plugins`). Prime Agent 0.7.0 treats any ref as pinned and silently skips pinned sources in `prime-agent package update` and in its startup update notice, so `@main` there means the package never updates. Do not "fix" those snippets to `@main`.
- Any change under `packages/**` must still bump the root `package.json` `version` (and the affected package's own `version`) in the same change. Bump minor for new features, patch for fixes, per semver — versions remain the release history and npm-publish metadata.
- `.github/workflows/version-bump-check.yml` fails PRs that touch `packages/**` without bumping the root version, so this can't regress silently.

## Coding Conventions

### Solution design

In any domain — code, process, tooling, docs, prompts — prefer the design that prevents a class of problems over the quick one that merely works today. And treat every problem you touch as one you should not meet again: leave the system so that class of problem cannot return, or costs less when it does. At any size of change, also make the next change — by anyone, human or agent — easier to get right, in proportion to how often that area changes; sound existing structure needs no redesign. This is an investment, not polish: time spent up front making code harder to get wrong is repaid as speed on every later change.

- Be ambitious; you are not human. A "make it faster" ask aims at about 100x, not +20%, and starts by asking what would make that possible; a rewrite or new architecture is fair game when it serves the goal. Estimate in agent time, minutes or hours rather than human weeks, and never scope down, phase out or defer work for a human-speed estimate. State the target and the assumption it rests on, so it can be challenged.
- The cheapest class of bugs to prevent is the code never written — before designing, ask whether the requirement itself is needed, and say so when it isn't. That includes what you propose yourself: an extra mode, rival path, or option earns a place in the build only when the next decision needs it; otherwise name it as a later addition.
- Design so a class of bugs cannot occur, whether or not one has occurred yet: illegal states unrepresentable, the invariant enforced where it cannot be bypassed, one source of truth instead of two that can disagree. This is the default for new code as much as for a fix — the design that closes the class beats the patch that handles the instance in front of you.
- Among designs that close the class, take the one with the fewest moving parts and the least hidden coupling. Reshaping a widely used type earns its churn when ordinary callers could otherwise get the next change wrong — which is usually why the bug happened; when every caller already passes through one owning operation, enforcing the invariant there is enough. Machinery heavier than the burden it removes is over-engineering, not design — unless the user asks to optimize for a different priority.
- Fail loud. No fallback, catch-and-continue, or default value that masks a failure unless degraded operation is explicitly wanted — silent wrong behavior costs more than a crash.
- A bug fix closes its class across the whole codebase by default, not only where the bug surfaced: if a loose string should have been a strict type, the type changes everywhere that value flows, and every sibling instance gets the same structural fix rather than its own patch. The wider diff is the point, not scope creep. Once the class is closed, delete what it made redundant — defensive checks and tests that only guarded the now-impossible state — but validation of untyped input (API payloads, database rows, user input) moves to the boundary where that input enters rather than disappearing. When the fix is urgent or the sweep is large, land the instance fix first and close the class in the change right after — sequenced, not dropped.
- When closing the class is genuinely out of reach, fix the instance and name the design that would close it — don't ship the patch as if it settled the matter.
- A rule that lives as a sentence someone must remember is a check waiting to be written — when a convention can be enforced by a type, lint, test, or CI gate, propose the enforcement. Price it like any machinery: worth building where failure is expensive or the surface is shared, not on a solo surface already verified locally.
- A new dependency is a recurring cost, not a one-time one — prefer the standard library or what the repo already uses, and justify any addition.
- Favor locality: keep what changes together in one place, so a change, a fix, or a check is made once rather than at every site. Work that has to be repeated across many sites points to a missing seam — close it when the work already passes through those sites or a bug class runs through it, and propose it separately otherwise. Clean the touched area enough for a durable fix either way.
- Unused is off. When a change removes or narrows something, delete what it leaves unused — code, config, flags, tests, docs, and mentions of the removed concept — rather than keeping or explaining it; keep an unused part only when the user explicitly asks for it. Leftovers mislead the next session about what is live.

### What counts as verified

- Evidence ranks: unit/integration tests > a written verification script > manual checking. Prefer targeted checks to full-suite reruns, and exhaust the automated options before asking the user to verify by hand.
- Code with existing test files gets its tests added or updated there, covering the layers the change actually touches — unit and integration where both apply.
- For e2e or integration work, write the verification script inline when feasible.
- Say plainly what you did not verify.

### Every pull request leaves the repository better

Each pull request must move the repository to a better place.

- Fix the debt on the pull request itself: what the work leaves behind or its review finds, not flagged for later. Pre-existing issues the work runs into get fixed there too, related or not. Only a gigantic one, a project of its own, stays out: ticket or report it with the reason.
- Nothing merges until everything passes, tests included. A test that cannot run is a failure of the app or its harness: fix the harness.
- Fix failures for real. Never reach green by removing, skipping or loosening a test, unless the test is useless or tautological; then say so in the description.

### Git and pull requests

- Conventional commits: `feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `test:`. Branches `feature/*`, `fix/*` unless the project says otherwise.
- Never let the shell expand text you publish, such as a commit or tag message, a pull request, an issue or a comment. Write it with your file tool or in a heredoc with a quoted marker (`<<'EOF'`), then pass the file (`git commit -F FILE`, `gh pr create --body-file FILE`). In double quotes or an unquoted heredoc, `$API_KEY` becomes the key itself, and backticks run as commands.
- Ship work as vertical slices. A ticket lands as small PRs off main, each a thin end-to-end slice — one feature stage through every layer it touches, handler + service + entity + tests — that is safe to land on its own. Vertical PRs, not layer PRs that carry no logic of their own and only make sense combined.
  - Don't over-split: each PR is a meaningful slice a reviewer can understand on its own, and a simple feature stays one PR rather than a pile of tiny ones. Aim for the fewest PRs that each land safely on their own.
  - A pull request body must not use a GitHub closing keyword (`Closes #N`, `Fixes #N`, and the same family) for a Ticket that still has slices to land. Only the last slice that lands the Ticket may close it. Qualifying the keyword, such as "Closes #N once the next slice lands", still closes the Ticket when that pull request merges.
  - Unfinished UI stays unreachable from the app's navigation or behind a flag. The final PR only wires the feature in so users can see it.
  - Stack PRs only when slices truly depend on each other, as deep as those dependencies need; otherwise each slice branches off main.
  - Small mechanical changes (renames, config, migrations, boilerplate) ride along with the logic that needs them; a sweeping mechanical refactor can still earn its own PR for reviewability. A PR's debt and the non-gigantic pre-existing issues it runs into are within its scope (see above).
- Open PRs substantially complete. The title names the real scope — the workflow and modules touched, not the immediate symptom. The description leads with what the change does and why it needed this design — the cross-module flow, the non-obvious decisions, the invariants preserved — not a file-by-file list.
- Land each change through a pull request wherever the repository can take one.
- **Merging:** Follow the repository's own rules on who merges. Where it has none and nobody has told you, open the pull request, get it ready, and leave the merge to the person who asked for the work.
- **Worktrees:** Where other people or agents may share a checkout, make each change in its own git worktree on its own branch, cut from the freshly fetched default branch, or use the harness's own worktree feature. To resume an existing branch, use a worktree of that branch. Leave the shared checkout on its default branch with no edits, and only fast-forward it. After the merge, remove the worktree and its local branch.

### Browser automation

- Scripts and tests that drive a browser (screenshots, Playwright, Puppeteer, CDP) launch Playwright's bundled Chromium or Chrome for Testing, never the installed browser a person uses, and close it cleanly. Driving the installed browser can disturb a person's profile and open tabs, and on macOS a killed launch can leave a full copy of the app in the temp folder.
