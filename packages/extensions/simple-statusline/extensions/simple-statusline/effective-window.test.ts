import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_COMPACTION_RESERVE_TOKENS,
  resolveEffectiveContextWindow,
} from "./effective-window.ts";

test("computes effective context window (compaction threshold) when overrideReserve > explicit baseReserve", () => {
  // 1,048,576 - 748,576 = 300,000 (actual compaction threshold, not 332,768).
  const settings = {
    compaction: {
      reserveTokens: 32_768,
      modelOverrides: {
        "provider-a/capped-300k": { reserveTokens: 748_576 },
        "provider-a/opus-300k": { reserveTokens: 700_000 },
        "provider-a/capped-267k": { reserveTokens: 781_344 },
      },
    },
  };
  assert.equal(
    resolveEffectiveContextWindow(1_048_576, { provider: "provider-a", id: "capped-300k" }, settings),
    300_000,
  );
  assert.equal(
    resolveEffectiveContextWindow(1_000_000, { provider: "provider-a", id: "opus-300k" }, settings),
    300_000,
  );
  assert.equal(
    resolveEffectiveContextWindow(1_048_576, { provider: "provider-a", id: "capped-267k" }, settings),
    267_232,
  );
});

test("uses Pi's built-in 16,384 default base reserve when compaction.reserveTokens is omitted", () => {
  assert.equal(DEFAULT_COMPACTION_RESERVE_TOKENS, 16_384);
  // 1,000,000 - 700,000 = 300,000; overrides <= 16,384 leave physicalWindow unchanged.
  const settings = {
    compaction: {
      modelOverrides: {
        "provider-a/capped-300k": { reserveTokens: 700_000 },
        "provider-a/equal-default": { reserveTokens: 16_384 },
        "provider-a/below-default": { reserveTokens: 10_000 },
      },
    },
  };
  assert.equal(
    resolveEffectiveContextWindow(1_000_000, { provider: "provider-a", id: "capped-300k" }, settings),
    300_000,
  );
  assert.equal(
    resolveEffectiveContextWindow(1_000_000, { provider: "provider-a", id: "equal-default" }, settings),
    1_000_000,
  );
  assert.equal(
    resolveEffectiveContextWindow(1_000_000, { provider: "provider-a", id: "below-default" }, settings),
    1_000_000,
  );
});

test("respects explicit baseReserve of 0 without falling back to the 16,384 default", () => {
  // 10,000 is below Pi's 16,384 default but above explicit baseReserve 0, so it applies.
  const settings = {
    compaction: {
      reserveTokens: 0,
      modelOverrides: {
        "provider-a/small-cap": { reserveTokens: 10_000 },
        "provider-a/zero-override": { reserveTokens: 0 },
      },
    },
  };
  assert.equal(
    resolveEffectiveContextWindow(1_000_000, { provider: "provider-a", id: "small-cap" }, settings),
    990_000,
  );
  assert.equal(
    resolveEffectiveContextWindow(1_000_000, { provider: "provider-a", id: "zero-override" }, settings),
    1_000_000,
  );
});

test("matches exact case-sensitive provider/modelId keys including slashes inside modelId", () => {
  const settings = {
    compaction: {
      reserveTokens: 16_384,
      modelOverrides: {
        "openrouter/vendor/model-300k": { reserveTokens: 700_000 },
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
        "provider-a/capped": { reserveTokens: 748_576 },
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
  // Just below physicalWindow -> valid positive compaction threshold (1 token).
  assert.equal(
    resolveEffectiveContextWindow(win, { provider: "p", id: "edge" }, {
      compaction: { reserveTokens: base, modelOverrides: { "p/edge": { reserveTokens: win - 1 } } },
    }),
    1,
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
