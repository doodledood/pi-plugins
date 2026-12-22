# ADR: Rewrite public history once to remove private details

## Status
Accepted

## Area
publishing

## Decided by
The user, to rewrite the history, against the recommendation to leave it. An agent in an unattended run, with no review, for what the rewrite changes and how it was checked.

## Context
20261222-keep-this-repository-a-general-seed-that-nothing-copies-into cleaned the files on `main`. Older commits and tags still held what it removed: personal names and email addresses, names of an employer and of private projects, and rules written for one person. The 2026-08-11 record had rejected a rewrite because the strings were not secrets. The owner weighed that again after seeing how much the history held, and chose the rewrite.

## Decision
Rewrite `main` and every tag once, and publish the result with a forced push.

- **Identity**: every commit and tag by the owner carries the `doodledood` account and its GitHub no-reply address.
- **Names**: in every version of every file and in commit messages, private names became neutral words such as "the owner", and real home folders became placeholders. `LICENSE` keeps its holder.
- **Personal rules**: every old version of the shared instruction files became the general text of the day of the rewrite, because replacing names does not make a personal rule general. Commits that changed nothing else became empty and were dropped.
- **One file**: an old diagnostics file that recorded one person's session is gone from every version.
- **Today's files do not change**: the tree of `main` is the same before and after.

This is a repair, not a practice. Later private content is stopped before a merge by the structure check, and a second rewrite needs the owner's word.

## Alternatives Considered
- **Leave history alone**: it breaks nobody's clone or commit pin, and it was the recommendation — the owner rejected it, because the names stay readable to anyone who opens an old commit.
- **Start again from a single commit**: it removes the most — not chosen, because it also throws away the reasons and authorship that the history records.
- **Delete the repository and create it again**: it also removes old pull request pages — not chosen, because it loses issues, pull requests, stars and releases, and only the owner may delete a repository.

## Consequences

### Positive
- A new clone holds no private name or personal address in any commit, tag or message.
- Work after this has one public identity to keep to.

### Negative
- Every commit ID changed, so an old commit pin has to be replaced and an existing clone has to be reset to `origin/main`. Pushing from an unreset clone would bring the old history back.
- Commit signatures did not survive.
- A rewrite reaches the branches and tags of this repository. Copies held elsewhere are outside it.
- Old versions of the shared instruction files no longer show how those rules developed.

## Enforced by
partly — `scripts/private-content.mjs`, run by `scripts/verify-structure.mjs`, keeps private content out of the files of new commits. `scripts/commit-messages.mjs` reads the message, author and committer of every new commit: the same command runs it for a pull request, and `.github/workflows/structure-check.yml` for a push to `main`. Neither sees a branch or tag that is pushed without a pull request.

## Source
- Session: 2026-12-22, the owner's decision to rewrite the history
- Related: Supersedes in part 20260811-keep-workplace-material-out-by-a-structure-scan. Amends 20261222-keep-this-repository-a-general-seed-that-nothing-copies-into
