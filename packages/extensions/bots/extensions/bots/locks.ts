// Single-owner per-bot session lock using atomic link publication (never exposes 0-byte locks),
// serialized stale/corrupt lock reclaim via O_EXCL reclaim mutex (prevents TOCTOU theft of a
// concurrent winner's lock), PID + UTC/C-locale `ps -o lstart=` identity, and per-runtime instanceId.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

export interface BotLockHolder {
  pid: number;
  start?: string;
  instanceId: string;
  acquiredAt: string;
}

export type ProcessAlive = (pid: number) => boolean;

export const defaultProcessAlive: ProcessAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

export type StartReading = { kind: "started"; at: string } | { kind: "gone" } | { kind: "unknown" };
export type ProcessStart = (pid: number) => StartReading;

export const defaultProcessStart: ProcessStart = (pid) => {
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, TZ: "UTC", LC_ALL: "C", LANG: "C" },
    }).trim();
    return out ? { kind: "started", at: out } : { kind: "gone" };
  } catch (error) {
    const { status, stdout } = error as { status?: number; stdout?: string };
    return status === 1 && !String(stdout ?? "").trim() ? { kind: "gone" } : { kind: "unknown" };
  }
};

export type LockAcquireResult =
  | { ok: true; holder: BotLockHolder }
  | { ok: false; holder: BotLockHolder }
  | { ok: false; unreadable: true };

export interface LockInspectResult {
  locked: boolean;
  stale: boolean;
  holder?: BotLockHolder;
  unreadable?: boolean;
}

export interface LockDeps {
  pid?: number;
  instanceId?: string;
  alive?: ProcessAlive;
  startOf?: ProcessStart;
  now?: () => number;
}

/** Age before a corrupt/unreadable lock or reclaim mutex is treated as reclaimable. */
export const CORRUPT_LOCK_GRACE_MS = 5_000;

function parseLockHolder(raw: string): BotLockHolder | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.pid !== "number" || !Number.isInteger(rec.pid) || rec.pid <= 0) return undefined;
    if (typeof rec.instanceId !== "string" || rec.instanceId.length === 0) return undefined;
    if (rec.start !== undefined && typeof rec.start !== "string") return undefined;
    return {
      pid: rec.pid,
      ...(typeof rec.start === "string" ? { start: rec.start } : {}),
      instanceId: rec.instanceId,
      acquiredAt: typeof rec.acquiredAt === "string" ? rec.acquiredAt : new Date(0).toISOString(),
    };
  } catch {
    return undefined;
  }
}

export class BotLockManager {
  readonly self: BotLockHolder;
  private readonly alive: ProcessAlive;
  private readonly startOf: ProcessStart;
  private readonly now: () => number;

  constructor(deps: LockDeps = {}) {
    const pid = deps.pid ?? process.pid;
    this.alive = deps.alive ?? defaultProcessAlive;
    this.startOf = deps.startOf ?? defaultProcessStart;
    this.now = deps.now ?? Date.now;
    const start = this.startOf(pid);
    this.self = {
      pid,
      ...(start.kind === "started" ? { start: start.at } : {}),
      instanceId: deps.instanceId ?? randomUUID(),
      acquiredAt: new Date(this.now()).toISOString(),
    };
  }

  private isSameInstance(holder: BotLockHolder): boolean {
    return holder.pid === this.self.pid && holder.instanceId === this.self.instanceId;
  }

  /**
   * Returns true if the holder is provably gone (dead PID, or PID reused by a process with a
   * different start time). Unknown ps readings fail closed (treated as alive, never stolen).
   */
  isProvablyDead(holder: BotLockHolder): boolean {
    if (this.isSameInstance(holder)) return false;
    if (!this.alive(holder.pid)) return true;
    if (!holder.start) return false;
    const current = this.startOf(holder.pid);
    if (current.kind === "gone") return true;
    if (current.kind === "unknown") return false;
    return current.at !== holder.start;
  }

  private isCorruptFileStale(lockPath: string): boolean {
    try {
      const st = statSync(lockPath);
      return this.now() - st.mtimeMs >= CORRUPT_LOCK_GRACE_MS;
    } catch {
      return false;
    }
  }

  inspect(lockPath: string): LockInspectResult {
    if (!existsSync(lockPath)) return { locked: false, stale: false };
    let raw: string;
    try {
      raw = readFileSync(lockPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { locked: false, stale: false };
      return { locked: true, stale: false, unreadable: true };
    }
    const holder = parseLockHolder(raw);
    if (!holder) {
      if (this.isCorruptFileStale(lockPath)) {
        return { locked: false, stale: true, unreadable: true };
      }
      return { locked: true, stale: false, unreadable: true };
    }
    if (this.isProvablyDead(holder)) return { locked: false, stale: true, holder };
    return { locked: true, stale: false, holder };
  }

  /**
   * Atomically creates `lockPath` containing complete JSON via write-temp + `linkSync`,
   * never exposing a transient 0-byte `.lock` file.
   */
  private tryLinkCreate(lockPath: string, payload: string): boolean {
    const tmpPath = `${lockPath}.tmp.${this.self.pid}.${randomUUID().slice(0, 8)}`;
    try {
      writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
      try {
        linkSync(tmpPath, lockPath);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      }
    } finally {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup errors.
      }
    }
  }

