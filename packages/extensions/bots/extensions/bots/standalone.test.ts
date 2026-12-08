import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createBotHarness } from "./pi-harness.ts";
import { BotStore, getSingleBotPaths } from "./store.ts";
import type { TriggerScheduler } from "./triggers.ts";

test("INV-G2/INV-G3/INV-G4: shipped runtime has zero sibling imports, runtime deps, daemon/tab spawners, worker switchSession, or raw mouse-mode writes", () => {
  const pkgRoot = resolve(import.meta.dirname, "../..");
  const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")) as Record<string, any>;
  assert.equal(pkg.dependencies, undefined, "no runtime dependencies on sibling packages");

  const srcDir = join(pkgRoot, "extensions", "bots");
  const files = readdirSync(srcDir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "pi-harness.ts");
  assert.ok(files.length >= 9);
  for (const file of files) {
    const content = readFileSync(join(srcDir, file), "utf8");
    // INV-G3: standalone package, zero cross-package imports or hardcoded Slack APIs.
    assert.doesNotMatch(content, /(?:import|from)\s+["']@doodledood\/pi-/, `${file} must not import another @doodledood/pi-* package`);
    assert.doesNotMatch(content, /(?:import|from)\s+["']\.\.\/\.\.\//, `${file} must not import outside packages/extensions/bots/`);
    assert.doesNotMatch(content, /slack_read_channel|slack_read_thread|slack_send_message|slack\.com\/api/i, `${file} must not hardcode Slack runtime logic`);

    // INV-G2: no background daemon services or terminal/multiplexer tab spawners.
    assert.doesNotMatch(content, /\b(?:launchctl|launchd|systemctl)\b/i, `${file} must not manage background daemon services`);
    assert.doesNotMatch(content, /\b(?:herdr|tmux)\b|tell application ["'](?:Warp|iTerm|Terminal)/i, `${file} must not depend on terminal/tab spawners`);

    // ADR 20261014-use-pi-native-mouse-routing-for-overlays: overlays never emit raw terminal mouse-mode escapes.
    assert.doesNotMatch(content, /\\x1b\[\?(?:1000|1002|1003|1006)/, `${file} must not write raw terminal mouse-mode escape sequences`);

    // INV-G4 & docs/adr/20261208-use-in-tab-rpc-worker-console-overlay.md: never call switchSession on worker files.
    // Structurally allowlist switchSession calls to the two known bot-session switches in commands.ts (`bp.session` and `detachedFile`).
    const switchMatches = [...content.matchAll(/\bswitchSession\s*\(([^\n;]+)/g)];
    if (file !== "commands.ts") {
      assert.equal(switchMatches.length, 0, `${file} must never call switchSession`);
    } else {
      for (const m of switchMatches) {
        const callExpr = m[1] ?? "";
        assert.match(
          callExpr,
          /^(?:bp\.session|detachedFile)\b/,
          `commands.ts switchSession call must only target bp.session or detachedFile (got: ${callExpr.trim()})`,
        );
      }
    }
  }
});

test("INV-G3: .mjs trigger calling ctx.mcp.call without pi-mcp-adapter returns a clear actionable error", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-bots-standalone-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const store = new BotStore(agentDir);
  store.createBot({ id: "solo", name: "Solo", role: "Standalone check", cwd: workspace });
  const bp = getSingleBotPaths(agentDir, "solo");
  writeFileSync(
    join(bp.triggersDir, "needs-mcp.mjs"),
    `export default async function(ctx) {
      await ctx.mcp.call("some_tool", {});
    }\n`,
    "utf8",
  );
  const cfg = store.requireConfig("solo");
  cfg.triggers.push({ id: "needs-mcp", kind: "script", enabled: true, intervalMs: 60_000, scriptPath: "needs-mcp.mjs" });
  store.saveBotConfig(cfg);

  let scheduler: TriggerScheduler | undefined;
  const h = await createBotHarness({
    agentDir,
    workspace,
    sessionFile: bp.session,
    overrides: {
      triggerTickMs: 60_000,
      onScheduler: (s) => {
        scheduler = s;
      },
    },
  });
  try {
    assert.ok(scheduler);
    const res = await scheduler!.runNow("needs-mcp");
    assert.equal(res.outcome, "error");
    assert.match(res.detail ?? "", /pi-mcp-adapter is not installed or not active/i);
  } finally {
    await h.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
