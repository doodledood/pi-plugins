# ADR: Allow direct checker bootstrap extensions in goal-controller config

## Status
Accepted

## Area
goal-controller

## Decided by
The user

## Context
The goal checker runs as an isolated `pi` subprocess with `--no-extensions` and `--tools read,grep,find,ls` (`20260624-use-audit-only-goal-checker-profile`). Previously, the only way for an extension-registered model provider to load inside that subprocess was `goal-controller`'s event-bus handshake (`goal-controller:checker-model-bootstrap:request` / `register`) paired with `checker.trustedModelBootstrapPackages`.

That handshake worked well for `@doodledood/pi-model-aliases` (same repository, trusted by default, zero config), but forced every third-party provider extension to add `goal-controller`-specific event-bus code upstream even though the user already had to edit `goal-controller.config.json` to trust that package.

North Star check: aligns directly with serving Pi users beyond the owner (`20261104-rule-pi-users-beyond-the-owner-into-the-north-star`), letting any third-party provider extension work with `goal-controller` without upstream patches.

## Decision
Add `checker.bootstrapExtensions: string[]` (default `[]`) to `goal-controller.config.json`.

- Each entry must be an absolute path or a `~/`-prefixed path (expanded against `os.homedir()` at config load). Relative paths, bare `~`, and `~/` are rejected with a config warning so a checker launched in an untrusted project directory can never resolve a bootstrap extension against `cwd`.
- Configured paths are merged and deduplicated with any trusted event-bus registrations and passed to the checker subprocess via `-e <path>` after `--no-extensions`.
- Keep the existing `trustedModelBootstrapPackages` event-bus path unchanged so first-party integrations like `@doodledood/pi-model-aliases` continue to work with zero configuration.
- Classify Pi's extension-load errors (`Failed to load extension` / `Extension path does not exist`) ahead of model-not-found errors in `classifyExecutionFailure`, so a typo or moved bootstrap path fails loudly with a clear, secret-safe message instead of reporting an unrelated missing model.
- Keep `--no-extensions` and `--tools read,grep,find,ls` intact; verified against live Pi that `--tools` strips tools registered by any `-e` extension from both active and declared checker tools.

## Alternatives Considered
- **Require third-party provider extensions to implement `goal-controller`'s event-bus protocol:** Couples unrelated provider extensions to `goal-controller`'s private bus contract and forces upstream PRs for every custom gateway or provider.
- **Drop `--no-extensions` on the checker subprocess:** Would let every installed extension load its hooks, startup work, and side effects into every audit, regressing checker startup latency and violating the isolation boundary in `20260624-use-audit-only-goal-checker-profile`.
- **Replace `trustedModelBootstrapPackages` with `bootstrapExtensions`:** Would break zero-config checker support for `@doodledood/pi-model-aliases`, where `goal-controller` does not know the user's install path.

## Consequences

### Positive
- Any third-party provider extension (file or Pi package directory) works in the goal checker via one config line, with zero upstream changes.
- Preserves `--no-extensions` isolation, `--tools read,grep,find,ls` enforcement, and zero-config `model-aliases` discovery.
- Missing or broken bootstrap paths surface their real cause without leaking local paths or secrets.

### Negative
- Users must specify a filesystem path (absolute or `~/...`) when configuring a direct bootstrap extension rather than a bare package specifier.
- Two bootstrap mechanisms (`bootstrapExtensions` and `trustedModelBootstrapPackages`) coexist, though both feed one normalized `-e` list.

## Enforced by
`packages/extensions/goal-controller/extensions/goal-controller/checker-model-bootstrap.test.ts` ("resolveConfiguredBootstrapExtensionPath accepts absolute and ~/ paths and rejects relative paths") and `wiring.test.ts` ("configured checker.bootstrapExtensions are passed without event-bus registration and deduplicated with bus bootstraps") — pins path-resolution safety and direct `-e` forwarding alongside bus deduplication.

## Source
- Session: 2026-12-07 investigation of goal checker model resolution with an extension-registered provider
- Related: 20260624-use-audit-only-goal-checker-profile, 20261104-rule-pi-users-beyond-the-north-star
