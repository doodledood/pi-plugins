---
name: agent-principles
description: 'Agent behavior principles for pi-plugins: how its people want agent behavior work done, and why. Use before deciding on, planning, designing, prototyping, building or reviewing agent behavior work in this project.'
---

Edit rule: each line is a principle covering one distinct concern with its reason and one clean
yield. Decisions go to the decision records, rules a check can hold go to the check, and a line is
added only on a person's yes, after sharpening an existing line is ruled out.

- **Fix the layer that failed.** When model output is wrong, diagnose whether the fault lies in missing data, missing code safeguards, context, or instructions, and fix that layer, naming it — prompt patches over wiring faults cost every run and cure nothing. Holds without a yield, since the layer named may be instructions.
- **Edit and reconcile instructions in place.** Read any edit or new instruction alongside everything else the model receives (including examples) and rewrite, merge, or remove conflicting or overlapping rules where they stand instead of piling on extra rules or louder emphasis — competing instructions split attention and make models pick unpredictably. Yields when you cannot edit the conflicting text (such as vendor instructions); then name the explicit override.
- **Write instructions for the class, not the incident.** State the condition, obligation, and trade-offs for the class of cases rather than patching the one incident that surfaced it — incident-fitted wording breaks on neighboring cases. Yields where runs needed literal steps, or where law or a contract fixes the wording.
- **Keep prompts lean and non-obvious.** State the task's obligations, decisions, facts unavailable elsewhere, and fixes for observed model defaults (cutting environment restatements and micromanaged step lists) — prompt bulk drains attention every run and locks models into brittle paths. Yields when runs missed a required step without explicit steps.
- **Condition only on observable inputs, including empty or absent ones.** Base instructions only on facts and tools the model actually receives, and state what empty or missing inputs mean (including reporting uncertainty when silence is ambiguous) — models cannot act on unpassed distinctions and fill ambiguous silence by guessing or refusing. Holds without a yield.
- **State both the finish line and the abort exit.** Give every goal-directed or thoroughness-pushed run an observable condition for when the work is enough and an explicit valid exit to stop and report an impossible, contradictory, or unverified task — without a finish line models spin and over-verify, and without a valid abort exit they fabricate results or game checks. Yields for single-pass open-ended generation with no pass-or-fail or sufficiency bar.
- **Test prompt edits on catch and quiet cases.** Try any edit to instructions, inputs, or allowed actions on one case it must catch and one where it must stay quiet, inspecting inputs, choices, and outputs and showing both runs — reading prose cannot predict behavior. Yields for comments or formatting that change nothing the model sees or can do.
- **Put meaning in prompts, exact rules in code.** Leave meaning judgments to the model and enforce exact rules (counts, arithmetic, schemas, hard invariants, and deterministic polling loops) in code — phrase matching misreads meaning while models drift on exact checks and burn tokens on mechanical polling. Yields for fast auditable code checks, cheap code pre-filters tuned to over-trigger ahead of a model, or rules no code can express.
- **Gate recurring model runs on deterministic change checks.** Check for changed state in code (hashes, cursors, timestamps, or diffs) before invoking a model on a schedule — polling unchanged state wastes runs and invites spurious actions. Yields when no deterministic signal separates meaningful change from noise, or when the run is rare enough that maintaining change-detection state costs more than running it.
- **AI checks only tighten.** A model's verdict decides only its own check: it may block work or route it more strictly, never waive a deterministic gate or count a check that did not run as passed — a model that can loosen a hard gate turns one misjudgment, or one skipped call, into a silent pass. Holds without a yield.
- **Preserve prompt-cache prefix stability.** Keep per-turn dynamic state out of the system prompt — delivering turn-varying context through appended messages or reload/compaction-only refreshes and preserving byte-0 prefixes across forked sessions — because mutating the prompt head invalidates provider prompt caches on every turn. Yields when a host API requires a system-level change that cannot be expressed in appended context or on an explicit reload/compaction boundary.
- **Allowlist what reaches the model.** Select fields shown to the model one at a time, omitting anything it neither needs nor may repeat — models repeat what they read. Yields when the model must know a restricted fact; then guard it with both instruction and code.
- **Grant least privilege to models and started agents.** Give a model only the tools and permissions its task needs, and grant any agent it starts only its explicitly declared subset rather than inheriting parent grants — unused capabilities get triggered eventually. Yields inside a disposable sandbox holding no real data, secrets, or external network access whose effects are discarded.
- **Guard irreversible actions outside the model.** Gate any irreversible model-initiated action (such as charges, refunds, deletions, or external sends) with an external check (a person's confirmation, or a code or host-permission check enforcing any explicit advance delegation and its bounds) before it runs — prompts steer models but never guarantee behavior. Holds without a yield.
- **Re-verify prompts on model or harness switches.** When the underlying model or harness changes, re-run prompt checks and representative task samples and show the results, then try the work without each instruction, step or helper added for the old model's weaknesses and remove what no longer helps, leaving guards on access, spend and irreversible acts in place — a new model inherits files, not prior trust, and an outgrown workaround costs every run. Yields when no check exists yet; then state that the prompts are unverified on the new setup.

When someone asks for what a line here rules out — its reason reaches the case and its yield does
not apply — ask them first whether the principle has moved or this is an exception, showing the
line as it would read if it moved, unless they already said which, and change it only on their
yes. With nobody to ask, keep to the line and report the conflict first.

Before presenting a substantive proposal, decision, plan or design where these principles bear on
consequential choices — and before calling agent behavior work done — check it against these principles —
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
