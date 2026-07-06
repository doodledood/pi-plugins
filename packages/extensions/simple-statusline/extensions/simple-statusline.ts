// simple-statusline.ts — local custom Pi footer for the owner.
// Design goal: ambient, low-hierarchy footer. No emoji, no tool activity.
// Left side is quiet location context; the π marker glows (accent) while the agent
// works and rests dim when idle. Right side carries model/context/cache/cost —
// grayscale at rest, color only under pressure (context ≥70% warning, ≥90% error;
// cache turns warning + "!" when the latest turn broke the prompt cache).
// The /cache command opens a per-turn cache report with break attribution.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  buildCacheReport,
  computeSessionCacheStats,
  formatCost,
  formatTokens,
  pct,
  snapshotPayload,
  type FingerprintSnapshot,
  type ReportLine,
  type SessionCacheStats,
  type SnapshotPair,
} from "./simple-statusline/cache.ts";

const STATUSLINE_KEY = "simple-statusline";
// Bound on retained fingerprint pairs (hashes only) so long sessions don't grow unboundedly.
const MAX_FINGERPRINT_PAIRS = 500;
const GPT_FAST_STATUS_KEY = "gpt-fast";
const GPT_FAST_STATE_PATH = join(process.env.HOME ?? process.env.USERPROFILE ?? ".", ".pi", "agent", "gpt-fast-toggle.json");

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
type TokenTotals = { input: number; output: number; cost: number };
type FingerprintState = {
  /** Snapshot of the most recent outgoing provider payload, not yet paired with a turn. */
  pending?: FingerprintSnapshot;
  /** The last snapshot paired with a finished turn (previous request in this process). */
  lastPaired?: FingerprintSnapshot;
  /** Pairs keyed by assistant message timestamp (Unix ms). Hashes only — never payload content. */
  byTimestamp: Map<number, SnapshotPair>;
};
type RuntimeState = {
  thinkingLevel: ThinkingLevel;
  turnCount: number;
  active: boolean;
  requestRender?: () => void;
  fingerprints: FingerprintState;
};
type ModelSignal = { plain: string; colored: string };

