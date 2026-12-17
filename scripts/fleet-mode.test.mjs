import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  FLEET_MODE_PRESETS,
  formatFleetModeBanner,
  formatFleetModeStatus,
  getModeFilePath,
  parseModeCommand,
  prependFleetModeBanner,
  readFleetMode,
  resolveFleetMode,
  writeFleetMode,
} from "../packages/extensions/bots/templates/fleet-mode.mjs";

test("resolveFleetMode resolves all 5 presets, fail-safe missing/invalid inputs, and explicit dial overrides", () => {
  const now = Date.parse("2026-12-17T10:00:00.000Z");

  // Missing / invalid -> normal
  for (const bad of [null, undefined, "", [], 123, { mode: "nonexistent" }]) {
    const res = resolveFleetMode(bad, now);
    assert.equal(res.isNormal, true);
    assert.equal(res.mode, "normal");
    assert.equal(res.notify, "all");
    assert.equal(res.outbound, "normal");
    assert.equal(res.execution, "normal");
    assert.equal(res.expired, false);
  }

  // Exact presets
  assert.deepEqual(FLEET_MODE_PRESETS.normal, { notify: "all", outbound: "normal", execution: "normal" });
  assert.deepEqual(FLEET_MODE_PRESETS.focus, { notify: "p0_only", outbound: "normal", execution: "normal" });
  assert.deepEqual(FLEET_MODE_PRESETS.weekend, { notify: "silent", outbound: "silent", execution: "stage_only" });
  assert.deepEqual(FLEET_MODE_PRESETS.sick, { notify: "p0_only", outbound: "ooo_facts", execution: "stage_only" });
  assert.deepEqual(FLEET_MODE_PRESETS.vacation, { notify: "silent", outbound: "ooo_facts", execution: "frozen" });

  // Preset + explicit dial override + spend cap + note
  const vacStage = resolveFleetMode(
    {
      mode: "vacation",
      execution: "stage_only",
      dailySpendCapUsd: 15,
      note: "Holiday",
      until: "2026-12-20T07:00:00.000Z",
    },
    now,
  );
  assert.equal(vacStage.isNormal, false);
  assert.equal(vacStage.mode, "vacation");
  assert.equal(vacStage.notify, "silent");
  assert.equal(vacStage.outbound, "ooo_facts");
  assert.equal(vacStage.execution, "stage_only");
  assert.equal(vacStage.dailySpendCapUsd, 15);
  assert.equal(vacStage.note, "Holiday");
  assert.equal(vacStage.until, "2026-12-20T07:00:00.000Z");

  // Custom dial without preset name
  const custom = resolveFleetMode({ execution: "frozen" }, now);
  assert.equal(custom.isNormal, false);
  assert.equal(custom.mode, "custom");
  assert.equal(custom.notify, "all");
  assert.equal(custom.outbound, "normal");
  assert.equal(custom.execution, "frozen");
});

test("resolveFleetMode deterministically auto-expires back to normal when until <= nowMs", () => {
  const raw = {
    mode: "vacation",
    notify: "silent",
    outbound: "ooo_facts",
    execution: "frozen",
    until: "2026-12-20T07:00:00.000Z",
    setAt: "2026-12-17T06:01:30.000Z",
    note: "OOO until Sunday 09:00 IST",
  };

  // 1ms before expiry -> still active
  const before = resolveFleetMode(raw, Date.parse("2026-12-20T06:59:59.999Z"));
  assert.equal(before.isNormal, false);
  assert.equal(before.mode, "vacation");
  assert.equal(before.expired, false);

  // At exact expiry timestamp -> auto-expired to normal with expiredFrom metadata
  const at = resolveFleetMode(raw, Date.parse("2026-12-20T07:00:00.000Z"));
  assert.equal(at.isNormal, true);
  assert.equal(at.mode, "normal");
  assert.equal(at.notify, "all");
  assert.equal(at.outbound, "normal");
  assert.equal(at.execution, "normal");
  assert.equal(at.expired, true);
  assert.deepEqual(at.expiredFrom, {
    mode: "vacation",
    until: "2026-12-20T07:00:00.000Z",
    note: "OOO until Sunday 09:00 IST",
    setAt: "2026-12-17T06:01:30.000Z",
  });
});

