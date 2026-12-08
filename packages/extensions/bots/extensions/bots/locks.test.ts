import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BotLockManager, CORRUPT_LOCK_GRACE_MS, type StartReading } from "./locks.ts";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "pi-bots-locks-"));
}

test("acquire, idempotent re-acquire, live contention across same-PID instances, and release", () => {
  const dir = makeTempDir();
  try {
    const lockPath = join(dir, ".lock");
    const alive = () => true;
    const startOf = (): StartReading => ({ kind: "started", at: "Mon Jan 01 00:00:00 2026" });

    const a = new BotLockManager({ pid: 1001, instanceId: "inst-a", alive, startOf });
    const b = new BotLockManager({ pid: 1001, instanceId: "inst-b", alive, startOf });

    assert.equal(a.acquire(lockPath).ok, true);
    assert.equal(a.acquire(lockPath).ok, true, "same instance re-acquire is idempotent");

    const bRes = b.acquire(lockPath);
    assert.equal(bRes.ok, false, "distinct runtime in same PID must not steal lock");
    assert.equal(b.heldByOther(lockPath).held, true);
    assert.equal(a.heldByOther(lockPath).held, false);

    assert.equal(b.release(lockPath), false, "non-owner cannot release lock");
    assert.equal(a.release(lockPath), true, "owner releases lock cleanly");
    assert.equal(b.acquire(lockPath).ok, true, "second instance acquires after release");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reclaims dead PID and reused PID (mismatched lstart), but fails closed when ps returns unknown", () => {
  const dir = makeTempDir();
  try {
    const lockPath = join(dir, ".lock");
    const procs = new Map<number, string>([[2001, "Mon Jan 01 10:00:00 2026"]]);
    let unknownPs = false;
    const alive = (pid: number) => procs.has(pid);
    const startOf = (pid: number): StartReading => {
      if (unknownPs) return { kind: "unknown" };
      const at = procs.get(pid);
      return at ? { kind: "started", at } : { kind: "gone" };
    };

    const first = new BotLockManager({ pid: 2001, instanceId: "i1", alive, startOf });
    assert.equal(first.acquire(lockPath).ok, true);

    // Live PID with unknown ps reading -> fail closed, never steal.
    procs.set(2002, "Mon Jan 01 10:05:00 2026");
    unknownPs = true;
    const second = new BotLockManager({ pid: 2002, instanceId: "i2", alive, startOf });
    assert.equal(second.acquire(lockPath).ok, false, "unknown ps reading must fail closed");

    // Reused PID (same PID 2001, newer start time) -> provably dead, reclaimable.
    unknownPs = false;
    procs.set(2001, "Tue Jan 02 12:00:00 2026");
    assert.equal(second.acquire(lockPath).ok, true, "reused PID with different lstart is reclaimed");

    // Process gone completely -> reclaimed by third.
    procs.delete(2002);
    procs.set(2003, "Tue Jan 02 12:10:00 2026");
    const third = new BotLockManager({ pid: 2003, instanceId: "i3", alive, startOf });
    assert.equal(third.acquire(lockPath).ok, true, "dead PID lock is reclaimed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("corrupt lock file is respected within grace window and reclaimed once stale", () => {
  const dir = makeTempDir();
  try {
    const lockPath = join(dir, ".lock");
    writeFileSync(lockPath, "{half-written", "utf8");
    const baseNow = Date.now();
    const mgr = new BotLockManager({
      pid: 3001,
      instanceId: "i3",
      alive: () => true,
      startOf: () => ({ kind: "started", at: "Wed Jan 03 00:00:00 2026" }),
      now: () => baseNow,
    });
    assert.equal(mgr.acquire(lockPath).ok, false, "fresh corrupt file respected during grace window");
    assert.equal(mgr.inspect(lockPath).locked, true, "fresh corrupt file inspects as locked");
    assert.equal(mgr.heldByOther(lockPath).held, true);

    // Backdate mtime past grace window: both inspect/heldByOther and acquire treat it as stale/reclaimable.
    const oldSec = (baseNow - CORRUPT_LOCK_GRACE_MS - 1000) / 1000;
    utimesSync(lockPath, oldSec, oldSec);
    const staleInspect = mgr.inspect(lockPath);
    assert.equal(staleInspect.locked, false, "stale corrupt file must not permanently wedge inspect()");
    assert.equal(staleInspect.stale, true);
    assert.equal(mgr.heldByOther(lockPath).held, false, "stale corrupt file must not wedge heldByOther()");
    assert.equal(mgr.acquire(lockPath).ok, true, "stale corrupt file reclaimed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("protocol property: randomized acquire/release/crash/PID-reuse sequences preserve single-owner invariant", () => {
  const dir = makeTempDir();
  try {
    const lockPath = join(dir, ".lock");
    const procs = new Map<number, string>();
    const alive = (pid: number) => procs.has(pid);
    const startOf = (pid: number): StartReading => {
      const at = procs.get(pid);
      return at ? { kind: "started", at } : { kind: "gone" };
    };

    const actors = [1, 2, 3, 4].map((n) => {
      const pid = 4000 + n;
      const start = `2026-01-0${n} 00:00:00`;
      procs.set(pid, start);
      return {
        pid,
        mgr: new BotLockManager({ pid, instanceId: `actor-${n}`, alive, startOf }),
        believesOwned: false,
      };
    });

    // Deterministic PRNG for reproducible protocol exploration (PG-3).
    let seed = 0x51a7b07;
    const nextInt = (max: number) => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed % max;
    };

    for (let step = 0; step < 250; step++) {
      const idx = nextInt(actors.length);
      const actor = actors[idx]!;
      const op = nextInt(4);

      if (op === 0 || op === 1) {
        // Ensure actor process is alive before attempting acquire.
        if (!procs.has(actor.pid)) {
          procs.set(actor.pid, `2026-02-01 00:${String(step % 60).padStart(2, "0")}:00`);
          actor.mgr = new BotLockManager({ pid: actor.pid, instanceId: `actor-${idx}-s${step}`, alive, startOf });
          actor.believesOwned = false;
        }
        const res = actor.mgr.acquire(lockPath);
        if (res.ok) {
          // Verify no other live actor believes it owns the lock.
          for (const other of actors) {
            if (other !== actor && procs.has(other.pid)) {
              assert.equal(other.believesOwned, false, `step ${step}: two live actors both claim ownership`);
            }
          }
          actor.believesOwned = true;
        }
      } else if (op === 2) {
        // Voluntary release.
        const released = actor.mgr.release(lockPath);
        if (actor.believesOwned && procs.has(actor.pid)) {
          assert.equal(released, true, `step ${step}: live owner must successfully release`);
          actor.believesOwned = false;
        }
      } else {
        // Crash (process dies without releasing lock).
        procs.delete(actor.pid);
        actor.believesOwned = false;
      }

      // Global invariant check: at most one live actor owns the lock, and disk matches it.
      const liveOwners = actors.filter((a) => a.believesOwned && procs.has(a.pid));
      assert.ok(liveOwners.length <= 1, `step ${step}: single-owner invariant violated`);
      if (liveOwners.length === 1) {
        const disk = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number; instanceId: string };
        assert.equal(disk.pid, liveOwners[0]!.mgr.self.pid);
        assert.equal(disk.instanceId, liveOwners[0]!.mgr.self.instanceId);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Invariant (docs/adr/20261208-hand-off-live-bot-workers-across-reload.md): atomic same-PID
// lock rename transfers ownership across reload with zero unlocked gap for competing openers.
test("transferFrom atomically transfers a live same-PID lock to the reloaded instance while refusing foreign owners", () => {
  const dir = makeTempDir();
  try {
    const lockPath = join(dir, ".lock");
    const procs = new Map<number, string>([
      [5001, "Mon Jan 05 00:00:00 2026"],
      [5002, "Mon Jan 05 00:01:00 2026"],
    ]);
    const alive = (pid: number) => procs.has(pid);
    const startOf = (pid: number): StartReading => {
      const at = procs.get(pid);
      return at ? { kind: "started", at } : { kind: "gone" };
    };

    const prev = new BotLockManager({ pid: 5001, instanceId: "reload-prev", alive, startOf });
    const next = new BotLockManager({ pid: 5001, instanceId: "reload-next", alive, startOf });
    const rivalSamePid = new BotLockManager({ pid: 5001, instanceId: "rival-same-pid", alive, startOf });
    const foreignPid = new BotLockManager({ pid: 5002, instanceId: "foreign-pid", alive, startOf });

    assert.equal(prev.acquire(lockPath).ok, true);

    // Competing same-PID and foreign-PID instances cannot steal lock or hijack transfer.
    assert.equal(rivalSamePid.acquire(lockPath).ok, false);
    assert.equal(rivalSamePid.transferFrom(lockPath, "wrong-instance-id").ok, false);
    assert.equal(foreignPid.transferFrom(lockPath, prev.self.instanceId).ok, false);

    // Legitimate reload successor transfers atomically without releasing lockPath.
    const transferred = next.transferFrom(lockPath, prev.self.instanceId);
    assert.equal(transferred.ok, true);
    const diskAfter = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number; instanceId: string };
    assert.equal(diskAfter.pid, 5001);
    assert.equal(diskAfter.instanceId, "reload-next");

    // Old instance can no longer release the transferred lock, and rivals stay locked out.
    assert.equal(prev.release(lockPath), false);
    assert.equal(rivalSamePid.acquire(lockPath).ok, false);

    // Missing or dead-PID lock falls back cleanly to normal acquire.
    assert.equal(next.release(lockPath), true);
    const acquiredMissing = rivalSamePid.transferFrom(lockPath, "nonexistent");
    assert.equal(acquiredMissing.ok, true);
    assert.equal(rivalSamePid.release(lockPath), true);

    // Dead PID lock is reclaimed cleanly via transferFrom fallback.
    assert.equal(foreignPid.acquire(lockPath).ok, true);
    procs.delete(5002);
    assert.equal(next.transferFrom(lockPath, "reload-prev").ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
