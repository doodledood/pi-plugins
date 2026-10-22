# mcp-tool-loadout

Usage-driven MCP tool loadout for Pi: compact catalog, budgeted active schemas, and cache-safe schema loading for dormant tools.

## Install

From a local clone:

```bash
pi install /path/to/pi-plugins/packages/extensions/mcp-tool-loadout
```

From the Git repo with a package filter, add this to `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "git:github.com/doodledood/pi-plugins@main",
      "extensions": ["packages/extensions/mcp-tool-loadout/extensions/mcp-tool-loadout/index.ts"],
      "skills": [],
      "prompts": [],
      "themes": []
    }
  ]
}
```

## Configuration

See `config/` for safe example config and `setup/configs/` for the owner's current non-secret defaults.

## Original extension notes

# mcp-tool-loadout

A Pi extension that stops MCP tool definitions from burning your context window while
keeping the model **fully aware of every available tool**.

## What it does

The `pi-mcp-adapter` registers each `directTools` MCP tool as a full Pi tool (name +
description + JSON schema). With several servers that is ~20–30k tokens of definitions
in your prompt before you type anything. This extension keeps that awareness but trims
the cost:

1. **Always-visible catalog.** Every MCP tool's *name* is added to the system prompt as
   its own section (`<mcp_tool_catalog>`), grouped by server and marked active/·dormant/·proxy. The model never has to
   guess a keyword to discover a tool — it sees the exact callable names. (Active tools
   also appear with full schemas in the normal tool list, so the catalog stays names-only
   to keep it compact.)
2. **Budgeted active set.** Only the highest-value MCP tool *schemas* stay active in the
   prompt, up to a token budget. The rest are deactivated (their schema leaves the
   prompt) but remain one call away.
3. **Usage-driven ranking.** Which tools stay active is decided by recency-weighted
   usage plus a cold-start prior, recomputed once per session. Usage is tiered: this
   repo's own history first; if it has little MCP usage, your pooled **global** usage
   (across all repos); and only then the configured prior. Stats are keyed by **repo
   name**, so all worktrees/clones of a repo share one history. Only MCP tool calls are
   recorded (direct MCP tools, `mcp({ tool })` proxy calls and `load_tools` names), so
   built-in tools never crowd MCP usage out of the per-repo history.
4. **Cache-safe schema loading.** A `load_tools` tool returns full schemas and exact
   `mcp({ tool, args })` examples for dormant tools without changing the active tool
   set. Set `direct:true` only when direct native function calling is worth the
   prompt-cache rewrite.

Only `pi-mcp-adapter` tools are gated. Every other tool — built-ins, `load_tools`, other
extensions' tools — keeps exactly the active state Pi, your settings or another extension
gave it: the loadout neither switches off an active tool nor switches on an inactive one
(such as `powershell` on macOS, or a tool another extension keeps off until needed). The
`mcp` proxy is kept active because it is the route to every dormant tool.

Requires Pi 1.4.0 or newer.

## Why it works this way

- **Per-session-static by default.** Pi prompt-caches the system+tools prefix. Changing
  the active set mid-session invalidates that cache, so the active set is chosen once
  at `session_start` and held stable. Default `load_tools` calls do **not** mutate the
  active set; they append schemas in the tool result and route calls through `mcp`,
  keeping the cached prefix byte-stable. `direct:true` remains as an explicit hard-load
  escape hatch.
- **The catalog is a prompt section, not a replaced prompt.** Pi diffs prompt sections
  and sends a mid-conversation patch when a section or the tool set changes, leaving the
  cached prefix alone. Replacing the whole system prompt would make Pi resend the full
  prompt and tool list instead, so any mid-session tool change — from this extension or
  any other — would rewrite the cache.
- **Awareness over blind search.** A pure proxy hides tool names and forces keyword
  search. Listing names (≈1–1.5k tokens) is far cheaper than the schemas (~20k+) and
  removes the discovery guesswork.
- **No `mcp-adapter.json` change required.** It rides on the adapter's existing `directTools`
  registration via Pi's native `setActiveTools`/`getAllTools`; it does not patch or
  depend on adapter internals.

## Config

Optional file: `~/.pi/agent/mcp-tool-loadout.json`. Missing/partial/malformed → safe
defaults.

