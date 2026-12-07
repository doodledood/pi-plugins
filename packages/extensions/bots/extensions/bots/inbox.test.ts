import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { InboxWatcher, sendInboxMessage } from "./inbox.ts";
import { BotLockManager } from "./locks.ts";
import { BotStore } from "./store.ts";

test("protocol property: concurrent inbox watchers never double-deliver and preserve chronological order", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-inbox-prop-"));
  try {
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const store = new BotStore(agentDir);
    const locks = new BotLockManager({
      pid: 6001,
      instanceId: "i1",
      alive: () => true,
      startOf: () => ({ kind: "started", at: "Mon Jan 01 00:00:00 2026" }),
    });
    store.createBot({ id: "receiver", name: "Receiver", role: "Receives messages", cwd });
    const inboxDir = store.botPaths("receiver").inboxDir;

    // Drop 30 messages with strictly increasing timestamps.
    let clock = 1_700_000_000_000;
    for (let i = 0; i < 30; i++) {
      clock += 10;
      sendInboxMessage(
        store,
        locks,
        {
          to: "receiver",
          message: `msg-${i}`,
          sender: { fromKind: "bot", fromId: "sender", fromName: "Sender" },
        },
        () => clock,
      );
    }

    const seen: string[] = [];
    // Two competing watchers draining the same inboxDir (simulates overlapping fs.watch + poll or contention).
    const w1 = new InboxWatcher(inboxDir, (_text, env) => seen.push(env.message), { instanceId: "w1", pollMs: 60_000 });
    const w2 = new InboxWatcher(inboxDir, (_text, env) => seen.push(env.message), { instanceId: "w2", pollMs: 60_000 });

    const c1 = w1.drain();
    const c2 = w2.drain();
    w1.stop();
    w2.stop();

    assert.equal(c1 + c2, 30, "every envelope delivered exactly once across watchers");
    assert.equal(new Set(seen).size, 30, "zero duplicate deliveries");
    assert.deepEqual(
      seen,
      Array.from({ length: 30 }, (_, i) => `msg-${i}`),
      "envelopes delivered in exact chronological order",
    );
    assert.deepEqual(readdirSync(inboxDir), [], "delivered envelopes are cleaned up (bounded inbox)");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
