---
name: working-practice-principles
description: 'Working practice principles for pi-plugins: how its people want work done, and why. Use before deciding on or making any change in this project.'
---

Edit rule: each line is a principle covering one distinct concern with its reason and one clean
yield. Decisions go to the decision records, rules a check can hold go to the check, and a line is
added only on a person's yes, after sharpening an existing line is ruled out.

- **Match review and polish to intended use.** Scale proof, documentation and polish to how long the work will live and who will rely on it. Work used once and then thrown away owes a sound premise, accurate facts, kept commitments and every safety and data rule, and nothing more, whatever another line here asks — extra passes delay feedback, but a mistake can steer the decision. Holds without a yield.
- **Verify on the real thing.** Show a change working on the actual run, page, or command it changes, and state what was not verified beside it — a stand-in passes while the real thing fails. Yields where the real thing cannot run safely; then name the stand-in as one.
- **Leave verification able to observe what you changed.** When a change exposes a perception, diagnosis, or testing gap, extend existing tests, checks, or verification tooling with reusable, model-readable views (naming what any view or summary still cannot prove and keeping generated captures uncommitted) — otherwise later sessions repeat the blind spot and checks pass without seeing what changed. Yields for frozen scoring or grading surfaces a run must not edit, or when a needed tooling rebuild is a project of its own (then name the gap and what remains unverified).
- **Solve problems at their source.** Fix recurring problems or workarounds at the decision, rule or shared part that produces them in code, design, prompts, documents or process. When moving or removing a misplaced responsibility, look across the project for others crossing the same boundary, even under different names — a local patch leaves the cause in place, and callers or stored data can lock in the same mistake elsewhere. Yields for a confirmed one-off, or when an urgent fix or large change lands the small fix first and tickets the root fix right after.
- **Attack the premise.** After two failed fixes under the same assumption, or successive fixes that each add a guard, refusal or exception around one concept, stop, write the shared assumption down, and test it directly before the next — iterating inside a wrong mental model adds patches that never cure the fault. Yields when a prior failure was an unrelated typo or environment fault, or when each guard has a cause of its own, such as a distinct invariant the concept itself carries.
- **Fix real defects now; defer additions and nits.** Each feedback round, fix the real correctness, security, and usability defects it raises in the work under review, move the features and UX additions it proposes (approved ones included) to follow-ups, and hold cosmetic nits for one pass once the loop converges — taking every comment as it lands piles up scope and polish. Yields when a person with authority keeps an item in scope after seeing its cost.
- **Delete and simplify before optimizing or automating.** Before replacing, migrating, speeding up, scaling, or building standing automation around an existing step, process, or component, test whether it can be deleted or simplified away — carrying over, optimizing, or automating unnecessary work locks in permanent complexity and preserves or speeds up the wrong thing. Yields for urgent incident mitigation, or where law, contract, or an external interface fixes the step verbatim.
- **Automate repetitive work.** For repetitive edit sweeps, migrations, data analyses, or multi-case checks, write a small rerunnable script proved on one unit first instead of hand-applying or fanning out manual edits, folding reusable check scripts into the project's verification tooling and deleting one-off throwaways after use — scripts catch every case consistently and stay rerunnable without leaving stray scripts behind. Yields when the units are few enough to inspect directly or each needs distinct judgment.
- **Sample before full runs.** Run any job that costs money, runs long, or reaches outside the project on a small sample first, and read and show that result before the full run — a fault caught on ten items costs ten. Yields when the job cannot be split.
- **Act on reversible work, ask on irreversible or added spend.** Go ahead on reversible work without waiting; an act that cannot be undone, reaches people outside the project, or adds to what the project or its owner is billed beyond the run's own model use waits for a named person whose approval is recorded, while one that spends less is not held for that reason alone — waiting on reversible work wastes time, and acting alone on irreversible work or new spend spends trust. Yields where that person delegated that kind of act in advance in words that name it.
- **Price ownership cost, not build effort.** Weigh options by permanent ownership cost (ongoing code and UI surface, bug surface, test drag, recurring manual upkeep, and external or cross-party dependencies) rather than build effort — cheap to build is not cheap to own, and skipping a sound fix or accepting recurring manual toil and external dependencies compounds ongoing drag. Yields when an external deadline forces a temporary bridge with a named exit.
- **Size by demand, not build effort.** Size and order work by people's demand and external constraints — review time, cost, another party's wait — rather than build effort, still landing larger work as thin slices — holding finished work for batches adds wait for nothing. Yields when an external deadline fixes the scope.

When someone asks for what a line here rules out — its reason reaches the case and its yield does
not apply — ask them first whether the principle has moved or this is an exception, showing the
line as it would read if it moved, unless they already said which, and change it only on their
yes. With nobody to ask, keep to the line and report the conflict first.

Before presenting a substantive proposal, decision, plan or design where these principles bear on
consequential choices — and before calling work done — check it against these principles —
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