export default function simpleStatusline(pi: any) {
  const runtime: RuntimeState = {
    thinkingLevel: "off",
    turnCount: 0,
    active: false,
    fingerprints: { byTimestamp: new Map() },
  };
  const refresh = () => runtime.requestRender?.();

  const installFooter = (ctx: any) => {
    ctx.ui.setStatus(STATUSLINE_KEY, undefined);
    ctx.ui.setFooter((tui: any, theme: any, footerData: any) => {
      runtime.requestRender = () => tui.requestRender();
      const branchUnsubscribe = footerData.onBranchChange?.(() => tui.requestRender()) ?? (() => {});

      return {
        dispose() {
          branchUnsubscribe();
        },
        invalidate() {},
        render(width: number): string[] {
          const line = renderMainLine(width, ctx, theme, footerData, runtime);
          const statusLine = renderExtensionStatuses(width, theme, footerData);
          return statusLine ? [line, statusLine] : [line];
        },
      };
    });
  };

  pi.on("session_start", (_event: any, ctx: any) => {
    runtime.thinkingLevel = pi.getThinkingLevel?.() ?? "off";
    runtime.fingerprints = { byTimestamp: new Map() };
    installFooter(ctx);
  });
  pi.on("session_tree", (_event: any, ctx: any) => {
    installFooter(ctx);
    refresh();
  });
  pi.on("session_shutdown", (_event: any, ctx: any) => {
    ctx.ui.setFooter(undefined);
    ctx.ui.setStatus(STATUSLINE_KEY, undefined);
    runtime.requestRender = undefined;
  });
  pi.on("model_select", () => refresh());
  pi.on("thinking_level_select", (event: any) => {
    runtime.thinkingLevel = event.level;
    refresh();
  });
  pi.on("turn_start", () => {
    runtime.turnCount += 1;
    runtime.active = true;
    refresh();
  });
  // Capture a hash-only fingerprint of every outgoing provider payload so /cache
  // can name the exact prefix divergence when cache breaks (in-process turns only).
  pi.on("before_provider_request", (event: any) => {
    try {
      runtime.fingerprints.pending = snapshotPayload(event?.payload);
    } catch {
      runtime.fingerprints.pending = undefined;
    }
    // Never mutate the payload — return nothing so pi sends it unchanged.
  });
  pi.on("turn_end", (event: any) => {
    const fingerprints = runtime.fingerprints;
    const message = event?.message;
    if (fingerprints.pending && message?.role === "assistant" && typeof message.timestamp === "number") {
      fingerprints.byTimestamp.set(message.timestamp, { prev: fingerprints.lastPaired, curr: fingerprints.pending });
      fingerprints.lastPaired = fingerprints.pending;
      fingerprints.pending = undefined;
      while (fingerprints.byTimestamp.size > MAX_FINGERPRINT_PAIRS) {
        const oldest = fingerprints.byTimestamp.keys().next().value;
        if (oldest === undefined) break;
        fingerprints.byTimestamp.delete(oldest);
      }
    }
    refresh();
  });
  pi.on("message_update", () => refresh());
  pi.on("agent_end", () => {
    runtime.active = false;
    refresh();
  });

  pi.registerCommand?.("cache", {
    description: "Session cache report: per-turn hit rates, breaks, and why they happened",
    handler: async (_args: string, ctx: any) => {
      const report = buildCacheReport({
        branch: ctx.sessionManager.getBranch(),
        snapshots: runtime.fingerprints.byTimestamp,
        longRetention: process.env.PI_CACHE_RETENTION === "long",
      });
      // Display-only overlay: the report never enters LLM context.
      await ctx.ui.custom(
        (tui: any, theme: any, _keybindings: any, done: (result: undefined) => void) =>
          new CacheReportOverlay(theme, done, report.lines, overlayViewportRows(tui), tui?.terminal),
        { overlay: true },
      );
    },
  });
}

/** Size the report viewport to the terminal so the tail stays reachable on short screens. */
function overlayViewportRows(tui: any): number {
  const rows = tui?.terminal?.rows;
  if (typeof rows !== "number" || rows <= 0) return 30;
  // Leave headroom for the border, title, and hint rows.
  return Math.max(8, Math.min(30, rows - 6));
}

// SGR mouse reporting: enabled only while the overlay is open so the wheel
// scrolls the report instead of the terminal scrollback. Always disabled on
// close/dispose to restore native terminal selection behavior.
const MOUSE_ENABLE = "\x1b[?1006h\x1b[?1000h";
const MOUSE_DISABLE = "\x1b[?1000l\x1b[?1006l";
const WHEEL_SCROLL_LINES = 3;

