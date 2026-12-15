---
name: code-principles
description: 'Code principles for pi-plugins: how its people want code work done, and why. Use before deciding on, planning, designing, prototyping, building or reviewing code work in this project.'
---

Edit rule: each line is a principle with its reason and when it yields. Decisions go to the
decision records, rules a check can hold go to the check, and a line is added only on a person's
yes, after sharpening an existing line is ruled out.

- **Take the smallest sound diff.** Let what the change owes decide what it touches, taking the route that alters least without delivering less — a smaller sound diff is cheaper to review, reason through, and revert. Yields when the smallest route makes an already-named next change harder.
- **Migrate callers and delete legacy code.** When replacing an internal API or behavior, migrate internal callers and delete unused code, compatibility shims, flags, settings, and obsolete tests in the same change — leftovers mislead later readers and accumulate maintenance cost. Yields when outside callers depend on it, someone explicitly asks to keep it, or the migration is too large for one safe slice, with tracked follow-up.
- **Reshape resisting code first.** When code a change must build on resists it, refactor first in a separate behavior-preserving step held by tests, then make the change — building on a tangle compounds it, while pure refactors review cleanly. Yields when that code is not expected to change again.
- **Keep modules deep.** Give each module a small interface over a substantial job — callers learn little to gain much, and later changes touch one place. Yields for a module whose purpose is exposing a whole external interface, such as a third-party client.
- **Prefer small duplication over mode-flag helpers.** Keep small duplication rather than coupling unrelated callers behind shared helpers steered by mode flags — wrong abstractions grow branches and break one caller when another changes. Yields when the duplicated logic encodes one domain rule or invariant that must stay identical everywhere.
- **Drop pass-through layers.** Remove layers that only forward calls — each adds a file to read and change while deciding nothing. Yields for adapters and test seams kept thin on purpose.
- **Parse once at the boundary.** Validate and convert external data (requests, stored rows, files, model replies, user input) once at entry so internal code trusts the converted form without redundant re-validation or defensive nil checks — scattered checks drift apart and fail late. Yields for free text whose raw content is the point.
- **Verify external capabilities before mirroring patterns.** Before copying a parameter, client option, or protocol shape from another service, provider, or strategy, verify that the target actually supports and forwards it — assumed parity silently drops options or fails at runtime. Yields when the contract is already pinned by a live integration test.
- **Keep state narrow.** Hold mutable state in the narrowest scope its lifetime needs (return values over mutating caller-owned inputs or module-level state, and locals over long-lived fields) — wide mutable state hides data flow and couples unrelated calls. Yields where in-place mutation is the interface's contract or measured allocation cost demands it.
- **Let the type checker hold.** Narrow, parse, or remodel rather than bypassing the type checker with unsafe casts or catch-all defaults that hide unhandled variants — silencing the compiler turns compile-time guarantees into runtime failures. Yields where an untyped boundary requires one validated cast wrapping an external contract.
- **Fail visibly, never invent defaults.** Report a failure or missing value where it happens rather than masking it as success, zero, empty, or a plausible default — swallowed errors corrupt downstream checks silently. Yields where degraded operation is explicitly wanted; then the fallback signals itself as degraded and keeps the original failure readable.
- **Match surrounding conventions or replace everywhere.** Follow the existing pattern in surrounding code unless replacing it everywhere — two ways of doing one thing double what every reader must learn. Yields when replacing every site exceeds one safe slice (with tracked follow-up) or for isolated legacy code slated for removal.
- **Test observable behavior, not internals.** Assert caller-observable outcomes through the public interface so a test fails when behavior breaks and survives when only internals change — tests coupled to implementation break on refactors and miss real regressions. Yields for a unit with no caller-facing interface yet, tested at its own edge.
- **Write concrete, falsifiable test expectations.** Test with concrete inputs and literal requirement-derived expected values (never re-deriving expectations with production logic or asserting a fixture against itself) — self-referential checks pass when the logic is wrong. Yields where an independent reference oracle supplies expected values.
- **Pair negative tests with positive ones.** Pair any "never happens" test with a positive case exercising the real path — one-sided negative checks still pass when the behavior never runs. Yields for a pure rejection invariant with no positive counterpart.
- **Show the bug failing before the fix.** Accompany every bug fix with a test seen failing for the predicted defect itself (not a setup or syntax error), with the failing output shown — that failure proves the cause was understood. Yields when no automated test can reproduce it; then show the real failing run.

When someone asks for what a line here rules out — its reason reaches the case and its yield does
not apply — ask them first whether the principle has moved or this is an exception, showing the
line as it would read if it moved, unless they already said which, and change it only on their
yes. With nobody to ask, keep to the line and report the conflict first.

Before calling code work done, check it against these principles from a fresh start — a new
session, or a reviewer who did not do the work. Fix what departs unless the person chose the
departure, and check only each fix and what it touches rather than re-sweeping the whole change.
Name each departure kept, with the principle and why. Whenever you cite a principle from this
skill, name the specific choice it changed, and cite only skills you read in this session.
