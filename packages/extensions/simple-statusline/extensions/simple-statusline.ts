// simple-statusline.ts — local custom Pi footer for the owner.
// Design goal: ambient, low-hierarchy footer. No emoji, no tool activity.
// Left side is quiet location context, π marker included: the working line above
// the editor already says pi is busy, so the footer does not say it again.
// Right side carries model/context/cache/cost —
// grayscale at rest, color only under pressure (context ≥50% compact-boundary hint,
// ≥90% error; cache turns warning + "!" when the latest turn broke the prompt cache).
// Full cache diagnostics (/cache report, break attribution, fingerprinting)
// live in the cache-optimization extension.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  computeSessionCacheStats,
  formatCost,
  formatTokens,
  pct,
  type SessionCacheStats,
} from "./simple-statusline/cache.ts";
import { resolveEffectiveContextWindow, type SettingsLike } from "./simple-statusline/effective-window.ts";
import { SessionTreeScanner, type TreeCost } from "./simple-statusline/session-cost.ts";
import { branchCost, renderCostReport } from "./simple-statusline/cost-report.ts";

const STATUSLINE_KEY = "simple-statusline";
/**
 * Statuses at or under this width ride inline with the model instead of the second row.
 * A width rule rather than a list of known extensions: any extension's short status gets
 * the prominent slot, and one that isn't installed simply contributes nothing.
 *
 * Width decides placement only. It says nothing about what a status means, so the tone
 * and normalization are the same wherever a status lands — a short "goal blocked" must
 * not read as a success just because it fits.
 */
const INLINE_STATUS_MAX_WIDTH = 14;
/** How many statuses the prominent slot holds before the rest fall back to the row. */
const MAX_INLINE_STATUSES = 2;
/** First useful boundary where compaction planning beats waiting for overflow pressure. */
const COMPACT_HINT_THRESHOLD_PERCENT = 50;

/**
 * Cost is a whole-session-tree figure read off session files, so the tree scan happens
 * on session events. render() paints from the last computed value and does no I/O.
 */
const COST_REFRESH_INTERVAL_MS = 1_500;

// Pi's own union, so a level Pi adds makes thinkingColor's exhaustive switch stop compiling.
type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;
type RuntimeState = {
  thinkingLevel: ThinkingLevel;
  requestRender?: () => void;
  readSettings: () => SettingsLike | undefined;
  scanner: SessionTreeScanner;
  cost?: TreeCost;
  costComputedAt: number;
  signals?: HeldSignals;
};
/** What the footer reads off the session: context usage, session cache rate, and Pi settings. */
type SessionSignals = {
  usage: ContextUsage | undefined;
  cacheStats: SessionCacheStats;
  settings: SettingsLike | undefined;
};
type ContextUsage = ReturnType<ExtensionContext["getContextUsage"]>;
/** Signals as computed for one session state: the session, its leaf entry, and the model. */
type HeldSignals = {
  session: ExtensionContext["sessionManager"];
  leaf: string | null;
  model: ExtensionContext["model"];
  modelKey: string;
  modelWindow: number | undefined;
  value: SessionSignals;
};
type ModelSignal = { plain: string; colored: string };
type StatusEntry = { key: string; value: string };
/**
 * The context segment: a thin fill meter, then `used/window`. `meter` is empty when the percent is unknown.
 * The meter is the share, so the percent is not written out beside it.
 */
type ContextSignal = { plain: string; meter: string; percent: number | undefined };

