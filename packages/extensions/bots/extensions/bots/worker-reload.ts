// Process-local reload handoff registry for @doodledood/pi-bots.
// Stores plain, version-tagged handoff bundles on `globalThis[Symbol.for("pi-bots:reload-handoff")]`
// so live `bot_session` child processes survive Pi `/reload` (including ESM module reloads after
// `pi update --extensions`) with zero lost UTF-8/JSONL chunks, atomic compare-and-delete generation
// guards, an injectable `.unref()` safety fallback timer, and a ref-counted `process.on("exit")`
// best-effort cleanup hook. Never imports or invokes filesystem deletion primitives (INV-G2).
import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { LockDeps } from "./locks.ts";
import { normalizePath } from "./store.ts";
import { DEFAULT_WORKER_RELOAD_HANDOFF_TTL_MS, type WorkerRecord } from "./types.ts";
import type { StreamingMessageState } from "./worker-protocol.ts";

export const RELOAD_HANDOFF_SYMBOL = Symbol.for("pi-bots:reload-handoff");
const RELOAD_HANDOFF_EXIT_HOOK_SYMBOL = Symbol.for("pi-bots:reload-handoff-exit-hook");
export const RELOAD_HANDOFF_SCHEMA_VERSION = 1 as const;

export interface RebindableLineSink {
  setSink: (onLine: (line: string) => void) => void;
  detach: () => void;
}

export interface ParkedActiveToolSnapshot {
  toolCallId: string;
  toolName: string;
  args: unknown;
  started: boolean;
  partialResult?: unknown;
}

export type ParkedBufferedNotification =
  | { kind: "deliver"; text: string }
  | { kind: "desktop_notify"; title: string; body: string }
  | { kind: "ui_notify"; level: "info" | "warning" | "error"; text: string };

export type ParkedChildExit =
  | { kind: "error"; message: string }
  | { kind: "close"; code: number | null; signal: NodeJS.Signals | null };

export interface ParkedWorker {
  record: WorkerRecord;
  child: ChildProcess;
  stdoutReader?: RebindableLineSink;
  reqSeq: number;
  aborting: boolean;
  stderrTail: string;
  pendingTurnError?: string;
  lastQuietNotifiedAt?: number;
  streaming?: StreamingMessageState;
  activeTools: ParkedActiveToolSnapshot[];
  queuedSteering: string[];
  queuedFollowUp: string[];
  bufferedStdoutLines: string[];
  exitEvent?: ParkedChildExit;
  detachParkedListeners: () => void;
}

export interface ParkedReloadHandoff {
  version: typeof RELOAD_HANDOFF_SCHEMA_VERSION;
  id: string;
  key: string;
  agentDir: string;
  botId: string;
  sessionFile: string;
  parkedAt: number;
  lockPath?: string;
  lockHolderInstanceId?: string;
  workers: ParkedWorker[];
  bufferedNotifications: ParkedBufferedNotification[];
  cancelFallback: () => void;
  runFallbackNow: () => Promise<void>;
  cleanupSyncOnProcessExit: () => void;
}

export interface ParkForReloadOptions {
  key: string;
  agentDir: string;
  botId: string;
  sessionFile: string;
  lockPath?: string;
  lockHolderInstanceId?: string;
  lockDeps?: LockDeps;
  ttlMs?: number;
}

/**
 * Attaches a persistent LF-delimited UTF-8 line reader whose `onLine` sink can be rebound across
 * `/reload` without losing partial pipe chunks or multi-byte UTF-8 decoder state.
 */
export function attachRebindableLfLineReader(
  stream: NodeJS.ReadableStream,
  initialOnLine: (line: string) => void,
): RebindableLineSink {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let sink = initialOnLine;
  let detached = false;
  const onData = (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let start = 0;
    let idx: number;
    while ((idx = buffer.indexOf("\n", start)) !== -1) {
      let line = buffer.slice(start, idx);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      start = idx + 1;
      if (line.length > 0) sink(line);
    }
    buffer = buffer.slice(start);
  };
  const onEnd = () => {
    buffer += decoder.end();
    let line = buffer;
    buffer = "";
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.length > 0) sink(line);
  };
  stream.on("data", onData);
  stream.on("end", onEnd);
  return {
    setSink(next: (line: string) => void) {
      sink = next;
    },
    detach() {
      if (detached) return;
      detached = true;
      stream.off("data", onData);
      stream.off("end", onEnd);
    },
  };
}

