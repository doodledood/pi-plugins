// Interactive TUI overlay for /bots and pure layout helpers.
// Graphite visual hierarchy: brightness carries hierarchy, color only means state,
// non-primary destructive actions stay muted until the dedicated target-named confirmation step,
// and every rendered line fits strictly within `width` cells using ANSI-safe truncation.
import { type Component, Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  formatSharedTriggerErrorBadge,
  formatTriggerErrorBadge,
  selectSharedTriggerConsumers,
  stripControlChars,
  type BotConfig,
  type BotTrigger,
  type EffectiveTrigger,
  type PolicyRule,
  type RuleEffect,
  type SharedRulesFile,
  type TriggerRuntimeState,
  type WorkerRecord,
} from "./types.ts";
import { sortWorkersActiveFirst, summarizeWorkerCounts } from "./workers.ts";

export interface OverlayHideHandle {
  setHidden(hidden: boolean): void;
}

/**
 * Coordinates Pi's single `editorContainer` dialog slot against active `pi-bots` overlays
 * (`/bots` and `WorkerConsoleOverlay`). Serializes concurrent dialogs in FIFO order and uses
 * reference-counted hide depth so overlapping foreground prompts and background bot tool
 * approvals never clobber each other or unhide an overlay prematurely.
 */
export class OverlayUiCoordinator {
  private readonly overlays = new Set<OverlayHideHandle>();
  private hideDepth = 0;
  private queue: Promise<void> = Promise.resolve();

  registerOverlay(handle: OverlayHideHandle): () => void {
    this.overlays.add(handle);
    if (this.hideDepth > 0) {
      handle.setHidden(true);
    }
    return () => {
      this.overlays.delete(handle);
    };
  }

  getHideDepth(): number {
    return this.hideDepth;
  }