export default function simpleStatusline(pi: any) {
  const runtime: RuntimeState = {
    thinkingLevel: "off",
    readSettings: () => {
      try {
        return typeof pi.getSettings === "function" ? pi.getSettings() : undefined;
      } catch {
        return undefined;
      }
    },
    scanner: new SessionTreeScanner(),
    costComputedAt: 0,
  };
  const refresh = () => runtime.requestRender?.();
  const refreshCost = (ctx: any, force = false) => {
    const now = Date.now();
    if (!force && runtime.cost && now - runtime.costComputedAt < COST_REFRESH_INTERVAL_MS) return;
    runtime.costComputedAt = now;
    try {
      runtime.cost = runtime.scanner.scanTree({
        ownEntries: ctx.sessionManager.getEntries?.() ?? ctx.sessionManager.getBranch(),
        sessionFile: ctx.sessionManager.getSessionFile?.(),
        sessionId: ctx.sessionManager.getSessionId?.(),
      });
    } catch {
      // Keep the previous total rather than blanking the footer on a scan failure.
    }
  };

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
          // One partition drives both rows, so a status lands in exactly one of them.
          const statuses = partitionStatuses(footerData);
          const line = renderMainLine(width, ctx, theme, footerData, runtime, statuses.inline);
          const statusLine = renderExtensionStatuses(width, theme, statuses.row);
          return statusLine ? [line, statusLine] : [line];
        },
      };
    });
  };

  pi.on("session_start", (_event: any, ctx: any) => {
    runtime.thinkingLevel = pi.getThinkingLevel?.() ?? "off";
    runtime.signals = undefined;
    installFooter(ctx);
    refreshCost(ctx, true);
  });
  pi.on("session_tree", (_event: any, ctx: any) => {
    runtime.signals = undefined;
    installFooter(ctx);
    refreshCost(ctx, true);
    refresh();
  });
  pi.on("session_compact", (_event: any, ctx: any) => {
    runtime.signals = undefined;
    refreshCost(ctx, true);
    refresh();
  });
  pi.on("session_shutdown", (_event: any, ctx: any) => {
    ctx.ui.setFooter(undefined);
    ctx.ui.setStatus(STATUSLINE_KEY, undefined);
    runtime.requestRender = undefined;
    runtime.signals = undefined;
  });
  pi.on("model_select", () => {
    runtime.signals = undefined;
    refresh();
  });
  pi.on("thinking_level_select", (event: any) => {
    runtime.thinkingLevel = event.level;
    refresh();
  });
  pi.on("turn_end", (_event: any, ctx: any) => {
    refreshCost(ctx, true);
    refresh();
  });
  pi.on("message_update", (_event: any, ctx: any) => {
    // Throttled: background children append while a turn streams, so spend still
    // moves mid-turn without scanning on every delta.
    refreshCost(ctx);
    refresh();
  });
  pi.on("agent_end", (_event: any, ctx: any) => {
    refreshCost(ctx, true);
    refresh();
  });

  pi.registerCommand("cost", {
    description: "Session-tree cost breakdown: this session plus every run it spawned.",
    handler: async (_args: string, ctx: any) => {
      refreshCost(ctx, true);
      // The branch subtotal uses the same accounting rules as the lifetime figure, so
      // the two numbers in one report can be reasoned about against each other.
      const activeBranchCost = branchCost(ctx.sessionManager.getBranch());
      ctx.ui.notify(renderCostReport(runtime.cost, { activeBranchCost, scan: runtime.scanner.stats }), "info");
    },
  });
}

function renderMainLine(
  width: number,
  ctx: any,
  theme: any,
  footerData: any,
  runtime: RuntimeState,
  inline: StatusEntry[],
): string {
  const { usage, cacheStats, settings } = sessionSignals(ctx, runtime);

  const project = basename(ctx.cwd) || ctx.cwd;
  const branch = footerData.getGitBranch?.() || "";
  const model = shortenModel(ctx.model?.id ?? "no-model");
  const level = runtime.thinkingLevel;
  const contextSignal = formatContextUsage(usage, ctx.model, settings);
  const costStr = formatTreeCost(runtime.cost);
  const modelSignal = formatModelSignal(model, level, inline.map((status) => formatStatusSignal(status, theme)), theme);
  const cacheSignal = cacheStats.visible ? formatCacheSignal(cacheStats, theme) : undefined;

  const sep = "  ·  ";
  // Right cluster: the operational signals. It gets priority, but the final line still clamps for narrow terminals.
  const rightTokens = [
    modelSignal.plain,
    contextSignal.plain,
    cacheSignal?.plain ?? "",
    costStr,
  ].filter((t) => t.length > 0);
  const rightPlain = rightTokens.join(sep);

  // Left cluster: quiet identity. π marker identifies the pi harness at a glance and
  // stays dim: whether pi is busy is the working line's to say, once. The project
  // name stays muted: it never changes during a session, so at full text brightness
  // it would outshine the reply.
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
    color(theme, "dim", marker) +
    color(theme, "muted", shownProject) +
    (shownBranch ? color(theme, "dim", `  ${shownBranch}`) : "");
  const right = [
    modelSignal.colored,
    contextSignal.plain ? formatContextSegment(contextSignal, theme) : "",
    cacheSignal?.colored ?? "",
    costStr ? color(theme, "muted", costStr) : "",
  ]
    .filter((t) => t.length > 0)
    .join(color(theme, "dim", sep));

  const gap = Math.max(minGap, width - visibleLength(leftPlain) - visibleLength(rightPlain));
  return fitLine(`${left}${" ".repeat(gap)}${right}`, width);
}

