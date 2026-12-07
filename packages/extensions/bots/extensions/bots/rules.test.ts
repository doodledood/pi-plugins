import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  evaluatePolicy,
  formatMcpToolName,
  globMatch,
  isProtectedRulesPath,
  isRuleMutationWidening,
  loadEffectivePolicy,
  mcpToolCandidates,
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
