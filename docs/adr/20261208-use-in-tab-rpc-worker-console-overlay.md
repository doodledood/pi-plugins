# ADR: Use an in-tab RPC worker console overlay instead of switching sessions

## Status
Accepted

## Area
bots

## Decided by
The user, for using a live in-tab worker console overlay instead of separate terminal tabs or a background bot daemon. An agent in an unattended run, with no review, for the RPC delta hydration, watch-vs-drive concurrency handback, serialized overlay-hide dialog coordination, and unified worker status badge rules.

## Context
Opening a worker session from `/bots` previously called `ctx.switchSession(worker.sessionFile)` inside the bot's own Pi tab. In Pi, `switchSession` emits `session_shutdown` on the outgoing session before loading the replacement session, which ran `teardownActiveBot`: stopping `TriggerScheduler` and `InboxWatcher`, calling `workerSupervisor.stopAll()` (terminating every live `pi --mode rpc` worker, including the worker being opened and all sibling workers), and releasing `<bot>/.lock`. Switching to inspect or steer a worker therefore turned the bot completely offline.

In addition, Pi's `SessionManager` does not lock or live-tail a `.jsonl` file shared across two live processes, so opening an active worker's `.jsonl` file directly from another interactive Pi tab would introduce dual-writer races.

North Star check: directly removes daily Pi bot friction for both the owner and outside Pi users installing `@doodledood/pi-bots` standalone, with no dependency on any terminal multiplexer or sibling extension.

## Decision
1. **Live in-tab RPC worker console overlay (`worker-console.ts`):** Replace `open_worker`'s `ctx.switchSession` with a centered TUI overlay (`WorkerConsoleOverlay`) rendered with Pi's native `UserMessageComponent`, `AssistantMessageComponent`, `ToolExecutionComponent`, `Editor`, and `Component.handleMouse` (per `20261014-use-pi-native-mouse-routing-for-overlays`). Because the bot tab never switches sessions, `<bot>/.lock`, triggers, inbox polling, bot turns, and all sibling workers remain continuously active. Closing the console with `Esc` returns cleanly to the bot without aborting or stopping the worker.
2. **Single-writer worker attachment modes:**
   - **Owned live worker:** Attached directly to `WorkerSupervisor`'s single `pi --mode rpc` process — hydrating via RPC `get_messages` (with `.jsonl` fallback) plus in-flight delta reconstruction (`applyRpcMessageUpdate`), streaming live updates, and supporting steer (`Enter`), follow-up (`Alt+Enter`), dequeue (`Alt+Up`), native dialog answering (`Enter` on empty prompt / `Ctrl+R`), explicit abort (`Ctrl+X`), and tool expansion (`Ctrl+O`).
   - **Owned stopped/errored worker:** Hydrates persisted `.jsonl` immediately with zero process spawn; sending a message lazily calls `resumeWorker` on the same `.jsonl`.
   - **Unowned worker (opened from another bot tab or a non-bot tab):** Opens strictly read-only with lightweight stat-based `.jsonl` tailing when the owning bot is active in another tab, preserving single-writer safety.
3. **Watch-vs-drive concurrency handback:** While the owner is attached and passively watching, `needs_input` is held for owner first-dibs (flushing to the bot on close if unanswered) while `done`/`problem`/`paused` reach the bot normally. Once the owner intervenes (sends, aborts, or begins answering a pending dialog), `userDriving` suppresses intermediate `done`/`quiet`, rejects competing bot-initiated `bot_session` mutations (`send`, `respond`, `abort`, `stop`, `resume`) on that worker, and flushes one concise handback summary on detach.
4. **Serialized overlay-hide dialog coordination (`OverlayUiCoordinator`):** Background bot approval prompts (`promptToolApproval`, `confirmWideningChange`) and foreground `/bots` or worker-console dialogs share one FIFO-serialized, reference-counted hide coordinator so overlapping prompts never clobber Pi's single `editorContainer` dialog slot or render hidden behind an active overlay.

## Alternatives Considered
- **Open the worker in a separate native terminal/Herdr tab:** Rejected — terminal tab spawning is fragile and non-portable for standalone Pi users outside Herdr, cannot attach cleanly to a mid-turn RPC worker without aborting or waiting, and disconnects worker-to-bot event supervision while open.
- **Keep `ctx.switchSession` and move the bot into a background headless RPC daemon:** Rejected — reintroduces daemon lifecycle management, sibling-worker process ownership handoff on tab switch, and headless tool-approval routing that `@doodledood/pi-bots` intentionally avoids.

## Consequences

### Positive
- Bots stay 100% online (lock, triggers, inbox, LLM turns, sibling workers) while the user inspects or steers any worker.
- Works identically across every terminal emulator and for standalone outside Pi users with zero external dependencies.
- Preserves strict single-writer safety on `<worker>.jsonl` across owned and cross-tab views.
- Zero startup latency when switching between a bot and its live workers.

### Negative
- Inside the console overlay, interaction goes through Pi's RPC command/event protocol rather than Pi's full interactive shell (for example, TUI-only commands like `/tree` or `/btw` do not run inside the overlay).
- `WorkerSupervisor` maintains a bounded in-flight delta accumulator and user-attachment state per live worker.

## Enforced by
- `packages/extensions/bots/extensions/bots/standalone.test.ts` (`INV-G2/INV-G3/INV-G4` directory-wide static scan rejecting daemon/tab spawners, raw mouse escapes, and `switchSession` on worker files across all shipped runtime files).
- `packages/extensions/bots/extensions/bots/worker-console.test.ts` (real-Pi harness + fake RPC + real `pi --mode rpc` integration tests pinning bot continuity on worker open/close, mid-turn hydration, watch-vs-drive handback, all 5 bot mutation guards, serialized overlapping approvals, lazy-resume, unowned read-only tailing, and teardown cleanup).

## Source
- Session: 2026-12-08 figure-out log `~/.manifest-dev/logs/figure-out-log-20261208-091553-1e5e.md` and Manifest `~/.manifest-dev/manifests/manifest-20261208-092500-pi-bots-worker-console-status.md`.
- Related: 20261014-use-pi-native-mouse-routing-for-overlays, 20260728-session-tree-cost-accounting
