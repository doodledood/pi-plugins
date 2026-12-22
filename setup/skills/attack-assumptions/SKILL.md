---
name: attack-assumptions
description: 'Exhaustively list every explicit and hidden assumption behind a plan, blocker, decision, or conclusion, attack each one against live ground truth, verdict what survives, and re-frame from what still stands. Use before escalating a decision, approval, or blocker; before committing to a design, architectural boundary, scope bundle, or exception; on a surprising blocker ("blocked because X") or forced binary choice; before finalizing a verdict, RCA, experiment conclusion, or ready/blocked claim; or when asked to list, attack, or stress-test assumptions.'
---

# Attack assumptions

Plans, escalations, blockers, and conclusions usually fail on unexamined premises — bundled work that is actually separable, imagined callers, inherited deadlines, folklore about platform guarantees, or a false binary choice. This skill lists every load-bearing assumption, attacks each against live ground truth, and proceeds strictly from what survives.

`deletion-pass` cuts unnecessary machinery; `attack-assumptions` stress-tests the beliefs that made that machinery, blocker, or trade-off look necessary.

## When to run, when to delegate cold, and when to skip

- **Before acting:** before escalating a decision, approval, or blocker; before committing to a design, architectural boundary, scope bundle, or security/process exception; whenever hitting a surprising blocker (*"we cannot because X"*) or a forced binary choice.
- **Before concluding:** before stating a verdict, RCA, experiment conclusion, or *"ready to ship / blocked"* claim — attack the beliefs behind your own conclusion (rival explanations, whether the claimed risk or win is real, whether the fix closed the class).
- **Fresh-context cold pass on high-stakes calls:** when stakes are high, the thread is long or compacted, or you authored the framing you are questioning (major escalations, architectural boundaries or exceptions, high-stakes RCAs or verdicts), delegate the enumeration and live-ground-truth attack (or a cold second pass) to an isolated, fresh-context read-only reviewer handed **only** the problem, raw evidence, and loaded principles/rules. Strip your own draft and framing so confirmation bias cannot protect the story. Where no isolated context exists, re-read cold line by line and note that the pass was self-checked.
- **Skip on:** trivial, local, reversible, mechanical edits or already-verified facts where no assumption could change the action.

## The protocol

Order is load-bearing: enumerate before testing, so you do not stop after checking the first easy premise.

1. **Enumerate every load-bearing assumption — explicit and hidden.** Use these seven blind spots as a quick mental sweep to uncover unspoken premises, **not** as a mandatory seven-row form to pad routine answers — list only assumptions that would actually change the action, options, or conclusion if false:
   - **Bundling & coupling:** must X and Y ship together, or are independent concerns glued into one scope?
   - **Callers & downstream:** who actually reads, calls, or breaks — verified consumers, or imagined ones?
   - **Platform & infra guarantees:** what does the runtime, API, database, CI, or host enforce vs. folklore?
   - **Blast radius & real risk:** what actually fails if this goes wrong, who is exposed, and how reversible is it?
   - **False dilemmas:** is *"A or B"* forced, or does dropping a hidden constraint open a cleaner option C?
   - **Timing & urgency:** must this happen now, in this slice, or is the deadline or gate inherited?
   - **Premise, bounds & rules:** does the problem, operating bound, or cited rule actually apply to this case?

   *Done when:* every belief that would change the action, options, or conclusion if false is listed, with no filler rows.

2. **Attack each assumption against live ground truth.** Test every listed item directly against reality: read live code, run read-only checks, inspect logs, traces, configs, runtime state, or neighboring services and callers. Prefer the probe that would *kill* the assumption over evidence supporting it. Verify absence claims too (*"none found"*, *"unused"*) by confirming the source observes that path. Run every cheap check that changes the action; treat memory, stale docs, and secondhand summaries as hypotheses to verify, not evidence. Leave an item unverified only when checking is out of reach (missing access, irreversible side effect, or a person's ruling).

   *Done when:* every listed assumption carries either a live observation (`file:line`, command output, runtime state, or authoritative record) or an explicit reason it cannot be checked here.

3. **Verdict each explicitly.** Assign exactly one verdict per assumption, backed by its evidence:
   - **`Busted`** — contradicted by live evidence; drop it from reasoning.
   - **`Mostly busted / nuanced`** — false as stated; state the exact narrow truth that holds.
   - **`Unverified`** — cannot be checked safely here; state what would test it and whether it is load-bearing.
   - **`Stands`** — confirmed by live ground truth.

4. **Check rule coverage before dropping obligations (no self-waiver).** Attacking assumptions never silently waives a covering principle, invariant, or owner-held rule in an unattended run. Separate two cases:
   - **Operating condition does not hold** inside your verified operating bounds (for example, importing internet-facing machinery for a path verified to be private-only) → record the verified operating bound and what would overturn it, rather than building unused machinery.
   - **Rule genuinely covers the case** → it yields only on verified yield evidence explicitly permitted by that rule, or an explicit ruling from the person who holds it. Surface the conflict cleanly instead of rationalizing past it.

5. **Re-frame and proceed strictly from what survives.** Strip every `Busted` premise and collapse any phantom blocker or forced binary choice it created. Unbundle false dependencies, name any cleaner option that opens up, and carry only `Stands`, narrowed `nuanced` truths, and verified operating bounds into the action, design, or recommendation. If a load-bearing assumption remains `Unverified` and needs access or a person's ruling, stop before guessing past it and surface that exact unknown with what rests on it.

## Output shape

Keep the report scannable and concrete:

- **Assumptions table (or numbered list):** `Assumption` | `Verdict` | `Evidence` (concrete citation or why unverified). Note whether a fresh cold reviewer ran or whether a high-stakes pass was self-checked.
- **What survives & new frame:** what collapsed, what unbundled, any verified operating bounds/overturn conditions or rule conflicts, and the cleaner path or remaining decision from what still stands. When every load-bearing assumption stands, say so plainly and proceed.

Keep the pass read-only and truth-seeking: attacking assumptions never silently takes irreversible actions or widens scope. When busting a premise overturns an earlier framing or owner-held decision, present the re-framed options cleanly instead of acting inside the broken frame.
