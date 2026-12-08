# ADR: Hand off live bot workers across `/reload` via cross-module raw-process parking

## Status
Accepted

## Area
bots

## Decided by
The user, for keeping live `bot_session` workers running across `/reload` through a process-local `globalThis[Symbol.for("pi-bots:reload-handoff")]` handoff bundle with mid-reload event buffering and an injectable ~15s `.unref()` safety fallback timer calling `stopAll()`. An agent in an unattended run, with no review, for detaching raw `ChildProcess` handles with a persistent rebindable LF line reader into a newly instantiated `WorkerSupervisor` and retaining/transferring `<bot>/.lock` atomically via `BotLockManager.transferFrom`.

## Context
Pi's `/reload` reloads extensions inside the same Node process (`AgentSession.reload()`): it emits `session_shutdown` with `{ reason: "reload" }`, invalidates the old extension runner, clears its extension module cache, re-imports extensions as fresh ESM modules, rebuilds runtime, and emits `session_start` with `{ reason: "reload" }` milliseconds later on the same session file.

Previously, `teardownActiveBot()` in `packages/extensions/bots/extensions/bots/index.ts` unconditionally called `await prevWorkers.stopAll()`, killing every live `bot_session` child process (`pi --mode rpc`), aborting in-flight work, wasting tokens, and marking active workers `interrupted` every time an operator ran `/reload` (for example after `pi update --extensions`).

North Star check: directly removes daily Pi bot reload friction for both the owner and standalone Pi users installing `@doodledood/pi-bots`, with zero external daemon or sibling-package dependency.

## Decision
1. **Cross-module raw-process parking on `globalThis[Symbol.for("pi-bots:reload-handoff")]`:** When `session_shutdown` fires with `reason === "reload"` and the active bot is not pending deferred self-deletion (not tombstoned and `bot.json` still exists), `WorkerSupervisor.parkForReload()` parks a version-tagged plain handoff bundle (`version: 1`, unique generation `id`) keyed by symlink-normalized `(agentDir, botId, sessionFile)` instead of calling `stopAll()`. Each live non-stopping worker keeps its exact `ChildProcess` alive while old extension callbacks, timers, and `WorkerConsoleOverlay` listeners are detached cleanly (closing open overlays via `supervisor_shutdown` without killing workers, and preserving any held console dialog/handback).
2. **Persistent rebindable LF line reader (`attachRebindableLfLineReader`) & lossless gap buffering:** Each live worker keeps one `StringDecoder` + partial-line buffer attached to `child.stdout` for its lifetime and swaps only its `onLine` sink on park and reclaim. During the reload gap, raw JSONL lines, stderr tails, and child `error`/`close` exits buffer in memory without invoking any invalidated old-closure callbacks.
3. **Reclaim into a fresh `WorkerSupervisor`:** On `session_start`, the freshly loaded extension atomically claims the matching handoff bundle (cancelling the fallback timer), transfers `<bot>/.lock` atomically via `BotLockManager.transferFrom` (`tmp` + `renameSync`, zero unlocked gap so another tab cannot dual-write `<worker>.jsonl`), and passes the bundle into a brand-new `WorkerSupervisor` instance. The constructor excludes handed-off IDs from offline crash-normalization, re-attaches live listeners, replays buffered lines/exits synchronously under deferred delivery, and flushes queued notifications on the next macrotask after `session_start` binds.
4. **Safety fallback timer (~15s default, `.unref()`, injectable) & exit backstop:** If no new extension reclaims the parked bundle before TTL expiry (for example if `@doodledood/pi-bots` was disabled before `/reload` or reload failed), a generation-guarded compare-and-delete timer invokes a detached `WorkerSupervisor.stopAll()` (zero references to old `pi`/`ctx`), terminating all parked children, marking active `working`/`waiting_input` workers `interrupted`, preserving `.jsonl` files, and releasing `.lock`. A ref-counted `process.on("exit")` hook (removed whenever the handoff map empties) sends best-effort synchronous `SIGTERM` + lock release if the host process exits during the grace window.

## Alternatives Considered
- **Cache and reuse the old `WorkerSupervisor` class instance across `/reload`:** Rejected — Pi's `/reload` clears the extension module cache to load updated code (e.g., after `pi update --extensions`). Reusing the old class instance pins bots to stale pre-reload `workers.ts` logic, risks method skew against newly loaded `index.ts`/`commands.ts`/`tools.ts`, and retains old module closures.
- **Release `<bot>/.lock` on `session_shutdown { reason: "reload" }` and re-acquire on `session_start`:** Rejected — opens an unlocked window during reload (and up to 15s if reload fails) where a second Pi tab could acquire the bot and dual-write `<worker>.jsonl` concurrently with still-running parked child processes, violating `20261208-use-in-tab-rpc-worker-console-overlay`.
- **Move worker supervision into a separate background daemon process:** Rejected — reintroduces daemon lifecycle management and contradicts `@doodledood/pi-bots`'s self-contained in-tab architecture (`20261208-use-in-tab-rpc-worker-console-overlay`).

## Consequences

### Positive
- Live `bot_session` workers continue uninterrupted across `/reload` with identical OS PIDs, zero aborted turns, zero lost tokens, zero false `interrupted` notices, and full compatibility with code updates loaded via `/reload`.
- Zero stale-closure callbacks, zero lost partial UTF-8/JSONL frames across reload boundaries, and strict single-writer safety on `<worker>.jsonl`.
- Unreclaimed reloads clean up deterministically after the grace window with zero leaked processes or locks.

### Negative
- An open `WorkerConsoleOverlay` closes during `/reload` (the user reopens it from `/bots` if desired, re-hydrating seamlessly from the still-live worker).
- If `@doodledood/pi-bots` is disabled before `/reload`, the bot's `.lock` remains held until the 15s fallback timer releases it (or the Pi process exits).

## Enforced by
- `packages/extensions/bots/extensions/bots/locks.test.ts` (`transferFrom` atomic same-PID transfer and foreign-owner refusal test).
- `packages/extensions/bots/extensions/bots/d4-workers.test.ts` (real Pi `AgentSession.reload()`, two-closure stale-callback isolation + split UTF-8 + rapid double reload, short-TTL safety fallback, real shutdown/deferred-delete boundaries, and 5-reload zero-listener-leak tests).
- `packages/extensions/bots/extensions/bots/worker-console.test.ts` (`WorkerConsoleOverlay` across `/reload` teardown and held-dialog forwarding test).

## Source
- Session: 2026-12-08 figure-out log `~/.manifest-dev/logs/figure-out-log-20261208-174208-bb0a.md` and Manifest `~/.manifest-dev/manifests/manifest-20261208-175000-pi-bots-reload-handoff.md`.
- Related: 20261208-use-in-tab-rpc-worker-console-overlay, 20260728-session-tree-cost-accounting
