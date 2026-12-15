import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  evaluatePolicy,
  findRuleInsertIndex,
  findShadowedUnscopedGuardrails,
  formatMcpToolName,
  globMatch,
  globsOverlap,
  isForkPolicyWidening,
  isProtectedRulesPath,
  isRuleMutationWidening,
  loadEffectivePolicy,
  mcpToolCandidates,
  toolPatternsOverlap,
} from "./rules.ts";
import { BotStore } from "./store.ts";

test("globMatch handles exact, *, ?, and regex special characters safely", () => {
  assert.equal(globMatch("*", "anything"), true);
  assert.equal(globMatch("bash", "bash"), true);
  assert.equal(globMatch("bash", "bash2"), false);
  assert.equal(globMatch("mcp:slack/*", "mcp:slack/slack_send_message"), true);
  assert.equal(globMatch("mcp:slack/*", "mcp:github/list_prs"), false);
  assert.equal(globMatch("git status*", "git status --short"), true);
  assert.equal(globMatch("a.b+c(1)?", "a.b+c(1)x"), true);
  assert.equal(globMatch("a.b+c(1)?", "axb+c(1)x"), false);

  assert.equal(globsOverlap("mcp:slack/slack_send_message", "*slack_send_message*"), true);
  assert.equal(globsOverlap("mcp:slack/*", "*slack_send_message"), true);
  assert.equal(globsOverlap("mcp:slack/*", "mcp:github/*"), false);
  assert.equal(globsOverlap("*a", "*b"), false);
  assert.equal(globsOverlap("a?c", "ab?"), true);
  assert.equal(globsOverlap("a?c", "a*d"), false);

  assert.equal(toolPatternsOverlap("mcp:slack/slack_send_message", "slack_send_message"), true);
  assert.equal(toolPatternsOverlap("mcp:slack/slack_send_message", "mcp__slack__slack_send_message"), true);
  assert.equal(toolPatternsOverlap("mcp:slack/*", "bash"), false, "wildcard MCP tool must not falsely overlap unrelated built-in tool");
  assert.equal(toolPatternsOverlap("mcp:slack/*", "mcp:github/create_pr"), false, "wildcard MCP server must not falsely overlap another MCP server");
  assert.equal(
    findRuleInsertIndex(
      [
        { id: "deny-bash", tool: "bash", match: "*rm -rf*", effect: "deny" },
        { id: "ask-slack", tool: "*slack_send_message*", effect: "ask" },
      ],
      { id: "allow-slack", tool: "mcp:slack/slack_send_message", effect: "allow" },
    ),
    0,
    "unrelated tool's scoped deny rule must not push unscoped allow past its own tool's unscoped ask rule",
  );
});

