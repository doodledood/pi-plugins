import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_COMPACTION_RESERVE_TOKENS,
  resolveEffectiveContextWindow,
} from "./effective-window.ts";

test("computes effective operating window when overrideReserve > explicit baseReserve", () => {
  // 1,048,576 - (781,344 - 32,768) = 300,000 (compacts at 267,232 = 300,000 - 32,768).
  const settings = {
    compaction: {
      reserveTokens: 32_768,
      modelOverrides: {
        "provider-a/capped-300k": { reserveTokens: 781_344 },
      },
    },
  };
  assert.equal(
    resolveEffectiveContextWindow(1_048_576, { provider: "provider-a", id: "capped-300k" }, settings),
    300_000,
  );
});

test("uses Pi's built-in 16,384 default base reserve when compaction.reserveTokens is omitted", () => {
  assert.equal(DEFAULT_COMPACTION_RESERVE_TOKENS, 16_384);
  // 1,000,000 - (716,384 - 16,384) = 300,000.
  const settings = {
    compaction: {
      modelOverrides: {
        "provider-a/capped-300k": { reserveTokens: 716_384 },
      },
    },
  };
  assert.equal(
    resolveEffectiveContextWindow(1_000_000, { provider: "provider-a", id: "capped-300k" }, settings),
    300_000,
  );
});

test("respects explicit baseReserve of 0 without falling back to the 16,384 default", () => {
  const settings = {
    compaction: {
      reserveTokens: 0,
      modelOverrides: {
        "provider-a/capped-300k": { reserveTokens: 700_000 },
      },
    },
  };
  assert.equal(
    resolveEffectiveContextWindow(1_000_000, { provider: "provider-a", id: "capped-300k" }, settings),
    300_000,
  );
});

test("matches exact case-sensitive provider/modelId keys including slashes inside modelId", () => {
  const settings = {
    compaction: {
      reserveTokens: 16_384,
      modelOverrides: {
        "openrouter/vendor/model-300k": { reserveTokens: 716_384 },
      },
    },
  };
  assert.equal(
    resolveEffectiveContextWindow(1_000_000, { provider: "openrouter", id: "vendor/model-300k" }, settings),
    300_000,
  );
  // Case mismatch does not match.
  assert.equal(
    resolveEffectiveContextWindow(1_000_000, { provider: "openrouter", id: "Vendor/model-300k" }, settings),
    1_000_000,
  );
});

test("returns physicalWindow unchanged when model has no override, override <= baseReserve, or compaction is disabled", () => {
  const settings = {
    compaction: {
      reserveTokens: 32_768,
      modelOverrides: {
        "provider-a/equal": { reserveTokens: 32_768 },
        "provider-a/smaller": { reserveTokens: 8_192 },
        "provider-a/keep-recent-only": { keepRecentTokens: 10_000 },
        "provider-a/capped": { reserveTokens: 781_344 },
      },
    },
  };
  assert.equal(resolveEffectiveContextWindow(1_048_576, { provider: "provider-a", id: "other" }, settings), 1_048_576);
  assert.equal(resolveEffectiveContextWindow(1_048_576, { provider: "provider-a", id: "equal" }, settings), 1_048_576);
  assert.equal(resolveEffectiveContextWindow(1_048_576, { provider: "provider-a", id: "smaller" }, settings), 1_048_576);
  assert.equal(resolveEffectiveContextWindow(1_048_576, { provider: "provider-a", id: "keep-recent-only" }, settings), 1_048_576);
  assert.equal(
    resolveEffectiveContextWindow(
      1_048_576,
      { provider: "provider-a", id: "capped" },
      { compaction: { ...settings.compaction, enabled: false } },
    ),
    1_048_576,
  );
});

