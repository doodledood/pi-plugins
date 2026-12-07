// Atomic two-way bot-to-bot messaging over ~/.pi/agent/bots/<id>/inbox/.
// Writers drop atomic JSON envelopes with monotonic sub-millisecond ordering; active bots watch
// inbox/ (fs.watch + fallback poll), claim envelopes atomically via rename (zero duplicate
// delivery), deliver in chronological order, and unlink delivered files. No hop-count or
// cooldown lockout (INV-G6).
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type { BotLockManager } from "./locks.ts";
import { writeJsonAtomic, type BotStore } from "./store.ts";
import {
  assertNonEmptyString,
  isPlainObject,
  SCHEMA_VERSION,
  ValidationError,
  type InboxEnvelope,
  type SendMessageSender,
} from "./types.ts";

export interface SendMessageResult {
  envelope: InboxEnvelope;
  targetBotId: string;
  targetBotName: string;
  deliveredLive: boolean;
}

let sendSeq = 0;

export function sendInboxMessage(
  store: BotStore,
  locks: BotLockManager,
  input: { to: string; message: string; replyTo?: string; sender: SendMessageSender },
  now: () => number = Date.now,
): SendMessageResult {
  const toQuery = assertNonEmptyString(input.to, "to");
  const message = assertNonEmptyString(input.message, "message");
  // Strict exact ID or exact name resolution (no substring partial matching) to prevent misdelivery.
  const resolved = store.resolveBot(toQuery, { allowPartial: false });
  if (resolved.kind === "none") {
    throw new ValidationError(`Target bot "${toQuery}" not found (specify exact bot id or exact name).`);
  }
  if (resolved.kind === "ambiguous") {
    throw new ValidationError(
      `Target bot "${toQuery}" matches multiple bots (${resolved.matches.map((m) => m.id).join(", ")}); specify an exact bot id.`,
    );
  }
  const target = resolved.bot;
  const bp = store.botPaths(target.id);
  mkdirSync(bp.inboxDir, { recursive: true });

  const tsMs = now();
  const seq = sendSeq++;
  const id = randomUUID().slice(0, 12);
  const envelope: InboxEnvelope =
    input.sender.fromKind === "bot"
      ? {
          schemaVersion: SCHEMA_VERSION,
          id,
          ts: new Date(tsMs).toISOString(),
          fromKind: "bot",
          fromId: input.sender.fromId,
          fromName: input.sender.fromName,
          ...(input.replyTo ? { replyTo: input.replyTo } : {}),
          message,
        }
      : {
          schemaVersion: SCHEMA_VERSION,
          id,
          ts: new Date(tsMs).toISOString(),
          fromKind: "session",
          fromId: null,
          fromName: input.sender.fromName,
          ...(input.replyTo ? { replyTo: input.replyTo } : {}),
          message,
        };

  // Lexicographically chronological filename even for multiple messages sent in the same millisecond.
  const filename = `${String(tsMs).padStart(15, "0")}-${String(seq).padStart(6, "0")}-${id}.json`;
  writeJsonAtomic(join(bp.inboxDir, filename), envelope);

  const lockStatus = locks.inspect(bp.lock);
  return {
    envelope,
    targetBotId: target.id,
    targetBotName: target.name,
    deliveredLive: lockStatus.locked,
  };
}

export function formatInboxEnvelopeForDelivery(envelope: InboxEnvelope): string {
  if (envelope.fromKind === "bot") {
    const replyPart = envelope.replyTo ? `, replyTo: ${envelope.replyTo}` : "";
    return `[Bot message from ${envelope.fromName} (id: ${envelope.fromId}, messageId: ${envelope.id}${replyPart})]\n${envelope.message}`;
  }
  return `[Message from ${envelope.fromName} (interactive session; not a bot id — do not reply via bot_message)]\n${envelope.message}`;
}

