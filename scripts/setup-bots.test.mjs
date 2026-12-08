import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildSnapshot,
  detectEvents,
  parsePrTarget,
  run as runPrWatch,
} from "../setup/bots/pr-watch.mjs";
import {
  buildHeadlessPiArgs,
  buildTriageAttempts,
  extractAssistantFromPiJsonLines,
  resolveBotsRoot,
  runPiFlashJson,
} from "../setup/bots/slack-core.mjs";
import { run as runInbox } from "../setup/bots/slack-inbox.mjs";
import { run as runSelfDm } from "../setup/bots/slack-self-dm.mjs";
import {
  activateTakeover,
  classifyOwnerCommand,
  listActiveTakeovers,
  parseOwnerWakePhrase,
  stopTakeover,
} from "../setup/bots/slack-takeover.mjs";

const SYNTHETIC_BOTS = [
  { id: "chief-of-staff", name: "Chief of Staff", role: "General coordination" },
  { id: "backend-ops", name: "Backend Ops", role: "API services and deploys" },
];

function makePr(overrides = {}) {
  return {
    number: 42,
    title: "feat: improve queue retry logic",
    state: "OPEN",
    reviewDecision: "REVIEW_REQUIRED",
    mergeable: "MERGEABLE",
    mergeStateStatus: "BLOCKED",
    headRefOid: "abcdef1234567890",
    baseRefName: "main",
    url: "https://github.com/example-org/example-repo/pull/42",
    latestReviews: [],
    statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
    ...overrides,
  };
}

test("slack-core: buildHeadlessPiArgs always passes --no-extensions and supports fallbackModels + stopReason=error", async () => {
  const argsNoExts = buildHeadlessPiArgs({
    sysPrompt: "route",
    userPrompt: "msg",
    model: "google/gemini-2.5-flash",
    thinking: "off",
    extraExts: [],
  });
  assert.ok(argsNoExts.includes("--no-extensions"), "headless triage must pass --no-extensions even when extraExtensions is empty");
  assert.equal(argsNoExts.includes("-e"), false);
  assert.ok(argsNoExts.includes("--model"));
  assert.equal(argsNoExts[argsNoExts.indexOf("--model") + 1], "google/gemini-2.5-flash");

  const argsWithExts = buildHeadlessPiArgs({
    sysPrompt: "route",
    userPrompt: "msg",
    model: "openai/gpt-5-mini",
    thinking: "low",
    extraExts: ["/opt/custom-ext.js"],
  });
  assert.ok(argsWithExts.includes("--no-extensions"));
  assert.equal(argsWithExts[argsWithExts.indexOf("-e") + 1], "/opt/custom-ext.js");

  const attempts = buildTriageAttempts({
    model: "google/gemini-2.5-flash",
    thinking: "off",
    fallbackModels: [
      "openai/gpt-5-mini",
      { model: "anthropic/claude-haiku-4-5", thinking: "low" },
      "google/gemini-2.5-flash",
    ],
  });
  assert.deepEqual(attempts, [
    { model: "google/gemini-2.5-flash", thinking: "off" },
    { model: "openai/gpt-5-mini", thinking: "off" },
    { model: "anthropic/claude-haiku-4-5", thinking: "low" },
  ]);

  assert.throws(
    () =>
      extractAssistantFromPiJsonLines(
        JSON.stringify({
          type: "message_end",
          message: { role: "assistant", stopReason: "error", errorMessage: "rate limited", content: [] },
        }),
      ),
    /rate limited/,
  );

  const tried = [];
  const res = await runPiFlashJson({
    sysPrompt: "sys",
    userPrompt: "usr",
    config: {
      triage: {
        model: "google/gemini-2.5-flash",
        thinking: "off",
        fallbackModels: ["openai/gpt-5-mini"],
      },
    },
    invoke: async ({ model }) => {
      tried.push(model);
      if (model === "google/gemini-2.5-flash") throw new Error("429 quota");
      return { text: '{"decisions":[]}', usage: null, model };
    },
  });
  assert.deepEqual(tried, ["google/gemini-2.5-flash", "openai/gpt-5-mini"]);
  assert.equal(res.model, "openai/gpt-5-mini");
  assert.equal(resolveBotsRoot({ bot: { dir: "/tmp/custom-agent/bots/ops" } }), "/tmp/custom-agent/bots");
});