  /**
   * Serializes stale/corrupt lock reclamation behind an atomic O_EXCL mutex so two concurrent
   * processes reclaiming the same dead `.lock` can never unlink the winner's fresh live lock.
   */
  private trySerializedReclaim(lockPath: string): "reclaimed" | "live" | "unreadable" | "busy" {
    const mutexPath = `${lockPath}.reclaim`;
    let acquiredMutex = false;
    try {
      const fd = openSync(mutexPath, "wx", 0o600);
      closeSync(fd);
      acquiredMutex = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return "busy";
      // Reclaim a stale mutex left by a process killed mid-reclaim.
      if (this.isCorruptFileStale(mutexPath)) {
        try {
          unlinkSync(mutexPath);
        } catch {
          // Another racer cleaned it.
        }
      }
      return "busy";
    }

    try {
      // Re-read the lock strictly INSIDE the reclaim mutex before unlinking!
      let raw: string;
      try {
        raw = readFileSync(lockPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "reclaimed";
        return "unreadable";
      }

      const holder = parseLockHolder(raw);
      if (!holder) {
        if (!this.isCorruptFileStale(lockPath)) return "unreadable";
        try {
          unlinkSync(lockPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "unreadable";
        }
        return "reclaimed";
      }

      if (this.isSameInstance(holder) || !this.isProvablyDead(holder)) {
        return "live";
      }

      try {
        unlinkSync(lockPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "live";
      }
      return "reclaimed";
    } finally {
      if (acquiredMutex) {
        try {
          unlinkSync(mutexPath);
        } catch {
          // Ignore cleanup errors.
        }
      }
    }
  }

  /**
   * Atomically acquire `lockPath` for `this.self`. Idempotent if `this.self` already owns it.
   * Reclaims provably dead or stale-corrupt locks safely without TOCTOU unlink races.
   */
  acquire(lockPath: string): LockAcquireResult {
    mkdirSync(dirname(lockPath), { recursive: true });
    const freshHolder: BotLockHolder = {
      ...this.self,
      acquiredAt: new Date(this.now()).toISOString(),
    };
    const payload = `${JSON.stringify(freshHolder)}\n`;

    for (let attempt = 0; attempt < 6; attempt++) {
      if (this.tryLinkCreate(lockPath, payload)) {
        return { ok: true, holder: freshHolder };
      }

      let raw: string;
      try {
        raw = readFileSync(lockPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        return { ok: false, unreadable: true };
      }

      const holder = parseLockHolder(raw);
      if (holder) {
        if (this.isSameInstance(holder)) return { ok: true, holder };
        if (!this.isProvablyDead(holder)) return { ok: false, holder };
      } else if (!this.isCorruptFileStale(lockPath)) {
        return { ok: false, unreadable: true };
      }

      const reclaim = this.trySerializedReclaim(lockPath);
      if (reclaim === "reclaimed") continue;
      if (reclaim === "unreadable") return { ok: false, unreadable: true };
      if (reclaim === "live") {
        const after = this.inspect(lockPath);
        if (after.holder && this.isSameInstance(after.holder)) return { ok: true, holder: after.holder };
        if (after.holder) return { ok: false, holder: after.holder };
        if (after.unreadable) return { ok: false, unreadable: true };
      }
      // If "busy", another racer holds the reclaim mutex; loop and inspect the settled lock.
    }

    const finalInspect = this.inspect(lockPath);
    if (finalInspect.holder && this.isSameInstance(finalInspect.holder)) {
      return { ok: true, holder: finalInspect.holder };
    }
    if (finalInspect.holder) return { ok: false, holder: finalInspect.holder };
    return { ok: false, unreadable: true };
  }

  /**
   * Atomically transfers `lockPath` from `expectedHolderInstanceId` (held by this same PID) to
   * `this.self` via write-temp + `renameSync`, leaving zero unlocked gap where another session
   * could steal the bot lock during `/reload`. Falls back to `acquire()` if the lock is absent or
   * provably stale, and refuses if held by any other live owner.
   */
  transferFrom(lockPath: string, expectedHolderInstanceId: string): LockAcquireResult {
    mkdirSync(dirname(lockPath), { recursive: true });
    let raw: string;
    try {
      raw = readFileSync(lockPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return this.acquire(lockPath);
      }
      return { ok: false, unreadable: true };
    }
    const holder = parseLockHolder(raw);
    if (!holder) {
      return this.acquire(lockPath);
    }
    if (this.isSameInstance(holder)) {
      return { ok: true, holder };
    }
    if (holder.pid === this.self.pid && holder.instanceId === expectedHolderInstanceId) {
      const freshHolder: BotLockHolder = {
        ...this.self,
        acquiredAt: new Date(this.now()).toISOString(),
      };
      const payload = `${JSON.stringify(freshHolder)}\n`;
      const tmpPath = `${lockPath}.tmp.${this.self.pid}.${randomUUID().slice(0, 8)}`;
      try {
        writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
        renameSync(tmpPath, lockPath);
        return { ok: true, holder: freshHolder };
      } catch (error) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Ignore cleanup errors.
        }
        throw error;
      }
    }
    return this.acquire(lockPath);
  }

  /** Release `lockPath` only when owned by `this.self` (never removes another live owner's lock). */
  release(lockPath: string): boolean {
    let raw: string;
    try {
      raw = readFileSync(lockPath, "utf8");
    } catch {
      return false;
    }
    const holder = parseLockHolder(raw);
    if (!holder || !this.isSameInstance(holder)) return false;
    try {
      unlinkSync(lockPath);
      return true;
    } catch {
      return false;
    }
  }

  /** True when another live owner (or fresh unreadable lock) holds the lock. */
  heldByOther(lockPath: string): { held: false } | { held: true; holder?: BotLockHolder; unreadable?: boolean } {
    const status = this.inspect(lockPath);
    if (!status.locked) return { held: false };
    if (status.unreadable) return { held: true, unreadable: true };
    if (status.holder && this.isSameInstance(status.holder)) return { held: false };
    return { held: true, holder: status.holder };
  }
}