/** Net wheel movement in an input chunk: negative = up, positive = down. */
function wheelDelta(data: string): number {
  let delta = 0;
  const sequence = /\x1b\[<(\d+);\d+;\d+[Mm]/g;
  let match: RegExpExecArray | null;
  while ((match = sequence.exec(data))) {
    const base = Number(match[1]) & ~28; // strip shift/alt/ctrl modifier bits
    if (base === 64) delta -= 1;
    else if (base === 65) delta += 1;
  }
  return delta;
}

// Bordered report panel styled after the context-breakdown overlay: rounded
// border, bold title, tone-tagged body rows, dim hint row inside the frame.
class CacheReportOverlay {
  readonly width = 78;
  focused = false;
  private scroll = 0;
  private readonly viewport: number;
  private mouseEnabled = false;

  constructor(
    private readonly theme: any,
    private readonly done: (result: undefined) => void,
    readonly lines: ReportLine[],
    viewport = 30,
    private readonly terminal?: { write(data: string): void },
  ) {
    this.viewport = viewport;
    if (this.terminal) {
      this.terminal.write(MOUSE_ENABLE);
      this.mouseEnabled = true;
    }
  }

  private releaseMouse(): void {
    if (this.mouseEnabled) {
      this.terminal?.write(MOUSE_DISABLE);
      this.mouseEnabled = false;
    }
  }

  private scrollBy(delta: number): void {
    const maxScroll = Math.max(0, this.lines.length - this.viewport);
    this.scroll = Math.max(0, Math.min(maxScroll, this.scroll + delta));
  }

  handleInput(data: string): void {
    const wheel = wheelDelta(data);
    if (wheel !== 0) {
      this.scrollBy(wheel * WHEEL_SCROLL_LINES);
      return;
    }
    if (matchesKey(data, "escape") || matchesKey(data, "return") || data === "q") {
      this.releaseMouse();
      this.done(undefined);
      return;
    }
    if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) this.scrollBy(-1);
    else if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) this.scrollBy(1);
    else if (matchesKey(data, "pageUp")) this.scrollBy(-this.viewport);
    else if (matchesKey(data, "pageDown")) this.scrollBy(this.viewport);
  }

  dispose(): void {
    this.releaseMouse();
  }

  render(width: number): string[] {
    const th = this.theme;
    const w = Math.min(this.width, Math.max(40, width));
    const innerW = w - 2;
    const pad = (s: string, len: number) => s + " ".repeat(Math.max(0, len - visibleWidth(s)));
    const row = (content: string) =>
      color(th, "border", "│") + pad(` ${truncateToWidth(content, innerW - 1)}`, innerW) + color(th, "border", "│");

    const out: string[] = [];
    out.push(color(th, "border", `╭${"─".repeat(innerW)}╮`));
    out.push(row(bold(th, color(th, "text", "Cache report"))));
    out.push(row(""));
    for (const line of this.lines.slice(this.scroll, this.scroll + this.viewport)) {
      out.push(row(color(th, line.tone, line.text)));
    }
    out.push(row(""));
    const hint =
      this.lines.length > this.viewport
        ? `↑↓/wheel scroll • PgUp/PgDn page (${this.scroll + 1}-${Math.min(this.scroll + this.viewport, this.lines.length)}/${this.lines.length}) • Esc close`
        : "Esc close";
    out.push(row(color(th, "dim", hint)));
    out.push(color(th, "border", `╰${"─".repeat(innerW)}╯`));
    return out;
  }

  invalidate(): void {}
}

function bold(theme: any, text: string): string {
  try {
    return theme.bold(text);
  } catch {
    return text;
  }
}