  runDialog<T>(fn: () => Promise<T>): Promise<T> {
    this.hideDepth++;
    if (this.hideDepth === 1) {
      for (const overlay of this.overlays) {
        overlay.setHidden(true);
      }
    }
    const run = async (): Promise<T> => {
      try {
        return await fn();
      } finally {
        this.hideDepth = Math.max(0, this.hideDepth - 1);
        if (this.hideDepth === 0) {
          for (const overlay of this.overlays) {
            overlay.setHidden(false);
          }
        }
      }
    };

    const result = this.queue.then(run, run);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export type PaintColor = "accent" | "dim" | "muted" | "warning" | "error" | "success" | "text" | "border" | "borderMuted";

export interface Paint {
  fg(color: PaintColor, text: string): string;
  bold(text: string): string;
}

export const PANEL_HEIGHT_PERCENT = 80;

export function sanitizeSingleLine(text: string): string {
  return stripControlChars(text).replace(/[\r\n]+/g, " ");
}

/** Plain-text cell cutter (sanitizes newlines/control chars and cuts unstyled text before painting). */
export function cut(text: string, width: number): string {
  const clean = sanitizeSingleLine(text);
  if (width <= 0) return "";
  if (visibleWidth(clean) <= width) return clean;
  if (width === 1) return "…";
  let out = "";
  for (const ch of clean) {
    if (visibleWidth(out + ch) > width - 1) break;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

export function padRight(text: string, width: number): string {
  const vis = visibleWidth(text);
  if (vis >= width) return text;
  return `${text}${" ".repeat(width - vis)}`;
}

export function wrapPlain(text: string, width: number): string[] {
  const clean = sanitizeSingleLine(text);
  if (width <= 0) return [""];
  if (visibleWidth(clean) <= width) return [clean];
  const words = clean.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (!current) {
      current = visibleWidth(word) <= width ? word : cut(word, width);
      continue;
    }
    const candidate = `${current} ${word}`;
    if (visibleWidth(candidate) <= width) {
      current = candidate;
    } else {
      lines.push(current);
      current = visibleWidth(word) <= width ? word : cut(word, width);
    }
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : [""];
}

function wrapPathLines(filePath: string, width: number): string[] {
  const clean = sanitizeSingleLine(filePath);
  if (width <= 0) return [""];
  if (visibleWidth(clean) <= width) return [clean];
  const tokens = clean.match(/[^/]+\/|[^/]+|\//g) ?? [clean];
  const lines: string[] = [];
  let current = "";
  const pushHardWrapped = (token: string) => {
    let chunk = "";
    for (const ch of token) {
      if (visibleWidth(chunk + ch) > width && chunk.length > 0) {
        lines.push(chunk);
        chunk = ch;
      } else {
        chunk += ch;
      }
    }
    current = chunk;
  };
  for (const token of tokens) {
    if (!current) {
      if (visibleWidth(token) <= width) current = token;
      else pushHardWrapped(token);
      continue;
    }
    if (visibleWidth(current + token) <= width) {
      current += token;
    } else {
      lines.push(current);
      if (visibleWidth(token) <= width) current = token;
      else {
        current = "";
        pushHardWrapped(token);
      }
    }
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : [""];
}

function isWorkerUnlinkableStatus(status: WorkerRecord["status"]): boolean {
  return status === "idle" || status === "interrupted" || status === "stopped" || status === "error";
}

/** Wraps ` · `-separated key hints onto multiple lines without ever slicing a hint mid-word. */
export function wrapKeyHints(items: readonly string[], width: number): string[] {
  if (items.length === 0) return [];
  const sep = " · ";
  const lines: string[] = [];
  let current = "";
  for (const item of items) {
    if (!current) {
      current = visibleWidth(item) <= width ? item : cut(item, width);
      continue;
    }
    const candidate = `${current}${sep}${item}`;
    if (visibleWidth(candidate) <= width) {
      current = candidate;
    } else {
      lines.push(current);
      current = visibleWidth(item) <= width ? item : cut(item, width);
    }
  }
  if (current) lines.push(current);
  return lines;
}

export function formatIntervalHuman(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms % 3_600_000 === 0) return `every ${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `every ${ms / 60_000}m`;
  if (ms % 1000 === 0) return `every ${ms / 1000}s`;
  return `every ${(ms / 1000).toFixed(1)}s`;
}

export function formatWorkerStatusHuman(status: WorkerRecord["status"]): string {
  switch (status) {
    case "waiting_input":
      return "needs input";
    case "working":
      return "working";
    case "idle":
      return "idle";
    case "interrupted":
      return "interrupted";
    case "stopped":
      return "stopped";
    case "error":
      return "error";
    default: {
      const exhaustive: never = status;
      throw new Error(`Unhandled worker status: ${String(exhaustive)}`);
    }
  }
}

export function formatRuleExpiry(expiresAt?: string): string {
  if (!expiresAt) return "";
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return "";
  const iso = new Date(ms).toISOString();
  return `exp ${iso.slice(0, 10)} ${iso.slice(11, 16)}Z`;
}

function formatRuleBlockLines(
  rule: PolicyRule,
  width: number,
  paint: Paint,
  options: { selected: boolean; inherited: boolean },
): string[] {
  const cursor = options.selected ? paint.fg("accent", "▸") : " ";
  const expText = formatRuleExpiry(rule.expiresAt);
  const core = `${rule.tool}${rule.match ? ` [${rule.match}]` : ""}`;
  const noteSuffix = rule.note ? ` — ${rule.note}` : "";

  if (options.inherited) {
    const lineBudget = Math.max(8, width - 2);
    const prefix = `${rule.effect.padEnd(5)} `;
    const sharedTag = " (shared)";
    const textColor: PaintColor = options.selected ? "text" : "dim";
    if (!expText) {
      return [`${cursor} ${paint.fg(textColor, cut(`${prefix}${core}${sharedTag}${noteSuffix}`, lineBudget))}`];
    }
    const inlineHead = `${prefix}${core}${sharedTag} [${expText}]`;
    if (visibleWidth(inlineHead) <= lineBudget) {
      return [`${cursor} ${paint.fg(textColor, cut(`${inlineHead}${noteSuffix}`, lineBudget))}`];
    }
    return [
      `${cursor} ${paint.fg(textColor, cut(`${prefix}${core}${sharedTag}${noteSuffix}`, lineBudget))}`,
      `  ${paint.fg("dim", cut(`[${expText}]`, lineBudget))}`,
    ];
  }

  const color: PaintColor = rule.effect === "deny" ? "error" : rule.effect === "ask" ? "warning" : "success";
  const bodyBudget = Math.max(8, width - 9);
  if (!expText) {
    return [`${cursor} ${paint.fg(color, rule.effect.padEnd(5))} ${paint.fg("text", cut(`${core}${noteSuffix}`, bodyBudget))}`];
  }
  const inlineHead = `${core} [${expText}]`;
  if (visibleWidth(inlineHead) <= bodyBudget) {
    return [`${cursor} ${paint.fg(color, rule.effect.padEnd(5))} ${paint.fg("text", cut(`${inlineHead}${noteSuffix}`, bodyBudget))}`];
  }
  return [
    `${cursor} ${paint.fg(color, rule.effect.padEnd(5))} ${paint.fg("text", cut(`${core}${noteSuffix}`, bodyBudget))}`,
    `        ${paint.fg("dim", cut(`[${expText}]`, bodyBudget))}`,
  ];
}

export interface PanelBotItem {
  config: BotConfig;
  active: boolean;
  isCurrent: boolean;
  lockPid?: number;
  inboxCount: number;
  pausedTriggerCount: number;
  effectiveTriggers: EffectiveTrigger[];
  triggerStates: Record<string, TriggerRuntimeState>;
  workers: WorkerRecord[];
  botRules: PolicyRule[];
  effectiveDefaultEffect: RuleEffect;
  effectiveAllowSelfRuleEdit: boolean;
  botDefaultEffectOverride?: RuleEffect;
  botAllowSelfRuleEditOverride?: boolean;
}

export interface BotsPanelSnapshot {
  bots: PanelBotItem[];
  sharedRules: SharedRulesFile;
  sharedTriggers: BotTrigger[];
  nowMs?: number;
  activeBotId?: string;
  notice?: { level: "info" | "warning" | "error"; text: string };
}

export type RuleActionScope =
  | { scope: "shared" }
  | { scope: "bot"; botId: string };

export type BotsPanelAction =
  | { kind: "resume_bot"; botId: string }
  | { kind: "open_worker"; botId: string; workerId: string }
  | { kind: "abort_worker"; botId: string; workerId: string }
  | { kind: "stop_worker"; botId: string; workerId: string }
  | { kind: "unlink_worker"; botId: string; workerId: string }
  | { kind: "create_bot" }
  | { kind: "fork_bot"; botId: string }
  | { kind: "setup_bots" }
  | { kind: "edit_bot"; botId: string }
  | { kind: "delete_bot"; botId: string }
  | { kind: "toggle_trigger"; botId: string; triggerId: string; enabled: boolean }
  | { kind: "unpause_trigger"; botId: string; triggerId: string }
  | { kind: "toggle_shared_trigger"; triggerId: string; enabled: boolean }
  | { kind: "unpause_shared_trigger"; triggerId: string }
  | { kind: "remove_shared_trigger"; triggerId: string }
  | { kind: "toggle_inherit_shared_triggers"; botId: string; enabled: boolean }
  | { kind: "run_trigger"; botId: string; triggerId: string }
  | ({ kind: "cycle_default_effect" } & RuleActionScope)
  | ({ kind: "toggle_self_rule_edit" } & RuleActionScope)
  | ({ kind: "add_rule" } & RuleActionScope)
  | ({ kind: "remove_rule"; ruleId: string } & RuleActionScope);

export type PanelMode = "list" | "detail" | "shared" | "confirm-delete" | "confirm-unlink-worker";
export type DetailSection = "triggers" | "workers" | "rules";
export type SharedSection = "rules" | "triggers";

interface ScrollBlock {
  lines: string[];
  selected: boolean;
  /** Non-selectable chrome blocks (placeholders, section headings) set `countable: false` so ↑/↓ N more counts only selectable items. */
  countable?: boolean;
  /** Minimum rows required to display this block's primary label + full status badge when selected under tight heights. */
  essentialLines?: number;
}

interface PanelLayout {
  header: string[];
  blocks?: ScrollBlock[];
  staticBody?: string[];
  footer: string[];
}

/**
 * Windows an array of multi-line item blocks into at most `budgetRows` rows, keeping the selected
 * block visible and rendering compact `↑ N more` / `↓ N more` indicators when clipped.
 */
function layoutScrollBlocks(blocks: readonly ScrollBlock[], budgetRows: number, paint: Paint, width: number): string[] {
  if (blocks.length === 0 || budgetRows <= 0) return [];
  const totalLines = blocks.reduce((acc, b) => acc + b.lines.length, 0);
  if (totalLines <= budgetRows) {
    return blocks.flatMap((b) => b.lines);
  }

  const selIdx = Math.max(
    0,
    blocks.findIndex((b) => b.selected),
  );

  // Always reserve room for the selected block FIRST so `↑ N more` can never displace it.
  const selLines = blocks[selIdx]!.lines;
  if (selLines.length >= budgetRows) {
    return selLines.slice(0, budgetRows);
  }

  let start = selIdx;
  let end = selIdx;
  let used = selLines.length;

  const countCountable = (from: number, toExclusive: number) => {
    let n = 0;
    for (let i = from; i < toExclusive; i++) {
      if (blocks[i]!.countable !== false) n++;
    }
    return n;
  };
  const markerRows = (s: number, e: number) => (countCountable(0, s) > 0 ? 1 : 0) + (countCountable(e + 1, blocks.length) > 0 ? 1 : 0);

  let grew = true;
  while (grew) {
    grew = false;
    if (end + 1 < blocks.length) {
      const nextCost = blocks[end + 1]!.lines.length;
      if (used + nextCost + markerRows(start, end + 1) <= budgetRows) {
        end++;
        used += nextCost;
        grew = true;
      }
    }
    if (start - 1 >= 0) {
      const prevCost = blocks[start - 1]!.lines.length;
      if (used + prevCost + markerRows(start - 1, end) <= budgetRows) {
        start--;
        used += prevCost;
        grew = true;
      }
    }
  }

  const aboveCount = countCountable(0, start);
  const belowCount = countCountable(end + 1, blocks.length);
  const hasAbove = aboveCount > 0;
  const hasBelow = belowCount > 0;
  const remainingForMarkers = budgetRows - used;
  const showAbove = hasAbove && remainingForMarkers >= (hasBelow ? 2 : 1);
  const showBelow = hasBelow && remainingForMarkers >= (showAbove ? 2 : 1);

  const out: string[] = [];
  if (showAbove) out.push(paint.fg("dim", cut(`↑ ${aboveCount} more`, width)));
  for (let i = start; i <= end; i++) {
    out.push(...blocks[i]!.lines);
  }
  if (showBelow) out.push(paint.fg("dim", cut(`↓ ${belowCount} more`, width)));
  return out.slice(0, budgetRows);
}

export class BotsPanel implements Component {
  mode: PanelMode = "list";
  private returnMode: "list" | "detail" = "list";
  private sharedReturnMode: "list" | "detail" = "list";
  private pendingUnlinkWorkerId?: string;
  selectedBotIdx = 0;
  detailSection: DetailSection = "triggers";
  detailItemIdx = 0;
  sharedSection: SharedSection = "rules";
  sharedRuleIdx = 0;
  sharedTriggerIdx = 0;
  private snapshot: BotsPanelSnapshot;
  private busy = false;
  private inlineFeedback?: { level: "info" | "warning" | "error"; text: string };
  private readonly getMaxRows: () => number;

  constructor(
    private readonly getSnapshot: () => BotsPanelSnapshot,
    private readonly onAction: (
      action: BotsPanelAction,
    ) => Promise<{ close?: boolean; feedback?: { level: "info" | "warning" | "error"; text: string } } | void>,
    private readonly onClose: () => void,
    private readonly paint: Paint,
    private readonly requestRender: () => void,
    maxRows: number | (() => number) = 28,
  ) {
    this.snapshot = getSnapshot();
    this.getMaxRows = typeof maxRows === "function" ? maxRows : () => maxRows;
  }

  refresh(feedback?: { level: "info" | "warning" | "error"; text: string }): void {
    this.snapshot = this.getSnapshot();
    if (feedback !== undefined) this.inlineFeedback = feedback;
    if (this.snapshot.bots.length === 0) {
      this.selectedBotIdx = 0;
      if (this.mode === "detail" || this.mode === "confirm-delete" || this.mode === "confirm-unlink-worker") {
        this.mode = "list";
      }
      this.pendingUnlinkWorkerId = undefined;
      if (this.sharedReturnMode === "detail") this.sharedReturnMode = "list";
    } else if (this.selectedBotIdx >= this.snapshot.bots.length) {
      this.selectedBotIdx = this.snapshot.bots.length - 1;
    }

    // Clamp secondary list cursors so deleting the last item never strands selection off-end.
    const sharedLen = this.snapshot.sharedRules.rules.length;
    if (sharedLen === 0) this.sharedRuleIdx = 0;
    else if (this.sharedRuleIdx >= sharedLen) this.sharedRuleIdx = sharedLen - 1;

    const sharedTrigLen = this.snapshot.sharedTriggers.length;
    if (sharedTrigLen === 0) this.sharedTriggerIdx = 0;
    else if (this.sharedTriggerIdx >= sharedTrigLen) this.sharedTriggerIdx = sharedTrigLen - 1;

    const bot = this.selectedBot();
    if (bot) {
      const detailLen = this.detailListLength(bot);
      if (detailLen === 0) this.detailItemIdx = 0;
      else if (this.detailItemIdx >= detailLen) this.detailItemIdx = detailLen - 1;
      if (
        this.mode === "confirm-unlink-worker" &&
        (!this.pendingUnlinkWorkerId || !bot.workers.some((w) => w.workerId === this.pendingUnlinkWorkerId))
      ) {
        this.mode = "detail";
        this.pendingUnlinkWorkerId = undefined;
      }
    } else {
      this.detailItemIdx = 0;
      this.pendingUnlinkWorkerId = undefined;
    }

    this.requestRender();
  }

  private selectedBot(): PanelBotItem | undefined {
    return this.snapshot.bots[this.selectedBotIdx];
  }

  private detailListLength(bot: PanelBotItem): number {
    if (this.detailSection === "triggers") return bot.effectiveTriggers.length;
    if (this.detailSection === "workers") return bot.workers.length;
    const inheritedCount = bot.config.inheritSharedRules ? this.snapshot.sharedRules.rules.length : 0;
    return bot.botRules.length + inheritedCount;
  }

  private run(action: BotsPanelAction): void {
    if (this.busy) return;
    this.busy = true;
    void Promise.resolve(this.onAction(action))
      .then((res) => {
        this.busy = false;
        if (res?.close) {
          this.onClose();
          return;
        }
        this.refresh(res?.feedback);
      })
      .catch((error) => {
        this.busy = false;
        this.refresh({ level: "error", text: error instanceof Error ? error.message : String(error) });
      });
  }

  handleInput(data: string): void {
    if (this.busy) return;
    const p = this.snapshot;

    if (this.mode === "confirm-delete") {
      const bot = this.selectedBot();
      if (matchesKey(data, Key.escape) || data === "n" || data === "N") {
        this.mode = this.returnMode;
        this.inlineFeedback = undefined;
        this.requestRender();
        return;
      }
      if (!bot) {
        this.mode = "list";
        this.requestRender();
        return;
      }
      // Locked by another live session: ignore destructive confirm and allow Enter to step back cleanly.
      if (bot.active && !bot.isCurrent) {
        if (matchesKey(data, Key.enter)) {
          this.mode = this.returnMode;
          this.inlineFeedback = undefined;
          this.requestRender();
        }
        return;
      }
      // Require explicit `y` (never reflexive Enter) to permanently delete a bot.
      if (data === "y" || data === "Y") {
        this.mode = "list";
        this.run({ kind: "delete_bot", botId: bot.config.id });
      }
      return;
    }

    if (this.mode === "confirm-unlink-worker") {
      const bot = this.selectedBot();
      if (matchesKey(data, Key.escape) || data === "n" || data === "N") {
        this.mode = "detail";
        this.pendingUnlinkWorkerId = undefined;
        this.inlineFeedback = undefined;
        this.requestRender();
        return;
      }
      const worker = bot?.workers.find((w) => w.workerId === this.pendingUnlinkWorkerId);
      if (!bot || !worker) {
        this.mode = bot ? "detail" : "list";
        this.pendingUnlinkWorkerId = undefined;
        this.requestRender();
        return;
      }
      // Require explicit `y` (never reflexive Enter) to unlink a worker from workers.json.
      if (data === "y" || data === "Y") {
        const workerId = worker.workerId;
        this.mode = "detail";
        this.pendingUnlinkWorkerId = undefined;
        this.run({ kind: "unlink_worker", botId: bot.config.id, workerId });
      }
      return;
    }

    if (this.mode === "shared") {
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.backspace)) {
        this.mode = this.sharedReturnMode === "detail" && this.selectedBot() ? "detail" : "list";
        this.inlineFeedback = undefined;
        this.requestRender();
        return;
      }
      if (matchesKey(data, Key.tab)) {
        this.sharedSection = this.sharedSection === "rules" ? "triggers" : "rules";
        this.inlineFeedback = undefined;
        this.requestRender();
        return;
      }
      if (this.sharedSection === "triggers") {
        const triggers = p.sharedTriggers;
        if (matchesKey(data, Key.down) || data === "j") {
          if (triggers.length > 0) this.sharedTriggerIdx = (this.sharedTriggerIdx + 1) % triggers.length;
          this.requestRender();
          return;
        }
        if (matchesKey(data, Key.up) || data === "k") {
          if (triggers.length > 0) this.sharedTriggerIdx = (this.sharedTriggerIdx - 1 + triggers.length) % triggers.length;
          this.requestRender();
          return;
        }
        const selected = triggers[this.sharedTriggerIdx];
        if (data === "t" && selected) {
          this.run({ kind: "toggle_shared_trigger", triggerId: selected.id, enabled: !selected.enabled });
          return;
        }
        if (data === "u" && selected && selected.enabled) {
          const hasPausedConsumer = this.sharedTriggerConsumersFor(selected.id).some((c) => Boolean(c.state.pausedForErrors));
          if (hasPausedConsumer) {
            this.run({ kind: "unpause_shared_trigger", triggerId: selected.id });
          } else {
            this.inlineFeedback = { level: "info", text: `Shared trigger "${selected.id}" is not currently in error backoff.` };
            this.requestRender();
          }
          return;
        }
        if (data === "x" && selected) {
          this.run({ kind: "remove_shared_trigger", triggerId: selected.id });
          return;
        }
        return;
      }
      const rules = p.sharedRules.rules;
      if (matchesKey(data, Key.down) || data === "j") {
        if (rules.length > 0) this.sharedRuleIdx = (this.sharedRuleIdx + 1) % rules.length;
        this.requestRender();
        return;
      }
      if (matchesKey(data, Key.up) || data === "k") {
        if (rules.length > 0) this.sharedRuleIdx = (this.sharedRuleIdx - 1 + rules.length) % rules.length;
        this.requestRender();
        return;
      }
      if (data === "p") {
        this.run({ kind: "cycle_default_effect", scope: "shared" });
        return;
      }
      if (data === "a") {
        this.run({ kind: "toggle_self_rule_edit", scope: "shared" });
        return;
      }
      if (data === "+") {
        this.run({ kind: "add_rule", scope: "shared" });
        return;
      }
      if (data === "x" && rules[this.sharedRuleIdx]) {
        this.run({ kind: "remove_rule", scope: "shared", ruleId: rules[this.sharedRuleIdx]!.id });
        return;
      }
      return;
    }

    if (this.mode === "detail") {
      const bot = this.selectedBot();
      if (!bot) {
        this.mode = "list";
        this.requestRender();
        return;
      }
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.backspace)) {
        this.mode = "list";
        this.inlineFeedback = undefined;
        this.requestRender();
        return;
      }
      if (matchesKey(data, Key.tab)) {
        const order: DetailSection[] = ["triggers", "workers", "rules"];
        this.detailSection = order[(order.indexOf(this.detailSection) + 1) % order.length]!;
        this.detailItemIdx = 0;
        this.requestRender();
        return;
      }
      const listLen = this.detailListLength(bot);
      if (matchesKey(data, Key.down) || data === "j") {
        if (listLen > 0) this.detailItemIdx = (this.detailItemIdx + 1) % listLen;
        this.requestRender();
        return;
      }
      if (matchesKey(data, Key.up) || data === "k") {
        if (listLen > 0) this.detailItemIdx = (this.detailItemIdx - 1 + listLen) % listLen;
        this.requestRender();
        return;
      }
      if (data === "o") {
        this.run({ kind: "resume_bot", botId: bot.config.id });
        return;
      }
      if (this.detailSection === "workers") {
        const ordered = sortWorkersActiveFirst(bot.workers);
        const w = ordered[this.detailItemIdx];
        if (matchesKey(data, Key.enter) && w) {
          this.run({ kind: "open_worker", botId: bot.config.id, workerId: w.workerId });
          return;
        }
        if (data === "a" && w) {
          if (!bot.isCurrent) {
            this.inlineFeedback = {
              level: "info",
              text: bot.active
                ? `Bot "${bot.config.id}" is open in another session (PID ${bot.lockPid ?? "?"}); switch to that tab to abort its workers.`
                : `Open bot "${bot.config.id}" with o first to abort its workers.`,
            };
            this.requestRender();
            return;
          }
          if (w.status !== "working" && w.status !== "waiting_input") {
            this.inlineFeedback = { level: "info", text: `Worker "${w.workerId}" is not currently running.` };
            this.requestRender();
            return;
          }
          this.run({ kind: "abort_worker", botId: bot.config.id, workerId: w.workerId });
          return;
        }
        if (data === "x" && w) {
          if (!bot.isCurrent) {
            this.inlineFeedback = {
              level: "info",
              text: bot.active
                ? `Bot "${bot.config.id}" is open in another session (PID ${bot.lockPid ?? "?"}); switch to that tab to stop its workers.`
                : `Open bot "${bot.config.id}" with o first to stop its workers.`,
            };
            this.requestRender();
            return;
          }
          if (w.status !== "working" && w.status !== "waiting_input" && w.status !== "idle" && w.status !== "interrupted") {
            this.inlineFeedback = { level: "info", text: `Worker "${w.workerId}" is already stopped.` };
            this.requestRender();
            return;
          }
          this.run({ kind: "stop_worker", botId: bot.config.id, workerId: w.workerId });
          return;
        }
        if (data === "u" && w) {
          if (bot.active && !bot.isCurrent) {
            this.inlineFeedback = {
              level: "warning",
              text: `Bot "${bot.config.id}" is open in another session (PID ${bot.lockPid ?? "?"}); switch to that tab to unlink its workers.`,
            };
            this.requestRender();
            return;
          }
          if (!isWorkerUnlinkableStatus(w.status)) {
            this.inlineFeedback = {
              level: "warning",
              text: `Cannot unlink worker "${w.workerId}" while ${formatWorkerStatusHuman(w.status)}; stop it first with x or bot_session.`,
            };
            this.requestRender();
            return;
          }
          this.pendingUnlinkWorkerId = w.workerId;
          this.mode = "confirm-unlink-worker";
          this.inlineFeedback = undefined;
          this.requestRender();
          return;
        }
      }
      if (data === "e") {
        this.run({ kind: "edit_bot", botId: bot.config.id });
        return;
      }
      if (data === "f") {
        this.run({ kind: "fork_bot", botId: bot.config.id });
        return;
      }
      if (data === "d") {
        this.returnMode = "detail";
        this.mode = "confirm-delete";
        this.inlineFeedback = undefined;
        this.requestRender();
        return;
      }
      if (this.detailSection === "triggers") {
        const entry = bot.effectiveTriggers[this.detailItemIdx];
        if (data === "i") {
          const nextInherit = bot.config.inheritSharedTriggers === false;
          this.run({ kind: "toggle_inherit_shared_triggers", botId: bot.config.id, enabled: nextInherit });
          return;
        }
        if (data === "s") {
          this.sharedReturnMode = "detail";
          this.mode = "shared";
          this.sharedSection = "triggers";
          this.sharedTriggerIdx = 0;
          this.inlineFeedback = undefined;
          this.requestRender();
          return;
        }
        if (data === "t" && entry) {
          const trig = entry.trigger;
          const st = bot.triggerStates[trig.id];
          if (entry.source === "shared") {
            if (trig.enabled && st?.pausedForErrors) {
              this.run({ kind: "unpause_trigger", botId: bot.config.id, triggerId: trig.id });
            } else {
              this.inlineFeedback = {
                level: "info",
                text: `Trigger "${trig.id}" is inherited from _shared/triggers.json. Press s to manage shared triggers.`,
              };
              this.requestRender();
            }
            return;
          }
          // If enabled and paused due to errors, pressing `t` immediately unpauses and clears the error streak.
          const nextEnabled = trig.enabled && st?.pausedForErrors ? true : !trig.enabled;
          this.run({ kind: "toggle_trigger", botId: bot.config.id, triggerId: trig.id, enabled: nextEnabled });
          return;
        }
        if (data === "r" && entry) {
          this.run({ kind: "run_trigger", botId: bot.config.id, triggerId: entry.trigger.id });
          return;
        }
      }
      if (this.detailSection === "rules") {
        if (data === "p") {
          this.run({ kind: "cycle_default_effect", scope: "bot", botId: bot.config.id });
          return;
        }
        if (data === "a") {
          this.run({ kind: "toggle_self_rule_edit", scope: "bot", botId: bot.config.id });
          return;
        }
        if (data === "+") {
          this.run({ kind: "add_rule", scope: "bot", botId: bot.config.id });
          return;
        }
        if (data === "x" && bot.botRules[this.detailItemIdx]) {
          this.run({ kind: "remove_rule", scope: "bot", botId: bot.config.id, ruleId: bot.botRules[this.detailItemIdx]!.id });
          return;
        }
      }
      return;
    }

    // mode === "list"
    if (matchesKey(data, Key.escape) || data === "q") {
      this.onClose();
      return;
    }
    if (data === "n") {
      this.run({ kind: "create_bot" });
      return;
    }
    if (data === "g") {
      this.run({ kind: "setup_bots" });
      return;
    }
    if (data === "s") {
      this.sharedReturnMode = "list";
      this.mode = "shared";
      this.sharedSection = "rules";
      this.sharedRuleIdx = 0;
      this.sharedTriggerIdx = 0;
      this.inlineFeedback = undefined;
      this.requestRender();
      return;
    }
    if (p.bots.length === 0) {
      if (matchesKey(data, Key.enter)) this.run({ kind: "create_bot" });
      return;
    }
    if (matchesKey(data, Key.down) || data === "j") {
      this.selectedBotIdx = (this.selectedBotIdx + 1) % p.bots.length;
      this.requestRender();
      return;
    }
    if (matchesKey(data, Key.up) || data === "k") {
      this.selectedBotIdx = (this.selectedBotIdx - 1 + p.bots.length) % p.bots.length;
      this.requestRender();
      return;
    }
    const bot = this.selectedBot();
    if (!bot) return;
    if (matchesKey(data, Key.enter)) {
      this.run({ kind: "resume_bot", botId: bot.config.id });
      return;
    }
    if (data === "i" || matchesKey(data, Key.right)) {
      this.mode = "detail";
      this.detailSection = "triggers";
      this.detailItemIdx = 0;
      this.inlineFeedback = undefined;
      this.requestRender();
      return;
    }
    if (data === "w") {
      this.mode = "detail";
      this.detailSection = "workers";
      this.detailItemIdx = 0;
      this.inlineFeedback = undefined;
      this.requestRender();
      return;
    }
    if (data === "f") {
      this.run({ kind: "fork_bot", botId: bot.config.id });
      return;
    }
    if (data === "d") {
      this.returnMode = "list";
      this.mode = "confirm-delete";
      this.inlineFeedback = undefined;
      this.requestRender();
    }
  }

  invalidate(): void {
    // Re-render reads current snapshot directly.
  }

  render(width: number): string[] {
    const inner = Math.max(20, width - 4);
    const maxBodyRows = Math.max(6, this.getMaxRows() - 2);

    const feedback = this.inlineFeedback ?? this.snapshot.notice;
    const rawFeedbackWrapped = feedback ? wrapPlain(feedback.text, inner) : [];
    const feedbackColor: PaintColor = feedback?.level === "error" ? "error" : feedback?.level === "warning" ? "warning" : "muted";

    const layout: PanelLayout =
      this.mode === "confirm-delete"
        ? this.buildConfirmDelete(inner)
        : this.mode === "confirm-unlink-worker"
          ? this.buildConfirmUnlinkWorker(inner)
          : this.mode === "shared"
            ? this.buildShared(inner, maxBodyRows)
            : this.mode === "detail"
              ? this.buildDetail(inner, maxBodyRows)
              : this.buildList(inner);

    const selectedBlock = layout.blocks?.find((b) => b.selected);
    const selectedBlockLines = selectedBlock?.lines.length ?? 1;
    const rawFooter = layout.footer;
    const footerWithBlank = rawFooter.length > 0 ? ["", ...rawFooter] : [];
    const desiredMinMiddle = selectedBlock?.essentialLines ?? (selectedBlockLines >= 2 ? 2 : 1);
    const minFeedbackRows = feedback ? 1 : 0;
    const useFooterBlank =
      footerWithBlank.length > 0 &&
      layout.header.length + footerWithBlank.length + desiredMinMiddle + minFeedbackRows <= maxBodyRows;
    const footerBlock = useFooterBlank ? footerWithBlank : rawFooter;

    // Reserve footer first so esc back/close can never be sliced off even on 18-row split panes,
    // and keep enough middle rows for the selected item's primary line + full status badge whenever possible.
    const maxHeaderRows = Math.max(1, maxBodyRows - footerBlock.length - (maxBodyRows - footerBlock.length >= 2 ? 1 : 0));
    const keptHeader = layout.header.length <= maxHeaderRows ? layout.header : layout.header.slice(0, maxHeaderRows);

    const availableForMiddleAndFeedback = Math.max(0, maxBodyRows - keptHeader.length - footerBlock.length);
    const minMiddleRows =
      availableForMiddleAndFeedback === 0
        ? 0
        : feedback
          ? Math.min(desiredMinMiddle, Math.max(1, availableForMiddleAndFeedback - 1))
          : Math.min(desiredMinMiddle, availableForMiddleAndFeedback);
    const maxFeedbackRows = Math.max(0, availableForMiddleAndFeedback - minMiddleRows);
    let boundedFeedback: string[] = [];
    if (feedback && maxFeedbackRows > 0) {
      // Omit the leading blank separator when only 1 feedback row fits so the error text itself is shown.
      const useLeadingBlank = maxFeedbackRows >= 2;
      const textBudget = useLeadingBlank ? maxFeedbackRows - 1 : maxFeedbackRows;
      let keptText: string[];
      if (rawFeedbackWrapped.length <= textBudget) {
        keptText = rawFeedbackWrapped;
      } else {
        keptText = rawFeedbackWrapped.slice(0, textBudget);
        const tailJoined = rawFeedbackWrapped.slice(textBudget - 1).join(" ");
        keptText[textBudget - 1] = cut(tailJoined, inner);
      }
      boundedFeedback = [
        ...(useLeadingBlank ? [""] : []),
        ...keptText.map((l) => this.paint.fg(feedbackColor, l)),
      ];
    }
    const scrollBudget = Math.max(0, availableForMiddleAndFeedback - boundedFeedback.length);
    const middleLines = layout.blocks
      ? layoutScrollBlocks(layout.blocks, scrollBudget, this.paint, inner)
      : (layout.staticBody ?? []).slice(0, scrollBudget);

    const visibleBody = [...keptHeader, ...middleLines, ...boundedFeedback, ...footerBlock].slice(0, maxBodyRows);

    const top = this.paint.fg("border", `╭${"─".repeat(Math.max(1, width - 2))}╮`);
    const bottom = this.paint.fg("border", `╰${"─".repeat(Math.max(1, width - 2))}╯`);
    const framed = visibleBody.map((line) => {
      // Collapse any embedded CR/LF so every element maps strictly to one terminal row,
      // and truncate ANSI-safely so escape sequences are never split mid-token.
      const singleLine = line.replace(/[\r\n]+/g, " ");
      const safe = visibleWidth(singleLine) > inner ? truncateToWidth(singleLine, inner, "…") : singleLine;
      return `${this.paint.fg("border", "│")} ${padRight(safe, inner)} ${this.paint.fg("border", "│")}`;
    });
    return [top, ...framed, bottom];
  }

  private buildList(width: number): { header: string[]; blocks?: ScrollBlock[]; staticBody?: string[]; footer: string[] } {
    const { bots } = this.snapshot;
    const onlineCount = bots.filter((b) => b.active).length;
    const fleetWorkers = summarizeWorkerCounts(bots.flatMap((b) => b.workers));
    const title = this.paint.bold(this.paint.fg("text", "Bots"));
    const fleetSessionParts = [
      ...(fleetWorkers.active > 0 ? [`${fleetWorkers.active} active`] : []),
      ...(fleetWorkers.interrupted > 0 ? [`${fleetWorkers.interrupted} interrupted`] : []),
      ...(fleetWorkers.idle > 0 ? [`${fleetWorkers.idle} idle`] : []),
    ];
    const metaParts: string[] =
      bots.length === 0
        ? ["none yet"]
        : [
            `${bots.length} ${bots.length === 1 ? "bot" : "bots"}`,
            `${onlineCount} online`,
            ...(fleetSessionParts.length > 0 ? [`sessions: ${fleetSessionParts.join(", ")}`] : []),
          ];
    const metaText = metaParts.join(" · ");
    const header =
      visibleWidth(`Bots  ${metaText}`) <= width
        ? [`${title}  ${this.paint.fg("muted", metaText)}`, this.paint.fg("borderMuted", "─".repeat(width))]
        : [title, this.paint.fg("muted", cut(metaText, width)), this.paint.fg("borderMuted", "─".repeat(width))];

    if (bots.length === 0) {
      return {
        header,
        staticBody: [
          "",
          ...wrapPlain("No local bots configured yet.", width).map((l) => this.paint.fg("text", l)),
          ...wrapPlain("Press g for guided setup (/setup_bots), or Enter/n to create one manually.", width).map((l) =>
            this.paint.fg("muted", l),
          ),
        ],
        footer: wrapKeyHints(["g guided setup", "enter/n create", "s shared", "esc close"], width).map((l) =>
          this.paint.fg("dim", l),
        ),
      };
    }

    const blocks: ScrollBlock[] = bots.map((bot, idx) => {
      const selected = idx === this.selectedBotIdx;
      const cursor = selected ? this.paint.fg("accent", "▸") : " ";
      const namePart = selected ? this.paint.bold(this.paint.fg("text", bot.config.name)) : this.paint.fg("text", bot.config.name);
      const idPart = this.paint.fg("dim", `(${bot.config.id})`);

      // Per-segment Graphite state colors: neutral metadata stays muted, only state takes color.
      const stateParts: Array<{ raw: string; styled: string }> = [];
      if (bot.isCurrent) stateParts.push({ raw: "here", styled: this.paint.fg("accent", "here") });
      else if (bot.active) stateParts.push({ raw: "online", styled: this.paint.fg("success", "online") });
      else stateParts.push({ raw: "offline", styled: this.paint.fg("muted", "offline") });

      if (bot.config.forkedFrom) {
        const s = `fork:${bot.config.forkedFrom}`;
        stateParts.push({ raw: s, styled: this.paint.fg("dim", s) });
      }
      if (bot.inboxCount > 0) {
        const s = `${bot.inboxCount} inbox`;
        stateParts.push({ raw: s, styled: this.paint.fg("muted", s) });
      }
      const wc = summarizeWorkerCounts(bot.workers);
      if (wc.active > 0) {
        const s = `${wc.active} active`;
        stateParts.push({ raw: s, styled: this.paint.fg(wc.working > 0 ? "success" : "muted", s) });
      }
      if (wc.waitingInput > 0) {
        const s = `${wc.waitingInput} needs input`;
        stateParts.push({ raw: s, styled: this.paint.fg("warning", s) });
      }
      if (wc.interrupted > 0) {
        const s = `${wc.interrupted} interrupted`;
        stateParts.push({ raw: s, styled: this.paint.fg("warning", s) });
      }
      if (wc.idle > 0) {
        const s = `${wc.idle} idle`;
        stateParts.push({ raw: s, styled: this.paint.fg("dim", s) });
      }
      if (bot.pausedTriggerCount > 0) {
        const s = `${bot.pausedTriggerCount} err`;
        stateParts.push({ raw: s, styled: this.paint.fg("error", s) });
      }

      const sep = this.paint.fg("dim", " · ");
      const wrapStateParts = (parts: ReadonlyArray<{ raw: string; styled: string }>, maxWidth: number): string[] => {
        const lines: string[] = [];
        let curRaw = "";
        let curStyled = "";
        for (const part of parts) {
          if (!curRaw) {
            curRaw = part.raw;
            curStyled = part.styled;
            continue;
          }
          const candRaw = `${curRaw} · ${part.raw}`;
          if (visibleWidth(candRaw) <= maxWidth) {
            curRaw = candRaw;
            curStyled = `${curStyled}${sep}${part.styled}`;
          } else {
            lines.push(`  ${curStyled}`);
            curRaw = part.raw;
            curStyled = part.styled;
          }
        }
        if (curStyled) lines.push(`  ${curStyled}`);
        return lines;
      };

      const stateRaw = stateParts.map((s) => s.raw).join(" · ");
      const stateStyled = stateParts.map((s) => s.styled).join(sep);

      const headRaw = `▸ ${bot.config.name} (${bot.config.id})  ${stateRaw}`;
      const nameIdRaw = `▸ ${bot.config.name} (${bot.config.id})`;
      const itemLines: string[] = [];

      if (visibleWidth(headRaw) <= width) {
        itemLines.push(`${cursor} ${namePart} ${idPart}  ${stateStyled}`);
      } else if (visibleWidth(nameIdRaw) <= width) {
        itemLines.push(`${cursor} ${namePart} ${idPart}`);
        itemLines.push(...wrapStateParts(stateParts, Math.max(10, width - 2)));
      } else {
        itemLines.push(`${cursor} ${selected ? this.paint.bold(this.paint.fg("text", cut(bot.config.name, width - 2))) : this.paint.fg("text", cut(bot.config.name, width - 2))}`);
        const idStateRaw = `  ${bot.config.id}  ${stateRaw}`;
        if (visibleWidth(idStateRaw) <= width) {
          itemLines.push(`  ${this.paint.fg("dim", bot.config.id)}  ${stateStyled}`);
        } else {
          itemLines.push(`  ${this.paint.fg("dim", cut(bot.config.id, width - 2))}`);
          itemLines.push(...wrapStateParts(stateParts, Math.max(10, width - 2)));
        }
      }
      itemLines.push(`  ${this.paint.fg("muted", cut(bot.config.role, width - 2))}`);
      // Outer spacing between bot items so entries read as distinct units.
      if (idx < bots.length - 1) itemLines.push("");
      return { lines: itemLines, selected };
    });

    return {
      header,
      blocks,
      footer: wrapKeyHints(["enter resume", "i inspect", "w workers", "f fork", "g setup", "n new", "s shared", "d delete", "esc close"], width).map((l) =>
        this.paint.fg("dim", l),
      ),
    };
  }

  private buildDetail(width: number, maxBodyRows = 26): { header: string[]; blocks?: ScrollBlock[]; staticBody?: string[]; footer: string[] } {
    const bot = this.selectedBot();
    if (!bot) return { header: [this.paint.fg("muted", "No bot selected.")], staticBody: [], footer: [] };

    const stateRaw = bot.isCurrent
      ? "online here"
      : bot.active
        ? `online (pid ${bot.lockPid ?? "?"})`
        : "offline";
    const stateStyled = bot.isCurrent
      ? this.paint.fg("accent", stateRaw)
      : bot.active
        ? this.paint.fg("success", stateRaw)
        : this.paint.fg("muted", stateRaw);

    const forkRaw = bot.config.forkedFrom ? ` · fork:${bot.config.forkedFrom}` : "";
    const inboxRaw = bot.inboxCount > 0 ? ` · ${bot.inboxCount} inbox` : "";
    const statusPrefixRaw = `${stateRaw}${forkRaw}${inboxRaw} · `;
    const statusPrefixStyled = `${stateStyled}${forkRaw ? this.paint.fg("dim", forkRaw) : ""}${inboxRaw ? this.paint.fg("muted", inboxRaw) : ""}${this.paint.fg("dim", " · ")}`;
    const roleRoom = Math.max(10, width - visibleWidth(statusPrefixRaw));

    const nameIdRaw = `${bot.config.name} (${bot.config.id})`;
    const titleLines =
      visibleWidth(nameIdRaw) <= width
        ? [`${this.paint.bold(this.paint.fg("text", bot.config.name))} ${this.paint.fg("dim", `(${bot.config.id})`)}`]
        : [
            this.paint.bold(this.paint.fg("text", cut(bot.config.name, width))),
            this.paint.fg("dim", cut(`id: ${bot.config.id}`, width)),
          ];

    const modelSummary = `Model: ${bot.config.model ?? "default"} · Thinking: ${bot.config.thinking ?? "default"}`;
    const policySummary = `Default: ${bot.effectiveDefaultEffect} · Self-edit: ${bot.effectiveAllowSelfRuleEdit ? "on" : "off"}`;
    const metaLines =
      visibleWidth(`${modelSummary} · ${policySummary}`) <= width
        ? [this.paint.fg("dim", `${modelSummary} · ${policySummary}`)]
        : [this.paint.fg("dim", cut(modelSummary, width)), this.paint.fg("dim", cut(policySummary, width))];

    const tabLabel = (sec: DetailSection, text: string) =>
      this.detailSection === sec ? this.paint.bold(this.paint.fg("accent", `▸ ${text}`)) : this.paint.fg("muted", text);

    const wc = summarizeWorkerCounts(bot.workers);
    const workersTabText =
      wc.active > 0
        ? `Workers (${wc.active} active / ${wc.total})`
        : wc.interrupted > 0
          ? `Workers (${wc.interrupted} interrupted / ${wc.total})`
          : wc.idle > 0
            ? `Workers (${wc.idle} idle / ${wc.total})`
            : `Workers (${wc.total})`;

    const resumeHint = bot.isCurrent ? [] : ["o resume"];
    const compactDetail = maxBodyRows <= 16;
    const tabsRow = `${tabLabel("triggers", `Triggers (${bot.effectiveTriggers.length})`)}   ${tabLabel("workers", workersTabText)}   ${tabLabel("rules", `Rules (${bot.botRules.length})`)}`;
    const baseHeader = compactDetail
      ? [
          titleLines[0]!,
          `${stateStyled}${forkRaw ? this.paint.fg("dim", forkRaw) : ""}${inboxRaw ? this.paint.fg("muted", inboxRaw) : ""}`,
          this.paint.fg("borderMuted", "─".repeat(width)),
          tabsRow,
        ]
      : [
          ...titleLines,
          visibleWidth(statusPrefixRaw) + 12 <= width
            ? `${statusPrefixStyled}${this.paint.fg("muted", cut(bot.config.role, roleRoom))}`
            : `${stateStyled}${forkRaw ? this.paint.fg("dim", forkRaw) : ""}${inboxRaw ? this.paint.fg("muted", inboxRaw) : ""}`,
          ...(visibleWidth(statusPrefixRaw) + 12 > width ? [this.paint.fg("muted", cut(bot.config.role, width))] : []),
          this.paint.fg("dim", cut(`cwd: ${bot.config.cwd}`, width)),
          ...metaLines,
          this.paint.fg("borderMuted", "─".repeat(width)),
          tabsRow,
        ];
    const header = compactDetail ? baseHeader : [...baseHeader, ""];

    if (this.detailSection === "triggers") {
      const inheritLine = this.paint.fg(
        "muted",
        cut(`Inherit shared triggers: ${bot.config.inheritSharedTriggers !== false ? "yes" : "no"}`, width),
      );
      const triggersHeader = [...header, inheritLine];
      if (bot.effectiveTriggers.length === 0) {
        return {
          header: triggersHeader,
          staticBody: [this.paint.fg("muted", cut("No triggers configured. Add via bot_trigger.", width))],
          footer: wrapKeyHints(["tab switch", "i inherit", "s shared", ...resumeHint, "f fork", "e edit", "d delete", "esc back"], width).map((l) =>
            this.paint.fg("dim", l),
          ),
        };
      }
      const selectedEntry = bot.effectiveTriggers[this.detailItemIdx];
      const selectedPaused = selectedEntry
        ? Boolean(selectedEntry.trigger.enabled && bot.triggerStates[selectedEntry.trigger.id]?.pausedForErrors)
        : false;
      const selectedShared = selectedEntry?.source === "shared";
      const nowMs = this.snapshot.nowMs ?? Date.now();

      const blocks: ScrollBlock[] = bot.effectiveTriggers.map((entry, idx) => {
        const t = entry.trigger;
        const st = bot.triggerStates[t.id];
        const selected = idx === this.detailItemIdx;
        const cursor = selected ? this.paint.fg("accent", "▸") : " ";
        const sched =
          t.kind === "cron"
            ? t.cron
            : t.kind === "interval"
              ? formatIntervalHuman(t.intervalMs)
              : t.kind === "once"
                ? t.runAt
                : t.cron ?? formatIntervalHuman(t.intervalMs!);
        const errorBadge = t.enabled && st ? formatTriggerErrorBadge(t, st, nowMs) : undefined;
        const badgeColor: PaintColor = !t.enabled ? "muted" : errorBadge ? "error" : "success";
        const badgeText = !t.enabled ? "off" : errorBadge ? `[${errorBadge}]` : "on";
        const originTag = entry.source === "shared" ? "(shared)" : entry.overridesShared ? "(override)" : "(bot)";
        const originColor: PaintColor = entry.source === "shared" ? "dim" : "muted";
        const idColor: PaintColor = selected ? "text" : !t.enabled ? "muted" : "text";
        const paintId = (raw: string) =>
          selected ? this.paint.bold(this.paint.fg(idColor, raw)) : this.paint.fg(idColor, raw);
        const metaPart = `${t.kind} · ${sched}${t.fleetLease ? " · fleet" : ""}`;
        const rightWidth = visibleWidth(badgeText) + 1;
        const inlineLeftBudget = width - rightWidth - 2;
        const minInlineLeft = visibleWidth(originTag) + 1 + Math.min(visibleWidth(t.id), 16);
        const rowLines: string[] = [];

        let essentialLines = 1;
        if (inlineLeftBudget >= minInlineLeft && visibleWidth(badgeText) <= width - 2) {
          const leftBudget = inlineLeftBudget;
          const fullRaw = `${t.id} ${originTag}  ${metaPart}`;
          let leftStyled: string;
          let overflowMetaLine: string | undefined;

          if (visibleWidth(fullRaw) <= leftBudget) {
            leftStyled = `${paintId(t.id)} ${this.paint.fg(originColor, originTag)}  ${this.paint.fg("dim", metaPart)}`;
          } else {
            const idBudget = Math.max(4, leftBudget - visibleWidth(originTag) - 1);
            leftStyled = `${paintId(cut(t.id, idBudget))} ${this.paint.fg(originColor, originTag)}`;
            overflowMetaLine = `  ${this.paint.fg("dim", cut(metaPart, width - 2))}`;
          }
          rowLines.push(`${cursor} ${padRight(leftStyled, leftBudget)} ${this.paint.fg(badgeColor, badgeText)}`);
          if (overflowMetaLine) rowLines.push(overflowMetaLine);
        } else {
          const idBudget = Math.max(4, width - 2 - visibleWidth(originTag) - 1);
          rowLines.push(`${cursor} ${paintId(cut(t.id, idBudget))} ${this.paint.fg(originColor, originTag)}`);
          const wrappedBadge = wrapPlain(badgeText, Math.max(8, width - 2));
          for (const bLine of wrappedBadge) {
            rowLines.push(`  ${this.paint.fg(badgeColor, bLine)}`);
          }
          essentialLines = 1 + wrappedBadge.length;
          rowLines.push(`  ${this.paint.fg("dim", cut(metaPart, width - 2))}`);
        }
        if (t.usage) {
          rowLines.push(`  ${this.paint.fg("muted", cut(t.usage, width - 2))}`);
        }
        if (t.enabled && st?.lastError) {
          rowLines.push(`  ${this.paint.fg("error", cut(`err: ${st.lastError}`, width - 2))}`);
        }
        return { lines: rowLines, selected, essentialLines };
      });
      const toggleHint = selectedShared ? (selectedPaused ? ["t unpause"] : []) : [selectedPaused ? "t unpause" : "t on/off"];
      const forkHint = compactDetail ? [] : ["f fork"];
      return {
        header: triggersHeader,
        blocks,
        footer: wrapKeyHints(
          ["tab switch", ...toggleHint, "r run now", "i inherit", "s shared", ...resumeHint, ...forkHint, "e edit", "d delete", "esc back"],
          width,
        ).map((l) => this.paint.fg("dim", l)),
      };
    }

    if (this.detailSection === "workers") {
      if (bot.workers.length === 0) {
        return {
          header,
          staticBody: wrapPlain("No worker sessions yet. Bots spawn them with bot_session.", width).map((l) =>
            this.paint.fg("muted", l),
          ),
          footer: wrapKeyHints(["tab switch", ...resumeHint, "f fork", "e edit", "d delete", "esc back"], width).map((l) => this.paint.fg("dim", l)),
        };
      }
      const ordered = sortWorkersActiveFirst(bot.workers);
      const activeDetail = [
        wc.working > 0 ? `${wc.working} working` : "",
        wc.waitingInput > 0 ? `${wc.waitingInput} needs input` : "",
      ].filter(Boolean);
      const summarySegments: Array<{ raw: string; styled: string }> = [
        {
          raw: wc.active > 0 ? `Active: ${activeDetail.join(", ")}` : "No active sessions",
          styled: this.paint.fg("muted", wc.active > 0 ? `Active: ${activeDetail.join(", ")}` : "No active sessions"),
        },
        ...(wc.interrupted > 0
          ? [{ raw: `${wc.interrupted} interrupted`, styled: this.paint.fg("warning", `${wc.interrupted} interrupted`) }]
          : []),
        ...(wc.idle > 0 ? [{ raw: `${wc.idle} idle`, styled: this.paint.fg("muted", `${wc.idle} idle`) }] : []),
        ...(wc.error > 0 ? [{ raw: `${wc.error} error`, styled: this.paint.fg("muted", `${wc.error} error`) }] : []),
        ...(wc.stopped > 0 ? [{ raw: `${wc.stopped} stopped`, styled: this.paint.fg("muted", `${wc.stopped} stopped`) }] : []),
      ];
      const summaryLines: string[] = [];
      const sumSep = this.paint.fg("muted", " · ");
      let sumCurRaw = "";
      let sumCurStyled = "";
      for (const seg of summarySegments) {
        if (!sumCurRaw) {
          sumCurRaw = seg.raw;
          sumCurStyled = seg.styled;
          continue;
        }
        const cand = `${sumCurRaw} · ${seg.raw}`;
        if (visibleWidth(cand) <= width) {
          sumCurRaw = cand;
          sumCurStyled = `${sumCurStyled}${sumSep}${seg.styled}`;
        } else {
          summaryLines.push(sumCurStyled);
          sumCurRaw = seg.raw;
          sumCurStyled = seg.styled;
        }
      }
      if (sumCurStyled) summaryLines.push(sumCurStyled);
      // Group summary with the Workers tab header, omitting only the trailing blank line when height is tight.
      const workersHeader = compactDetail
        ? [...baseHeader, ...summaryLines]
        : [...baseHeader, ...summaryLines, ""];

      const blocks: ScrollBlock[] = ordered.map((w, idx) => {
        const selected = idx === this.detailItemIdx;
        const cursor = selected ? this.paint.fg("accent", "▸") : " ";
        const color: PaintColor =
          w.status === "error"
            ? "error"
            : w.status === "waiting_input" || w.status === "interrupted"
              ? "warning"
              : w.status === "working"
                ? "accent"
                : w.status === "idle"
                  ? "muted"
                  : "dim";
        const statusText = formatWorkerStatusHuman(w.status);
        const rightWidth = visibleWidth(statusText) + 1;
        const leftBudget = Math.max(10, width - rightWidth - 2);
        const idSuffix = ` (${w.workerId})`;
        const labelBudget = Math.max(8, leftBudget - visibleWidth(idSuffix));
        const labelColor: PaintColor = selected ? "text" : w.status === "stopped" ? "muted" : "text";
        const formatLabel = (raw: string) =>
          selected ? this.paint.bold(this.paint.fg(labelColor, raw)) : this.paint.fg(labelColor, raw);
        const labelStyled = w.label
          ? `${formatLabel(cut(w.label, labelBudget))}${this.paint.fg("dim", idSuffix)}`
          : formatLabel(cut(w.workerId, leftBudget));
        const rowLines = [`${cursor} ${padRight(labelStyled, leftBudget)} ${this.paint.fg(color, statusText)}`];
        if (w.status === "interrupted") {
          const prevPart = w.interruptedFrom ? ` (was ${w.interruptedFrom})` : "";
          rowLines.push(`  ${this.paint.fg("warning", cut(`interrupted by shutdown/crash${prevPart}`, width - 2))}`);
        }
        if (w.pendingDialog) {
          rowLines.push(`  ${this.paint.fg("warning", cut(`waiting: ${w.pendingDialog.title ?? w.pendingDialog.method}`, width - 2))}`);
        }
        if (w.lastError) {
          rowLines.push(`  ${this.paint.fg("error", cut(`err: ${w.lastError}`, width - 2))}`);
        }
        return { lines: rowLines, selected };
      });
      const selectedWorker = ordered[this.detailItemIdx];
      const canAbort = Boolean(
        bot.isCurrent && selectedWorker && (selectedWorker.status === "working" || selectedWorker.status === "waiting_input"),
      );
      const canStop = Boolean(
        bot.isCurrent &&
          selectedWorker &&
          (selectedWorker.status === "working" ||
            selectedWorker.status === "waiting_input" ||
            selectedWorker.status === "idle" ||
            selectedWorker.status === "interrupted"),
      );
      const stopHint = selectedWorker?.status === "interrupted" ? "x mark stopped" : "x stop";
      const canUnlink = Boolean(
        selectedWorker && isWorkerUnlinkableStatus(selectedWorker.status) && (!bot.active || bot.isCurrent),
      );
      return {
        header: workersHeader,
        blocks,
        footer: wrapKeyHints(
          [
            "tab switch",
            bot.isCurrent ? "enter open" : "enter view",
            ...(canAbort ? ["a abort"] : []),
            ...(canStop ? [stopHint] : []),
            ...(canUnlink ? ["u unlink"] : []),
            ...resumeHint,
            "f fork",
            "e edit",
            "d delete",
            "esc back",
          ],
          width,
        ).map((l) => this.paint.fg("dim", l)),
      };
    }

    // detailSection === "rules"
    const fallbackOrigin = bot.config.inheritSharedRules ? "shared" : "default";
    const defOrigin = bot.botDefaultEffectOverride !== undefined ? "bot" : fallbackOrigin;
    const selfOrigin = bot.botAllowSelfRuleEditOverride !== undefined ? "bot" : fallbackOrigin;
    const policyLine = `Default: ${bot.effectiveDefaultEffect} (${defOrigin}) · Self-edit: ${bot.effectiveAllowSelfRuleEdit ? "on" : "off"} (${selfOrigin}) · Inherit shared: ${bot.config.inheritSharedRules ? "yes" : "no"}`;

    const rulesHeader = [...header, ...wrapPlain(policyLine, width).map((l) => this.paint.fg("muted", l))];
    const blocks: ScrollBlock[] = [];

    if (bot.botRules.length === 0) {
      blocks.push({
        lines: [this.paint.fg("muted", cut("No bot-specific rules yet. Press + to add one.", width))],
        selected: false,
        countable: false,
      });
    } else {
      bot.botRules.forEach((r, idx) => {
        const selected = idx === this.detailItemIdx;
        blocks.push({
          lines: formatRuleBlockLines(r, width, this.paint, { selected, inherited: false }),
          selected,
        });
      });
    }

    if (bot.config.inheritSharedRules && this.snapshot.sharedRules.rules.length > 0) {
      // Emit the heading as its own non-selected, non-countable block so layoutScrollBlocks never
      // clips the first selected rule or reports non-selectable chrome in `↑ N more`.
      blocks.push({
        lines: [
          ...(compactDetail ? [] : [""]),
          this.paint.fg("dim", cut(`Inherited shared rules (${this.snapshot.sharedRules.rules.length}):`, width)),
        ],
        selected: false,
        countable: false,
      });
      this.snapshot.sharedRules.rules.forEach((sr, idx) => {
        const absoluteIdx = bot.botRules.length + idx;
        const selected = absoluteIdx === this.detailItemIdx;
        blocks.push({
          lines: formatRuleBlockLines(sr, width, this.paint, { selected, inherited: true }),
          selected,
        });
      });
    }

    const canRemoveSelected = this.detailItemIdx < bot.botRules.length && bot.botRules.length > 0;
    const hints = [
      "tab switch",
      "p default",
      "a self-edit",
      "+ add",
      ...(canRemoveSelected ? ["x remove"] : []),
      ...resumeHint,
      "f fork",
      "e edit",
      "d delete",
      "esc back",
    ];
    return {
      header: rulesHeader,
      blocks,
      footer: wrapKeyHints(hints, width).map((l) => this.paint.fg("dim", l)),
    };
  }

  private sharedTriggerConsumersFor(triggerId: string) {
    return selectSharedTriggerConsumers(
      this.snapshot.bots.map((b) => ({
        botId: b.config.id,
        effectiveTriggers: b.effectiveTriggers,
        getTriggerState: (id: string) => b.triggerStates[id] ?? { errorStreak: 0 },
      })),
      triggerId,
    );
  }

  private buildShared(width: number, maxBodyRows = 26): { header: string[]; blocks?: ScrollBlock[]; staticBody?: string[]; footer: string[] } {
    const { sharedRules, sharedTriggers } = this.snapshot;
    const compactShared = maxBodyRows <= 16;
    const sharedTabLabel = (sec: SharedSection, text: string) =>
      this.sharedSection === sec ? this.paint.bold(this.paint.fg("accent", `▸ ${text}`)) : this.paint.fg("muted", text);
    const tabsLine = `${sharedTabLabel("rules", `Rules (${sharedRules.rules.length})`)}   ${sharedTabLabel("triggers", `Triggers (${sharedTriggers.length})`)}`;

    if (this.sharedSection === "triggers") {
      const titleRaw = "Shared triggers (_shared/triggers.json)";
      const titleLine =
        visibleWidth(titleRaw) <= width
          ? `${this.paint.bold(this.paint.fg("text", "Shared triggers"))} ${this.paint.fg("dim", "(_shared/triggers.json)")}`
          : this.paint.bold(this.paint.fg("text", "Shared triggers"));
      const subtitleText = this.snapshot.activeBotId
        ? `Inherited live by all bots · viewing from ${this.snapshot.activeBotId}`
        : "Inherited live by all bots (unless opted out)";

      const header = compactShared
        ? [titleLine, this.paint.fg("borderMuted", "─".repeat(width)), tabsLine]
        : [
            titleLine,
            this.paint.fg("muted", cut(subtitleText, width)),
            this.paint.fg("borderMuted", "─".repeat(width)),
            tabsLine,
            "",
          ];

      if (sharedTriggers.length === 0) {
        return {
          header,
          staticBody: [
            this.paint.fg("muted", cut('No shared triggers yet. Add via bot_trigger (scope: "shared").', width)),
          ],
          footer: wrapKeyHints(["tab rules", "esc back"], width).map((l) => this.paint.fg("dim", l)),
        };
      }

      const nowMs = this.snapshot.nowMs ?? Date.now();
      const selectedTrigger = sharedTriggers[this.sharedTriggerIdx];
      const selectedHasPausedConsumer = Boolean(
        selectedTrigger?.enabled &&
          this.sharedTriggerConsumersFor(selectedTrigger.id).some((c) => Boolean(c.state.pausedForErrors)),
      );

      const blocks: ScrollBlock[] = sharedTriggers.map((t, idx) => {
        const selected = idx === this.sharedTriggerIdx;
        const cursor = selected ? this.paint.fg("accent", "▸") : " ";
        const sched =
          t.kind === "cron"
            ? t.cron
            : t.kind === "interval"
              ? formatIntervalHuman(t.intervalMs)
              : t.kind === "once"
                ? t.runAt
                : t.cron ?? formatIntervalHuman(t.intervalMs!);
        const consumers = this.sharedTriggerConsumersFor(t.id);
        const errorBadge = t.enabled
          ? formatSharedTriggerErrorBadge(t, consumers, nowMs, this.snapshot.activeBotId)
          : undefined;
        const badgeColor: PaintColor = !t.enabled ? "muted" : errorBadge ? "error" : "success";
        const badgeText = !t.enabled ? "off" : errorBadge ? `[${errorBadge}]` : "on";
        const idColor: PaintColor = selected ? "text" : !t.enabled ? "muted" : "text";
        const paintId = (raw: string) =>
          selected ? this.paint.bold(this.paint.fg(idColor, raw)) : this.paint.fg(idColor, raw);
        const metaPart = `${t.kind} · ${sched}${t.fleetLease ? " · fleet" : ""}`;
        const rightWidth = visibleWidth(badgeText) + 1;
        const inlineLeftBudget = width - rightWidth - 2;
        const minInlineLeft = Math.min(visibleWidth(t.id), 16);
        const rowLines: string[] = [];

        let essentialLines = 1;
        if (inlineLeftBudget >= minInlineLeft && visibleWidth(badgeText) <= width - 2) {
          const leftBudget = inlineLeftBudget;
          const leftRaw = `${t.id}  ${metaPart}`;
          let leftStyled: string;
          let overflowMetaLine: string | undefined;
          if (visibleWidth(leftRaw) <= leftBudget) {
            leftStyled = `${paintId(t.id)}  ${this.paint.fg("dim", metaPart)}`;
          } else {
            leftStyled = paintId(cut(t.id, leftBudget));
            overflowMetaLine = `  ${this.paint.fg("dim", cut(metaPart, width - 2))}`;
          }
          rowLines.push(`${cursor} ${padRight(leftStyled, leftBudget)} ${this.paint.fg(badgeColor, badgeText)}`);
          if (overflowMetaLine) rowLines.push(overflowMetaLine);
        } else {
          rowLines.push(`${cursor} ${paintId(cut(t.id, width - 2))}`);
          const wrappedBadge = wrapPlain(badgeText, Math.max(8, width - 2));
          for (const bLine of wrappedBadge) {
            rowLines.push(`  ${this.paint.fg(badgeColor, bLine)}`);
          }
          essentialLines = 1 + wrappedBadge.length;
          rowLines.push(`  ${this.paint.fg("dim", cut(metaPart, width - 2))}`);
        }
        if (t.usage) {
          rowLines.push(`  ${this.paint.fg("muted", cut(t.usage, width - 2))}`);
        }
        return { lines: rowLines, selected, essentialLines };
      });

      const hints = [
        "tab rules",
        ...(selectedHasPausedConsumer ? ["u unpause"] : []),
        "t on/off",
        "x remove",
        "esc back",
      ];
      return {
        header,
        blocks,
        footer: wrapKeyHints(hints, width).map((l) => this.paint.fg("dim", l)),
      };
    }

    const titleRaw = "Shared rules (_shared/rules.json)";
    const titleLine =
      visibleWidth(titleRaw) <= width
        ? `${this.paint.bold(this.paint.fg("text", "Shared rules"))} ${this.paint.fg("dim", "(_shared/rules.json)")}`
        : this.paint.bold(this.paint.fg("text", "Shared rules"));

    const policyLine = this.paint.fg(
      "muted",
      cut(`Default: ${sharedRules.defaultEffect} · Self-edit: ${sharedRules.allowSelfRuleEdit ? "on" : "off"}`, width),
    );
    const header = compactShared
      ? [titleLine, policyLine, this.paint.fg("borderMuted", "─".repeat(width)), tabsLine]
      : [titleLine, policyLine, this.paint.fg("borderMuted", "─".repeat(width)), tabsLine, ""];

    if (sharedRules.rules.length === 0) {
      return {
        header,
        staticBody: [this.paint.fg("muted", cut("No shared rules yet. Press + to add one.", width))],
        footer: wrapKeyHints(["tab triggers", "p default", "a self-edit", "+ add rule", "esc back"], width).map((l) =>
          this.paint.fg("dim", l),
        ),
      };
    }

    const blocks: ScrollBlock[] = sharedRules.rules.map((r, idx) => {
      const selected = idx === this.sharedRuleIdx;
      return {
        lines: formatRuleBlockLines(r, width, this.paint, { selected, inherited: false }),
        selected,
      };
    });

    return {
      header,
      blocks,
      footer: wrapKeyHints(["tab triggers", "p default", "a self-edit", "+ add rule", "x remove", "esc back"], width).map((l) =>
        this.paint.fg("dim", l),
      ),
    };
  }

  private buildConfirmDelete(width: number): { header: string[]; staticBody: string[]; footer: string[] } {
    const bot = this.selectedBot();
    if (!bot) return { header: [this.paint.fg("muted", "No bot selected.")], staticBody: [], footer: [] };
    const targetName = `${bot.config.name} (${bot.config.id})`;
    const targetLines =
      visibleWidth(targetName) <= width
        ? [`${this.paint.bold(this.paint.fg("text", bot.config.name))} ${this.paint.fg("dim", `(${bot.config.id})`)}`]
        : [
            this.paint.bold(this.paint.fg("text", cut(bot.config.name, width))),
            this.paint.fg("dim", cut(`id: ${bot.config.id}`, width)),
          ];

    if (bot.active && !bot.isCurrent) {
      return {
        header: [
          this.paint.bold(this.paint.fg("error", cut("Cannot delete online bot", width))),
          this.paint.fg("borderMuted", "─".repeat(width)),
        ],
        staticBody: [
          ...targetLines,
          "",
          ...wrapPlain(`Currently open in PID ${bot.lockPid ?? "another session"}. Close that session first.`, width).map((l) =>
            this.paint.fg("muted", l),
          ),
        ],
        footer: [this.paint.fg("dim", cut("esc/n back", width))],
      };
    }

    const wc = summarizeWorkerCounts(bot.workers);
    const liveBreakdown = [
      wc.active > 0 ? `${wc.active} active` : "",
      wc.idle > 0 ? `${wc.idle} idle` : "",
    ]
      .filter(Boolean)
      .join(", ");
    const workerNote =
      wc.live > 0
        ? `Stops ${wc.live} live worker ${wc.live === 1 ? "session" : "sessions"} (${liveBreakdown}) and permanently removes this bot's folder, session, memory, triggers, and worker sessions.`
        : "Permanently removes this bot's folder, session, memory, triggers, and worker sessions.";

    return {
      header: [
        this.paint.bold(this.paint.fg("error", cut("Confirm bot deletion", width))),
        this.paint.fg("borderMuted", "─".repeat(width)),
      ],
      staticBody: [
        ...targetLines,
        "",
        ...wrapPlain(workerNote, width).map((l) => this.paint.fg("muted", l)),
        ...(bot.isCurrent
          ? wrapPlain("This session is currently in this bot; Pi will switch to a fresh session first.", width).map((l) =>
              this.paint.fg("warning", l),
            )
          : []),
      ],
      footer: [`${this.paint.bold(this.paint.fg("error", "y delete"))}  ${this.paint.fg("muted", "n/esc cancel")}`],
    };
  }

  private buildConfirmUnlinkWorker(width: number): { header: string[]; staticBody: string[]; footer: string[] } {
    const bot = this.selectedBot();
    const worker = bot?.workers.find((w) => w.workerId === this.pendingUnlinkWorkerId);
    if (!bot || !worker) {
      return { header: [this.paint.fg("muted", "No worker selected.")], staticBody: [], footer: [this.paint.fg("dim", cut("esc/n back", width))] };
    }
    const targetRaw = worker.label ? `${worker.label} (${worker.workerId})` : worker.workerId;
    const targetLines =
      worker.label && visibleWidth(targetRaw) <= width
        ? [`${this.paint.bold(this.paint.fg("text", worker.label))} ${this.paint.fg("dim", `(${worker.workerId})`)}`]
        : worker.label
          ? [
              this.paint.bold(this.paint.fg("text", cut(worker.label, width))),
              this.paint.fg("dim", cut(`id: ${worker.workerId}`, width)),
            ]
          : [this.paint.bold(this.paint.fg("text", cut(worker.workerId, width)))];

    const effectText =
      worker.status === "idle"
        ? "Stops this idle worker process and unlinks its record from workers.json."
        : worker.status === "error" && bot.isCurrent
          ? "Stops this worker's process if still running and unlinks its record from workers.json."
          : "Unlinks this worker record from workers.json.";

    return {
      header: [
        this.paint.bold(this.paint.fg("warning", cut("Confirm worker unlink", width))),
        this.paint.fg("borderMuted", "─".repeat(width)),
      ],
      staticBody: [
        ...targetLines,
        "",
        ...wrapPlain(effectText, width).map((l) => this.paint.fg("muted", l)),
        "",
        this.paint.fg("text", cut("Session .jsonl preserved on disk:", width)),
        ...wrapPathLines(worker.sessionFile, width).map((l) => this.paint.fg("dim", l)),
      ],
      footer: [`${this.paint.bold(this.paint.fg("warning", "y unlink"))}  ${this.paint.fg("muted", "n/esc cancel")}`],
    };
  }
}
