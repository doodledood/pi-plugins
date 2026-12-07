import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  VERSION,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { settleExactCustomOverlay } from "./src/custom-overlay.ts";
import { snapshotParent } from "./src/fork.ts";
import {
  createChildRuntime,
  SEND_TO_MAIN_PREFIX,
  type ChildRuntimeHandle,
  type CreateChildRuntimeInput,
  type RelayOutcome,
} from "./src/runtime.ts";
import { observeMainClicks } from "./src/main-clicks.ts";
import type { QueuedPrompt, QueuedPromptMode } from "./src/prompt-coordinator.ts";
import { BTW_OVERLAY_OPTIONS, BtwOverlay } from "./src/ui.ts";

const EXTENSION_ROOT = dirname(fileURLToPath(import.meta.url));
export const MINIMUM_PI_VERSION = "1.4.0";

/** Compare dotted numeric versions (prerelease/build metadata ignored) like a comparator. */
export function comparePiVersions(a: string, b: string): number {
  const parse = (value: string): number[] =>
    (value.split(/[-+]/)[0] ?? "").split(".").map((part) => Number.parseInt(part, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function assertSupportedPiVersion(version = VERSION): void {
  if (comparePiVersions(version, MINIMUM_PI_VERSION) < 0) {
    throw new Error(
      `@doodledood/pi-btw requires Pi ${MINIMUM_PI_VERSION} or newer; running Pi is ${version}. ` +
      "BTW relies on Pi's fullscreen mouse routing and overlay focus API.",
    );
  }
}

type RuntimeFactory = (input: CreateChildRuntimeInput) => Promise<ChildRuntimeHandle>;

type OverlayResources = {
  generation: number;
  panel: BtwOverlay;
  handle: OverlayHandle | undefined;
  tui: TUI;
  done: () => void;
  stopMainClicks: (() => void) | undefined;
  disposed: boolean;
  panelDisposed: boolean;
  settled: boolean;
};

type ClosedState = { phase: "closed" };

type OpeningState = {
  phase: "opening";
  generation: number;
  ctx: ExtensionCommandContext;
  promise: Promise<void>;
  overlay: OverlayResources | undefined;
  /** Prompts submitted while the child loads, sent in order once it is ready. */
  pendingPrompts: QueuedPrompt[];
  settleOverlayReady: () => void;
  overlayReady: Promise<void>;
};

type OpenState = {
  phase: "open";
  generation: number;
  ctx: ExtensionCommandContext;
  overlay: OverlayResources;
  runtime: ChildRuntimeHandle;
};

type ClosingState = {
  phase: "closing";
  generation: number;
  promise: Promise<void>;
  overlay: OverlayResources | undefined;
  runtime: ChildRuntimeHandle | undefined;
};

type ControllerState = ClosedState | OpeningState | OpenState | ClosingState;

function createOpeningState(generation: number, ctx: ExtensionCommandContext): OpeningState {
  let settled = false;
  let resolveReady!: () => void;
  const overlayReady = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  return {
    phase: "opening",
    generation,
    ctx,
    promise: Promise.resolve(),
    overlay: undefined,
    pendingPrompts: [],
    overlayReady,
    settleOverlayReady: () => {
      if (settled) return;
      settled = true;
      resolveReady();
    },
  };
}

export class BtwController {
  private readonly pi: ExtensionAPI;
  private readonly runtimeFactory: RuntimeFactory;
  private state: ControllerState = { phase: "closed" };
  private nextGeneration = 0;
  private abortPromise: Promise<void> | undefined;
  private parentRunning = false;

  constructor(pi: ExtensionAPI, runtimeFactory: RuntimeFactory = createChildRuntime) {
    this.pi = pi;
    this.runtimeFactory = runtimeFactory;
  }

  get isOpen(): boolean {
    return this.currentOverlay() !== undefined;
  }

  private controllerState(): ControllerState {
    return this.state;
  }

  private currentOverlay(): OverlayResources | undefined {
    return this.state.phase === "closed" ? undefined : this.state.overlay;
  }

  private currentRuntime(): ChildRuntimeHandle | undefined {
    return this.state.phase === "open" || this.state.phase === "closing"
      ? this.state.runtime
      : undefined;
  }

  private stateOwnsGeneration(generation: number): boolean {
    return this.state.phase !== "closed" && this.state.generation === generation;
  }

  /** A closing BTW still owns its generation, but sends nothing more to main. */
  private acceptsRelays(generation: number): boolean {
    return (this.state.phase === "open" || this.state.phase === "opening") && this.state.generation === generation;
  }

  private overlayForGeneration(generation: number): OverlayResources | undefined {
    return this.stateOwnsGeneration(generation) ? this.currentOverlay() : undefined;
  }

  setParentRunning(running: boolean): void {
    this.parentRunning = running;
    this.currentOverlay()?.panel.setParentRunning(running);
  }

  async announceParentUpdate(): Promise<void> {
    const runtime = this.currentRuntime();
    if (!runtime) return;

    try {
      await runtime.announceParentUpdate();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.currentOverlay()?.panel.addNotice(
        `Could not record parent-update availability: ${message}`,
        "error",
      );
    }
  }

  /** Dispose only the supplied overlay. Repeated calls also settle a handle that arrived late. */
  private disposeOverlay(overlay: OverlayResources | undefined): void {
    if (!overlay) return;
    overlay.disposed = true;
    this.stopMainClicks(overlay);

    if (overlay.handle && !overlay.settled) {
      overlay.settled = true;
      try {
        settleExactCustomOverlay(overlay.tui, overlay.handle, overlay.done);
      } catch {
        // Pi may already be tearing down its overlay stack.
      }
    }

    if (!overlay.panelDisposed) {
      overlay.panelDisposed = true;
      try {
        overlay.panel.dispose();
      } catch {
        // Component disposal must not strand the child runtime.
      }
    }
  }

  private stopMainClicks(overlay: OverlayResources): void {
    const stop = overlay.stopMainClicks;
    overlay.stopMainClicks = undefined;
    try {
      stop?.();
    } catch {
      // Restoring Pi's handlers is best-effort while Pi tears its UI down.
    }
  }

  private focus(overlay: OverlayResources): void {
    overlay.handle?.focus();
    overlay.panel.focusEditor();
  }

  async open(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const prompt = args.trim();
    if (prompt.toLowerCase() === "done") {
      await this.close("Closed with /btw done.");
      return;
    }

    if (ctx.mode !== "tui") {
      ctx.ui.notify("/btw requires Pi's interactive TUI.", "error");
      return;
    }

    if (this.state.phase === "closing") await this.state.promise;

    if (this.state.phase === "opening") {
      const opening = this.state;
      await opening.promise;
      // A failed or superseded opening owns none of this concurrent command's text.
      const settledState = this.controllerState();
      if (settledState.phase !== "open" || settledState.generation !== opening.generation) return;
      this.focus(settledState.overlay);
      if (prompt) this.submit(prompt, "steer");
      return;
    }

    if (this.state.phase === "open") {
      this.focus(this.state.overlay);
      if (prompt) this.submit(prompt, "steer");
      return;
    }

    const opening = createOpeningState(++this.nextGeneration, ctx);
    this.state = opening;
    if (prompt) opening.pendingPrompts.push({ text: prompt, mode: "steer" });
    opening.promise = this.openGeneration(opening, ctx).finally(() => {
      if (this.state === opening) this.state = { phase: "closed" };
    });
    await opening.promise;
  }

  private async openGeneration(
    opening: OpeningState,
    ctx: ExtensionCommandContext,
  ): Promise<void> {
    this.parentRunning = !ctx.isIdle();
    let snapshot;
    try {
      snapshot = snapshotParent(ctx, ctx.model, this.pi.getThinkingLevel(), this.pi.getActiveTools());
    } catch (error) {
      opening.pendingPrompts.length = 0;
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(message, "error");
      return;
    }

    void ctx.ui.custom<void>(
      (tui, theme, keybindings, done) => {
        const panel = new BtwOverlay(tui, theme, keybindings, {
          onSubmit: (text, mode) => this.submitForGeneration(opening.generation, text, mode),
          onDequeue: () => this.dequeue(opening.generation),
          onMain: () => this.unfocus(opening.generation),
          onClose: () => {
            void this.close("Closed from the BTW pane.");
          },
          onAbort: () => {
            void this.abort();
          },
        });
        const overlay: OverlayResources = {
          generation: opening.generation,
          panel,
          handle: undefined,
          tui,
          done: () => done(),
          stopMainClicks: undefined,
          disposed: false,
          panelDisposed: false,
          settled: false,
        };
        opening.overlay = overlay;
        panel.setForkLeaf(snapshot.forkLeafId);
        panel.setParentRunning(this.parentRunning);
        // A prompt passed to /btw is already waiting for the child.
        panel.setQueue(opening.pendingPrompts);
        // A click on BTW focuses it through its own handleMouse; a click anywhere on
        // main hands focus back. Releasing the overlay explicitly matters: Pi treats
        // focus moving to the editor BTW was opened over as temporary and would
        // return it to BTW on the next keystroke.
        overlay.stopMainClicks = observeMainClicks(tui, () => {
          if (overlay.disposed || !overlay.handle?.isFocused()) return;
          overlay.handle.unfocus();
        });
        return panel;
      },
      {
        overlay: true,
        overlayOptions: BTW_OVERLAY_OPTIONS,
        onHandle: (handle) => {
          const overlay = opening.overlay;
          if (!overlay) {
            // The factory must run before onHandle, but do not strand an unexpected handle.
            try {
              handle.hide();
            } finally {
              opening.settleOverlayReady();
            }
            return;
          }
          overlay.handle = handle;
          if (this.state !== opening || overlay.disposed) {
            // A close can land after the factory returns but before Pi exposes its handle.
            this.disposeOverlay(overlay);
          }
          opening.settleOverlayReady();
        },
      },
    ).catch((error: unknown) => {
      opening.settleOverlayReady();
      opening.pendingPrompts.length = 0;
      this.disposeOverlay(opening.overlay);
      if (this.state !== opening) return;
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`BTW overlay failed: ${message}`, "error");
    });

    await opening.overlayReady;
    const overlay = opening.overlay;
    if (this.state !== opening || !overlay || overlay.disposed) {
      opening.pendingPrompts.length = 0;
      return;
    }

    overlay.panel.setOpeningMessage("Loading inherited resources and active tools…");

    let createdRuntime: ChildRuntimeHandle | undefined;
    try {
      const runtime = await this.runtimeFactory({
        snapshot,
        parentSessionManager: ctx.sessionManager,
        parentIsIdle: () => ctx.isIdle(),
        parentUI: ctx.ui,
        parentModelRegistry: ctx.modelRegistry,
        sendToParent: (text, signal) => this.relayToParent(opening.generation, ctx, text, signal),
        extensionRoot: EXTENSION_ROOT,
        callbacks: {
          onEvent: (event) => this.overlayForGeneration(opening.generation)?.panel.handleSessionEvent(event),
          onNotice: (message, type) => this.overlayForGeneration(opening.generation)?.panel.addNotice(message, type),
          onChildStatus: (key, text) => this.overlayForGeneration(opening.generation)?.panel.setChildStatus(key, text),
          onRequestClose: () => {
            if (this.stateOwnsGeneration(opening.generation)) {
              void this.close("Child requested shutdown.");
            }
          },
          onQueueChange: () => this.refreshQueue(opening.generation),
        },
      });
      createdRuntime = runtime;
      if (this.state !== opening || opening.overlay !== overlay || overlay.disposed) {
        opening.pendingPrompts.length = 0;
        await runtime.close("Open was superseded.");
        return;
      }

      overlay.panel.attachSession(runtime.session);
      try {
        // Parent settlement can occur while resources/runtime are opening.
        await runtime.announceParentUpdate();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        overlay.panel.addNotice(
          `Could not catch up parent-update availability: ${message}`,
          "error",
        );
      }

      if (this.state !== opening || opening.overlay !== overlay || overlay.disposed) {
        opening.pendingPrompts.length = 0;
        await runtime.close("Open was superseded.");
        return;
      }

      const pendingPrompts = opening.pendingPrompts.splice(0);
      this.state = {
        phase: "open",
        generation: opening.generation,
        ctx,
        overlay,
        runtime,
      };
      for (const pendingPrompt of pendingPrompts) this.submit(pendingPrompt.text, pendingPrompt.mode);
      this.refreshQueue(opening.generation);
    } catch (error) {
      opening.pendingPrompts.length = 0;
      if (createdRuntime) {
        try {
          await createdRuntime.close("BTW open failed after runtime creation.");
        } catch {
          // Preserve and surface the original open failure.
        }
      }
      if (this.state !== opening) return;
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`BTW child failed to open: ${message}`, "error");
      this.disposeOverlay(overlay);
    }
  }

  private submitForGeneration(generation: number, text: string, mode: QueuedPromptMode): void {
    if (!this.stateOwnsGeneration(generation)) return;
    this.submit(text, mode);
  }

  /**
   * Like the main chat, a prompt never waits for the child to finish before it is taken: while the
   * child loads it queues here, while the child runs it joins the run as a steer or follow-up.
   */
  private submit(text: string, mode: QueuedPromptMode): void {
    const prompt = text.trim();
    if (!prompt) return;
    const control = prompt.toLowerCase();
    if (control === "done" || control === "/done" || control === "/btw done") {
      void this.close("Closed from the BTW pane.");
      return;
    }
    if (control === "/main") {
      const generation = this.state.phase === "closed" ? undefined : this.state.generation;
      if (generation !== undefined) this.unfocus(generation);
      return;
    }
    const sendMatch = /^\/send(?:\s+([\s\S]*))?$/i.exec(prompt);
    if (sendMatch) {
      if (this.state.phase !== "opening" && this.state.phase !== "open") return;
      const body = (sendMatch[1] ?? "").trim();
      if (!body) {
        this.state.overlay?.panel.addNotice("Usage: /send <message to relay to main>", "warning");
        return;
      }
      const { generation, ctx } = this.state;
      void this.relayToParent(generation, ctx, `${SEND_TO_MAIN_PREFIX}\n\n${body}`, undefined).then(
        (outcome) => {
          const panel = this.overlayForGeneration(generation)?.panel;
          if (!panel) return;
          if (outcome.delivered) panel.addNotice("Sent to the main session.", "info");
          else panel.addNotice(`Not delivered: the message did not reach the main session (${outcome.reason}).`, "error");
        },
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          this.overlayForGeneration(generation)?.panel.addNotice(`Relay failed: ${message}`, "error");
        },
      );
      return;
    }
    if (this.state.phase === "opening") {
      this.state.pendingPrompts.push({ text: prompt, mode });
      this.refreshQueue(this.state.generation);
      return;
    }
    if (this.state.phase !== "open") return;

    const open = this.state;
    void open.runtime.prompt(prompt, mode).catch((error: unknown) => {
      if (this.state !== open) return;
      const message = error instanceof Error ? error.message : String(error);
      open.overlay.panel.addNotice(`Prompt failed: ${message}`, "error");
    });
  }

  /** Show what is still waiting for the child: the opening queue, or the runtime's. */
  private refreshQueue(generation: number): void {
    if (!this.stateOwnsGeneration(generation)) return;
    const state = this.state;
    if (state.phase === "opening") state.overlay?.panel.setQueue(state.pendingPrompts);
    else if (state.phase === "open") state.overlay.panel.setQueue(state.runtime.queued());
  }

  /** Take every prompt still waiting for the child back into the editor (main's Alt+Up). */
  private dequeue(generation: number): void {
    if (!this.stateOwnsGeneration(generation)) return;
    const state = this.state;
    let taken: QueuedPrompt[] = [];
    if (state.phase === "opening") taken = state.pendingPrompts.splice(0);
    else if (state.phase === "open") taken = state.runtime.dequeue();
    else return;
    state.overlay?.panel.restoreToEditor(taken);
    this.refreshQueue(generation);
  }

  private unfocus(generation: number): void {
    this.overlayForGeneration(generation)?.handle?.unfocus();
  }

  /**
   * Relay a message to main on the user's behalf: a user message that steers the main run when one is
   * active, reaching main's model after its current tool batch rather than waiting for the run to end.
   *
   * `deliverAs: "steer"` is always passed. Pi ignores it when main is idle and starts a turn; checking
   * isIdle() first and omitting it races another prompt that is still in Pi's preflight, which then rejects
   * the relay as "already processing". While main compacts it is busy without an agent run (`ctx.signal` is
   * the active run's), and Pi rejects any prompt, so the relay waits for main to go idle. Pi's state is read
   * at each check rather than tracked from events: BTW can open while main is already compacting. Pi's
   * sendUserMessage reports failures only to its error log, so waiting here is what lets the child be told
   * the truth.
   */
  private async relayToParent(
    generation: number,
    ctx: ExtensionCommandContext,
    text: string,
    signal: AbortSignal | undefined,
  ): Promise<RelayOutcome> {
    while (!ctx.isIdle() && ctx.signal === undefined) {
      // waitForIdle can return before compaction state clears (or at once, in a host that binds no idle
      // wait); the pause keeps a re-check from spinning.
      const stopped = await raceAbort(ctx.waitForIdle().then(() => delay(RELAY_RECHECK_MS)), signal);
      if (stopped || !this.acceptsRelays(generation)) {
        return { delivered: false, reason: "BTW stopped before main finished compacting" };
      }
    }
    if (signal?.aborted || !this.acceptsRelays(generation)) {
      return { delivered: false, reason: "BTW stopped before the message was handed to main" };
    }
    this.pi.sendUserMessage(text, { deliverAs: "steer" });
    return { delivered: true };
  }

  /** Abort the child run; as in main, queued prompts go back to the editor rather than being lost. */
  abort(): Promise<void> {
    if (this.abortPromise) return this.abortPromise;
    if (this.state.phase === "opening") this.state.pendingPrompts.length = 0;
    const runtime = this.currentRuntime();
    if (!runtime) return Promise.resolve();
    if (this.state.phase === "open") this.dequeue(this.state.generation);
    this.abortPromise = runtime.abort().finally(() => {
      this.abortPromise = undefined;
    });
    return this.abortPromise;
  }

  close(message = "Closing BTW…"): Promise<void> {
    if (this.state.phase === "closing") return this.state.promise;
    if (this.state.phase === "closed") return Promise.resolve();

    const prior = this.state;
    const overlay = prior.overlay;
    const runtime = prior.phase === "open" ? prior.runtime : undefined;
    const closing: ClosingState = {
      phase: "closing",
      generation: prior.generation,
      promise: Promise.resolve(),
      overlay,
      runtime,
    };
    this.state = closing;
    if (overlay) this.stopMainClicks(overlay);
    overlay?.panel.setClosing(message);
    if (prior.phase === "opening") {
      prior.pendingPrompts.length = 0;
      prior.settleOverlayReady();
    }

    closing.promise = (async () => {
      if (prior.phase === "opening") {
        try {
          await prior.promise;
        } catch {
          // The open path already surfaces its error in the pane.
        }
      }

      try {
        if (runtime) await runtime.close(message);
      } finally {
        this.disposeOverlay(overlay ?? prior.overlay);
      }
    })().finally(() => {
      if (this.state === closing) this.state = { phase: "closed" };
    });

    return closing.promise;
  }
}

const RELAY_RECHECK_MS = 50;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolves true if `signal` aborts before `promise` settles. */
function raceAbort(promise: Promise<unknown>, signal: AbortSignal | undefined): Promise<boolean> {
  if (!signal) return promise.then(() => false);
  if (signal.aborted) return Promise.resolve(true);
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(true);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(false);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export default function btwExtension(pi: ExtensionAPI): void {
  assertSupportedPiVersion();
  const controller = new BtwController(pi);

  pi.registerCommand("btw", {
    description: "Open or focus an isolated BTW side conversation; use /btw done to close",
    getArgumentCompletions(prefix) {
      return "done".startsWith(prefix) ? [{ value: "done", label: "done", description: "Close BTW" }] : null;
    },
    handler: (args, ctx) => controller.open(args, ctx),
  });

  pi.on("session_start", (_event, ctx) => {
    controller.setParentRunning(!ctx.isIdle());
  });
  pi.on("agent_start", () => controller.setParentRunning(true));
  pi.on("agent_settled", async () => {
    controller.setParentRunning(false);
    await controller.announceParentUpdate();
  });
  pi.on("session_shutdown", async () => {
    await controller.close("Parent session stopped; closing BTW.");
  });
}
