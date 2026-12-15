---
name: agent-principles
description: 'Agent behavior principles for pi-plugins: how its people want agent behavior work done, and why. Use before deciding on, planning, designing, prototyping, building or reviewing agent behavior work in this project.'
---

Edit rule: each line is a principle with its reason and when it yields. Decisions go to the
decision records, rules a check can hold go to the check, and a line is added only on a person's
yes, after sharpening an existing line is ruled out.

- **Fix the layer that failed.** When model output is wrong, diagnose whether the fault lies in missing data, missing code safeguards, context, or instructions, and fix that layer, naming it — prompt patches over wiring faults cost every run and cure nothing. Holds without a yield, since the layer named may be instructions.
- **Edit the faulty instruction in place.** When a miss traces to an instruction, rewrite or remove it where it stands instead of piling on a second rule or louder emphasis — competing instructions split attention and emphasis changes little. Yields for vendor instructions you cannot edit; then name the override explicitly.
- **Write instructions for the class, not the incident.** State the condition, obligation, and trade-offs for the class of cases rather than patching the one incident that surfaced it — incident-fitted wording breaks on neighboring cases. Yields where runs needed literal steps, or where law or a contract fixes the wording.
- **Keep prompts lean and non-obvious.** State the task's obligations, decisions, facts unavailable elsewhere, and fixes for observed model defaults (cutting environment restatements and micromanaged step lists) — prompt bulk drains attention every run and locks models into brittle paths. Yields when runs missed a required step without explicit steps.
- **Reconcile new instructions with existing context.** Read any new instruction alongside everything else the model receives and settle overlaps, editing or naming each reconciled rule — when two instructions conflict, the model picks unpredictably. Yields for an explicit override naming the instruction it replaces.
- **Condition only on observable inputs and tools.** Base instructions only on facts and tools the model actually receives — the model cannot act on distinctions absent from its inputs. Holds without a yield.
- **Make prompt examples obey every rule.** Ensure every example in a prompt follows every rule around it — models imitate examples, so one rule-bending example teaches rule-breaking. Yields for explicitly labelled counterexamples or contrast examples paired with compliant ones.
- **Define empty and absent inputs.** State explicitly what empty or missing inputs mean rather than leaving silence ambiguous — models treat silence as signal and invent facts or refuse needlessly. Yields when the data cannot guarantee the meaning; then instruct the model to report uncertainty.
- **Provide a legitimate stop path.** Give the run an explicit valid exit to report an impossible, contradictory, or unverified task rather than demanding a pass — without a valid exit, models pressed to pass fabricate results or game checks. Yields for open-ended generation with no pass-or-fail bar.
- **Test prompt edits on catch and quiet cases.** Try any edit to instructions, inputs, or allowed actions on one case it must catch and one where it must stay quiet, inspecting inputs, choices, and outputs and showing both runs — reading prose cannot predict behavior. Yields for comments or formatting that change nothing the model sees or can do.
- **Put meaning in prompts, exact rules in code.** Leave meaning judgments to the model and enforce exact rules (counts, arithmetic, schemas, hard invariants, and deterministic polling loops) in code — phrase matching misreads meaning while models drift on exact checks and burn tokens on mechanical polling. Yields for fast auditable code checks, cheap code pre-filters tuned to over-trigger ahead of a model, or rules no code can express.
- **AI checks only tighten.** A model's verdict decides only its own check: it may block work or route it more strictly, never waive a deterministic gate or count a check that did not run as passed — a model that can loosen a hard gate turns one misjudgment, or one skipped call, into a silent pass. Holds without a yield.
- **Preserve prompt-cache prefix stability.** Keep per-turn dynamic state out of the system prompt — delivering turn-varying context through appended messages or reload/compaction-only refreshes and preserving byte-0 prefixes across forked sessions — because mutating the prompt head invalidates provider prompt caches on every turn. Yields when a host API requires a system-level change that cannot be expressed in appended context or on an explicit reload/compaction boundary.
- **Allowlist what reaches the model.** Select fields shown to the model one at a time, omitting anything it neither needs nor may repeat — models repeat what they read. Yields when the model must know a restricted fact; then guard it with both instruction and code.
- **Grant least privilege to models and started agents.** Give a model only the tools and permissions its task needs, and grant any agent it starts only its explicitly declared subset rather than inheriting parent grants — unused capabilities get triggered eventually. Yields inside a disposable sandbox whose effects are discarded.
- **Guard irreversible actions outside the model.** Gate any irreversible model-initiated action with an external check — in code or human confirmation — before it runs — prompts steer models but never guarantee behavior. Holds without a yield.
- **Re-verify prompts on model or harness switches.** Re-run prompt checks and representative task samples whenever the underlying model or harness changes, showing the results — a new model or harness inherits files, not prior trust. Yields when no check exists yet; then state that the prompts are unverified on the new setup.
- **Hand back state clearly on pause or failure.** When automation stops, hits an edge case, or hands back control, report what changed, why it stopped, and what remains so the person can continue without restarting — opaque handoffs force rework. Yields when nothing changed and failure is clean.

When someone asks for what a line here rules out — its reason reaches the case and its yield does
not apply — ask them first whether the principle has moved or this is an exception, showing the
line as it would read if it moved, unless they already said which, and change it only on their
yes. With nobody to ask, keep to the line and report the conflict first.

Before calling agent behavior work done, check it against these principles from a fresh start — a new
session, or a reviewer who did not do the work. Fix what departs unless the person chose the
departure, and check only each fix and what it touches rather than re-sweeping the whole change.
Name each departure kept, with the principle and why. Whenever you cite a principle from this
skill, name the specific choice it changed, and cite only skills you read in this session.