test("formatFleetModeBanner returns empty string in normal mode (zero cache churn) and unmistakable rules when non-normal", () => {
  const normal = resolveFleetMode(null);
  assert.equal(formatFleetModeBanner(normal, "Asia/Jerusalem"), "");
  assert.equal(prependFleetModeBanner("Hello", normal, "Asia/Jerusalem"), "Hello");

  const vac = resolveFleetMode(
    {
      mode: "vacation",
      until: "2026-12-20T07:00:00.000Z",
      note: "OOO Thu-Sat",
      dailySpendCapUsd: 10,
    },
    Date.parse("2026-12-17T10:00:00.000Z"),
  );
  const banner = formatFleetModeBanner(vac, "Asia/Jerusalem");
  assert.match(banner, /^\[FLEET MODE: vacation \| notify=silent, outbound=ooo_facts, execution=frozen \| until .*09:00 Asia\/Jerusalem \(2026-12-20T07:00:00\.000Z\)\]/);
  assert.match(banner, /Note: OOO Thu-Sat/);
  assert.match(banner, /Daily spend cap: \$10/);
  assert.match(banner, /execution=frozen:.*Do NOT launch new workers.*merge any PR/i);
  assert.match(banner, /outbound=ooo_facts:.*noting the owner is out/i);
  assert.match(banner, /notify=silent:/i);

  const weekend = resolveFleetMode({ mode: "weekend" });
  const wkBanner = formatFleetModeBanner(weekend, "UTC");
  assert.match(wkBanner, /execution=stage_only:.*HOLD all merges/i);
  assert.match(wkBanner, /outbound=silent:.*Do NOT send outbound Slack messages/i);
});

