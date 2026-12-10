# simple-statusline

Aviram's ambient custom Pi footer/statusline.

Requires Pi 1.4.0 or later: cost totals bill Pi's own usage entries, including its cache-warming refreshes.

## Layout

The left side is quiet identity: the `π` marker in `dim` (whether pi is busy is
the working line's to say above the editor, so the footer does not repeat it),
the project name in `muted`, and the git branch in `dim`. These rarely change,
so neither name is drawn at full text brightness. The right side holds the
operational signals: model and thinking level, context, cache rate, and cost.

## Context metric

The footer shows context usage as a thin meter of the active model's context
window, then compact token counts, e.g. `━━━━━───── 98k/200k`. The meter is the
share, so the percentage is not written out beside it.
The meter's filled cells take the context tone (muted at rest, so they read
above the dim numbers; warning and error as context fills); the empty track uses
the theme's `borderMuted`. If Pi reports only token usage, the statusline computes the
share from the model window; with no window and no percentage, it shows the
token count without a meter.

When auto-compaction is enabled and `compaction.modelOverrides["<provider>/<id>"].reserveTokens`
sets a reserve larger than the base `compaction.reserveTokens` (or Pi's built-in
`16384` default when unset), the footer displays the model's **effective context
window** (`contextWindow - overrideReserve`, Pi's actual compaction threshold)
and recomputes the meter and pressure thresholds against it. This keeps compaction
pressure visible for models—including virtual models—that run on a large physical context
window with a lower compaction threshold set in `compaction.modelOverrides`.
Models without a larger override, sessions with `compaction.enabled: false`, and
malformed or degenerate overrides (`overrideReserve >= contextWindow`) fall back
cleanly to the physical `contextWindow`.

At **50%** of the window, the context segment turns warning-colored and appends
`compact at boundary` (and turns error-colored at **90%**). This is a
display-only planning hint: it does not compact automatically, does not write
session entries, and never enters model context. The hint refreshes with normal
footer state after compaction, model switches, or branch/tree navigation.

## Cache metric

The footer's `cache NN%` token is the **session cache rate**: across the active
session branch so far, the share of input-side prompt traffic that was served
from prompt cache (total cache reads divided by total non-cached input + cache
reads + cache writes over all assistant turns). It converges as the session
progresses instead of bouncing with each turn. The token appears once the
branch has meaningful prompt traffic (≥1024 tokens) and the provider actually
reports cache usage.

When the latest turn **breaks** the cache — it reads back less than half of the
prefix established by the previous turn (only checked once that prefix is
≥10k tokens; the first turn is never flagged) — the token turns warning-colored
with a `!` marker, e.g. `cache 42%!`.

Full cache diagnostics — the `/cache` per-turn report, break attribution,
prefix fingerprinting, cache keeper, and TTL keepalive — live in the separately
installable `cache-optimization` extension in this repo. The footer here is the
ambient signal; `/cache` is the on-demand "why".

## Cost metric

The footer's dollar figure is the **whole session tree's lifetime spend**: this
session plus every run it spawned — subagents, advisor consults, goal-checker
audits, panelists, BTW asides — plus billed calls that produce no session of
their own (cache keepalive pings, speech).

Pi itself prices one session file and never aggregates related ones, so its own
footer and `/session` report only this session's turns and will read lower.
That is expected: this figure is the one that answers "what did this cost".

How it is computed: every session reachable from this one is scanned and summed
with Pi's own rules (assistant usage, tool-result usage, compaction and
branch-summary usage, and the `usage` entries Pi writes for calls outside the
conversation, such as cache warming) over all entries, not just the active branch. Children are
found two ways — by their location under this session's directory, and by the
`parentSession` link in their header — and each session is counted once no
matter how many ways it is reachable. Scanning is incremental: session files are
append-only, so an unchanged file is never re-read, and the figure refreshes on
session events rather than while the footer paints.

A child session file that stops being readable keeps the spend already counted
from it — it was billed, and a figure you have already seen should not fall just
because a later read failed. What the scan can no longer see is disclosed rather
than subtracted in silence.

Each turn is counted at the cost Pi recorded for it, which already reflects the
tier the provider billed — an OpenAI priority turn carries its premium — so no
extension needs to describe pricing to this one.

A leading `~` means the total is a **floor rather than an exact number**. Two
kinds of thing cause it — a price it cannot pin down, and spend it cannot read:

