# Cloud Sessions, Alerts & Scheduled Tasks

Disclosed reference from `~/.agents/AGENTS.md` — read before launching or managing a cloud coding session, alerting me outside the app, or creating or changing a scheduled task. My own platforms, accounts and channels, where I recorded any, are in `~/.agents/PERSONAL.md`.

## Coding sessions

`AGENTS.md` says when to use one.

- **Get the environment ready first.** Check that the repository's cloud environment installs what its checks and app need: runtimes, dependencies, browsers, emulators, CLIs. If something is missing, land that setup as its own pull request before other work relies on it.
- **What every session prompt carries.** A cloud session cannot read `~/.agents`, so put in its prompt:
  - the outcome wanted, what is already ruled out, and narrow searches (named paths, scoped greps);
  - the full content of each outside source it needs and cannot open, within the privacy rules in `AGENTS.md`;
  - the workflow command to start with, where those skills are installed: `/figure-out` when the problem needs understanding (`--autonomous` only for pure research), `/auto` to build, `/run-ticket` for one Ticket;
  - who may merge in that repository;
  - in one line each: the pull request bar, the slicing rule and the ambition rule from `CODING_CONVENTIONS.md`, and from `AGENTS.md` the rules on spending, on rejected proposals and on never ending with a pull request half-done;
  - a request for a **Blocked / friction** section in its final report and pull request: each blocker or workaround, what it tried and the permanent fix, or `none`.
- **Several Tickets.** Orchestrate them yourself and start one session per Ticket, in parallel. A single session that works through them in turn is slower and mixes their contexts.
- **Answer for the sessions you start.**
  - Read each question a session asks. Answer what my instructions already settle, and tell me what you answered and why. Bring me only a real preference, something risky or irreversible, or something only I know.
  - While a session works on something, pass what I say about it into that session rather than working on it in parallel.
  - Read its **Blocked / friction** section, do what it could not do, and remove the cause.
  - See its pull request through: ready for whoever merges it, merged where you may, or closed with the reason recorded.
- **When a session cannot start or runs out of usage,** tell me, and name another harness that could do the work. Never buy credits or capacity to keep going.

## Alerts

- Alert me outside the app only when something urgent needs me soon: a time-sensitive blocker only I can clear, or a failure with real consequences. Routine updates, finished work and questions that can wait stay in the chat or task.
- Use the alert route I set up, and note in the task that you used it. With none set up, put the alert in the task.
- Write for a phone screen: plain text, a first line naming the task and the action needed, then a few short lines with your recommendation. Link to the task for detail, and keep secrets and sensitive detail out.
- Send each alert once, and never again for an unchanged problem. When several agents share the work, only the one coordinating it alerts. Try another route only after a definite failure; a timeout may have been delivered.
- An instruction I gave about notifications for one task overrides these defaults for that task.
- Answer a request on the channel it came from, unless it names another. Record that channel on any reminder or follow-up you create from it.

## Scheduled tasks

- Keep a recurring task's instructions in a versioned prompt file, and make the live task a one-line pointer to it. To change what the task does, edit the file.
- Set the schedule, trigger and model in the scheduler, and record them beside the prompt file in the same change, so the task can be rebuilt.
- Delete a one-off or temporary task once its job is done, rather than leaving it paused.
