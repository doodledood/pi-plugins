# ADR: Adapt self-healing trigger backoff for fast interval pollers (`2m -> 5m -> 15m -> 60m` cap)

## Status
Accepted

## Area
bots

## Decided by
The user, for adapting fast interval pollers to a shorter `2m -> 5m -> 15m -> 60m` backoff ladder starting at `max(intervalMs * 4, 2m)` while keeping `15m -> 30m -> 60m` for slower interval and cron triggers.

## Context
`20261210-self-healing-trigger-backoff` replaced permanent trigger death with bounded exponential backoff `[15m, 30m, 60m]` for all recurring triggers. In daily operation, jumping straight to a 15-minute first retry created a 15-minute blackout on fast interactive pollers (such as a 25-second `slack-self-dm` watcher) after a short transient network or MCP blip.

## Decision
Keep `DEFAULT_TRIGGER_ERROR_BACKOFF_STEPS_MS` (`[15m, 30m, 60m]`) for cron triggers and slower interval triggers, and add an interval-adaptive default in `resolveTriggerErrorBackoffStepsMs` for fast interval triggers:

1. **Fast interval triggers (`intervalMs > 0` and `intervalMs * 4 < 15m`):** Compute `firstStep = Math.max(intervalMs * 4, 2m)` and follow the strictly increasing tail of `FAST_TRIGGER_ERROR_BACKOFF_STEPS_MS` (`[2m, 5m, 15m, 60m]`) above `firstStep`. A 25s–30s poller probes at `2m -> 5m -> 15m -> 60m` cap; 1m polls at `4m -> 5m -> 15m -> 60m`; 2m polls at `8m -> 15m -> 60m`; 3m polls at `12m -> 15m -> 60m`.
2. **Slower interval (`>= 3m45s`) and `cron` triggers:** Keep `DEFAULT_TRIGGER_ERROR_BACKOFF_STEPS_MS` (`15m -> 30m -> 60m` cap), each step floored by `intervalMs`.
3. **Explicit override:** `TriggerRunnerDeps.errorBackoffStepsMs` / `BotsOverrides.errorBackoffStepsMs` still overrides the adaptive ladder when provided (floored by `intervalMs`), keeping deterministic tests isolated. No new persisted trigger schema field is added; a per-trigger override remains an additive option if a future trigger needs non-default steps.

## Alternatives Considered
- **Flat `[2m, 5m, 15m, 60m]` for every trigger including crons:** Unnecessarily hammers slow or hourly/daily cron jobs on transient failures where 15m first retry is already appropriate.
- **Per-trigger `errorBackoffStepsMs` persisted schema field without an adaptive default:** Forces every fast poller config to carry boilerplate backoff configuration and leaves user-created fast pollers with a 15-minute blackout by default.

## Consequences

### Positive
- Interactive 25-second pollers self-heal in 2 minutes after transient network or MCP blips instead of suffering a 15-minute blackout, while still backing off smoothly to a 60-minute cap during sustained outages.
- Zero migration or trigger config changes required; existing `triggers.json` and `bot.json` files benefit automatically.
- Monotonic filtering prevents non-monotonic steps on medium pollers (for example 2m pollers step `8m -> 15m -> 60m`, never `8m -> 5m`).

### Negative
- During a prolonged outage, fast pollers execute two additional quiet probes (at 2m and 5m) before reaching the 15m/60m steps.

## Enforced by
`packages/extensions/bots/extensions/bots/d3-triggers-inbox.test.ts` (`adaptive fast-poller error backoff: 25s poller uses 2m->5m->15m->60m cap while slow/cron triggers keep 15m->30m->60m`, pinning `resolveTriggerErrorBackoffStepsMs` across intervals and end-to-end scheduler progression).

## Source
- Amends 20261210-self-healing-trigger-backoff
- Related: 20261210-self-healing-trigger-backoff