function renderMainLine(width: number, ctx: any, theme: any, footerData: any, runtime: RuntimeState): string {
  const usage = ctx.getContextUsage?.();
  const totals = getTokenTotals(ctx);
  const cacheStats = computeSessionCacheStats(ctx.sessionManager.getBranch());

  const project = basename(ctx.cwd) || ctx.cwd;
  const branch = footerData.getGitBranch?.() || "";
  const model = shortenModel(ctx.model?.id ?? "no-model");
  const level = runtime.thinkingLevel;
  const pct = usage?.percent;
  const ctxStr = formatContextUsage(usage, ctx.model?.contextWindow);
  const costStr = totals.cost > 0 ? formatCost(totals.cost) : "";
  const modelSignal = formatModelSignal(ctx.model, model, level, isGptPriorityEnabled(), theme);
  const cacheSignal = cacheStats.visible ? formatCacheSignal(cacheStats, theme) : undefined;

  const sep = "  ·  ";
  // Right cluster: the operational signals. It gets priority, but the final line still clamps for narrow terminals.
  const rightTokens = [
    modelSignal.plain,
    ctxStr,
    cacheSignal?.plain ?? "",
    costStr,
  ].filter((t) => t.length > 0);
  const rightPlain = rightTokens.join(sep);

  // Left cluster: quiet identity. π marker identifies the pi harness at a glance;
  // it glows while pi thinks and dims when idle.
  const marker = "π ";
  const minGap = 3;
  let leftBudget = width - visibleLength(rightPlain) - minGap - visibleLength(marker);
  let shownProject = project;
  let shownBranch = branch;
  if (leftBudget < visibleLength(`${shownProject}  ${shownBranch}`)) {
    const branchBudget = Math.max(0, leftBudget - visibleLength(shownProject) - 2);
    shownBranch = branch ? compact(branch, branchBudget) : "";
    if (visibleLength(`${shownProject}  ${shownBranch}`) > leftBudget) {
      shownProject = compact(shownProject, Math.max(0, leftBudget));
      shownBranch = "";
    }
  }
  const leftPlain = [marker + shownProject, shownBranch].filter((t) => t.trim().length > 0).join("  ");

  const left =
    color(theme, runtime.active ? "accent" : "dim", marker) +
    shownProject +
    (shownBranch ? color(theme, "dim", `  ${shownBranch}`) : "");
  const right = [
    modelSignal.colored,
    ctxStr ? color(theme, contextColor(pct), ctxStr) : "",
    cacheSignal?.colored ?? "",
    costStr ? color(theme, "muted", costStr) : "",
  ]
    .filter((t) => t.length > 0)
    .join(color(theme, "dim", sep));

  const gap = Math.max(minGap, width - visibleLength(leftPlain) - visibleLength(rightPlain));
  return fitLine(`${left}${" ".repeat(gap)}${right}`, width);
}

function renderExtensionStatuses(width: number, theme: any, footerData: any): string | undefined {
  const statuses: Map<string, string> | undefined = footerData.getExtensionStatuses?.();
  if (!statuses) return undefined;

  const visible = [...statuses.entries()]
    .filter(([key, value]) => ![STATUSLINE_KEY, GPT_FAST_STATUS_KEY].includes(key) && value.trim().length > 0)
    // Hide noisy/ambient statuses. They are useful in /mcp, but too loud in the footer.
    .filter(([key, value]) => !/mcp/i.test(`${key} ${value}`))
    // Keep goal-like statuses if present; dim everything else.
    .slice(0, 3)
    .map(([key, value]) => formatExtensionStatus(key, value, theme));

  if (visible.length === 0) return undefined;
  return fitLine(color(theme, "dim", visible.join("  ·  ")), width);
}

function formatExtensionStatus(key: string, value: string, theme: any): string {
  const trimmed = value.trim().replace(new RegExp(`^${escapeRegExp(key)}\\s*:\\s*`, "iu"), "");
  const plain = trimmed.replace(/^\S+\s+/, (first) => (isEmojiOnlyToken(first.trim()) ? "" : first));
  const normalized = `${key} ${value}`.toLowerCase();
  const tone = /goal|active|running|complete/.test(normalized) ? "muted" : "dim";
  return color(theme, tone, compact(plain || trimmed, 42));
}

function getTokenTotals(ctx: any): TokenTotals {
  const totals: TokenTotals = { input: 0, output: 0, cost: 0 };
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const usage = entry.message.usage;
    totals.input += usage?.input ?? 0;
    totals.output += usage?.output ?? 0;
    totals.cost += usage?.cost?.total ?? 0;
  }
  return totals;
}

// Session cache rate (converging cumulative %) with a break flag: when the latest
// turn read back far less than the established prefix, the token turns warning + "!".
// Write totals live in /cache, not here — the footer stays ambient.
function formatCacheSignal(stats: SessionCacheStats, theme: any): ModelSignal {
  const breakMark = stats.latestBreak ? "!" : "";
  const plain = `cache ${pct(stats.sessionRate)}${breakMark}`;
  return {
    plain,
    colored: color(theme, stats.latestBreak ? "warning" : "dim", plain),
  };
}

