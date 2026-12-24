---
name: product-principles
description: 'Product principles for pi-plugins: how its people want product work done, and why. Use before deciding on, planning, designing, prototyping, building or reviewing product work in this project.'
---

Edit rule: each line is a principle covering one distinct concern with its reason and one clean
yield. Decisions go to the decision records, rules a check can hold go to the check, and a line is
added only on a person's yes, after sharpening an existing line is ruled out.

- **Cut steps and gates ahead of value.** Give people what they came for in as few steps as possible with defaults that work out of the box, without asking for what the product already knows or gating ahead of the answer — extra steps, upfront setup, and premature gates lose people. Yields for protective gates (sign-in for saved work, consent, abuse limits, irreversible confirmations) or steps required to choose or verify what follows.
- **Build for a real need.** Add a feature, setting, or step only for a real need named in the change, and question a stated requirement much of the work rests on when its reason is unstated — every addition burdens every user and must be maintained. Yields for a pre-launch bet stated as one or a legal or compliance requirement.
- **Count the work a cut shifts to users.** Before cutting scope, even before launch, compare the intended task with and without it. Weigh the steps people would repeat and the tools they would have to build or run against what the cut saves — a simpler product can make the same job harder. Yields when no intended task changes.
- **Unpack umbrella labels against live reality.** Before committing scope from a pitch or umbrella feature name, inspect what currently ships and split the label into the concrete capabilities it bundles — debating abstract labels or stale specs commits teams to speculative work nobody explicitly chose. Yields for early brainstorming explicitly framed as exploration.
- **Make defaults work out of the box.** Choose defaults that work for most people without setup — including outside Pi users installing a single package on its own without sibling packages or the owner's local setup — and where a setting is needed, let people change it where its effect appears — hidden settings and assumed local setups leave people stuck. Yields when no single default fits a known group; then state the chosen default and why.
- **State costs before irreversible or metered acts.** State what will be consumed and what comes back before any act that spends resources, takes long, or cannot be undone, with no unannounced spending defaults — surprise costs feel like a trick. Yields when the cost is negligible.
- **Never silently degrade accuracy or completeness.** Never shorten a wait by silently thinning or approximating what the person receives — a fast wrong answer costs more trust than the wait it saved. Yields for clearly labelled streaming, paginated, partial, or approximate results while the full answer completes or instead of it.
- **Steer from observed behavior.** Base product calls on observed user behavior named in the change, shipping once good enough so live use steers the next round — live use beats anecdotes and speculation. Yields while no users exist yet; then name the call as a bet.
- **Verify the gap and noise floor before acting.** Confirm a reported gap is real, not a channel difference or a confounder, and measure its baseline noise before building or tuning against it — otherwise work chases artifacts and solves problems that are not there. Yields for a stated pre-launch bet with no live baseline yet, or for low-volume live products where sample sizes cannot clear statistical noise and direct qualitative evidence (replays, interviews, or concrete observed failures) grounds the move as an explicit bet.
- **Protect user work from loss.** Never let refreshes, releases, cancellations, or method changes destroy work a person created or earned — losing unforced user work causes the deepest harm. Yields to the person's deliberate informed act or legal retention deletion with advance warning and export.
- **Cap variable spend with clear fallback UX.** Put a hard cap and off switch on variable per-use costs above sensible use, queueing stopped work or telling the person why and how or when it can continue — one runaway loop or bad actor must not set the bill. Holds without a yield; only the owner moves the cap.
- **Give notice before breaking relied-on behavior.** Give visible advance notice before shipping breaking changes to documented contracts, interfaces, or established workflows — silent breaks shatter what people built on them. Yields for pre-launch or opt-in changes, or when removing harmful behavior, with notice right after.
- **Name how a feature proves it worked.** State before building the observable result that will show a feature worked, where to read it, and what observable miss triggers a revisit, pause, or removal — otherwise shipped cannot be told from working and unworked bets linger. Yields for a bug fix restoring known behavior or a small directly observed capability carrying no risky bet.

When someone asks for what a line here rules out — its reason reaches the case and its yield does
not apply — ask them first whether the principle has moved or this is an exception, showing the
line as it would read if it moved, unless they already said which, and change it only on their
yes. With nobody to ask, keep to the line and report the conflict first.

Before presenting a substantive proposal, decision, plan or design where these principles bear on
consequential choices — and before calling product work done — check it against these principles —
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