test("readFleetMode and writeFleetMode handle missing/corrupt/symlink files, atomic writes, validation, and clean normal reset", () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-mode-test-"));
  const now = Date.parse("2026-12-17T08:00:00.000Z");
  try {
    // Missing file -> normal
    assert.equal(readFleetMode(dir, now).isNormal, true);

    // Write vacation atomically
    const written = writeFleetMode(
      dir,
      { mode: "vacation", until: "2026-12-20T07:00:00.000Z", note: "OOO", dailySpendCapUsd: 12 },
      now,
    );
    assert.equal(written.mode, "vacation");
    assert.equal(written.execution, "frozen");
    assert.equal(written.setAt, "2026-12-17T08:00:00.000Z");
    assert.equal(existsSync(getModeFilePath(dir)), true);

    // Read back matches
    const readBack = readFleetMode(dir, now);
    assert.equal(readBack.mode, "vacation");
    assert.equal(readBack.notify, "silent");
    assert.equal(readBack.outbound, "ooo_facts");
    assert.equal(readBack.execution, "frozen");
    assert.equal(readBack.dailySpendCapUsd, 12);

    // Reset to normal deletes mode.json cleanly
    const reset = writeFleetMode(dir, { mode: "normal" }, now);
    assert.equal(reset.isNormal, true);
    assert.equal(existsSync(getModeFilePath(dir)), false);

    // Corrupt JSON fails safe to normal
    mkdirSync(join(dir, "_shared"), { recursive: true });
    writeFileSync(getModeFilePath(dir), "{not-json", "utf8");
    assert.equal(readFleetMode(dir, now).isNormal, true);

    // Symlink fails safe to normal
    const outside = join(dir, "outside.json");
    writeFileSync(outside, JSON.stringify({ mode: "vacation" }), "utf8");
    rmSync(getModeFilePath(dir));
    symlinkSync(outside, getModeFilePath(dir));
    assert.equal(readFleetMode(dir, now).isNormal, true);

    // Validation errors fail loud on writeFleetMode
    assert.throws(() => writeFleetMode(dir, { mode: "bogus" }, now), /Unknown fleet mode preset/);
    assert.throws(() => writeFleetMode(dir, { notify: "loud" }, now), /Invalid notify dial/);
    assert.throws(() => writeFleetMode(dir, { outbound: "spam" }, now), /Invalid outbound dial/);
    assert.throws(() => writeFleetMode(dir, { execution: "yolo" }, now), /Invalid execution dial/);
    assert.throws(() => writeFleetMode(dir, { mode: "focus", until: "not-a-date" }, now), /Invalid until timestamp/);
    assert.throws(() => writeFleetMode(dir, { mode: "focus", dailySpendCapUsd: -5 }, now), /Invalid dailySpendCapUsd/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseModeCommand handles all crisp owner self-DM commands and rejects natural language", () => {
  const now = Date.parse("2026-12-17T08:00:00.000Z");

  assert.deepEqual(parseModeCommand("hey bot mode", now, "Asia/Jerusalem"), { action: "status" });
  assert.deepEqual(parseModeCommand("mode status", now, "Asia/Jerusalem"), { action: "status" });
  assert.deepEqual(parseModeCommand("hey bot mode normal", now, "Asia/Jerusalem"), {
    action: "set",
    mergeCurrent: false,
    spec: { mode: "normal" },
  });
  assert.deepEqual(parseModeCommand("mode off", now, "Asia/Jerusalem"), {
    action: "set",
    mergeCurrent: false,
    spec: { mode: "normal" },
  });

  // Relative durations
  const focus3h = parseModeCommand("hey bot mode focus 3h", now, "Asia/Jerusalem");
  assert.equal(focus3h.action, "set");
  assert.equal(focus3h.mergeCurrent, false);
  assert.equal(focus3h.spec.mode, "focus");
  assert.equal(focus3h.spec.until, "2026-12-17T11:00:00.000Z");

  const focusFor90m = parseModeCommand("mode focus for 90m -- deep work", now, "Asia/Jerusalem");
  assert.equal(focusFor90m.spec.until, "2026-12-17T09:30:00.000Z");
  assert.equal(focusFor90m.spec.note, "deep work");

  // Presets without duration
  assert.deepEqual(parseModeCommand("hey bot mode weekend", now, "Asia/Jerusalem"), {
    action: "set",
    mergeCurrent: false,
    spec: { mode: "weekend" },
  });
  assert.deepEqual(parseModeCommand("hey bot mode sick", now, "Asia/Jerusalem"), {
    action: "set",
    mergeCurrent: false,
    spec: { mode: "sick" },
  });

  // Date-only until defaults to 09:00 in owner timeZone (Asia/Jerusalem UTC+2 in Dec -> 07:00Z)
  const vac = parseModeCommand("hey bot mode vacation until 2026-12-20", now, "Asia/Jerusalem");
  assert.deepEqual(vac, {
    action: "set",
    mergeCurrent: false,
    spec: { mode: "vacation", until: "2026-12-20T07:00:00.000Z" },
  });

  // Explicit date + time and ISO until
  const vacTime = parseModeCommand("mode vacation until 2026-12-20 11:30 cap=$15 -- family trip", now, "Asia/Jerusalem");
  assert.deepEqual(vacTime, {
    action: "set",
    mergeCurrent: false,
    spec: {
      mode: "vacation",
      until: "2026-12-20T09:30:00.000Z",
      dailySpendCapUsd: 15,
      note: "family trip",
    },
  });

  // Standalone dial shortcuts & key=value dials merge onto current mode
  assert.deepEqual(parseModeCommand("hey bot mode stage_only", now, "Asia/Jerusalem"), {
    action: "set",
    mergeCurrent: true,
    spec: { execution: "stage_only" },
  });
  assert.deepEqual(parseModeCommand("hey bot mode frozen", now, "Asia/Jerusalem"), {
    action: "set",
    mergeCurrent: true,
    spec: { execution: "frozen" },
  });
  assert.deepEqual(parseModeCommand("mode notify=silent execution=stage_only", now, "Asia/Jerusalem"), {
    action: "set",
    mergeCurrent: true,
    spec: { notify: "silent", execution: "stage_only" },
  });

  // Unmatched natural language MUST fall through to LLM (return null)
  assert.equal(parseModeCommand("hey bot mode of failure on PR #42?", now, "Asia/Jerusalem"), null);
  assert.equal(parseModeCommand("hey bot what mode is billing in?", now, "Asia/Jerusalem"), null);
  assert.equal(parseModeCommand("mode focus is broken in CSS", now, "Asia/Jerusalem"), null);
  assert.equal(parseModeCommand("mode normal please check my PRs", now, "Asia/Jerusalem"), null);

  // Status formatting sanity
  const statusStr = formatFleetModeStatus(
    resolveFleetMode({ mode: "vacation", until: "2026-12-20T07:00:00.000Z", note: "OOO" }, now),
    "Asia/Jerusalem",
    { updated: true },
  );
  assert.match(statusStr, /🤖 Fleet mode set to \*vacation\* \(notify=`silent`, outbound=`ooo_facts`, execution=`frozen`\)/);
});
