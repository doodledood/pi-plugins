---
name: writing-principles
description: 'Writing principles for pi-plugins: how its people want writing work done, and why. Use before deciding on, planning, designing, prototyping, building or reviewing writing work in this project.'
---

Edit rule: each line is a principle with its reason and when it yields. Decisions go to the
decision records, rules a check can hold go to the check, and a line is added only on a person's
yes, after sharpening an existing line is ruled out.

- **Update docs in the same change.** Update documents, comments, and descriptions in the same change as what they describe — stale prose is trusted and misleads readers. Yields for decision records, which preserve what was decided and get superseded rather than edited.
- **Lead with what the reader must decide or do.** Open documents with what the reader needs to decide or act on, putting background after — readers stop early and read endings least. Yields for searchable reference material and sequential tutorials or narratives that build step by step.
- **Reports end at the destination.** Fold corrections into the final report and present the verified result, with what was worked around and what is still blocked or left undone, rather than the false starts behind it — readers act on the conclusion, not a transcript of the search. Yields for append-only logs or postmortems where chronology is the deliverable.
- **Use one term per concept.** Keep one consistent term for each concept across code, UI, and docs — a second name reads like a second thing. Yields when quoting an external source's term marked as theirs.
- **Match the reader's vocabulary and detail level.** Use words the intended reader knows at the detail level they need, keeping internal plumbing (commit hashes, internal IDs, file paths) out of non-technical text — unfamiliar jargon and plumbing stop reading cold. Yields for a coined project term defined once on first use, or when the reader asks for internal detail.
- **Cut filler for concrete facts.** Replace throat-clearing, empty intensifiers, and unbacked superlatives with concrete facts, actions, or reasons — filler delays the point and sounds like hype. Yields for social greetings or creative writing where warmth or cadence is the point.
- **Prove how-tos from a clean start.** Verify every how-to works from the page alone, shown by a new reader or a clean-environment solo walkthrough completing it — writers miss steps kept in their head. Yields where the page links to a single home rather than copying it, or for small factual fixes leaving steps intact.
- **Verify external schemas before documenting them.** Read exact tool, API, and parameter names from the live schema rather than internal code names — undocumented mismatches break every caller following the doc. Holds without a yield.
- **Explain systems as a problem-driven progression.** Explain a complex system from its simple baseline through the real residual problem that earns each next stage, rather than listing disconnected parts — readers understand why machinery exists when they see the failure that earned it. Yields for short reference lookups.
- **Fit voice to the moment.** Keep voice human and consistent while matching stakes (plain facts, accountability, and next steps first during failures, quieter in daily work, and absent from outputs the person presents as their own) — jokes during failures spend trust and brand voice intrudes on daily work. Yields for creative or editorial writing where readers chose that voice.

When someone asks for what a line here rules out — its reason reaches the case and its yield does
not apply — ask them first whether the principle has moved or this is an exception, showing the
line as it would read if it moved, unless they already said which, and change it only on their
yes. With nobody to ask, keep to the line and report the conflict first.

Before calling writing work done, check it against these principles from a fresh start — a new
session, or a reviewer who did not do the work. Fix what departs unless the person chose the
departure, and check only each fix and what it touches rather than re-sweeping the whole change.
Name each departure kept, with the principle and why. Whenever you cite a principle from this
skill, name the specific choice it changed, and cite only skills you read in this session.