function formatModelSignal(rawModel: any, model: string, level: ThinkingLevel, priorityFast: boolean, theme: any): ModelSignal {
  const thinkingSignal = color(theme, thinkingColor(level), level);

  if (isGptModel(rawModel)) {
    const plainParts = [model, level, priorityFast ? "FAST" : ""];
    const coloredParts = [color(theme, "dim", model), thinkingSignal, priorityFast ? color(theme, "success", "FAST") : ""];

    return {
      plain: plainParts.filter((part) => part.length > 0).join(" "),
      colored: coloredParts.filter((part) => part.length > 0).join(" "),
    };
  }

  return {
    plain: `${model} ${level}`,
    colored: `${color(theme, "dim", model)} ${thinkingSignal}`,
  };
}

function isGptPriorityEnabled(): boolean {
  try {
    const parsed = JSON.parse(readFileSync(GPT_FAST_STATE_PATH, "utf8"));
    return parsed?.mode === "fast";
  } catch {
    return false;
  }
}

function isGptModel(model: any): boolean {
  if (!model?.provider || !model?.id) return false;
  const fullId = `${model.provider}/${model.id}`;
  return /(^|\/)gpt-/i.test(fullId);
}

function thinkingColor(level: ThinkingLevel): string {
  switch (level) {
    case "off":
      return "thinkingOff";
    case "minimal":
      return "thinkingMinimal";
    case "low":
      return "thinkingLow";
    case "medium":
      return "thinkingMedium";
    case "high":
      return "thinkingHigh";
    case "xhigh":
      return "thinkingXhigh";
  }
}

// Ambient at rest: color (and the bar) appear only when context pressure is actionable.
function contextColor(percent: number | null | undefined): string {
  if (percent == null) return "dim";
  if (percent >= 90) return "error";
  if (percent >= 70) return "warning";
  return "dim";
}

function contextBar(percent: number): string {
  const slots = 5;
  const filled = Math.max(0, Math.min(slots, Math.round((percent / 100) * slots)));
  return `${"▰".repeat(filled)}${"▱".repeat(slots - filled)}`;
}

function formatContextUsage(usage: any, fallbackContextWindow?: number): string {
  const contextWindow = usage?.contextWindow ?? fallbackContextWindow ?? 0;
  if (!usage && contextWindow <= 0) return "";

  const tokens = typeof usage?.tokens === "number" ? usage.tokens : undefined;
  const percent = typeof usage?.percent === "number" ? usage.percent : undefined;
  const tokenPair = `${tokens == null ? "?" : formatTokens(tokens)}/${contextWindow > 0 ? formatTokens(contextWindow) : "?"}`;

  if (percent == null) return tokenPair;
  const bar = percent >= 70 ? `${contextBar(percent)} ` : "";
  return `${bar}${percent.toFixed(0)}% ${tokenPair}`;
}

function color(theme: any, tone: string, text: string): string {
  try {
    return theme.fg(tone, text);
  } catch {
    return text;
  }
}

function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function shortenModel(model: string): string {
  return model
    .replace(/^claude-/, "")
    .replace(/^gpt-/, "gpt ")
    .replace(/-20\d{6}$/, "")
    .replace(/-latest$/, "");
}

function compact(value: string, max: number): string {
  if (max <= 0) return "";
  const cleaned = value.replace(/\s+/g, " ").trim();
  return visibleLength(cleaned) <= max ? cleaned : truncateToWidth(cleaned, max, "…");
}

function visibleLength(value: string): number {
  return visibleWidth(value);
}

function fitLine(value: string, width: number): string {
  return truncateToWidth(value, width, "", true);
}

function isEmojiOnlyToken(value: string): boolean {
  return /^(?=.*(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[0-9#*]\ufe0f?\u20e3))(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u200d|\ufe0f|[0-9#*]\ufe0f?\u20e3)+$/u.test(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
