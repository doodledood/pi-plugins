# ADR: Preserve the parent prompt cache and minimize open latency on BTW forks

## Status
Accepted

## Area
btw

## Decided by
An agent, under the user's direct request to eliminate BTW's open and first-turn wait and push to main (not reviewed in text)

## Context
Opening `/btw` on a long session felt stuck waiting on the main session's active tool call for three compounding reasons:

1. **Full pre-compaction history copy:** `serializeFork()` wrote every entry on the parent branch, including summarized entries strictly before the latest compaction's `firstKeptEntryId` that Pi's `buildSessionContext()` never reads — multiplying fork size and open latency by an order of magnitude on multi-day compacted sessions.
2. **Redundant serial startup I/O:** `createChildRuntime()` ran fork serialization, `ModelRuntime.create()`, and `DefaultResourceLoader.reload()` serially, and scanned disk for skills, context files, themes, and prompt templates that BTW immediately overrode or never used.
3. **Turn-1 prompt-cache invalidation and silent wait:**
   - BTW appended `CHILD_APPEND_PROMPT` to `appendSystemPrompt` and allowed child extensions to emit drifted system-prompt sections and MCP tool schemas.
   - On providers that support native mid-conversation system/tool updates (e.g., Anthropic Claude models with `supportsMidConvoToolChanges`), section and schema drift still caused large first-turn cache-write spikes.
   - On providers without native mid-conversation system/tool updates (where Pi's transport collapses system messages into message 0 and sends `getCurrentTools()` in top-level `params.tools`, such as OpenAI-completions gateways, Google Generative AI, and OpenAI Responses without `supportsAdditionalTools`), ANY change to system sections or `params.tools` — including removing `edit`/`write`/`goal` or adding `check_parent_updates`/`send_to_main` — invalidated 100% of the parent's cached prompt prefix (`cacheRead = 0`), producing 15–75s cold-prefill waits with a static pane header that looked frozen behind the main session.

North Star check: directly addresses the owner's daily Pi friction while staying extension-agnostic so it works in any Pi setup.

## Decision
1. **Compaction-aware active-branch slicing:** `serializeFork()` slices away entries strictly before the latest compaction's `firstKeptEntryId` (retaining at most the latest pre-slice `model_change` and `thinking_level_change` when absent from the active window) while leaving `forkEntriesForChild()` unchanged for sibling parity.
2. **Lean, parallel child startup:** Pass `noThemes: true`, `noPromptTemplates: true`, and `noSkills`/`noContextFiles` whenever the parent snapshot already supplies them; run fork write, `ModelRuntime.create()`, and `loader.reload()` in parallel.
3. **Head-stable system prompt and tail posture:** When the forked branch already has a leading `system` message, keep `appendSystemPrompt` identical to the parent, pin `event.systemPromptOptions` in a last-running internal child extension to match the forked transcript's latest `system` sections (zero `diffSystemPromptSections` churn), and inject the BTW posture once as a tail `custom_message` (`btw-child-posture`) ahead of the first user prompt.
4. **Schema pinning for inherited tools:** Use a first-in-order internal child extension to pin any inherited tool whose fresh-load declaration drifted from the parent transcript's `getCurrentTools()` back to the parent's exact `description`, `parameters`, and `constrainedSampling`.
5. **Provider-aware tool mode (`native-delta` vs `preserve-prefix`):**
   - When the model supports native mid-conversation tool changes (Anthropic `supportsMidConvoToolChanges`, OpenAI Responses `supportsAdditionalTools`) or the parent has no declared tools yet (`native-delta`): withhold `edit`, `write`, `goal` and add `check_parent_updates`, `send_to_main` at the tail as before.
   - When the parent already has declared tools on a provider that sends `getCurrentTools()` at byte 0 (`preserve-prefix`): keep byte-0 `params.tools` byte-identical to the parent by retaining withheld tools as hard-blocked stubs (also blocked in `tool_call` before `execute()` can run) and unavailable parent tools as error stubs; inline pulled parent updates into the hidden update notice; and deliver relays via standalone `<btw_send_to_main>` blocks parsed on `turn_end` (outside fenced code blocks) or the direct `/send <message>` pane command.
6. **Live overlay progress:** Show a breathing dot, live elapsed timer, and activity phase (`waiting for model`, `thinking`, `writing`, `running <tool>`) in the overlay header plus a transient waiting line below the user prompt while waiting for the model's first token.

## Alternatives Considered
- **Always mutate `params.tools` and accept Turn-1 cache misses on non-native providers:** Rejected — on large sessions using Gemini or OpenAI-compatible gateways, cold prefill adds 15–75s and 10–20× input cost on every `/btw` open.
- **Register BTW's child tools in the parent session so `params.tools` matches:** Rejected — pollutes the parent session's tool list and prompt for every session whether or not `/btw` is ever used.
- **Drop all child extensions (`noExtensions: true`):** Rejected — BTW still intentionally inherits read-only MCP and extension tools from the parent session.
- **Keep `edit`/`write`/`goal` guarded only by prompt instructions in `preserve-prefix` mode:** Rejected — hard-blocking in `tool_call` and throwing in stub `execute()` makes mutating through those tools impossible, preserving the read-only guarantee of `20261014-keep-btw-read-only-with-one-relay-to-main`.

## Consequences

### Positive
- Multi-day compacted sessions write and parse an order of magnitude less data on `/btw` open.
- Turn 1 preserves byte-0 `tools`, leading `system` prompt, and conversation prefix across both native-delta and prefix-locked providers, eliminating Turn-1 cache misses and multi-thousand-token section/schema churn.
- Users immediately see live elapsed progress proving BTW is running independently of main.
- `/send <message>` relays directly to main without needing a child model turn.

### Negative
- `preserve-prefix` mode introduces an inline relay tag (`<btw_send_to_main>`) alongside the tool-based `send_to_main` path used in `native-delta` mode.
- Withheld tools remain visible in the declared tool list on `preserve-prefix` providers (though hard-blocked at execution).
- Child sessions skip scanning local prompt templates (`noPromptTemplates: true`).

## Enforced by
`packages/extensions/btw/test/cache-prefix.test.ts` (real-Pi wire-payload tests asserting byte-for-byte `tools`, `system`, and message prefix equality on `openai-completions` and `anthropic-messages`, hard blocking of `write`, inline `<btw_send_to_main>` relays, and inline parent updates) — pins the cache-preserving protocol and read-only enforcement.

## Source
- Session: 2026-12-07 BTW open and first-turn wait investigation.
- Amends 20261014-keep-btw-read-only-with-one-relay-to-main
- Related: 20261014-fork-btw-without-parent-extension-state, 20260728-session-tree-cost-accounting
