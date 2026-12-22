---
name: attack-assumptions
description: 'Exhaustively list every explicit and hidden assumption behind a plan, blocker, decision, or conclusion, attack each one against live ground truth, verdict what survives, and re-frame from what still stands. Use before escalating a decision, approval, or blocker; before committing to a design, architectural boundary, scope bundle, or exception; on a surprising blocker ("blocked because X") or forced binary choice; before finalizing a verdict, RCA, experiment conclusion, or ready/blocked claim; or when asked to list, attack, or stress-test assumptions.'
---

# Attack assumptions

Plans, escalations, blockers, and conclusions usually fail on unexamined premises — bundled work that is actually separable, imagined callers, inherited deadlines, folklore about platform guarantees, or a false binary choice. This skill lists **all** assumptions, attacks them one by one against live ground truth, and proceeds strictly from what survives.

`deletion-pass` cuts unnecessary machinery; `attack-assumptions` stress-tests the beliefs that made that machinery, blocker, or trade-off look necessary.

## When to run and when to skip

- **Before acting:** before escalating a decision card, approval, or blocker; before committing to a design, plan, architectural boundary, scope bundle, or security/process exception; whenever hitting a surprising blocker (*"we cannot because X"*) or a forced binary choice.
- **After acting / before concluding:** before stating a verdict, RCA, experiment conclusion, or *"ready to ship / blocked"* claim — attack the beliefs behind your own conclusion (rival explanations, whether the claimed risk or win is real, whether the fix closed the class).
- **Skip on:** trivial, local, reversible, mechanical edits or already-verified facts where no assumption could change the action.

## The protocol

Order is load-bearing: enumerate exhaustively before testing, so you do not stop after checking the first easy premise.

1. **Enumerate ALL assumptions — explicit and hidden.** Write down every belief the plan, blocker, or conclusion rests on, including unspoken ones. Sweep all seven blind spots before testing anything:
   - **Bundling & coupling:** must X and Y ship together, or are two independent concerns glued into one scope?
   - **Callers & downstream:** who actually reads, calls, or breaks — verified consumers, or imagined ones?
   - **Platform & infra guarantees:** what does the runtime, API, database, CI, or host actually enforce vs. folklore?
   - **Blast radius & real risk:** what actually fails if this goes wrong, who is exposed, and how reversible is it?
   - **False dilemmas:** is *"A or B"* forced, or does dropping a hidden constraint open a cleaner option C?
   - **Timing & urgency:** must this happen now, in this slice, or is the deadline or gate inherited?
   - **Premise & goal:** does the problem itself, the upstream ask, or the rule being satisfied still apply here?

   *Done when:* every belief that would change the action, options, or conclusion if false is listed — not only the obvious ones.

2. **Attack each assumption one by one against live ground truth.** Test every listed item directly against reality: read live code, run read-only checks, inspect logs, traces, configs, runtime state, or neighboring services and callers. Prefer the probe that would *kill* the assumption over more evidence supporting it. Verify absence claims too (*"none found"*, *"unused"*) by confirming the source actually observes that path. Run every check that is cheap and changes the action; treat memory, stale docs, and secondhand summaries as hypotheses to verify, not evidence. Leave an item unverified only when checking is genuinely out of reach (missing access, irreversible side effect, or an external person's ruling).

   *Done when:* every assumption carries either a live observation (file:line, command output, runtime state, or authoritative record) or an explicit reason it cannot be checked here.

3. **Verdict each explicitly.** Assign exactly one verdict per assumption, backed by its concrete evidence:
   - **`Busted`** — contradicted by live evidence; drop it from reasoning.
   - **`Mostly busted / nuanced`** — false as stated; state the exact narrow truth that holds.
   - **`Unverified`** — cannot be checked safely here; state what would test it and whether it is load-bearing.
   - **`Stands`** — confirmed by live ground truth.

4. **Re-frame and proceed strictly from what survives.** Strip out every `Busted` premise and collapse any phantom drama, blocker, or forced binary choice it created. Unbundle false dependencies, name any cleaner option that opens up, and carry only surviving `Stands` and narrowed `nuanced` truths into the action, design, or recommendation. If a load-bearing assumption remains `Unverified` and checking needs access or a person's ruling, stop before guessing past it and surface that exact unknown with what rests on it.

## Output shape

Keep the report scannable and concrete:

- **Assumptions table (or numbered list):** `Assumption` | `Verdict` | `Evidence` (concrete citation or why unverified).
- **What survives & new frame:** what collapsed, what unbundled, and the cleaner path or exact remaining decision from what still stands. When every load-bearing assumption stands, say so plainly and proceed.

Keep the pass read-only and truth-seeking: attacking assumptions never silently takes irreversible actions or widens scope. When busting a premise overturns an earlier framing or owner-held decision, present the re-framed options cleanly instead of acting inside the broken frame.