test("rule precedence: bot rules > shared rules > defaultEffect (allow/ask/deny)", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-rules-"));
  try {
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const store = new BotStore(agentDir);
    store.createBot({ id: "ops", name: "Ops", role: "Ops", cwd });

    store.writeSharedRules({
      schemaVersion: 1,
      defaultEffect: "deny",
      allowSelfRuleEdit: false,
      rules: [
        { id: "s1", tool: "read", effect: "allow" },
        { id: "s2", tool: "mcp:slack/*", effect: "ask" },
      ],
    });
    store.writeBotRules("ops", {
      schemaVersion: 1,
      rules: [{ id: "b1", tool: "mcp:slack/slack_read_channel", effect: "allow" }],
    });

    const policy = loadEffectivePolicy(store, "ops");
    assert.equal(policy.defaultEffect, "deny");
    assert.equal(policy.allowSelfRuleEdit, false);

    // Bot rule overrides shared glob.
    const r1 = evaluatePolicy(policy, mcpToolCandidates("slack", "slack_read_channel"), {});
    assert.equal(r1.effect, "allow");
    assert.equal(r1.source, "bot");

    // Shared glob matches other slack tools.
    const r2 = evaluatePolicy(policy, mcpToolCandidates("slack", "slack_send_message"), {});
    assert.equal(r2.effect, "ask");
    assert.equal(r2.source, "shared");

    // Unmatched tool falls back to defaultEffect = deny.
    const r3 = evaluatePolicy(policy, ["bash"], { command: "rm -rf /" });
    assert.equal(r3.effect, "deny");
    assert.equal(r3.source, "default");

    // Argument match glob on bash command.
    store.writeBotRules("ops", {
      schemaVersion: 1,
      defaultEffect: "ask",
      rules: [{ id: "b-git", tool: "bash", match: "git status*", effect: "allow" }],
    });
    const p2 = loadEffectivePolicy(store, "ops");
    assert.equal(evaluatePolicy(p2, ["bash"], { command: "git status -sb" }).effect, "allow");
    assert.equal(evaluatePolicy(p2, ["bash"], { command: "rm -rf tmp" }).effect, "ask");

    // Path-scoped write rule matches ONLY path, never file content!
    store.writeBotRules("ops", {
      schemaVersion: 1,
      defaultEffect: "deny",
      rules: [{ id: "b-docs", tool: "write", match: "*docs/*", effect: "allow" }],
    });
    const pWrite = loadEffectivePolicy(store, "ops");
    assert.equal(evaluatePolicy(pWrite, ["write"], { path: "/repo/docs/guide.md", content: "ok" }).effect, "allow");
    assert.equal(
      evaluatePolicy(pWrite, ["write"], { path: "/etc/hosts", content: "mentions docs/guide.md" }).effect,
      "deny",
      "file content must never bypass a path-scoped write rule",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("widening classification and protected rules.json path detection", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-rules-widen-"));
  try {
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const store = new BotStore(agentDir);
    store.createBot({ id: "ops", name: "Ops", role: "Ops", cwd });
    store.writeSharedRules({
      schemaVersion: 1,
      defaultEffect: "ask",
      allowSelfRuleEdit: false,
      rules: [{ id: "deny-bash", tool: "bash", effect: "deny" }],
    });

    const policy = loadEffectivePolicy(store, "ops");
    assert.equal(isRuleMutationWidening(policy, { kind: "add", rule: { id: "a1", tool: "bash", effect: "allow" } }), true);
    assert.equal(isRuleMutationWidening(policy, { kind: "add", rule: { id: "a2", tool: "bash", effect: "ask" } }), true, "ask over deny widens");
    assert.equal(isRuleMutationWidening(policy, { kind: "add", rule: { id: "a-wild", tool: "*", effect: "ask" } }), true, "wildcard ask over deny widens");
    assert.equal(isRuleMutationWidening(policy, { kind: "add", rule: { id: "a3", tool: "write", effect: "deny" } }), false, "adding deny narrows");

    // Arg-scoped deny rule under defaultEffect=allow: prepending ask for same tool widens!
    store.writeSharedRules({
      schemaVersion: 1,
      defaultEffect: "allow",
      allowSelfRuleEdit: false,
      rules: [{ id: "deny-rm", tool: "bash", match: "*rm -rf*", effect: "deny" }],
    });
    const pArgDeny = loadEffectivePolicy(store, "ops");
    assert.equal(isRuleMutationWidening(pArgDeny, { kind: "add", rule: { id: "a-ask-bash", tool: "bash", effect: "ask" } }), true, "prepending ask ahead of arg-scoped deny widens");
    assert.equal(isRuleMutationWidening(policy, { kind: "remove", removedRule: { id: "deny-bash", tool: "bash", effect: "deny" } }), true);
    assert.equal(isRuleMutationWidening(policy, { kind: "remove", removedRule: { id: "allow-read", tool: "read", effect: "allow" } }), false);
    assert.equal(isRuleMutationWidening(policy, { kind: "set_policy", nextDefaultEffect: "allow" }), true);
    assert.equal(isRuleMutationWidening(policy, { kind: "set_policy", nextDefaultEffect: "deny" }), false);
    assert.equal(isRuleMutationWidening(policy, { kind: "set_policy", nextAllowSelfRuleEdit: true }), true);

    assert.equal(isProtectedRulesPath(agentDir, join(agentDir, "bots", "_shared", "rules.json"), cwd), true);
    assert.equal(isProtectedRulesPath(agentDir, join(agentDir, "bots", "ops", "rules.json"), cwd), true);
    assert.equal(isProtectedRulesPath(agentDir, join(agentDir, "bots", "uncreated-bot", "rules.json"), cwd), true, "multi-level uncreated bot path still detected under symlinked roots");
    assert.equal(isProtectedRulesPath(agentDir, join(agentDir, "bots", "ops", "MEMORY.md"), cwd), false);
    assert.equal(isProtectedRulesPath(agentDir, join(cwd, "rules.json"), cwd), false);
    assert.equal(formatMcpToolName("slack", "slack_read_channel"), "mcp:slack/slack_read_channel");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("temporary rules with expiresAt stop matching after expiry, reject invalid dates, and auto-prune on write", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-rules-expiry-"));
  try {
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const store = new BotStore(agentDir);
    store.createBot({ id: "ops", name: "Ops", role: "Ops", cwd });
    store.writeSharedRules({
      schemaVersion: 1,
      defaultEffect: "allow",
      allowSelfRuleEdit: false,
      rules: [{ id: "ask-slack", tool: "*slack_send_message*", effect: "ask" }],
    });

    const t0 = Date.parse("2026-12-07T20:00:00Z");
    const exp = "2026-12-08T20:00:00Z";
    const tAfter = Date.parse("2026-12-08T20:00:01Z");

    assert.throws(
      () => store.addRule("bot", "ops", { id: "bad", tool: "*slack_send_message", effect: "allow", expiresAt: "not-a-date" }),
      /Invalid expiresAt/,
    );

    store.addRule(
      "bot",
      "ops",
      {
        id: "opt-in-thread",
        tool: "*slack_send_message",
        match: '*"thread_ts":"1796201446.670349"*',
        effect: "allow",
        expiresAt: exp,
        note: "24h thread Q&A opt-in",
      },
      t0,
    );

    const policy = loadEffectivePolicy(store, "ops");
    const args = { channel_id: "C0CNPRALM26", thread_ts: "1796201446.670349", message: "🤖 answer" };

    // Active before expiry -> matches bot allow rule
    assert.equal(
      evaluatePolicy(policy, ["mcp:slack/slack_send_message", "slack_send_message"], args, t0 + 60_000).effect,
      "allow",
    );
    // Other threads still hit shared ask gate
    assert.equal(
      evaluatePolicy(policy, ["mcp:slack/slack_send_message"], { channel_id: "C0CNPRALM26", thread_ts: "9999999999.000000" }, t0 + 60_000).effect,
      "ask",
    );
    // Past expiry -> falls through to shared ask gate!
    assert.equal(
      evaluatePolicy(policy, ["mcp:slack/slack_send_message", "slack_send_message"], args, tAfter).effect,
      "ask",
    );

    // Subsequent addRule prunes expired rules from disk automatically
    store.addRule("bot", "ops", { id: "newer", tool: "read", effect: "allow" }, tAfter);
    const remaining = store.readBotRules("ops").rules;
    assert.deepEqual(
      remaining.map((r) => r.id),
      ["newer"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unscoped allow never shadows stricter match-scoped ask/deny rules (same scope, cross-scope, hand-ordered, and MCP aliases)", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-rules-shadow-"));
  try {
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const store = new BotStore(agentDir);
    store.createBot({ id: "ops", name: "Ops", role: "Ops", cwd });

    // 1. Same-scope shared rules: adding unscoped allow places it AFTER overlapping match-scoped ask/deny
    //    and BEFORE overlapping unscoped ask, keeping unrelated tools unaffected.
    store.writeSharedRules({
      schemaVersion: 1,
      defaultEffect: "allow",
      allowSelfRuleEdit: false,
      rules: [
        { id: "allow-self-dm", tool: "*slack_send_message", match: '*"channel_id":"D_SELF"*', effect: "allow" },
        { id: "deny-ceo", tool: "*slack_send_message*", match: '*"channel_id":"D_CEO"*', effect: "deny" },
        { id: "ask-announce", tool: "slack_send_message", match: '*"channel_id":"C_ANN"*', effect: "ask" },
        { id: "ask-slack-other", tool: "*slack_send_message*", effect: "ask" },
        { id: "deny-rm", tool: "bash", match: "*rm -rf*", effect: "deny" },
      ],
    });

    store.addRule("shared", undefined, {
      id: "always-allow-slack",
      tool: "mcp:slack/slack_send_message",
      effect: "allow",
      note: "Approved in prompt",
    });

    const sharedIds = store.readSharedRules().rules.map((r) => r.id);
    assert.deepEqual(
      sharedIds,
      ["allow-self-dm", "deny-ceo", "ask-announce", "always-allow-slack", "ask-slack-other", "deny-rm"],
      "unscoped allow must land after overlapping match-scoped ask/deny guards and before unscoped ask fallback",
    );

    const pSame = loadEffectivePolicy(store, "ops");
    const slackCands = mcpToolCandidates("slack", "slack_send_message");
    assert.equal(evaluatePolicy(pSame, slackCands, { channel_id: "C_TEAM", text: "hi" }).effect, "allow");
    assert.equal(evaluatePolicy(pSame, slackCands, { channel_id: "D_SELF", text: "hi" }).effect, "allow");
    assert.equal(evaluatePolicy(pSame, slackCands, { channel_id: "C_ANN", text: "hi" }).effect, "ask");
    assert.equal(evaluatePolicy(pSame, slackCands, { channel_id: "C_ANN", text: "hi" }).matchedRule?.id, "ask-announce");
    assert.equal(evaluatePolicy(pSame, slackCands, { channel_id: "D_CEO", text: "hi" }).effect, "deny");
    assert.equal(evaluatePolicy(pSame, slackCands, { channel_id: "D_CEO", text: "hi" }).matchedRule?.id, "deny-ceo");

    // 2. Cross-scope: bot-level unscoped allow (e.g. "Always allow for this bot") MUST NOT shadow
    //    match-scoped ask/deny rules in _shared/rules.json, while still allowing unguarded targets!
    store.writeSharedRules({
      schemaVersion: 1,
      defaultEffect: "ask",
      allowSelfRuleEdit: false,
      rules: [
        { id: "allow-safe-rm", tool: "bash", match: "rm -rf ./dist", effect: "allow" },
        { id: "deny-rm", tool: "bash", match: "*rm -rf*", effect: "deny" },
        { id: "ask-announce", tool: "*slack_send_message*", match: '*"channel_id":"C_ANN"*', effect: "ask" },
        { id: "deny-ceo", tool: "*slack_send_message*", match: '*"channel_id":"D_CEO"*', effect: "deny" },
        { id: "ask-slack-other", tool: "*slack_send_message*", effect: "ask" },
      ],
    });
    store.writeBotRules("ops", { schemaVersion: 1, rules: [] });
    store.addRule("bot", "ops", { id: "bot-allow-slack", tool: "mcp:slack/slack_send_message", effect: "allow" });
    store.addRule("bot", "ops", { id: "bot-allow-bash", tool: "bash", effect: "allow" });

    const pCross = loadEffectivePolicy(store, "ops");
    // Unguarded targets allowed by bot unscoped allow (overriding shared unscoped ask & defaultEffect=ask).
    assert.equal(evaluatePolicy(pCross, slackCands, { channel_id: "C_TEAM" }).effect, "allow");
    assert.equal(evaluatePolicy(pCross, ["bash"], { command: "git status" }).effect, "allow");
    // Shared match-scoped allow exception ordered ahead of shared match-scoped deny stays allowed!
    assert.equal(evaluatePolicy(pCross, ["bash"], { command: "rm -rf ./dist" }).effect, "allow");
    // Shared match-scoped ask/deny guards STILL fire!
    assert.equal(evaluatePolicy(pCross, ["bash"], { command: "rm -rf /" }).effect, "deny");
    assert.equal(evaluatePolicy(pCross, ["bash"], { command: "rm -rf /" }).matchedRule?.id, "deny-rm");
    assert.equal(evaluatePolicy(pCross, slackCands, { channel_id: "C_ANN" }).effect, "ask");
    assert.equal(evaluatePolicy(pCross, slackCands, { channel_id: "C_ANN" }).matchedRule?.id, "ask-announce");
    assert.equal(evaluatePolicy(pCross, slackCands, { channel_id: "D_CEO" }).effect, "deny");
    assert.equal(evaluatePolicy(pCross, slackCands, { channel_id: "D_CEO" }).matchedRule?.id, "deny-ceo");

    // 3. Hand-edited / pre-existing file with unscoped allow (or match: "*") placed ABOVE match-scoped deny/ask
    //    is STILL safely enforced at evaluation time!
    store.writeBotRules("ops", {
      schemaVersion: 1,
      rules: [
        { id: "hand-allow", tool: "mcp:slack/slack_send_message", effect: "allow" },
        { id: "hand-star", tool: "bash", match: "*", effect: "allow" },
        { id: "hand-ask", tool: "mcp:slack/slack_send_message", match: '*"channel_id":"C_PRIVATE"*', effect: "ask" },
        { id: "hand-deny", tool: "bash", match: "*sudo*", effect: "deny" },
      ],
    });
    const pHand = loadEffectivePolicy(store, "ops");
    assert.equal(evaluatePolicy(pHand, slackCands, { channel_id: "C_PRIVATE" }).effect, "ask");
    assert.equal(evaluatePolicy(pHand, slackCands, { channel_id: "C_OPEN" }).effect, "allow");
    assert.equal(evaluatePolicy(pHand, ["bash"], { command: "sudo reboot" }).effect, "deny");
    assert.equal(evaluatePolicy(pHand, ["bash"], { command: "echo ok" }).effect, "allow");

    // 4. Negative security check: unscoped deny (e.g. "Always deny for this bot") MUST NOT be bypassed
    //    by a lower match-scoped allow in _shared/rules.json, and unscoped ask must NOT be weakened by
    //    a lower match-scoped allow either (while still yielding to a lower match-scoped deny!).
    store.writeSharedRules({
      schemaVersion: 1,
      defaultEffect: "allow",
      allowSelfRuleEdit: false,
      rules: [
        { id: "allow-self-dm", tool: "*slack_send_message", match: '*"channel_id":"D_SELF"*', effect: "allow" },
        { id: "deny-ceo", tool: "*slack_send_message*", match: '*"channel_id":"D_CEO"*', effect: "deny" },
      ],
    });
    store.writeBotRules("ops", {
      schemaVersion: 1,
      rules: [{ id: "deny-all-slack", tool: "mcp:slack/*", effect: "deny" }],
    });
    const pDeny = loadEffectivePolicy(store, "ops");
    assert.equal(
      evaluatePolicy(pDeny, slackCands, { channel_id: "D_SELF" }).effect,
      "deny",
      "bot unscoped deny must never be bypassed by a shared match-scoped allow",
    );

    store.writeBotRules("ops", {
      schemaVersion: 1,
      rules: [{ id: "ask-all-slack", tool: "mcp:slack/*", effect: "ask" }],
    });
    const pAsk = loadEffectivePolicy(store, "ops");
    assert.equal(
      evaluatePolicy(pAsk, slackCands, { channel_id: "D_SELF" }).effect,
      "ask",
      "bot unscoped ask must not be weakened to allow by a shared match-scoped allow",
    );
    assert.equal(
      evaluatePolicy(pAsk, slackCands, { channel_id: "D_CEO" }).effect,
      "deny",
      "bot unscoped ask must not weaken a shared match-scoped deny",
    );

    // 5. Bot-level match-scoped allow (e.g. explicit thread opt-in) STILL overrides a shared match-scoped ask/deny!
    store.writeSharedRules({
      schemaVersion: 1,
      defaultEffect: "allow",
      allowSelfRuleEdit: false,
      rules: [{ id: "ask-channel", tool: "*slack_send_message*", match: '*"channel_id":"C_TEAM"*', effect: "ask" }],
    });
    store.writeBotRules("ops", {
      schemaVersion: 1,
      rules: [
        {
          id: "opt-in-thread",
          tool: "*slack_send_message*",
          match: '*"channel_id":"C_TEAM"*"thread_ts":"111.222"*',
          effect: "allow",
        },
      ],
    });
    const pScopedOverride = loadEffectivePolicy(store, "ops");
    assert.equal(
      evaluatePolicy(pScopedOverride, slackCands, { channel_id: "C_TEAM", thread_ts: "111.222" }).effect,
      "allow",
    );
    assert.equal(
      evaluatePolicy(pScopedOverride, slackCands, { channel_id: "C_TEAM", thread_ts: "999.000" }).effect,
      "ask",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Enforces docs/adr/20261215-fork-bots-as-regular-bots-with-safe-partial-cloning.md
test("isForkPolicyWidening detects shared detachment, self-edit escalation, looser defaults, and extra allow rules while permitting self-fork", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-rules-fork-"));
  try {
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const store = new BotStore(join(root, "agent"));
    store.writeSharedRules({
      schemaVersion: 1,
      defaultEffect: "ask",
      allowSelfRuleEdit: false,
      rules: [{ id: "deny-rm", tool: "bash", match: "*rm -rf*", effect: "deny" }],
    });
    store.createBot({ id: "caller", name: "Caller", role: "Restricted bot", cwd });
    store.writeBotRules("caller", {
      schemaVersion: 1,
      rules: [{ id: "allow-read", tool: "read", effect: "allow" }],
    });
    const callerPolicy = loadEffectivePolicy(store, "caller");
    const shared = store.readSharedRules();

    // Self-fork with same standing rules and shared inheritance is NOT widening.
    assert.equal(
      isForkPolicyWidening(callerPolicy, {
        inheritSharedRules: true,
        botRules: store.readBotRules("caller"),
        sharedRules: shared,
      }),
      false,
    );

    // Stricter extra deny rule on forked target is NOT widening.
    assert.equal(
      isForkPolicyWidening(callerPolicy, {
        inheritSharedRules: true,
        botRules: { schemaVersion: 1, rules: [{ id: "d1", tool: "write", effect: "deny" }] },
        sharedRules: shared,
      }),
      false,
    );

    // Detaching inheritSharedRules widens.
    assert.equal(
      isForkPolicyWidening(callerPolicy, {
        inheritSharedRules: false,
        botRules: { schemaVersion: 1, rules: [] },
        sharedRules: shared,
      }),
      true,
    );

    // Inheriting allowSelfRuleEdit=true widens.
    assert.equal(
      isForkPolicyWidening(callerPolicy, {
        inheritSharedRules: true,
        botRules: { schemaVersion: 1, allowSelfRuleEdit: true, rules: [] },
        sharedRules: shared,
      }),
      true,
    );

    // Looser defaultEffect (allow > ask) widens.
    assert.equal(
      isForkPolicyWidening(callerPolicy, {
        inheritSharedRules: true,
        botRules: { schemaVersion: 1, defaultEffect: "allow", rules: [] },
        sharedRules: shared,
      }),
      true,
    );

    // Extra allow rule not held by caller widens.
    assert.equal(
      isForkPolicyWidening(callerPolicy, {
        inheritSharedRules: true,
        botRules: { schemaVersion: 1, rules: [{ id: "extra-allow", tool: "bash", effect: "allow" }] },
        sharedRules: shared,
      }),
      true,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("findShadowedUnscopedGuardrails detects overlapping unscoped ask/deny rules across scopes while ignoring match-scoped and expired rules", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-shadowed-"));
  try {
    const store = new BotStore(root);
    store.createBot({ id: "ops", name: "Ops", role: "Ops", cwd: root });
    const nowMs = Date.parse("2026-12-15T12:00:00Z");
    store.writeSharedRules({
      schemaVersion: 1,
      defaultEffect: "ask",
      allowSelfRuleEdit: false,
      rules: [
        { id: "allow-self-dm", tool: "*slack_send_message", match: '*"channel_id":"D_SELF"*', effect: "allow" },
        { id: "ask-announce", tool: "*slack_send_message*", match: '*"channel_id":"C_ANN"*', effect: "ask" },
        { id: "deny-ceo", tool: "*slack_send_message*", match: '*"channel_id":"D_CEO"*', effect: "deny" },
        { id: "ask-send-others", tool: "*slack_send_message*", effect: "ask", note: "Confirm external sends" },
        { id: "ask-star-match", tool: "mcp:slack/slack_send_message", match: "*", effect: "ask" },
        { id: "ask-draft", tool: "*slack_send_message_draft*", effect: "ask" },
        { id: "ask-expired", tool: "*slack_send_message*", effect: "ask", expiresAt: "2026-12-15T11:00:00Z" },
      ],
    });
    store.writeBotRules("ops", {
      schemaVersion: 1,
      rules: [
        { id: "ask-bot-slack", tool: "mcp:slack/*", effect: "ask" },
        { id: "deny-rm", tool: "bash", match: "*rm -rf*", effect: "deny" },
      ],
    });

    const policy = loadEffectivePolicy(store, "ops");

    // Shared target: detects non-expired unscoped shared rules only (including match: "*"), ignores match-scoped & unrelated & expired.
    assert.deepEqual(
      findShadowedUnscopedGuardrails(policy, "shared", "mcp:slack/slack_send_message", nowMs).map(
        (s) => `${s.source}:${s.rule.id}`,
      ),
      ["shared:ask-send-others", "shared:ask-star-match"],
    );

    // Bot target (inheritSharedRules=true): detects both bot and shared unscoped stricter rules.
    assert.deepEqual(
      findShadowedUnscopedGuardrails(policy, "bot", "mcp:slack/slack_send_message", nowMs).map(
        (s) => `${s.source}:${s.rule.id}`,
      ),
      ["bot:ask-bot-slack", "shared:ask-send-others", "shared:ask-star-match"],
    );

    // defaultEffect="ask" with only a match-scoped deny on bash: zero shadowed unscoped guardrails.
    assert.deepEqual(findShadowedUnscopedGuardrails(policy, "bot", "bash", nowMs), []);
    assert.deepEqual(findShadowedUnscopedGuardrails(policy, "shared", "bash", nowMs), []);

    // When bot sets inheritSharedRules=false: bot target ignores shared rules, while shared target STILL protects shared rules!
    store.updateBot("ops", { inheritSharedRules: false });
    const isolatedPolicy = loadEffectivePolicy(store, "ops");
    assert.deepEqual(
      findShadowedUnscopedGuardrails(isolatedPolicy, "bot", "mcp:slack/slack_send_message", nowMs).map(
        (s) => `${s.source}:${s.rule.id}`,
      ),
      ["bot:ask-bot-slack"],
    );
    assert.deepEqual(
      findShadowedUnscopedGuardrails(isolatedPolicy, "shared", "mcp:slack/slack_send_message", nowMs).map(
        (s) => `${s.source}:${s.rule.id}`,
      ),
      ["shared:ask-send-others", "shared:ask-star-match"],
    );

    // Candidate alias list also catches rules written against custom prefixedToolName forms.
    store.writeSharedRules({
      schemaVersion: 1,
      defaultEffect: "allow",
      allowSelfRuleEdit: false,
      rules: [{ id: "ask-prefixed", tool: "slack_slack_send_message", effect: "ask" }],
    });
    const prefixedPolicy = loadEffectivePolicy(store, "ops");
    assert.deepEqual(
      findShadowedUnscopedGuardrails(
        prefixedPolicy,
        "shared",
        mcpToolCandidates("slack", "slack_send_message", "slack_slack_send_message"),
        nowMs,
      ).map((s) => `${s.source}:${s.rule.id}`),
      ["shared:ask-prefixed"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