function modelIdentityKey(model: ExtensionContext["model"]): string {
  return model ? `${model.provider}/${model.id}` : "";
}

/**
 * Context usage and the session cache rate both walk the whole session, and pi draws the footer on
 * every frame. They can change only when the session's leaf entry moves — any appended entry moves
 * it, and so does tree navigation — or the model changes, so they (and Pi's merged settings snapshot
 * for effective operating-window resolution) are computed once per such change.
 */
function sessionSignals(ctx: ExtensionContext, runtime: RuntimeState): SessionSignals {
  const session = ctx.sessionManager;
  const leaf = session.getLeafId();
  const model = ctx.model;
  const modelKey = modelIdentityKey(model);
  const modelWindow = model?.contextWindow;
  const held = runtime.signals;
  if (
    held &&
    held.session === session &&
    held.leaf === leaf &&
    held.model === model &&
    held.modelKey === modelKey &&
    held.modelWindow === modelWindow
  ) {
    return held.value;
  }
  const value: SessionSignals = {
    usage: ctx.getContextUsage?.(),
    cacheStats: computeSessionCacheStats(session.getBranch()),
    settings: runtime.readSettings(),
  };
  runtime.signals = { session, leaf, model, modelKey, modelWindow, value };
  return value;
}

function renderExtensionStatuses(width: number, theme: any, row: StatusEntry[]): string | undefined {
  if (row.length === 0) return undefined;
  const visible = row.slice(0, 3).map((status) => formatExtensionStatus(status.key, status.value, theme));
  return fitLine(color(theme, "dim", visible.join("  ·  ")), width);
}

/**
 * Split extension statuses between the prominent slot beside the model and the second
 * row. Placement is by width only — short statuses are easier to read inline — and no
 * status is ever shown in both places. The footer stays quiet by holding at most two
 * inline and three in the row, and by hiding MCP loadout statuses, which belong in /mcp.
 */
function partitionStatuses(footerData: any): { inline: StatusEntry[]; row: StatusEntry[] } {
  const statuses: Map<string, string> | undefined = footerData.getExtensionStatuses?.();
  if (!statuses) return { inline: [], row: [] };
  const candidates: StatusEntry[] = [...statuses.entries()]
    .filter(([key, value]) => key !== STATUSLINE_KEY && value.trim().length > 0 && !/mcp/i.test(`${key} ${value}`))
    .map(([key, value]) => ({ key, value }));

  const inline = candidates.filter((status) => isInlineStatus(status.value)).slice(0, MAX_INLINE_STATUSES);
  const row = candidates.filter((status) => !inline.includes(status));
  return { inline, row };
}

/** Status text as displayed: own key prefix and a leading emoji token removed. */
function normalizeStatus(key: string, value: string): string {
  const trimmed = value.trim().replace(new RegExp(`^${escapeRegExp(key)}\\s*:\\s*`, "iu"), "");
  const stripped = trimmed.replace(/^\S+\s+/, (first) => (isEmojiOnlyToken(first.trim()) ? "" : first));
  return compact(stripped || trimmed, 42);
}

function formatExtensionStatus(key: string, value: string, theme: any): string {
  const normalized = `${key} ${value}`.toLowerCase();
  const tone = /goal|active|running|complete/.test(normalized) ? "muted" : "dim";
  return color(theme, tone, normalizeStatus(key, value));
}

/**
 * Lifetime spend for the whole session tree. A leading "~" says the figure is a
 * floor rather than an exact number — unpriced models or spend the scan could not
 * read — with the reasons available in /cost.
 *
 * A tree that priced to nothing is hidden rather than shown as $0.00, since an
 * ambient footer has no room for a figure that says nothing. A $0 total does say
 * something when spend was billed and could not be counted, so that case renders.
 * Priced-to-zero stays hidden even though it is also approximate: an unpriced model
 * may be genuinely free, and a permanent ~$0.000 on a free local model says nothing.
 * Which gaps count as uncounted spend is the accounting's call, not the footer's.
 */