test("handles boundary overrideReserve = physicalWindow - 1 and rejects overrideReserve >= physicalWindow", () => {
  const base = 32_768;
  const win = 1_000_000;
  // Just below physicalWindow -> valid positive effective window (base + 1 = 32,769).
  assert.equal(
    resolveEffectiveContextWindow(win, { provider: "p", id: "edge" }, {
      compaction: { reserveTokens: base, modelOverrides: { "p/edge": { reserveTokens: win - 1 } } },
    }),
    base + 1,
  );
  // Equal to or above physicalWindow -> degenerate (compaction threshold <= 0), falls back to physicalWindow.
  for (const overrideReserve of [win, win + 1, win + base, 5_000_000]) {
    assert.equal(
      resolveEffectiveContextWindow(win, { provider: "p", id: "bad" }, {
        compaction: { reserveTokens: base, modelOverrides: { "p/bad": { reserveTokens: overrideReserve } } },
      }),
      win,
      `overrideReserve=${overrideReserve} falls back to physicalWindow`,
    );
  }
});

test("degrades safely on malformed settings, invalid numbers, missing model fields, and prototype keys", () => {
  const model = { provider: "p", id: "m" };
  const malformedSettings: unknown[] = [
    undefined,
    null,
    "not-an-object",
    [],
    {},
    { compaction: null },
    { compaction: "bad" },
    { compaction: { reserveTokens: -1, modelOverrides: { "p/m": { reserveTokens: 700_000 } } } },
    { compaction: { reserveTokens: 1.5, modelOverrides: { "p/m": { reserveTokens: 700_000 } } } },
    { compaction: { reserveTokens: "32768", modelOverrides: { "p/m": { reserveTokens: 700_000 } } } },
    { compaction: { reserveTokens: Number.NaN, modelOverrides: { "p/m": { reserveTokens: 700_000 } } } },
    { compaction: { reserveTokens: Number.POSITIVE_INFINITY, modelOverrides: { "p/m": { reserveTokens: 700_000 } } } },
    { compaction: { modelOverrides: null } },
    { compaction: { modelOverrides: [] } },
    { compaction: { modelOverrides: { "p/m": null } } },
    { compaction: { modelOverrides: { "p/m": [] } } },
    { compaction: { modelOverrides: { "p/m": "bad" } } },
    { compaction: { modelOverrides: { "p/m": { reserveTokens: -10 } } } },
    { compaction: { modelOverrides: { "p/m": { reserveTokens: 700_000.5 } } } },
    { compaction: { modelOverrides: { "p/m": { reserveTokens: "700000" } } } },
    { compaction: { modelOverrides: { "p/m": { reserveTokens: Number.NaN } } } },
    { compaction: { modelOverrides: { "p/m": { reserveTokens: Number.MAX_SAFE_INTEGER + 2 } } } },
  ];

  for (const settings of malformedSettings) {
    assert.equal(resolveEffectiveContextWindow(1_000_000, model, settings as never), 1_000_000);
  }

  // Non-positive or non-finite physicalWindow returns unchanged.
  assert.equal(resolveEffectiveContextWindow(0, model, {}), 0);
  assert.equal(resolveEffectiveContextWindow(-100, model, {}), -100);
  assert.ok(Number.isNaN(resolveEffectiveContextWindow(Number.NaN, model, {})));

  // Missing or invalid model identity returns physicalWindow unchanged.
  assert.equal(resolveEffectiveContextWindow(1_000_000, undefined, { compaction: { modelOverrides: { "p/m": { reserveTokens: 700_000 } } } }), 1_000_000);
  assert.equal(resolveEffectiveContextWindow(1_000_000, { provider: "", id: "m" }, {}), 1_000_000);
  assert.equal(resolveEffectiveContextWindow(1_000_000, { provider: "p", id: "" }, {}), 1_000_000);

  // Prototype-chain keys cannot accidentally match.
  const protoOverrides = Object.create({ "p/m": { reserveTokens: 700_000 } });
  assert.equal(resolveEffectiveContextWindow(1_000_000, model, { compaction: { modelOverrides: protoOverrides } }), 1_000_000);
});
