---
name: architecture-principles
description: 'Architecture principles for pi-plugins: how its people want architecture work done, and why. Use before deciding on, planning, designing, prototyping, building or reviewing architecture work in this project.'
---

Edit rule: each line is a principle with its reason and when it yields. Decisions go to the
decision records, rules a check can hold go to the check, and a line is added only on a person's
yes, after sharpening an existing line is ruled out.

- **Extend the existing concern owner.** When an existing part already owns a concern (routing, permissions, experiment allocation, feature switching), extend it or fix small gaps inside it rather than adding a parallel mechanism or placing the need on an unrelated part — a second path drifts and stays invisible to everything keyed on the owner. Yields when a concrete failure shows the owner cannot express the need without changing what it means.
- **Widen or compose before adding concepts.** Exhaust widening an existing input, setting, or contract — or composing existing mechanisms for the same effect — before adding a new field, setting, mode, abstraction, or domain term, judging by desired effect and carried values rather than the new name — every new concept burdens every caller, reader, guard, and document. Yields when neither can express the need without changing existing meaning or incurring a concrete cost that outweighs the concept, naming the checked parts.
- **Earn new standing mechanisms.** Add a new standing mechanism (a service, scheduled job, dependency, vendor, or stored state) only when a real current product requirement, failure, abuse, or bill exposes a gap existing parts cannot fill, and choose the narrowest one — every standing mechanism adds ongoing state, cost, and cognitive load. Yields when a law or contract requires it before a gap shows.
- **Shape for committed plans, not speculation.** Shape a mechanism for committed plans or a second user that exists now (never blocking that path) without building generality nobody has raised — first-user-only shapes get reopened when planned work arrives, while speculative generality weighs down every change. Yields when shaping for the planned path costs clearly more now than adapting later.
- **Audit guarantees before replacing a working part.** Before replacing or retiring a working part, list what callers rely on from actual code, tests, and behavior rather than a summary, showing how the replacement keeps each guarantee or why it is dropped — unstated guarantees resurface painfully after the switch. Yields for urgent outage or security fixes, listing right after, or when all callers move in one test-pinned change.
- **Keep caller-specific choices with the caller.** Keep any decision belonging to one caller in that caller rather than the shared path — another caller can then choose differently without disturbing the rest. Holds without a yield; mechanics all callers share alike, such as tracing or retries, belong to no single caller.
- **Keep shared logic pure.** Have shared logic work only from its inputs, including the clock, and return values while entry points perform effects — pure logic behaves identically in tests and replays. Yields where the effect itself is the shared behavior.
- **Grow shared data shapes by addition.** Extend shared data shapes only by adding optional fields or new keys/versions, listing every reader before changing a stored value's meaning — unlocated readers fail silently during rollout. Yields for private shapes read by no external build, updated with all callers together.
- **Separate before serializing.** Give each concurrent writer its own owned record, file, key, or branch and combine on read before sharing one mutable target behind locks — eliminating contention prevents whole classes of lock and race defects. Yields when one shared write target is a real domain invariant; then serialize structurally rather than by convention.
- **Make operations idempotent and crash-safe.** Design retryable work so re-running from the state actually present ends in the same state, guarding non-repeatable effects (charges, messages) with a key recorded first, and committing crash leftovers (locks, temp files, claimed jobs, partial writes) atomically or making them recognizable as stale — retries and mid-run crashes are inevitable. Holds without a yield.
- **Check and commit shared state atomically.** Apply any decision depending on shared state in one atomic step, or re-check it after every pause — other writers act during pauses, invalidating earlier reads. Yields when acting on a stale decision is shown to cost nothing.
- **Give each lifecycle one transition owner.** Route a record's status changes through one single owner rather than updating status from scattered places — scattered transitions reach states nobody designed. Holds without a yield.
- **Bound data-driven work.** Cap work whose volume comes from data (per-item calls, model chains, retries) with an explicit count limit, stopping condition, and timeout — unbounded loops overrun budgets and shared systems. Yields for a small fixed set of explicit calls.
- **Give every wait an exit.** Give every external wait a defined way out (completed, retried a bounded number of times, or timed out, failed, or escalated) — waits without exits hang forever. Yields for long-lived listeners such as queue consumers that still stop cleanly on shutdown.
- **Rehearse migrations with a verified recovery path.** Change irreplaceable data shapes only via a migration rehearsed on a copy with a verified recovery path (rollback or tested backup restore), showing the rehearsal result with the change — a mid-migration failure without recovery strands live data. Yields for regenerable data; drop and rebuild it.

When someone asks for what a line here rules out — its reason reaches the case and its yield does
not apply — ask them first whether the principle has moved or this is an exception, showing the
line as it would read if it moved, unless they already said which, and change it only on their
yes. With nobody to ask, keep to the line and report the conflict first.

Before calling architecture work done, check it against these principles from a fresh start — a new
session, or a reviewer who did not do the work. Fix what departs unless the person chose the
departure, and check only each fix and what it touches rather than re-sweeping the whole change.
Name each departure kept, with the principle and why. Whenever you cite a principle from this
skill, name the specific choice it changed, and cite only skills you read in this session.
