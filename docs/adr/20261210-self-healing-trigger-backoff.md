# ADR: Self-heal recurring bot triggers with bounded exponential backoff while preserving `pausedForErrors`

## Status
Accepted; amended by 20261215-adaptive-fast-poller-trigger-backoff (fast interval triggers adapt starting at `max(intervalMs * 4, 2m)` through `2m -> 5m -> 15m -> 60m` cap while slower interval and cron triggers keep `15m -> 30m -> 60m`)

## Area
bots

## Decided by
The user, for the bounded self-healing backoff model (`15m → 30m → 60m` cap), preserved `pausedForErrors: true`, wake-from-sleep prompt probe, manual `bot_trigger update` reset, honest status visibility, and one-shot non-retrying exclusion. An agent in an unattended run, with no review, for implementation details (backoff floor on every step, on-disk reset detection, and shared-scope status aggregation).

## Context
During a brief (~10-minute) VPN, network, or MCP outage, recurring pollers in `@doodledood/pi-bots` (for example `intervalMs: 120000`, `pauseAfterErrors: 5`) hit 5 consecutive transient errors and set `pausedForErrors: true`. Because `TriggerScheduler.computeNextSlot` returned `undefined` and `reconcileSchedule` deleted the in-memory `nextRunAt` slot whenever `pausedForErrors` was true, recurring triggers died permanently until manual intervention, resetting `state/trigger-*.json` on disk left the in-memory timer dead, `bot_trigger list` (`scope: "shared"`) still displayed `[enabled]`, and bundled `slack-inbox.mjs` kept suppressing watched threads (`skipped_watched`) for bots whose `slack-watch` was offline or paused.

## Decision
Replace permanent scheduler death on recurring triggers (`cron`, `interval`, `command`, `script`) with bounded exponential auto-probe backoff while preserving `pausedForErrors: true` as the additive outage signal:

1. **Bounded exponential backoff (`15m → 30m → 60m` cap):** When a recurring trigger reaches `errorStreak >= pauseAfterErrors`, keep `pausedForErrors: true` and persist additive `backoffAttempt` and `nextRetryAt` using steps `[15m, 30m, 60m]` (each step floored by the trigger's own `intervalMs`, injectable via `BotsOverrides.errorBackoffStepsMs` / `TriggerRunnerDeps.errorBackoffStepsMs` for deterministic tests). Schedule a real retry probe at `nextRetryAt` and notify once on entering backoff; subsequent failed probes advance backoff silently without repeating notifications.
2. **Self-healing on first healthy probe:** The first successful probe (`woke` or quiet `skipped`) resets `errorStreak: 0`, `pausedForErrors: false`, clears `backoffAttempt`/`nextRetryAt`/`lastError`, immediately resumes normal cadence, and emits one concise `onNotify("info", ...)` recovery notice.
3. **Wake-from-sleep prompt probe:** In `tick()`'s `sleepJumpMs` branch, schedule a prompt probe (`<= 5s`, floored to `intervalMs` when shorter) for enabled recurring triggers in `pausedForErrors: true` so waking from laptop sleep recovers promptly instead of waiting out a 60-minute backoff window, while keeping healthy triggers non-storm-replaying.
4. **Immediate manual & on-disk reset:** `bot_trigger update` on an enabled trigger (bot or shared scope) resets error-backoff state and reloads the live scheduler; `tick()` also checks the state file stat for slots currently in `mode: "backoff"` so manual edits/deletions of `state/trigger-<id>.json` re-arm within one tick at zero cost to healthy triggers.
5. **One-shot exclusion:** One-shot `once` triggers have no recurring cadence and remain terminally paused (`pausedForErrors: true`, no `backoffAttempt` or `nextRetryAt`, zero auto-retries) after `pauseAfterErrors`.
6. **Honest status visibility & watch-health failover:** `bot_trigger list` (both bot and shared scopes) and `/bots` (Detail and Shared Triggers) format `enabled && pausedForErrors` through one shared helper as `[backoff: N errors, retry in <dur>]` (or `[paused: N errors]` for one-shots), never plain `[enabled]`/`on`. Keeping `pausedForErrors: true` lets `watch-health.mjs`, `calibration-and-cost-retro.mjs`, and `slack-core.mjs`'s `isBotSlackWatchHealthy` safety net detect backing-off watchers immediately without schema migration.

## Alternatives Considered
- **Permanent pause until manual intervention (previous behavior):** Avoids retrying permanently broken triggers, but turns every brief VPN or MCP hiccup into silent permanent watcher death.
- **Separate `backingOff` boolean replacing `pausedForErrors`:** Would require migrating every external monitor (`watch-health.mjs`, `calibration-and-cost-retro.mjs`, `slack-core.mjs`) and break backward compatibility on rollback; keeping `pausedForErrors: true` with additive `backoffAttempt`/`nextRetryAt` preserves every reader and rolls back cleanly.
- **Unbounded exponential backoff or continuous fast retries:** Unbounded delays (hours/days) leave watchers blind long after recovery, while unthrottled retries hammer failing providers and logs during sustained outages.

## Consequences

### Positive
- Transient network/VPN/MCP outages self-heal automatically without human intervention, and laptop wake-from-sleep recovers within seconds.
- External monitors and `slack-inbox.mjs` watch-health failover continue working via `pausedForErrors: true` with zero gaps while watchers are in backoff.
- Operators and bots always see honest `[backoff: ...]` / `[paused: ...]` status across `bot_trigger list` and `/bots`, and manual updates or disk resets re-arm immediately.
- Optional additive state fields (`backoffAttempt?`, `nextRetryAt?`) allow zero-migration rollback to `0.19.0`.

### Negative
- A permanently misconfigured recurring trigger probes once per hour until fixed or disabled (quietly, without repeating error notifications).

## Enforced by
`packages/extensions/bots/extensions/bots/d3-triggers-inbox.test.ts` (bounded exponential progression/floor/silent escalation, in-flight protection + first-healthy-probe recovery, one-shot terminal pause, wake-from-sleep prompt probe, and honest status/manual+disk reset tests) and `packages/extensions/bots/extensions/bots/ui.test.ts` (`/bots` Detail and Shared Triggers backoff rendering and `u unpause` tests).

## Source
- Session: Autonomous `/auto` run implementing self-healing trigger recovery in `@doodledood/pi-bots`
- Related: `20261210-freeze-bot-system-prompt-with-tail-deltas`