| Key | Default | Meaning |
|-----|---------|---------|
| `enabled` | `true` | Master switch. `false` → no gating and no catalog (default Pi behavior). |
| `budgetTokens` | `10000` | Approx token budget for the active MCP-tool schema slice. Heuristic: JSON length ÷ 2.5, calibrated against Anthropic `count_tokens` (tool-schema JSON is ~2.48 chars/token, not the ~4 that holds for prose) so the budget reads in ≈real tokens and lines up with `/context`. |
| `halfLifeDays` | `14` | Recency half-life: a usage event's weight halves every N days. |
| `minProjectEvents` | `5` | MCP-tool usages a repo needs before its own history is trusted; below this, ranking uses pooled global usage. |
| `prior` | (see below) | Cold-start ranking. Keys are a **tool name** (prefixed, e.g. `alpha_get_page`) or a **server name** (e.g. `alpha_mcp`); tool-specific wins over server-level. |
| `alwaysActiveMcpTools` | `[]` | MCP tools that stay active regardless of score/budget. |
| `excludeFromCatalog` | `[]` | Tool names to omit from the injected catalog. |

Default prior is neutral:

```json
{}
```

Put workflow-specific priors in your user config, for example in `~/.pi/agent/mcp-tool-loadout.json` or a setup template.

Scoring: `score(tool) = Σ exp(-ln2 · age / halfLife)` over recent usage `+ prior(tool)`.
The usage events come from this repo when it has `≥ minProjectEvents` MCP-tool usages,
otherwise from pooled global usage across all repos; with no usage anywhere the prior
orders the set, and as you use tools the prior washes out.

## Usage from the model's side

- Active tools: call directly.
- `·dormant` tools: call `load_tools` with `names: ["tool_name"]`. The result includes
  the tool's description, parameter schema, and an exact proxy example. Then call it as
  `mcp({ tool: "tool_name", args: "{…}" })`.
- If direct native function calling is important enough to spend a cache rewrite, call
  `load_tools` with `direct: true`; that hard-activates the tools for later direct calls.
- `·proxy` tools (proxy-only servers, never registered as direct tools): call via
  `mcp({ tool, args })`.

## Files & state

- Installed package source location depends on install source: your local package path, Pi's git package cache, or Pi's npm package cache. In this repo, the development package lives at `packages/extensions/mcp-tool-loadout/` and its extension entry is `extensions/mcp-tool-loadout/index.ts`.
- `~/.pi/agent/mcp-tool-loadout.json` — tunables (optional).
- `~/.pi/agent/mcp-tool-loadout-usage.jsonl` — usage events keyed by repo name (auto-created); the global signal is the pool of all repos' buckets. It is an append-only log, so concurrent sessions never overwrite each other's events and an interrupted write costs only its own line. It keeps the newest 5,000 events per repo and is compacted when it holds 5,000 more lines than that. A compacting session first renames the log to `…usage.jsonl.compacting-<pid>-<time>`; if that session dies, the next session to start after a minute carries the file's events back into the log.
- `~/.pi/agent/mcp-tool-loadout-stats.json` — the stats file of versions before 0.3.0. It is imported into the log once and renamed to `mcp-tool-loadout-stats.json.imported`; delete that file whenever you like.
- Reads `~/.pi/agent/mcp-cache.json` (the adapter's metadata cache) for the full tool universe.

## Failure behavior

Fail-safe: on any error (corrupt cache/stats, empty tool list, thrown handler) the
extension no-ops and leaves the default tool set active — it never disables your tools.
Status shows in the footer as `loadout: N active / M dormant MCP`.

## Activating / disabling

It loads on the next `/reload` or Pi restart. To disable without uninstalling, set
`{"enabled": false}` in `~/.pi/agent/mcp-tool-loadout.json` and `/reload`.

## Development

```bash
cd /path/to/pi-plugins/packages/extensions/mcp-tool-loadout
npm run typecheck   # tsc --noEmit
npm run test        # tsx --test extensions/mcp-tool-loadout/*.test.ts
```

Logic lives in pure modules (`config`, `mcp-detect`, `stats`, `select`, `catalog`,
`compute`, `actions`); `index.ts` is thin event glue. Tests are hermetic (fixtures +
in-memory hosts, no live MCP servers or network).
