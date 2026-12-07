import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DEFAULT_CONFIG, loadConfig } from "./config.ts";

test("package defaults inherit checker model and thinking", () => {
  assert.equal(DEFAULT_CONFIG.checker.model, "inherit");
  assert.equal(DEFAULT_CONFIG.checker.thinking, "inherit");
  assert.deepEqual(DEFAULT_CONFIG.checker.bootstrapExtensions, []);
});

test("loadConfig uses defaults when config file is absent", () => {
  const path = join(mkdtempSync(join(tmpdir(), "goal-controller-config-")), "missing.json");
  const loaded = loadConfig(path);
  assert.deepEqual(loaded.config, DEFAULT_CONFIG);
  assert.equal(loaded.warning, undefined);
});

test("loadConfig merges valid user overrides", () => {
  const path = join(mkdtempSync(join(tmpdir(), "goal-controller-config-")), "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      defaultTokenBudget: 1234,
      defaultTurnBudget: 9,
      defaultTimeBudgetSeconds: 456,
      checker: {
        model: "openai/gpt-5.5",
        thinking: "max",
        timeoutMs: 77_000,
        bootstrapExtensions: [
          "~/.pi/agent/extensions/provider-a.ts",
          "/opt/provider-b/dist/index.js",
          "/Users/tester/.pi/agent/extensions/provider-a.ts",
        ],
        trustedModelBootstrapPackages: [
          { packageName: "custom-model-bootstrap", extensionPathSuffixes: ["/extensions/custom/checker-bootstrap.ts"] },
        ],
      },
      continuation: { noToolContinuationLimit: 5 },
    }),
  );
  const loaded = loadConfig(path, "/Users/tester");
  assert.equal(loaded.warning, undefined);
  assert.equal(loaded.config.defaultTokenBudget, 1234);
  assert.equal(loaded.config.defaultTurnBudget, 9);
  assert.equal(loaded.config.defaultTimeBudgetSeconds, 456);
  assert.equal(loaded.config.checker.model, "openai/gpt-5.5");
  assert.equal(loaded.config.checker.thinking, "max");
  assert.equal(loaded.config.checker.timeoutMs, 77_000);
  assert.deepEqual(loaded.config.checker.bootstrapExtensions, [
    "/Users/tester/.pi/agent/extensions/provider-a.ts",
    "/opt/provider-b/dist/index.js",
  ]);
  assert.deepEqual(loaded.config.checker.trustedModelBootstrapPackages, [
    { packageName: "custom-model-bootstrap", extensionPathSuffixes: ["/extensions/custom/checker-bootstrap.ts"] },
  ]);
  assert.equal(loaded.config.continuation.noToolContinuationLimit, 5);
});

test("loadConfig falls back safely on invalid JSON", () => {
  const path = join(mkdtempSync(join(tmpdir(), "goal-controller-config-")), "config.json");
  writeFileSync(path, "not json");
  const loaded = loadConfig(path);
  assert.deepEqual(loaded.config, DEFAULT_CONFIG);
  assert.match(loaded.warning ?? "", /could not be read/iu);
});

test("loadConfig warns and ignores invalid field values", () => {
  const path = join(mkdtempSync(join(tmpdir(), "goal-controller-config-")), "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      defaultTokenBudget: -1,
      checker: {
        model: "",
        thinking: "turbo",
        timeoutMs: 0,
        toolMode: "full",
        bootstrapExtensions: ["./relative.ts", "~/"],
        trustedModelBootstrapPackages: [{ extensionPathSuffixes: [1] }],
      },
      continuation: { noToolContinuationLimit: 0 },
    }),
  );
  const loaded = loadConfig(path);
  assert.match(loaded.warning ?? "", /defaultTokenBudget/iu);
  assert.match(loaded.warning ?? "", /checker\.model/iu);
  assert.match(loaded.warning ?? "", /checker\.toolMode is no longer supported/iu);
  assert.match(loaded.warning ?? "", /checker\.bootstrapExtensions/iu);
  assert.match(loaded.warning ?? "", /checker\.trustedModelBootstrapPackages/iu);
  assert.match(loaded.warning ?? "", /continuation\.noToolContinuationLimit/iu);
  assert.equal(loaded.config.defaultTokenBudget, DEFAULT_CONFIG.defaultTokenBudget);
  assert.equal(loaded.config.checker.model, DEFAULT_CONFIG.checker.model);
  assert.equal(loaded.config.checker.thinking, DEFAULT_CONFIG.checker.thinking);
  assert.equal(loaded.config.checker.timeoutMs, DEFAULT_CONFIG.checker.timeoutMs);
  assert.deepEqual(loaded.config.checker.bootstrapExtensions, DEFAULT_CONFIG.checker.bootstrapExtensions);
  assert.deepEqual(loaded.config.checker.trustedModelBootstrapPackages, DEFAULT_CONFIG.checker.trustedModelBootstrapPackages);
  assert.equal(loaded.config.continuation.noToolContinuationLimit, DEFAULT_CONFIG.continuation.noToolContinuationLimit);
});

test("loadConfig keeps valid bootstrapExtensions entries while warning on invalid siblings", () => {
  const path = join(mkdtempSync(join(tmpdir(), "goal-controller-config-")), "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      checker: {
        bootstrapExtensions: ["~/.pi/agent/extensions/good.ts", "./bad-relative.ts"],
      },
    }),
  );
  const loaded = loadConfig(path, "/Users/tester");
  assert.match(loaded.warning ?? "", /checker\.bootstrapExtensions/iu);
  assert.deepEqual(loaded.config.checker.bootstrapExtensions, ["/Users/tester/.pi/agent/extensions/good.ts"]);
});
