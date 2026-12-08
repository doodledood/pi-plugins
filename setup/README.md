# Pi setup

This directory is the owner's portable Pi setup source of truth. It is a merge/copy template set, not a blind overwrite bundle.

For agent-guided replication onto another computer—including target inspection, the customization questions, merge policy, authentication choices, and completion checks—follow [the root README](../README.md#replicate-this-setup-with-an-agent). The flow below assumes those choices have already been made.

## Files

- `settings.example.json` — normal installed setup. It tracks `git:github.com/doodledood/pi-plugins@main`, installs external helper packages, defaults to `anthropic/claude-opus-5-5-full` at high thinking, and limits the model cycle to Opus 5.5 at high, Opus 5.5 full-window at high, Astra 6.2 at medium, Sol 6.2 at high, Fable 5.2 at max, Gemini 4 Neon 300K at high, and Gemini 4 Neon at high. The two Opus 5.5 entries are a plan/execute pair: plan and figure things out on `claude-opus-5-5-full` (the whole 1M window), then execute on `claude-opus-5-5` (300K visible). Gemini 4 Neon has the same split: `gemini-4-neon` runs directly on the full 1,048,576-token window, and `gemini-4-neon-300k` compacts at 300K. Fable 5.2 is unrestricted. `claude-fable-5-1-full`, the retired Fable 5.1 slot, stays as an unrestricted alias of `claude-fable-5-1` so sessions that ran on it still resume. Astra and Sol use 272K visible / 1.05M target dual-window aliases, both Luna generations use 270K / 1.05M, Opus 5.5 uses 300K / 1M, and Gemini 4 Neon 300K uses 300K / 1,048,576. The setup enables the `graphite` theme (`deep-focus-pi` stays installed), and image generation uses `gpt-image-2.5-sunburst`.
- `settings.local.example.json` — local development setup. Replace `/ABSOLUTE/PATH/TO/pi-plugins` with the clone path before use. It lists each local extension package—including BTW—and each theme separately, replacing rather than duplicating the root Git bundle.
- `configs/` — non-secret per-extension configs. Copy files you use to `~/.pi/agent/` with the same basename. In particular, `configs/goal-controller.config.json` pins this setup's checker to `openai/gpt-6-luna` at `medium`, regardless of the active session model; the extension itself still defaults to `inherit`. `configs/slack-companion.json` turns slack-companion on, which a new install leaves off. `configs/advisor-consult.json` points the advisor at `openai/gpt-6.2-astra` at `max`, so second opinions come from a different model family than the Opus sessions that ask for them; it overrides only model and thinking, and the package default stays Fable 5.2 at `xhigh`.
- `agents/` — portable global agent overrides. Copy `agents/Explore.md` to `~/.pi/agent/agents/Explore.md` to replace `@gotgenes/pi-subagents`' hardcoded Haiku explorer with the read-only `openai/gpt-5.6-luna` profile at medium thinking.
- `skills/` — portable global skills. Copy a skill directory such as `skills/deletion-pass/` to `~/.agents/skills/deletion-pass/` to install it at the user level (harness-agnostic home; Pi also discovers `~/.pi/agent/skills/`). `deletion-pass` is an audit-only "deletion pass" over a plan/design/architecture/process — it reports what to cut and question, never rewrites.
- `bots/` — portable `@doodledood/pi-bots` shared trigger templates, safety rules, and optional fleet playbook (`memory-prune.mjs`, `pr-watch.mjs`, `slack-watch.mjs`, `slack-core.mjs`, `slack-takeover.mjs`, `slack-inbox.mjs`, `slack-self-dm.mjs`, `triggers.example.json`, `slack-inbox.config.example.json`, `slack-muted.example.json`, `rules.example.json`, and `INSTRUCTIONS.example.md`). Copy what you use into `~/.pi/agent/bots/_shared/` and fill local Slack IDs and routing hints privately; see `setup/bots/README.md`.
- `install-external-skills.sh` — selected upstream design skills, installed globally for Claude Code, Codex, and Pi with `npx skills`; see [External skills](#external-skills).
- `mcp-adapter.example.json` — `pi-mcp-adapter` template (target `~/.pi/agent/mcp-adapter.json`; the adapter no longer reads `mcp.json`) with placeholders for local wrapper paths, remote MCP hosts, proxy URLs, proxy IDs, and API keys.
- `web-search.example.json` — `pi-web-access` template. Copy to `~/.pi/web-search.json` and fill provider secrets locally.
- `models.example.json` — models the profile uses before Pi's catalog ships them. Today those are `anthropic/claude-fable-5-2` and `google/gemini-4-neon`, each written as a whole catalog record (price, thinking levels, input limits, and prompt-cache lifetimes for Anthropic) so it behaves like a catalog model; Fable's alias and `gemini-4-neon-300k` inherit from those records the way every other alias inherits from Pi's catalog, while `gemini-4-neon` itself runs directly on Google's full window (Gemini caches implicitly, so the full-window entry needs no alias). It adds models only: no provider overrides and no `baseUrl`, so the model follows the provider's route, relay included. Every operating window stays in `configs/model-aliases.json`. Delete an entry once Pi ships the model: after `pi update --models`, the id appears in `~/.pi/agent/models-store.json`.
- `auth.example.json` — secret-free template for `~/.pi/agent/auth.json`. It uses `$OPENAI_API_KEY` env indirection and scopes `PI_CACHE_RETENTION=long` to the built-in OpenAI provider.
- `CODING_CONVENTIONS.md` — the coding conventions on their own: designing against a class of bugs while keeping the next change easy to get right (locality, minimal churn to shared interfaces, no speculative options), what counts as verified, merging and worktrees, browser automation, and how commits and pull requests are shaped. Split out of `AGENTS.md` so every coding branch pulls it in on demand without paying always-loaded context on non-coding turns. Copy it beside `AGENTS.md`, which references it by name.
- `AGENTS.md` — a lean, always-loaded operating posture, written in the voice of whoever installs it. Detail that only some work needs is disclosed in `CODING_CONVENTIONS.md` and `CLOUD_PLATFORM.md`; `AGENTS.md` keeps the rules a session must know before it would open either. It installs to `~/.agents/AGENTS.md`, and `~/.pi/agent/AGENTS.md`, `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` are symlinks onto it, so Pi, Claude Code and Codex read one file and a rule changes in one place. Its last section points at `~/.agents/PERSONAL.md`, read when present. You write that file yourself: it holds what belongs to one person or one machine, such as merge rights, paths, accounts, alert routes and employer-specific workflows. Keep those there and leave `AGENTS.md` portable.

## Sync flow

1. Back up existing local files before replacing anything.
2. Use `settings.example.json` for normal installs and `settings.local.example.json` only while developing this repo. The normal root Git bundle already includes BTW; do not add a duplicate BTW source there.
3. Merge each `models` entry of `models.example.json` into the same provider in `~/.pi/agent/models.json`, keeping that provider's existing settings such as a relay `baseUrl`. Skip an entry whose id Pi's catalog already ships. Remove obsolete Astra, Sol, or Luna context overrides from an existing `models.json` while preserving unrelated providers and overrides.
4. Copy or merge `configs/*.json` into `~/.pi/agent/` after reviewing them. The Astra and Sol entries in `configs/model-aliases.json` enforce a 272K operating boundary (270K for both Luna generations) through Pi's automatic compaction and native compact-and-retry paths while delegating allowed requests with a 1.05M target window; the Opus 5.5 entry does the same at a 300K boundary against a 1M target window, and `gemini-4-neon-300k` does the same at a 300K boundary against Google's 1,048,576 target window (with `$GEMINI_API_KEY` as its fallback key, matching Pi's built-in Google env var), while the `claude-opus-5-5-full` alias, Fable 5.2, and the retired `claude-fable-5-1-full` leave the full 1M window unrestricted. Unrestricted Anthropic models are still aliases with equal windows rather than deleted ones: aliases run through the hidden `model-aliases` api, native models use `anthropic-messages`, and removing an alias would change which models `cache-optimization`'s TTL keepalive arms for. The Anthropic aliases carry no `apiKey`, so they use whatever auth that provider already has, falling back to `$ANTHROPIC_API_KEY`. All aliases inherit provider capabilities and pricing from Pi’s current model catalog, and Fable 5.2 and `gemini-4-neon-300k` from their step-3 `models.json` entries until Pi ships them (`gemini-4-neon` itself runs directly from its step-3 entry); run `pi update --models` before applying this profile to an older installation. The goal-controller config deliberately overrides only checker model and thinking, leaving all other controller settings on package defaults.
5. Copy or merge `agents/*.md` into `~/.pi/agent/agents/`; same-name files override `@gotgenes/pi-subagents` defaults. Copy or merge skill directories from `skills/` into `~/.agents/skills/`, backing up any same-named skill first.
   When the upstream design skills are selected, run `bash setup/install-external-skills.sh` from the repo root.
6. Copy or merge `auth.example.json` into `~/.pi/agent/auth.json`, keep it `0600`, and provide the real `OPENAI_API_KEY` through the local environment rather than in this repo.
7. Merge `AGENTS.md` only when the user wants its agent behavior, into `~/.agents/AGENTS.md`, and copy `CODING_CONVENTIONS.md` and `CLOUD_PLATFORM.md` beside it — `AGENTS.md` points at both by name, so the references dangle without them. `PERSONAL.md` is optional and yours to write; `AGENTS.md` skips it when absent. Then symlink `~/.pi/agent/AGENTS.md`, `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` onto `~/.agents/AGENTS.md`, backing up any real file at those paths first (merge its local rules in before replacing it). If `~/.pi/agent/APPEND_SYSTEM.md` exists, fold its content in too, then delete it.
8. Copy `mcp-adapter.example.json` and `web-search.example.json` as local templates, then fill placeholders in local files. Do not ask the user to paste secrets into chat.
9. If local MCP server names are changed, update matching `mcp-tool-loadout` prior keys in `configs/mcp-tool-loadout.json` before copying that config.
10. If a previous machine used `models.json` or `model-aliases.json` for an older model profile, remove obsolete overrides and aliases before merging the current alias set.

## External skills

[Emil Kowalski's skills](https://github.com/emilkowalski/skills) stay upstream rather than being copied into this repo. The selected names live in `install-external-skills.sh`: eight of the skills originally selected from [his website](https://emilkowal.ski/skill), plus `mobile-native`, `break-ui`, and `animation-performance`. The installer excludes `animate-expo`, `ask-sonner`, `pick-ui-library`, and `write-swift`.

With Node.js/npm and Git installed, run from the repo root:

```sh
bash setup/install-external-skills.sh
```

The script uses the [skills CLI](https://github.com/vercel-labs/skills) to install a shared copy in `~/.agents/skills/`. The CLI version verified here (1.7.0) uses that directory directly for Codex and creates links in `~/.claude/skills/` and `~/.pi/agent/skills/`. It installs only the selected names, without interactive prompts. Restart agent sessions to refresh skill discovery.

Rerun the script to refresh this selection from upstream. Both the CLI and skill source follow their current releases/default branch rather than frozen versions, so content can change between runs. Installed files, links, and the CLI's global tracking state stay outside this repo. Back up existing same-named skills before rerunning if you have edited them locally.

## Secret handling

### Telegram notifications

`skills/telegram/` provides one-way phone messages and files (photos, videos, audio, documents) through a user-owned Telegram bot. Copy the whole directory to `~/.agents/skills/telegram/` as part of the selected global skills. It requires Python 3 and access to `api.telegram.org`; no extra Python packages or listener are needed. The skill describes readable plain-text messages, file uploads within the Bot API's limits, and safe handling of uncertain sends.

Create a bot with [@BotFather](https://t.me/BotFather), then run this in your own terminal:

```sh
python3 ~/.agents/skills/telegram/scripts/telegram.py setup
```

Paste the token into the hidden prompt and send the generated pairing phrase to the bot. Setup saves only the matching private chat. Credentials stay in `~/.config/telegram-notify/config.json`, mode `0600`, outside the skill and repository. Reuse an existing configuration on the same machine; do not copy credentials into this setup bundle. With the user's permission, verify delivery using `send --text 'Telegram notifications are ready.'` and check that Telegram accepted it. Notification triggers come from the user's instructions; installing the skill does not authorize unsolicited alerts.

### Private local values

Never commit filled local values. Keep raw API keys, OAuth state, tokens, cookies, sessions, caches, logs, generated package repos, raw `auth.json`, filled `mcp-adapter.json` or `mcp.json`, and real `web-search.json` outside this repo. Templates here should use placeholders or environment-variable references only.