- **Unpriceable models.** A model with no resolvable per-token price — typically
  a `model-aliases` entry whose target Pi does not price — reports real tokens
  at $0. A paid call that says outright it could not be priced counts the same
  way, such as speech with no configured per-character rate.
- **Parts of the tree it could not read.** A child session file it could not open
  or stat; a directory that exists but cannot be listed, which hides every session
  in it — the sidecar directory hides the children below, and the session's own
  directory hides the forks beside it; or a walk that hit its depth bound. Each is spend missing from the
  total, so the figure is marked rather than presented as exact. A directory that
  simply is not there is not a gap — most sessions spawn nothing, and nothing is
  missing from a total with no children in it. Neither is a file whose first line
  cannot be read or parsed: a session file's own directory holds every session for
  the project, so a file that cannot say whether it belongs to this tree is read as
  not belonging rather than marked. A fork of this session can go uncounted that
  way without the figure saying so.
- **Entries it could not parse.** A session file is written one entry per append,
  so a torn write merges with the following entry into a single unreadable line
  and takes that entry's cost with it. Those bytes are never read again, so the
  mark stays for the rest of the session — the spend is gone for good, not
  pending. One case is deliberately left unmarked: a file whose *last* line is
  incomplete looks the same as one being written to right now, so it is held for
  the rest to arrive rather than counted. If the process writing it died there,
  that entry's cost is missing and nothing says so — the alternative marks every
  session that is mid-turn.

`/cost` names whichever of these applies.

A tree that cost nothing shows no figure at all — an unpriced model may simply be
free, and a permanent `~$0.000` would say nothing. A `$0` total that is a floor
because something billed could not be counted is still shown, marked.

### `/cost`

`/cost` takes the figure apart: this session's own turns versus the runs it
spawned, the active branch alone within its own turns, each spawned session's own
amount, each provider/model with token counts, why the total is approximate when it
is, how much scanning the last refresh actually did, and what it cannot see at all.
Every figure uses the same accounting rules, so they can be compared.

Some paid work reports no usage at all, so nothing in the session records it and no
total can include it — web-search or source-check answer synthesis, paid search
APIs, and image generation are the usual cases. `/cost` says so plainly, rather
than letting the number read as every dollar spent. It describes the class rather
than naming packages, because which tools you have installed is not something the
footer can know.

### Retention

Child sessions live under the parent session's directory
(`<parent-session-file-without-.jsonl>/<kind>/`, i.e. a directory named exactly like the parent session file minus its extension) and are kept for the life of the
parent session: they are the evidence behind the number, and deleting them
lowers it. Removing a parent session's `.jsonl` file and its sibling directory
of the same name removes the whole tree. Pi lists sessions from one directory
non-recursively, so these nested files never appear in `/resume`.

## Install

From a local clone:

```bash
pi install /path/to/pi-plugins/packages/extensions/simple-statusline
```

From the Git repo with a package filter, add this to `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "git:github.com/doodledood/pi-plugins@main",
      "extensions": ["packages/extensions/simple-statusline/extensions/simple-statusline.ts"],
      "skills": [],
      "prompts": [],
      "themes": []
    }
  ]
}
```

## Configuration and local state

`simple-statusline` does not require its own config file.

It reads Pi's own merged settings via `pi.getSettings()` (respecting global
`settings.json`, trusted project `.pi/settings.json`, and runtime overrides) to
resolve `compaction.modelOverrides` effective windows without doing disk I/O
while painting. It reads no other extension's config or state, and requires none
of them to be installed. Everything extension-specific reaches it through
generic contracts:

- **Short extension statuses** ride beside the model; longer ones go in the second
  row. That is a width rule, not a list of known extensions — an extension you
  haven't installed simply contributes nothing. Width decides placement only:
  wherever a status lands it keeps the same tone and normalization, so a short
  `goal blocked` never reads as a success, and no status is shown in both places
  at once. Two caveats: the footer stays quiet by holding at most two statuses
  inline and three in the row, and it hides MCP loadout statuses, which belong in
  `/mcp` rather than in a footer.
- **Spend from calls with no session of their own** arrives as `pi-cost-record`
  session entries, which any extension can write.
- **Premium billing tiers** need no contract: Pi's recorded cost already
  includes them. `pi-price-tier` entries written by older versions of
  `gpt-fast-toggle` are ignored, so those sessions are no longer priced twice.

Install any subset of the other extensions in this repo, or none of them, and the
cost figure stays correct for whatever is there.
