---
name: security-principles
description: 'Security and privacy principles for pi-plugins: how its people want security and privacy work done, and why. Use before deciding on, planning, designing, prototyping, building or reviewing security and privacy work in this project.'
---

Edit rule: each line is a principle with its reason and when it yields. Decisions go to the
decision records, rules a check can hold go to the check, and a line is added only on a person's
yes, after sharpening an existing line is ruled out.

- **Deny unless positively verified.** Allow access only when positively established from system-held evidence — a verified sign-in or stored record — rejecting anything missing, unknown, or merely client-asserted — failing open discloses data irreversibly. Holds without a yield.
- **Keep secrets and private user content out of logs.** Keep secrets, credentials, and private user content out of logs, metrics, and error reports, logging identifiers and counts instead — anything logged reaches everyone with log access for its full retention. Yields for an access-controlled store built specifically to hold that content.
- **Treat external content strictly as data.** Bind or escape external content — pages, files, messages, parameters, tool outputs — as data, never executing or following it as instructions, and bound its effects to its source's trust — otherwise external writers steer the system. Holds without a yield.
- **Keep security usable.** Place friction only on the guarded act, keep password managers, paste, and unsaved-work session recovery working, and never demand unmemorable rules — controls that fight everyday work get bypassed unsafely. Yields where law, compliance, or a documented threat model requires the specific friction, named with it.
- **Keep secrets out of code and rotatable.** Keep credentials, keys, and tokens out of source, version control, and client bundles; load them at runtime, scope them per environment, and rotate without code changes — committed secrets leak permanently and shared keys widen breaches. Yields for public keys or client IDs granting no private access.
- **Grant least privilege to services and jobs.** Scope each service, scheduled job, and integration credential to only the resources and actions its task needs — broad shared grants turn one compromise into full-system access. Yields inside a throwaway local environment holding no real data or external access.

When someone asks for what a line here rules out — its reason reaches the case and its yield does
not apply — ask them first whether the principle has moved or this is an exception, showing the
line as it would read if it moved, unless they already said which, and change it only on their
yes. With nobody to ask, keep to the line and report the conflict first.

Before calling security and privacy work done, check it against these principles from a fresh start — a new
session, or a reviewer who did not do the work. Fix what departs unless the person chose the
departure, and check only each fix and what it touches rather than re-sweeping the whole change.
Name each departure kept, with the principle and why. Whenever you cite a principle from this
skill, name the specific choice it changed, and cite only skills you read in this session.
