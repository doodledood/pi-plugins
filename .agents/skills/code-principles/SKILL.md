---
name: code-principles
description: 'Code principles for pi-plugins: how its people want code work done, and why. Use before deciding on, planning, designing, prototyping, building or reviewing code work in this project.'
---

Edit rule: each line is a principle covering one distinct concern with its reason and one clean
yield. Decisions go to the decision records, rules a check can hold go to the check, and a line is
added only on a person's yes, after sharpening an existing line is ruled out.

- **Take the smallest sound diff.** Settle the design and scope first, including any root cause, sibling fixes and reshaping owed. Among changes that deliver that whole result, take the one that alters least — a smaller diff costs less to review, understand and revert. Yields when the smallest route makes an already-named next change harder.
- **Migrate callers and delete legacy code.** When replacing an internal API or behavior, migrate internal callers and delete unused code, compatibility shims, flags, settings, and obsolete tests in the same change — leftovers mislead later readers and accumulate maintenance cost. Yields when outside callers, an older build still running, or the tested way back depends on it, someone explicitly asks to keep it, or the migration is too large for one safe slice, with tracked follow-up.
- **Prefer small duplication over mode-flag helpers.** Keep small duplication rather than coupling unrelated callers behind shared helpers steered by mode flags — wrong abstractions grow branches and break one caller when another changes. Yields when the duplicated logic encodes one domain rule or invariant that must stay identical everywhere.
- **Parse once at the boundary.** Validate and convert external data (configuration at startup or command entry, requests, external API replies, stored rows, files, model replies, user input) once at entry so internal code trusts the converted form without redundant re-validation or defensive nil checks — scattered reads and checks drift apart and fail late on cold paths. Yields for free text whose raw content is the point.
- **Check interfaces at their source.** Before building on, copying or documenting an API, option or limit, confirm it in the live schema, the installed version or a real call, or in the provider's current documentation where those do not show it, not from memory, a sibling provider or internal code names — assumed interfaces drop options silently or fail at runtime. Yields when a live integration test already pins it.
- **Keep state narrow.** Hold mutable state in the narrowest scope its lifetime needs (return values over mutating caller-owned inputs or module-level state, and locals over long-lived fields) — wide mutable state hides data flow and couples unrelated calls. Yields where in-place mutation is the interface's contract or measured allocation cost demands it.
- **Keep shared logic pure.** Have shared logic work only from its inputs, including the clock, and return values while entry points perform effects — pure logic behaves identically in tests and replays. Yields where the effect itself is the shared behavior.
- **Let the type checker hold.** Narrow, parse, or remodel rather than bypassing the type checker with unsafe casts or catch-all defaults that hide unhandled variants — silencing the compiler turns compile-time guarantees into runtime failures. Yields where an untyped boundary requires one validated cast wrapping an external contract.
- **Fail visibly, never invent defaults.** Report a failure or missing value where it happens rather than masking it as success, zero, empty, or a plausible default — swallowed errors corrupt downstream checks silently. Yields where degraded operation is explicitly wanted; then the fallback signals itself as degraded and keeps the original failure readable.
- **Match surrounding conventions or replace everywhere.** Follow the existing pattern in surrounding code unless replacing it everywhere — two ways of doing one thing double what every reader must learn. Yields when replacing every site exceeds one safe slice (with tracked follow-up) or for isolated legacy code slated for removal.
- **Test observable behavior, not internals.** Assert caller-observable outcomes through the public interface so a test fails when behavior breaks and survives when only internals change — tests coupled to implementation break on refactors and miss real regressions. Yields for a unit with no caller-facing interface yet, tested at its own edge.
- **Write concrete, falsifiable test expectations.** Test with concrete inputs and literal requirement-derived expected values (never re-deriving expectations with production logic or asserting a fixture against itself) — self-referential checks pass when the logic is wrong. Yields where an independent reference oracle supplies expected values.
- **Run real collaborators; double only outside boundaries.** Test against real internal modules and in-process stores where practical rather than mocking internal collaborators, reserving test doubles for outside boundaries (external services, OS or I/O edges, clocks, randomness, or injected faults) — mocked internals prove the mock's assumptions instead of the system and break on refactors. Yields where the real collaborator is too slow for that test tier (paired with a test on the real path) or cannot run in the test environment (stated as unverified).
- **Show the bug failing before the fix.** Accompany every bug fix with a test seen failing for the predicted defect itself (not a setup or syntax error), with the failing output shown — that failure proves the cause was understood. Yields when no automated test can reproduce it; then show the real failing run.

When someone asks for what a line here rules out — its reason reaches the case and its yield does
not apply — ask them first whether the principle has moved or this is an exception, showing the
line as it would read if it moved, unless they already said which, and change it only on their
yes. With nobody to ask, keep to the line and report the conflict first.

Before presenting a substantive proposal, decision, plan or design where these principles bear on
consequential choices — and before calling code work done — check it against these principles —
together with any other loaded principles skills — from a fresh start (a new session or reviewer
who did not do the work, or a cold line-by-line self-check labeled self-graded where no isolated
context is available; skip small, local, reversible calls and disposable reaction drafts). Fix
what departs unless the person chose the departure, and check only each fix and what it touches
rather than re-sweeping the whole change; only a structural reshape that introduces a shape no
fresh check has seen gets one fresh check, and if structural departures remain afterward — or two
principles genuinely collide — stop and surface the competing shapes or trade-off, naming the
lines involved. Name each departure kept, with the principle and why. Whenever you cite a
principle from this skill, name the specific choice it changed, and cite only skills you read in
this session.
