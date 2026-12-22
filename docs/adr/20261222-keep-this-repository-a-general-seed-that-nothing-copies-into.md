# ADR: Keep this repository a general seed that nothing copies into automatically

## Status
Accepted; amended by 20261222-rewrite-public-history-once-to-remove-private-details (history was left alone here and rewritten afterwards)

## Area
publishing

## Decided by
The user, for the boundary, the ban on automatic copies and the order to remove private content. An agent in an unattended run, with no review, for how the check holds it and for what each file says now.

## Context
The repository is public. Its owner also uses it at work, and other people seed their own setups from it. Meanwhile a weekly job took the owner's private agent rules, filtered them for private names, copied them into `setup/` and merged its own pull request.

The filter caught names. It did not catch rules that were true only of the owner: which repositories agents may merge, where checkouts live, which desktop tool drives a browser, how assistants divide work and reach a phone, and dozens of rules marked as one person's dated rulings. Installed on someone else's machine, those rules are wrong. The check that kept workplace terms out had the same fault: it listed the employer's name and internal systems in a public file.

## Decision
This repository holds only content that is true for any reader. What is true only of its owner or their employer stays in the owner's private configuration repository, which is the source of truth for the owner's own rules.

- **Nothing copies agent rules automatically**, into this repository or from it into a project. The weekly job is gone. The skills that move content between a machine and this repository start only when a person names them, and `sync-pi-setup` no longer reads a machine's installed agent rules at all.
- **A rule moves by being rewritten.** When a person asks to bring one in, it is written here for any reader.
- **A person's own rules have one place**, `~/.agents/PERSONAL.md` on their machine, which the shared instructions read when it exists.
- **The check covers the kind of content, not only names.** The structure check fails on a rule marked as one person's, a real home or checkout folder, a merge-rights file, and the license holder's name outside `LICENSE`. Names this repository must not state reach the check from a repository secret, and it blanks them out of everything it prints.

Private details already in older decision records were replaced in place by neutral words, leaving each decision and its reasons as they were. Published history was left alone, as the 2026-08-11 record decided.

## Alternatives Considered
- **Keep the weekly copy with a stricter filter**: rejected — a filter finds names, and the harm came from rules that name nobody but fit only one person. A job that merges its own changes publishes whatever the filter misses.
- **Remove the agent rules from this repository**: rejected — they are part of what people seed from, and most of them hold for anyone.
- **Keep the workplace terms in the tree as hashes**: rejected — the terms are short names, so anyone can hash a list of company names and compare.
- **Drop the names and check patterns only**: rejected — an employer's or private project's name fits no pattern.

## Consequences

### Positive
- Someone installing the setup gets rules that fit them, with one marked place for their own.
- The check reads the same tree the public sees, on every pull request and on a push straight to `main`.

### Negative
- Improvements to the owner's private rules no longer arrive here on their own; someone has to notice and rewrite the ones worth sharing.
- A run on someone's machine checks the private names only when they set `PRIVATE_TERMS`. Before, the terms were in the tree, so every local run caught one before a push. Now, without the list, a name is caught in CI, after the branch is already public.
- A pull request from a fork or from Dependabot runs without the private names, because GitHub withholds secrets from it. The push to `main` after the merge is the first run that checks them.
- The private list is kept outside this repository, so a name missing from it passes.

## Enforced by
partly — `scripts/private-content.mjs`, run by `scripts/verify-structure.mjs` over every file name, link and text file, and in CI by `.github/workflows/structure-check.yml`, and the person-only marks `scripts/verify-structure.mjs` requires of `sync-pi-setup` and `sync-bots-setup`. Whether a rule that names nobody is still true for any reader stays judgment.

## Source
- Session: 2026-12-22, the owner's ruling that this repository must never hold private content and that nothing is copied automatically
- Related: Amends 20260811-keep-workplace-material-out-by-a-structure-scan and 20261108-embed-the-coding-conventions-in-the-root-agents-md