function parseEnvelope(raw: string): InboxEnvelope | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return undefined;
    if (typeof parsed.id !== "string" || typeof parsed.message !== "string") return undefined;
    const ts = typeof parsed.ts === "string" ? parsed.ts : new Date(0).toISOString();
    const fromName = typeof parsed.fromName === "string" ? parsed.fromName : "Unknown";
    const replyTo = typeof parsed.replyTo === "string" ? parsed.replyTo : undefined;
    if (parsed.fromKind === "bot" && typeof parsed.fromId === "string" && parsed.fromId.length > 0) {
      return {
        schemaVersion: SCHEMA_VERSION,
        id: parsed.id,
        ts,
        fromKind: "bot",
        fromId: parsed.fromId,
        fromName,
        ...(replyTo ? { replyTo } : {}),
        message: parsed.message,
      };
    }
    return {
      schemaVersion: SCHEMA_VERSION,
      id: parsed.id,
      ts,
      fromKind: "session",
      fromId: null,
      fromName,
      ...(replyTo ? { replyTo } : {}),
      message: parsed.message,
    };
  } catch {
    return undefined;
  }
}

export class InboxWatcher {
  private watcher: FSWatcher | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  private draining = false;
  private readonly claimSuffix: string;
  private readonly pollMs: number;

  constructor(
    private readonly inboxDir: string,
    private readonly deliver: (text: string, envelope: InboxEnvelope) => void,
    options: { instanceId?: string; pollMs?: number } = {},
  ) {
    this.claimSuffix = `.claiming.${process.pid}.${options.instanceId ?? randomUUID().slice(0, 8)}`;
    this.pollMs = options.pollMs ?? 500;
  }

  start(): void {
    if (this.stopped) return;
    mkdirSync(this.inboxDir, { recursive: true });
    // Clean up any stale leftover .claiming.* files from a prior crash so inbox/ stays bounded.
    try {
      const cutoff = Date.now() - 30_000;
      for (const f of readdirSync(this.inboxDir)) {
        if (!f.includes(".claiming.")) continue;
        const full = join(this.inboxDir, f);
        try {
          if (statSync(full).mtimeMs < cutoff) unlinkSync(full);
        } catch {
          // Ignore races.
        }
      }
    } catch {
      // Ignore cleanup errors.
    }
    this.drain();

    try {
      this.watcher = watch(this.inboxDir, () => {
        if (!this.stopped) this.drain();
      });
      this.watcher.on("error", () => {
        // Fallback poll timer keeps running even if fs.watch fails.
      });
    } catch {
      // Fallback poll timer handles platforms/dirs without fs.watch support.
    }

    this.pollTimer = setInterval(() => {
      if (!this.stopped) this.drain();
    }, this.pollMs);
    this.pollTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // Ignore close errors.
      }
      this.watcher = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  /**
   * Synchronously claims all ready `*.json` envelopes in chronological order via atomic rename
   * so overlapping fs.watch + fallback poll ticks never double-deliver any envelope.
   */
  drain(): number {
    if (this.stopped || this.draining || !existsSync(this.inboxDir)) return 0;
    this.draining = true;
    let delivered = 0;
    try {
      const files = readdirSync(this.inboxDir)
        .filter((f) => f.endsWith(".json") && !f.includes(".claiming.") && !f.includes(".tmp."))
        .sort();

      for (const file of files) {
        if (this.stopped) break;
        const src = join(this.inboxDir, file);
        const claimed = join(this.inboxDir, `${file}${this.claimSuffix}`);
        try {
          renameSync(src, claimed);
        } catch {
          continue;
        }
        try {
          const envelope = parseEnvelope(readFileSync(claimed, "utf8"));
          if (envelope) {
            this.deliver(formatInboxEnvelopeForDelivery(envelope), envelope);
            delivered++;
          }
        } finally {
          try {
            unlinkSync(claimed);
          } catch {
            // Ignore cleanup errors.
          }
        }
      }
    } finally {
      this.draining = false;
    }
    return delivered;
  }
}
