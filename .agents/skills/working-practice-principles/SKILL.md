---
name: working-practice-principles
description: 'Working practice principles for pi-plugins: how its people want work done, and why. Use before deciding on or making any change in this project.'
---

Edit rule: each line is a principle with its reason and when it yields. Decisions go to the
decision records, rules a check can hold go to the check, and a line is added only on a person's
yes, after sharpening an existing line is ruled out.

- **Verify on the real thing.** Show a change working on the actual run, page, or command it changes, and state what was not verified beside it — a stand-in passes while the real thing fails. Yields where the real thing cannot run safely; then name the stand-in as one.
- **Attack the premise.** After two failed fixes under the same assumption, stop, write that assumption down, and test it directly before trying a third — iterating inside a wrong mental model adds patches that never cure the fault. Yields when a prior failure was an unrelated typo or environment fault.
- **Automate repetitive work.** For repetitive edit sweeps, migrations, data analyses, or multi-case checks, write a small rerunnable script proved on one unit first instead of hand-applying or fanning out manual edits — scripts catch every case consistently and stay rerunnable without needing throwaway scripts committed. Yields when the units are few enough to inspect directly or each needs distinct judgment.
- **Sample before full runs.** Run any job that costs money, runs long, or reaches outside the project on a small sample first, and read and show that result before the full run — a fault caught on ten items costs ten. Yields when the job cannot be split.
- **Act on reversible work, ask on irreversible or added spend.** Go ahead on reversible work without waiting; an act that cannot be undone, reaches people outside the project, or spends more money waits for a named person whose approval is recorded, while one that spends less is not held for that reason alone — waiting on reversible work wastes time, and acting alone on irreversible work or new spend spends trust. Yields where that person delegated that kind of act in advance in words that name it.
- **Size by demand, not build effort.** Size and order work by people's demand and external constraints — review time, cost, another party's wait — rather than build effort, still landing larger work as thin slices — holding finished work for batches adds wait for nothing. Yields when an external deadline fixes the scope.
- **Show rendered options for look and flow.** The owner chooses the overall look and flow from rendered options, while smaller design calls are taken for them and listed — people picture different things from prose and judge best by looking. Yields for calls that change what people can do or pay, which go to the owner.

When someone asks for what a line here rules out — its reason reaches the case and its yield does
not apply — ask them first whether the principle has moved or this is an exception, showing the
line as it would read if it moved, unless they already said which, and change it only on their
yes. With nobody to ask, keep to the line and report the conflict first.

Before calling work done, check it against these principles from a fresh start — a new
session, or a reviewer who did not do the work. Fix what departs unless the person chose the
departure, and check only each fix and what it touches rather than re-sweeping the whole change.
Name each departure kept, with the principle and why. Whenever you cite a principle from this
skill, name the specific choice it changed, and cite only skills you read in this session.
