# pi-plugins

A collection of individually installable Pi extensions and themes maintained in this repository.

## Language

**Resource package**:
A package under `packages/` that holds exactly one shareable Pi extension or theme and installs on its own, from Git with a package filter or from npm.
_Avoid_: Plugin (the repository's name), bundle.

**Install surface**:
Any file that names a resource so it can be installed — the root workspaces and Pi manifest, the resource package's own metadata and README, the root docs, the setup templates, the structure check's lists and the lockfile — all of which change together when a resource is added, removed, renamed or moved.
_Avoid_: Install docs (only part of the set).

**Tool activity renderer**:
A Pi extension in this repo that wraps built-in file and shell tools with Graphite-style TUI rows, drives the working line, and keeps thinking and narration beneath the reply by drawing thinking's inline code and all narration in the thinking tone.
_Avoid_: Tool rendering plugin.

**Graphite**:
The visual direction the tool activity renderer and the `graphite` theme share: brightness carries hierarchy, color only means state, and what just happened is brighter than history.
_Avoid_: Calm mode, dark mode.

**Recede**:
A finished tool row's shift from full brightness to the muted tones over about two seconds after it lands; failures never recede and restored rows start receded.
_Avoid_: Dim-out, fade when the timed, success-only behavior is meant.

**Narration**:
The text of an assistant message that also calls a tool — the running commentary between tool calls. The tool activity renderer draws it in the thinking tone once its tool call is known; the text of a message that calls no tool is the reply and keeps full brightness.
_Avoid_: Thinking (a thinking block is a separate content type), preamble, status text.

**Exploratory run**:
Two or more consecutive read/grep/find/ls calls in one assistant message, drawn as one packed block by the run's first row and folded into one "Explored …" line once all succeed. A run with an expanded member, an image read, or one the user clicked open draws as ordinary rows.
_Avoid_: Burst, group when the one-message, consecutive-call rule is meant.

**Working line**:
The indicator above the editor while pi works: a breathing dot, the current activity (Thinking, Reading, Running, Writing), and the run's elapsed time. While only built-in tools run under compact tool rendering, their rows carry the activity and the line keeps only a resting dot and the time.
_Avoid_: Spinner, loader.

**Widget dock**:
The widget-dock extension's single line above the editor that stands in for the todo and subagent widgets, summarizing them until `alt+w` opens them in full.
_Avoid_: Sidebar, side panel (pi has no side-by-side layout).

**BTW**:
The `/btw` side conversation: a read-only child session forked from the main session into a right-hand overlay, for asking questions while main keeps working. It starts without the parent's extension state and reaches the main session only through its `send_to_main` relay.
_Avoid_: Subagent, panel (separate extensions), fork when Pi's `/fork` could be meant.

**Compact tool rendering**:
The tool activity renderer's default mode, drawing Graphite rows that hide routine output unless the row is expanded or something abnormal happens.
_Avoid_: Compact mode when the renderer context is unclear.

**Session cache rate**:
The cumulative token-weighted cache-hit percentage for the active session branch, computed as total cacheRead over total input + cacheRead + cacheWrite across assistant messages. Shown ambiently by the simple-statusline footer; the full per-turn breakdown lives in cache-optimization's /cache report.
_Avoid_: Cache %, cache utilization when the latest-turn rate could be meant.

**Latest cache hit rate**:
The single most recent assistant turn's cacheRead share of its prompt tokens, matching Pi's built-in footer CH metric.
_Avoid_: Session cache rate.

**Cache break**:
A turn whose cache reads fall far below what the established context prefix predicts, typically flagged by a low latest cache hit rate together with a large prompt and often a cacheWrite spike (re-prime signature).
_Avoid_: Cache miss when referring to a whole-prefix invalidation event.

**Cache keeper**:
The cache-optimization behavior that stamps Anthropic's spare 4th cache_control breakpoint at the previous request's tail-marker position whenever more than ~15 content blocks were appended between requests, so the provider's 20-block lookback still finds the previous cache write.
_Avoid_: Cache pinning, breakpoint hack.

**TTL keepalive**:
The cache-optimization behavior that re-reads a large cached Anthropic prefix (max_tokens 1, 0.1× input price) during long foreground-tool waits or idle waits on pending background work so the 5-minute cache TTL does not expire before the next request; structurally bounded (work-only arming, per-gap ping cap, daily dollar cap, activation floor, background expiry) and correctness-guarded (direct Anthropic API-key route only, adaptive-thinking refresh must replay the exact captured provider payload and prove cache-read usage, budget-style thinking and GPT/OpenAI are excluded).
_Avoid_: Cache heartbeat, keep-warm when the bounded design is the point.

**Background-wakeup TTL break**:
A Cache break where a >5-minute gap ends at a background completion notification or other custom entry while no foreground tool execution is in flight. Historically this was not covered by a foreground-only TTL keepalive; the generalized TTL keepalive now covers background work launched through package-agnostic `run_in_background`-style tool arguments.
_Avoid_: In-flight TTL break.

**20-block lookback**:
Anthropic's prompt-cache read behavior of checking at most 20 content-block positions backward from each cache breakpoint for a previously written prefix; appends larger than the window silently lose the message-history cache.
_Avoid_: Cache window when the context-window could be meant.

**Goal reminder message**:
The goal controller's persistent appended context message carrying the active goal text and rules, injected once per goal activation (and on resume transitions) instead of a system-prompt override, so goal lifecycle changes never invalidate the provider prompt cache head.
_Avoid_: Goal system prompt.

**Figure-out watcher**:
A planned external reasoning auditor — a different model in a fresh background SDK session — that reads a figure-out investigation log as it grows and interjects into the driver's chat when it finds reasoning holes; the figure-out skill is its audit standard, never its operating identity.
_Avoid_: Fact-checker, reviewer agent.

**Pre-read checkpoint**:
The investigation-log entry (heading contains `PRE-READ CHECKPOINT`) a watched figure-out driver appends before naming its read; the watcher always answers it with an explicit verdict interject, and in autonomous runs the driver blocks on that verdict.
_Avoid_: Gate tool (deleted design), sign-off.

**Watched conversation**:
A Slack direct message or thread that one Pi session follows and answers in on its owner's behalf, from the session's first message there or the owner's `/slack <link>` until it is stopped, goes quiet or the session closes.
_Avoid_: Subscription, channel (a watched conversation is one direct message or one thread, never a whole channel).

**Slack helper**:
The read-only fork of the main session that Pi starts for a batch of new messages in a watched conversation, which answers and investigates there but never changes the owner's work.
_Avoid_: BTW (the owner's own side conversation), bot, companion (the package).

**Hand-off**:
What a Slack helper passes to the main session: information the session asked for, delivered as data attributed to its sender, or a requested action, delivered only after the owner approves it in Pi.
_Avoid_: Relay (BTW's `send_to_main`, which speaks in the owner's voice), steer.

**Herdr bridge**:
The herdr-bridge extension in this repo that lets one Pi session in a Herdr pane start other interactive Pi sessions in their own Herdr tabs and hear about them, and shows any Pi waiting at a dialog as blocked in Herdr; it never closes, types into or answers another session.
_Avoid_: Orchestrator (the role a session plays, not this package), board, mission control.

**Started session**:
A Pi session another Pi session started through `start_agent_session`; only a started session sends wake-ups to the session that started it, and one a person opened by hand never does.
_Avoid_: Subagent (a child task inside one session), worker when the hand-started case is meant.

**Orchestrator**:
The role a Pi session plays while sessions it started through the Herdr bridge are open: work and questions that belong to a started session's task go to that session, and it does only the remaining work and the coordination. The Herdr bridge derives the role from the open started sessions and states it in the session's system prompt; no command sets it.
_Avoid_: Herdr bridge (the package), dispatcher, manager.

**Wake-up**:
A message the Herdr bridge adds to the starting session when a started session finishes a turn, stops at a question, stays working with no change for the quiet interval, or exits; delivered as a follow-up, so it never cuts into a turn in progress.
_Avoid_: Notification (Herdr's and Pi's own), escalation.

**Panel**:
A user-triggered consultation mode (the `panel` extension in this repo): `/panel <question>` forks the current conversation to several independently-running models in parallel, blocks the main chat behind a focused monitor component, then returns their answers to the main model as attributed fallible opinions before it responds.
_Avoid_: Ensemble, companions, council (earlier candidate names); consult.

**Panelist**:
One member model of a Panel, running agentically over a transcript fork of the conversation with a chosen effort level in a session shaped like a regular pi session (extensions, skills, and full tools loaded; interactive-only tools excluded), read-only toward the working tree (scratch writes go to temp dirs) unless the user's message explicitly grants writes.
_Avoid_: Companion, advisor (advisor_consult is a different, dispatcher-briefed mechanism).

**Tool-row glyph**:
The leading mark of a compact tool row: a dot that breathes while the tool runs, settles to a receding success color when it lands, and becomes a cross on failure.
_Avoid_: Dot thingy.

**Session-tree cost accounting**:
The accounting model where a parent Pi session plus every session it spawned is summed recursively from Pi's own per-entry usage fields, because Pi itself only ever scans one session file.
_Avoid_: Usage ledger, cost tracker (both imply a parallel record Pi does not read).

**Sidecar child session**:
A persistent Pi session written under `<parent-session-file-without-.jsonl>/<kind>/` and linked to its parent, so a spawned run's spend and transcript stay discoverable without appearing in the user's normal session list; `tasks/` for subagents is the existing instance of the convention.
_Avoid_: Sub-session, temp session — a sidecar child session is kept, and deleting one destroys the evidence behind a cost figure.

**Cost record**:
A durable, context-excluded session entry that carries the usage and cost of a billed call which produces no Pi session of its own, such as a TTL keepalive ping or a speech synthesis call.
_Avoid_: Usage entry (Pi's native per-message usage is meant by that).

**Unreported spend**:
Paid work whose tool result reports no usage, so nothing in the session records it and no total can include it — web-search answer synthesis and image generation are the usual cases.
_Avoid_: Untracked cost when the cause (no reported usage) matters; naming specific packages, since which are installed is not knowable from the cost surfaces.

**Goal controller**:
A Pi extension in this repo that manages one long-running session goal and delegates completion authority to an independent checker.
_Avoid_: Goal mode when referring to the extension implementation.

**Model aliases**:
A Pi extension in this repo that registers selector-visible provider/model aliases, routes aliased calls through a hidden stream API while preserving alias identity in session history, and enforces a smaller visible operating window before delegating to a larger target window by signaling Pi's native context-overflow recovery.
_Avoid_: Model override when referring to selector-visible aliases.

**OpenAI max-output floor**:
A Pi extension in this repo that raises `max_output_tokens` to the OpenAI Responses provider minimum (16) on outgoing payloads via `before_provider_request`, so requests do not 400 when Pi's context-aware clamp drops the output budget below 16 near the context window. Scoped by the snake_case `max_output_tokens` field so only OpenAI Responses / Azure OpenAI Responses payloads are touched; only ever raises a sub-minimum value, never lowers a legitimate budget.
_Avoid_: Token limiter, max-tokens cap (it is a floor, not a cap).

**Context-clamp output underflow**:
The condition where Pi's `clampMaxTokensToContext` returns a value below the OpenAI Responses minimum (as low as 1) because the estimated context leaves almost no room in the configured window, which unfixed produces `max_output_tokens: 1` and a provider 400; the OpenAI max-output floor converts that failure into a provider-valid 16-token request but cannot make an artificially small context window safe.
_Avoid_: Context overflow (that is a different, input-side condition).

**Artificial context boundary**:
A Pi model `contextWindow` deliberately set below the provider's real hard window to define a preferred operating envelope; a dual-window **Model aliases** route enforces that edge locally before the next provider request, while its separate target window prevents artificial output clamping below the edge.
_Avoid_: Provider context window, compaction threshold.

**Goal checker**:
An independent Pi subprocess run by the goal controller to assess whether the active goal's completion contract has been proven.
_Avoid_: Worker, completion tool.

**Goal footer**:
The Pi footer/statusline segment used by the goal controller to show the active goal's lifecycle state.
_Avoid_: Goal widget when referring only to the footer/statusline surface.

**Live goal**:
A goal controller goal that is active, checking, or waiting for user input and should block starting a different goal.
_Avoid_: Non-terminal goal when the distinction includes stopped states.

**Stopped goal**:
A goal controller goal that is paused, blocked, or budget-limited and may be replaced by a newly started goal without an explicit clear.
_Avoid_: Inactive goal when the lifecycle boundary is ambiguous.

**Completed goal**:
A goal controller goal with status complete that is not live and may be resumed or superseded while preserving prior checker verdicts only as history.
_Avoid_: Terminal goal when resumability matters.

**Bot**:
A self-contained local autonomous Pi agent under `~/.pi/agent/bots/<id>/` paired with one ongoing `session.jsonl`, activated when opened in a Pi tab via `/resume_bot`, running its own rules, triggers, peer inbox, and worker sessions.
_Avoid_: Daemon, background service (an active bot runs inside an open Pi tab).

**Worker session**:
A persisted child `pi --mode rpc --session` process spawned by an active **Bot** via `bot_session` under `<bot>/session/workers/<workerId>.jsonl` that reports `done`, `needs_input`, `problem`, `paused`, and `quiet` events back to its owning bot; active means `working` or `waiting_input`, distinct from `idle` (warm open RPC process) and `stopped`.
_Avoid_: Subagent (different extension), Started session (Herdr bridge's separate-tab Pi session).

**Worker console overlay**:
The live in-tab Pi overlay opened from `/bots` to watch, answer dialogs for, or steer a **Worker session** through its owning bot's single RPC process (or read-only live-tail for unowned workers) without calling `switchSession` or turning off the bot.
_Avoid_: Session switch, worker tab.

## Relationships

- A **Started session** sends **Wake-ups** only to the session that started it, through the **Herdr bridge**; listing, reading, messaging and stopping it go through Herdr's own agent commands.
- A **Watched conversation** belongs to exactly one session, and each batch of new messages in it gets at most one **Slack helper**; nothing read from Slack can widen what any session may do.
- A **Hand-off** of an action reaches the main session only after the owner approves it in Pi; a **Hand-off** of information needs no approval.
- A session is an **Orchestrator** exactly while at least one **Started session** of its own is open, and only a main session (one a person opened) can be: a **Started session** never starts sessions.

- A **Figure-out watcher** audits the driver's discipline against the live figure-out skill files; the driver remains the sole fact-verifier, and a **Pre-read checkpoint** is the one beat where the watcher must respond rather than stay silent.

- A **Panelist** answers the user's question *before* the main model does, so on the current question it is unanchored by the main model's take; the main model is the last mover, synthesizing with all **Panel** answers in hand.
- A **Panel** injects each **Panelist**'s final answer verbatim into the main session — anonymous and randomly ordered for the main model (brand/position de-biasing), attributed to the user via renderer rows and the metadata entry — never their tool transcripts, which stay viewable in the UI.
- The **Goal controller** publishes **Goal footer** state through Pi extension status APIs; the statusline renderer consumes that state but remains a separate surface.
- A **Live goal** blocks new goal starts; a **Stopped goal** can be superseded by a new **Goal controller** goal.
- A **Completed goal** is not a **Live goal**; resuming it returns the same goal record to active work while historical checker verdicts remain audit history.
- A **Cache break** is detected by comparing the latest turn's cache reads against the previously established prefix, with a collapsed **Latest cache hit rate** as its visible symptom; the **Session cache rate** tracks aggregate efficiency — the two are complementary, not interchangeable.
- The **Cache keeper** and **TTL keepalive** prevent two specific **Cache break** mechanisms (the **20-block lookback** miss and TTL expiry during active foreground/background work); the /cache report in cache-optimization explains the rest after the fact.
- A **Background-wakeup TTL break** was historically outside the **TTL keepalive**'s foreground-only coverage; generalized background-work arming now covers launches that follow Pi's `run_in_background`-style convention, while idle-with-no-work remains zero-ping.
- The **Goal reminder message** replaced the goal controller's system-prompt suffix precisely because system-prompt churn was a recurring **Cache break** cause.
- **Session-tree cost accounting** sums the parent plus every **Sidecar child session** recursively, and adds each **Cost record** for billed calls that produce no session; **Unreported spend** stays outside the total by necessity and is disclosed rather than estimated.
- The cost surfaces stay extension-agnostic: producers reach them only through self-describing session entries (a **Cost record**) and pi's own status API, so any subset of extensions can be installed and the total stays correct for what is there.
- One extension distorts the *price* rather than the discovery: `model-aliases` falls back to zero cost when an alias has neither an explicit price nor a resolvable target. It is surfaced rather than silently absorbed, so a tree total stays honest.
- The **OpenAI max-output floor** prevents a hard provider 400 during **Context-clamp output underflow**; a durable **Artificial context boundary** instead keeps the visible operating window separate from provider-clamp metadata and enforces the visible edge through Pi's native compact-and-retry path.

## Flagged ambiguities