test("slack-takeover: wake phrases, read-only vs takeover vs stop classification, and scoped 24h rule/watch/mute lifecycle", () => {
  assert.deepEqual(parseOwnerWakePhrase("hey, backend ops check logs", SYNTHETIC_BOTS), {
    matched: true,
    explicitBotId: "backend-ops",
    body: "check logs",
  });
  assert.equal(parseOwnerWakePhrase("🤖 hey bot handle this", SYNTHETIC_BOTS), null);

  const link = "https://example.slack.com/archives/C555/p1796660223858719?thread_ts=1796201446.670349";
  assert.equal(classifyOwnerCommand(`summarize ${link}`, { inSelfDm: true }).kind, "chat");
  assert.equal(classifyOwnerCommand(`handle ${link}`, { inSelfDm: true }).kind, "takeover");
  assert.equal(classifyOwnerCommand("stop all", { inSelfDm: true }).stopAll, true);
  assert.equal(classifyOwnerCommand("answer Alice", { inSelfDm: false }).kind, "takeover");
  assert.equal(classifyOwnerCommand("stop", { inSelfDm: false }).kind, "stop");

  const dir = mkdtempSync(join(tmpdir(), "pi-setup-takeover-"));
  try {
    mkdirSync(join(dir, "_shared"), { recursive: true });
    mkdirSync(join(dir, "backend-ops"), { recursive: true });
    writeFileSync(join(dir, "backend-ops", "bot.json"), JSON.stringify({ id: "backend-ops", name: "Backend Ops", role: "Ops" }));

    const nowMs = Date.parse("2026-12-08T10:00:00Z");
    const act = activateTakeover({
      botsRoot: dir,
      targetBotId: "backend-ops",
      channelId: "C555",
      threadTs: "1796201446.670349",
      link,
      note: "answer rollout questions",
      nowMs,
    });
    assert.equal(act.match, '*"thread_ts":"1796201446.670349"*');
    assert.equal(listActiveTakeovers(dir, nowMs + 1000).length, 1);
    assert.equal(listActiveTakeovers(dir, nowMs + 25 * 3600 * 1000).length, 0);

    const stopped = stopTakeover({ botsRoot: dir, channelId: "C555", threadTs: "1796201446.670349", nowMs });
    assert.equal(stopped.removedRules.length, 1);
    assert.equal(stopped.removedWatches.length, 1);
    assert.equal(stopped.muted, true);
    assert.equal(JSON.parse(readFileSync(join(dir, "_shared", "slack-muted.json"), "utf8")).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slack-self-dm & slack-inbox: manual run_now bypasses cooldown, self-DM takeover/stop & bot_post TTL work, and colleagues cannot spoof", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-setup-slack-e2e-"));
  try {
    mkdirSync(join(dir, "_shared"), { recursive: true });
    mkdirSync(join(dir, "chief-of-staff"), { recursive: true });
    mkdirSync(join(dir, "backend-ops"), { recursive: true });
    writeFileSync(join(dir, "chief-of-staff", "bot.json"), JSON.stringify({ id: "chief-of-staff", name: "Chief of Staff", role: "General" }));
    writeFileSync(join(dir, "backend-ops", "bot.json"), JSON.stringify({ id: "backend-ops", name: "Backend Ops", role: "API" }));
    writeFileSync(join(dir, "backend-ops", ".lock"), JSON.stringify({ pid: process.pid, instanceId: "ops-live" }));
    writeFileSync(
      join(dir, "_shared", "slack-inbox.config.json"),
      JSON.stringify({
        ownerUserId: "U111",
        ownerName: "Owner",
        workspaceUrl: "https://example.slack.com",
        selfDmChannelId: "D111",
        minPollIntervalMs: 600_000,
        selfDmMinPollIntervalMs: 600_000,
        usernotedEnabled: false,
        settleWindowMs: 0,
        defaultBotId: "chief-of-staff",
        triage: { enabled: false },
      }),
    );

    const sentSlack = [];
    const emittedSelfDm = [];
    let dmRaw = JSON.stringify({
      messages: `Channel: DM (D111)\n\n=== Message from Owner (U111) at 10:00 ===\nMessage TS: 1796670000.000001\n> baseline`,
    });
    let threadRaw = "";

    const t0 = Date.parse("2026-12-08T10:00:00Z");
    const makeSelfDmCtx = (overrides = {}) => ({
      bot: { id: "chief-of-staff", name: "Chief of Staff", dir: join(dir, "chief-of-staff") },
      state: {},
      saveState: async () => {},
      emit: (m) => emittedSelfDm.push(m),
      now: () => t0,
      mcp: {
        call: async (tool, args) => {
          if (tool === "slack_send_message") {
            sentSlack.push(args);
            return JSON.stringify({ message_link: "https://example.slack.com/ack" });
          }
          if (tool === "slack_read_channel") return dmRaw;
          if (tool === "slack_read_thread") return threadRaw;
          return "";
        },
      },
      ...overrides,
    });

    // 1. Cold baseline derives botsRoot from ctx.bot.dir
    await runSelfDm(makeSelfDmCtx());

    // 2. Owner forwards link within cooldown: manual:true bypasses selfDmMinPollIntervalMs!
    dmRaw = JSON.stringify({
      messages: `Channel: DM (D111)\n\n=== Message from Owner (U111) at 10:01 ===\nMessage TS: 1796670060.000001\n> hey, backend-ops handle https://example.slack.com/archives/C555/p1796660223858719?thread_ts=1796201446.670349`,
    });
    await runSelfDm(makeSelfDmCtx({ manual: true, now: () => t0 + 1000 }));
    assert.equal(readdirSync(join(dir, "backend-ops", "inbox")).length, 1);
    assert.equal(listActiveTakeovers(dir, t0 + 2000).length, 1);

    // 3. Owner replies plain "stop" -> deterministic revoke + mute with zero extra bot wakes
    dmRaw = JSON.stringify({
      messages: `Channel: DM (D111)\n\n=== Message from Owner (U111) at 10:01 ===\nMessage TS: 1796670060.000001\n> hey, backend-ops handle...\nThread: 2 replies (latest: 10:02)`,
    });
    threadRaw = JSON.stringify({
      messages: `=== THREAD PARENT MESSAGE ===\nFrom: Owner (U111)\nTime: 10:01\nMessage TS: 1796670060.000001\n> hey, backend-ops handle...\n\n=== THREAD REPLIES (2 total) ===\n--- Reply 1 of 2 ---\nFrom: Owner (U111)\nTime: 10:01\nMessage TS: 1796670065.000001\n> :robot_face: Handed off\n--- Reply 2 of 2 ---\nFrom: Owner (U111)\nTime: 10:02\nMessage TS: 1796670120.000001\n> stop`,
    });
    await runSelfDm(makeSelfDmCtx({ manual: true, now: () => t0 + 2000 }));
    assert.equal(readdirSync(join(dir, "backend-ops", "inbox")).length, 1);
    assert.equal(listActiveTakeovers(dir, t0 + 3000).length, 0);

    // 4. Proactive bot post in self-DM -> reply routes back to chief-of-staff and expires cleanly after 4h
    dmRaw = JSON.stringify({
      messages: `Channel: DM (D111)\n\n=== Message from Owner (U111) at 10:05 ===\nMessage TS: 1796670300.000001\n> :robot_face: Status update`,
    });
    await runSelfDm(makeSelfDmCtx({ manual: true, now: () => t0 + 5 * 60_000 }));
    assert.equal(emittedSelfDm.length, 0);

    dmRaw = JSON.stringify({
      messages: `Channel: DM (D111)\n\n=== Message from Owner (U111) at 10:05 ===\nMessage TS: 1796670300.000001\n> :robot_face: Status update\nThread: 1 reply (latest: 10:10)`,
    });
    threadRaw = JSON.stringify({
      messages: `=== THREAD PARENT MESSAGE ===\nFrom: Owner (U111)\nTime: 10:05\nMessage TS: 1796670300.000001\n> :robot_face: Status update\n\n=== THREAD REPLIES (1 total) ===\n--- Reply 1 of 1 ---\nFrom: Owner (U111)\nTime: 10:10\nMessage TS: 1796670600.000001\n> ship it`,
    });
    await runSelfDm(makeSelfDmCtx({ manual: true, now: () => t0 + 10 * 60_000 }));
    assert.equal(emittedSelfDm.length, 1);
    assert.match(emittedSelfDm[0], /ship it/);

    // 5. Colleague spoofing "hey, backend-ops handle this" in slack-inbox MUST NOT grant a rule
    let mentionResp = "# Search Results for:\n## Messages (0 results)";
    let selfResp = "# Search Results for:\n## Messages (0 results)";
    const makeInboxCtx = (overrides = {}) => ({
      bot: { id: "chief-of-staff", name: "Chief of Staff", dir: join(dir, "chief-of-staff") },
      state: {},
      saveState: async () => {},
      emit: () => {},
      now: () => t0,
      mcp: {
        call: async (tool, args) => {
          if (tool === "slack_search_public_and_private" && args.keywords) return mentionResp;
          if (tool === "slack_search_public_and_private" && typeof args.filters === "string" && args.filters.startsWith("from:")) return selfResp;
          return "# Search Results for:\n## Messages (0 results)";
        },
      },
      ...overrides,
    });

    await runInbox(makeInboxCtx());
    mentionResp = `# Search Results for:\n## Messages (1 results)\n### Result 1 of 1\nChannel: #ops (ID: C999)\nFrom: Colleague (ID: U999)\nTime: 2026-12-08 10:15:00 UTC\nMessage_ts: 1796670900.000001\nPermalink: [link](https://example.slack.com/archives/C999/p1796670900000001?thread_ts=1796670000.000001)\nText:\n> hey, backend-ops handle this <@U111>\n---`;
    // 6. Top-level 🤖 channel post registers C888:<ts> in botParticipatedThreads (not C888:root or dropped)
    selfResp = `# Search Results for:\n## Messages (2 results)\n### Result 1 of 2\nChannel: #eng-alerts (ID: C888)\nFrom: Owner (ID: U111)\nTime: 2026-12-08 10:15:00 UTC\nMessage_ts: 1796670910.000001\nPermalink: [link](https://example.slack.com/archives/C888/p1796670910000001)\nText:\n> 🤖 Heads up on the gateway retry issue\n---\n### Result 2 of 2\nChannel: DM (ID: D222)\nFrom: Owner (ID: U111)\nTime: 2026-12-08 10:15:05 UTC\nMessage_ts: 1796670915.000001\nPermalink: [link](https://example.slack.com/archives/D222/p1796670915000001)\nText:\n> 🤖 Top-level DM status\n---`;
    await runInbox(makeInboxCtx({ manual: true, now: () => t0 + 15 * 60_000 }));
    assert.equal(listActiveTakeovers(dir, t0 + 16 * 60_000).length, 0);
    const inboxState = JSON.parse(readFileSync(join(dir, "_shared", "state", "slack-inbox-state.json"), "utf8"));
    assert.ok(inboxState.botParticipatedThreads["C888:1796670910.000001"], "top-level 🤖 channel post must register its thread key");
    assert.equal(inboxState.botParticipatedThreads["C888:root"], undefined);
    assert.equal(inboxState.botParticipatedThreads["D222:1796670915.000001"], undefined, "top-level DM should not fabricate a thread key");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pr-watch: parses targets, detects transitions, preserves concurrent additions on auto-unsubscribe, and removes expired watches", async () => {
  assert.deepEqual(parsePrTarget({ url: "https://github.com/example-org/example-repo/pull/42" }), {
    id: "example-org/example-repo#42",
    key: "example-org/example-repo#42",
    repo: "example-org/example-repo",
    number: 42,
    url: "https://github.com/example-org/example-repo/pull/42",
  });

  const prev = buildSnapshot(
    makePr({ statusCheckRollup: [{ __typename: "CheckRun", status: "IN_PROGRESS", conclusion: null }] }),
  );
  assert.ok(
    detectEvents(
      prev,
      buildSnapshot(makePr({ statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] })),
    ).includes("ci_green"),
  );
  assert.ok(
    detectEvents(
      prev,
      buildSnapshot(makePr({ statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" }] })),
    ).includes("ci_failed"),
  );

  const dir = mkdtempSync(join(tmpdir(), "pi-setup-pr-watch-"));
  try {
    const watchesPath = join(dir, "pr-watches.json");
    writeFileSync(
      watchesPath,
      JSON.stringify([
        {
          id: "pr-42",
          url: "https://github.com/example-org/example-repo/pull/42",
          autoUnsubscribeOn: ["approved", "merged", "closed"],
        },
        {
          id: "pr-expired",
          url: "https://github.com/example-org/example-repo/pull/99",
          expiresAt: "2026-12-01T00:00:00Z",
        },
      ]),
    );

    let state = {};
    const emitted = [];
    const ctx = {
      bot: { id: "ops", dir },
      get state() {
        return state;
      },
      async saveState(next) {
        state = next;
      },
      emit(msg) {
        emitted.push(msg);
      },
      signal: new AbortController().signal,
    };

    const nowMs = Date.parse("2026-12-08T10:00:00Z");
    await runPrWatch(ctx, { fetchPr: async () => makePr(), nowMs });
    assert.equal(emitted.length, 1);
    assert.match(emitted[0], /Auto-removed 1 expired PR watch/);

    await runPrWatch(ctx, {
      fetchPr: async () => {
        // Simulate concurrent addition while fetch is in flight
        writeFileSync(
          watchesPath,
          JSON.stringify([
            { id: "pr-42", url: "https://github.com/example-org/example-repo/pull/42", autoUnsubscribeOn: ["approved", "merged", "closed"] },
            { id: "pr-77", repo: "example-org/other-repo", number: 77 },
          ]),
        );
        return makePr({
          reviewDecision: "APPROVED",
          mergeStateStatus: "CLEAN",
          latestReviews: [{ author: { login: "alice" }, state: "APPROVED" }],
        });
      },
      nowMs: nowMs + 60_000,
    });
    assert.equal(emitted.length, 2);
    assert.match(emitted[1], /approved.*auto-unsubscribed/);
    assert.deepEqual(
      JSON.parse(readFileSync(watchesPath, "utf8")).map((w) => w.id),
      ["pr-77"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setup/bots/triggers.example.json holds valid shared trigger entries referencing existing sibling .mjs templates", () => {
  const setupBotsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "setup", "bots");
  const triggersPath = join(setupBotsDir, "triggers.example.json");
  assert.equal(existsSync(triggersPath), true, "setup/bots/triggers.example.json must exist");

  const entries = JSON.parse(readFileSync(triggersPath, "utf8"));
  assert.ok(Array.isArray(entries) && entries.length >= 5);
  const seen = new Set();
  for (const entry of entries) {
    assert.equal(typeof entry.id, "string");
    assert.equal(seen.has(entry.id), false, `duplicate trigger id ${entry.id}`);
    seen.add(entry.id);
    assert.equal(entry.kind, "script");
    assert.equal(typeof entry.scriptPath, "string");
    assert.equal(entry.scriptPath.startsWith("/"), false, "portable shared trigger template uses relative scriptPath");
    assert.equal(
      existsSync(join(setupBotsDir, entry.scriptPath)),
      true,
      `referenced template script ${entry.scriptPath} must exist under setup/bots/`,
    );
  }
  const exampleJsonFiles = readdirSync(setupBotsDir)
    .filter((f) => f.endsWith(".example.json"))
    .sort();
  assert.deepEqual(exampleJsonFiles, [
    "rules.example.json",
    "slack-inbox.config.example.json",
    "slack-muted.example.json",
    "triggers.example.json",
  ]);
});