function formatTreeCost(cost: TreeCost | undefined): string {
  if (!cost) return "";
  if (cost.totalCost <= 0 && !cost.missingSpend) return "";
  return `${cost.approximate ? "~" : ""}${formatCost(cost.totalCost)}`;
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

/**
 * Model, thinking level, and any short extension status, in the prominent slot.
 * Extension-agnostic: a status is shown because it is short, not because the footer
 * recognizes the extension that set it.
 */
function formatModelSignal(model: string, level: ThinkingLevel, inline: ModelSignal[], theme: any): ModelSignal {
  const thinkingSignal = color(theme, thinkingColor(level), level);
  return {
    plain: [model, level, ...inline.map((part) => part.plain)].join(" "),
    colored: [color(theme, "dim", model), thinkingSignal, ...inline.map((part) => part.colored)].join(" "),
  };
}

/** An inline status, formatted by the same rules the row uses. */
function formatStatusSignal(status: StatusEntry, theme: any): ModelSignal {
  return { plain: normalizeStatus(status.key, status.value), colored: formatExtensionStatus(status.key, status.value, theme) };
}

function isInlineStatus(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && visibleLength(trimmed) <= INLINE_STATUS_MAX_WIDTH && !/mcp/i.test(trimmed);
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
    case "max":
      return "thinkingMax";
  }
}

// Ambient at rest: color (and the hint) appear only when context pressure is actionable.
function contextColor(percent: number | null | undefined): string {
  if (percent == null) return "dim";
  if (percent >= 90) return "error";
  if (percent >= COMPACT_HINT_THRESHOLD_PERCENT) return "warning";
  return "dim";
}

const CONTEXT_METER_SLOTS = 10;

/** `━━━───────`: the filled share of the context window, always shown when the percent is known. */
function contextMeter(percent: number): { filled: string; empty: string } {
  const filled = Math.max(0, Math.min(CONTEXT_METER_SLOTS, Math.round((percent / 100) * CONTEXT_METER_SLOTS)));
  return { filled: "━".repeat(filled), empty: "─".repeat(CONTEXT_METER_SLOTS - filled) };
}

/** Filled cells take the context tone (muted when that tone is dim, so they read above the numbers); the empty track stays quiet. */
function formatContextSegment(signal: ContextSignal, theme: any): string {
  const tone = contextColor(signal.percent);
  if (signal.percent == null) return color(theme, tone, signal.plain);
  const { filled, empty } = contextMeter(signal.percent);
  const numbers = signal.plain.slice(signal.meter.length);
  return color(theme, tone === "dim" ? "muted" : tone, filled) + color(theme, "borderMuted", empty) + color(theme, tone, numbers);
}

function formatContextUsage(
  usage: any,
  model?: ExtensionContext["model"],
  settings?: SettingsLike,
): ContextSignal {
  const physicalWindow = usage?.contextWindow ?? model?.contextWindow ?? 0;
  if (!usage && physicalWindow <= 0) return { plain: "", meter: "", percent: undefined };

  const contextWindow = resolveEffectiveContextWindow(physicalWindow, model, settings);
  const capped = contextWindow > 0 && contextWindow !== physicalWindow;

  const tokens = typeof usage?.tokens === "number" ? usage.tokens : undefined;
  const explicitPercent = !capped && typeof usage?.percent === "number" ? usage.percent : undefined;
  const computedPercent = explicitPercent ?? (tokens != null && contextWindow > 0 ? (tokens / contextWindow) * 100 : undefined);
  const tokenPair = `${tokens == null ? "?" : formatTokens(tokens)}/${contextWindow > 0 ? formatTokens(contextWindow) : "?"}`;

  if (computedPercent == null) return { plain: tokenPair, meter: "", percent: undefined };
  const { filled, empty } = contextMeter(computedPercent);
  const meter = `${filled}${empty}`;
  const hint = computedPercent >= COMPACT_HINT_THRESHOLD_PERCENT ? " · compact at boundary" : "";
  return { plain: `${meter} ${tokenPair}${hint}`, meter, percent: computedPercent };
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