export function createReloadHandoffKey(agentDir: string, botId: string, sessionFile: string): string {
  return `${normalizePath(agentDir)}\0${botId}\0${normalizePath(sessionFile)}`;
}

export function getReloadHandoffRegistry(): Map<string, ParkedReloadHandoff> {
  const g = globalThis as Record<symbol, unknown>;
  let map = g[RELOAD_HANDOFF_SYMBOL] as Map<string, ParkedReloadHandoff> | undefined;
  if (!(map instanceof Map)) {
    map = new Map<string, ParkedReloadHandoff>();
    g[RELOAD_HANDOFF_SYMBOL] = map;
  }
  return map;
}

/**
 * Synchronous best-effort cleanup run on abrupt host Node `exit` when parked reload handoffs remain
 * unclaimed: sends `SIGTERM` to every parked child, releases retained bot locks, clears the
 * registry, and detaches the `process.on("exit")` listener. Exported for direct deterministic testing.
 */
export function runReloadExitCleanupSync(): void {
  const currentMap = getReloadHandoffRegistry();
  for (const entry of [...currentMap.values()]) {
    try {
      entry.cancelFallback();
    } catch {
      // Ignore.
    }
    try {
      entry.cleanupSyncOnProcessExit();
    } catch {
      // Ignore.
    }
  }
  currentMap.clear();
  syncReloadExitHook(currentMap);
}

function syncReloadExitHook(map: Map<string, ParkedReloadHandoff>): void {
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[RELOAD_HANDOFF_EXIT_HOOK_SYMBOL] as (() => void) | undefined;
  if (map.size > 0 && !existing) {
    const onExit = () => runReloadExitCleanupSync();
    g[RELOAD_HANDOFF_EXIT_HOOK_SYMBOL] = onExit;
    process.on("exit", onExit);
  } else if (map.size === 0 && existing) {
    process.off("exit", existing);
    delete g[RELOAD_HANDOFF_EXIT_HOOK_SYMBOL];
  }
}

/**
 * Registers a parked handoff under `entry.key`, replacing any stale prior generation, arming an
 * identity-checked `.unref()` fallback timer for `ttlMs`, and keeping the process-exit hook synced.
 */
export function registerReloadHandoff(
  entry: ParkedReloadHandoff,
  ttlMsInput?: number,
): ReturnType<typeof setTimeout> {
  const ttlMs =
    ttlMsInput !== undefined && Number.isFinite(ttlMsInput) && ttlMsInput > 0
      ? ttlMsInput
      : DEFAULT_WORKER_RELOAD_HANDOFF_TTL_MS;
  const map = getReloadHandoffRegistry();
  const previous = map.get(entry.key);
  if (previous) {
    map.delete(entry.key);
    previous.cancelFallback();
    void previous.runFallbackNow();
  }
  map.set(entry.key, entry);
  const timer = setTimeout(() => {
    const currentMap = getReloadHandoffRegistry();
    // Compare-and-delete by exact entry identity so a stale timer can never affect a reclaimed generation.
    if (currentMap.get(entry.key) !== entry) return;
    currentMap.delete(entry.key);
    syncReloadExitHook(currentMap);
    void entry.runFallbackNow();
  }, ttlMs);
  timer.unref?.();
  syncReloadExitHook(map);
  return timer;
}

export function claimReloadHandoff(key: string): ParkedReloadHandoff | undefined {
  const map = getReloadHandoffRegistry();
  const entry = map.get(key);
  if (!entry) return undefined;
  map.delete(key);
  entry.cancelFallback();
  syncReloadExitHook(map);
  return entry;
}

export async function abortReloadHandoff(key: string): Promise<void> {
  const entry = claimReloadHandoff(key);
  if (!entry) return;
  await entry.runFallbackNow();
}
