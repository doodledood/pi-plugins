import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createBotHarness } from "./pi-harness.ts";
import { BotStore, getSingleBotPaths } from "./store.ts";
import type { TriggerScheduler } from "./triggers.ts";

test("INV-G3: package has zero cross-package imports or runtime dependencies on other pi-plugins packages", () => {
  const pkgRoot = resolve(import.meta.dirname, "../..");
  const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")) as Record<string, any>;
  assert.equal(pkg.dependencies, undefined, "no runtime dependencies on sibling packages");

  const srcDir = join(pkgRoot, "extensions", "bots");
  const files = readdirSync(srcDir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  assert.ok(files.length >= 8);
  for (const file of files) {
    const content = readFileSync(join(srcDir, file), "utf8");
    assert.doesNotMatch(content, /(?:import|from)\s+["']@doodledood\/pi-/, `${file} must not import another @doodledood/pi-* package`);
    assert.doesNotMatch(content, /(?:import|from)\s+["']\.\.\/\.\.\//, `${file} must not import outside packages/extensions/bots/`);
    // INV-G4: no hardcoded Slack API client or Slack-specific trigger kinds in extension code.
    assert.doesNotMatch(content, /slack_read_channel|slack_read_thread|slack_send_message|slack\.com\/api/i, `${file} must not hardcode Slack runtime logic`);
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
