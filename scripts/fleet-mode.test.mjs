import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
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

test("resolveFleetMode, readFleetMode, writeFleetMode, and banner handle per-bot dial overrides cleanly and fail-safely", () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-mode-bot-overrides-"));
  const now = Date.parse("2026-12-17T10:00:00.000Z");
  const rawVacation = {
    mode: "vacation",
    notify: "silent",
    outbound: "ooo_facts",
    execution: "frozen",
    until: "2026-12-20T14:00:00.000Z",
    note: "OOO until Sunday",
    bots: {
      " Billing ": { execution: "NORMAL", outbound: "normal", notify: "invalid-ignored" },
      "full-normal": { notify: "all", outbound: "normal", execution: "normal" },
      badEntry: "not-an-object",
      emptyEntry: { execution: "bogus" },
    },
  };

  try {
    // 1. Unscoped & non-matching bots stay in fleet vacation dials
    const fleet = resolveFleetMode(rawVacation, now);
    assert.equal(fleet.isNormal, false);
    assert.equal(fleet.notify, "silent");
    assert.equal(fleet.outbound, "ooo_facts");
    assert.equal(fleet.execution, "frozen");
    assert.equal(fleet.botOverride, null);
    assert.deepEqual(fleet.bots, {
      billing: { execution: "normal", outbound: "normal" },
      "full-normal": { notify: "all", outbound: "normal", execution: "normal" },
    });

    const ops = resolveFleetMode(rawVacation, now, "ops");
    assert.equal(ops.notify, "silent");
    assert.equal(ops.outbound, "ooo_facts");
    assert.equal(ops.execution, "frozen");
    assert.equal(ops.botOverride, null);

    // 2. Matching bot (case-insensitive / trimmed) merges valid overrides and inherits notify & until
    const billing = resolveFleetMode(rawVacation, now, "  BILLING ");
    assert.equal(billing.isNormal, false);
    assert.equal(billing.mode, "vacation");
    assert.equal(billing.notify, "silent");
    assert.equal(billing.outbound, "normal");
    assert.equal(billing.execution, "normal");
    assert.equal(billing.until, "2026-12-20T14:00:00.000Z");
    assert.equal(billing.note, "OOO until Sunday");
    assert.equal(billing.botId, "billing");
    assert.deepEqual(billing.botOverride, { execution: "normal", outbound: "normal" });

    // Resolving a bot from an already-resolved unscoped fleet mode yields identical effective dials
    const billingFromFleet = resolveFleetMode(fleet, now, "billing");
    assert.equal(billingFromFleet.notify, "silent");
    assert.equal(billingFromFleet.outbound, "normal");
    assert.equal(billingFromFleet.execution, "normal");
    assert.deepEqual(billingFromFleet.botOverride, { execution: "normal", outbound: "normal" });

    // Banner for notify=silent, outbound=normal, execution=normal shows effective dials & ONLY notify=silent rule
    const billingBanner = formatFleetModeBanner(billing, "America/New_York");
    assert.match(
      billingBanner,
      /^\[FLEET MODE: vacation \(override: billing\) \| notify=silent, outbound=normal, execution=normal \| until .*09:00 America\/New_York \(2026-12-20T14:00:00\.000Z\)\]/,
    );
    assert.match(billingBanner, /notify=silent:/);
    assert.doesNotMatch(billingBanner, /execution=frozen/);
    assert.doesNotMatch(billingBanner, /outbound=ooo_facts/);

    // 3. Bot override making all 3 dials normal -> isNormal=true, mode=normal, empty banner
    const fullNormal = resolveFleetMode(rawVacation, now, "full-normal");
    assert.equal(fullNormal.isNormal, true);
    assert.equal(fullNormal.mode, "normal");
    assert.equal(fullNormal.notify, "all");
    assert.equal(fullNormal.outbound, "normal");
    assert.equal(fullNormal.execution, "normal");
    assert.equal(formatFleetModeBanner(fullNormal, "America/New_York"), "");

    // 4. Expired fleet mode ignores bot overrides (no stale override lingers)
    const expiredBilling = resolveFleetMode(rawVacation, Date.parse("2026-12-20T14:00:00.000Z"), "billing");
    assert.equal(expiredBilling.isNormal, true);
    assert.equal(expiredBilling.expired, true);
    assert.equal(expiredBilling.notify, "all");
    assert.equal(expiredBilling.outbound, "normal");
    assert.equal(expiredBilling.execution, "normal");
    assert.equal(expiredBilling.botOverride, null);

    // 5. Normal fleet mode ignores any stale bots overrides
    const staleNormal = resolveFleetMode(
      { mode: "normal", bots: { billing: { execution: "frozen", notify: "silent" } } },
      now,
      "billing",
    );
    assert.equal(staleNormal.isNormal, true);
    assert.equal(staleNormal.notify, "all");
    assert.equal(staleNormal.outbound, "normal");
    assert.equal(staleNormal.execution, "normal");
    assert.deepEqual(staleNormal.bots, {});

    // 6. writeFleetMode persists bots only when passed, validates strictly, and resets cleanly to normal
    writeFleetMode(
      dir,
      {
        mode: "vacation",
        until: "2026-12-20T14:00:00.000Z",
        bots: { Billing: { execution: "normal", outbound: "normal" } },
      },
      now,
    );
    const saved = JSON.parse(readFileSync(getModeFilePath(dir), "utf8"));
    assert.deepEqual(saved.bots, { billing: { execution: "normal", outbound: "normal" } });

    const readBilling = readFleetMode(dir, now, "billing");
    assert.equal(readBilling.notify, "silent");
    assert.equal(readBilling.outbound, "normal");
    assert.equal(readBilling.execution, "normal");
    const readOther = readFleetMode(dir, now, "chief-of-staff");
    assert.equal(readOther.execution, "frozen");
    assert.equal(readOther.outbound, "ooo_facts");

    const fleetStatus = formatFleetModeStatus(readFleetMode(dir, now), "America/New_York");
    assert.match(fleetStatus, /overrides: billing\(outbound=normal,execution=normal\)/);

    // Re-writing without bots drops bots cleanly
    writeFleetMode(dir, { mode: "focus" }, now);
    const savedFocus = JSON.parse(readFileSync(getModeFilePath(dir), "utf8"));
    assert.equal(savedFocus.bots, undefined);

    // Invalid bots specs fail loud on writeFleetMode
    assert.throws(() => writeFleetMode(dir, { mode: "vacation", bots: [] }, now), /Invalid bots overrides/);
    assert.throws(() => writeFleetMode(dir, { mode: "vacation", bots: { billing: { bogus: "x" } } }, now), /Unknown dial/);
    assert.throws(() => writeFleetMode(dir, { mode: "vacation", bots: { billing: { execution: "yolo" } } }, now), /Invalid execution dial/);

    // Reset to normal deletes mode.json cleanly
    writeFleetMode(dir, { mode: "normal" }, now);
    assert.equal(existsSync(getModeFilePath(dir)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no bot template script uses bare static import or unversioned import() of fleet-mode.mjs", () => {
  const templatesDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "packages", "extensions", "bots", "templates");
  const staticFleetModeRe = /^\s*import\b[^;\n]*from\s+["'][^"']*fleet-mode\.mjs["']/m;
  const unversionedDynamicRe = /import\(\s*modUrl\.href\s*\)/;

  const violations = [];
  for (const entry of readdirSync(templatesDir)) {
    if (!entry.endsWith(".mjs") || entry === "fleet-mode.mjs") continue;
    const fullPath = join(templatesDir, entry);
    const src = readFileSync(fullPath, "utf8");
    if (staticFleetModeRe.test(src)) violations.push(`${entry}: static import of fleet-mode.mjs`);
    if (unversionedDynamicRe.test(src)) violations.push(`${entry}: unversioned import(modUrl.href)`);
  }
  assert.deepEqual(violations, [], `Stale-ESM-cache defect class detected:\n${violations.join("\n")}`);
});

test("pr-watch, repo-audit-watch, bot-notify, morning-brief, and calibration-and-cost-retro live-reload fleet-mode.mjs on mtime change with zero steady-state leak", async () => {
  const templatesDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "packages", "extensions", "bots", "templates");
  const root = mkdtempSync(join(tmpdir(), "fleet-mode-mtime-reload-"));
  const botsDir = join(root, "bots");
  const sharedDir = join(botsDir, "_shared");
  const billingDir = join(botsDir, "billing");
  const cosTriggersDir = join(botsDir, "chief-of-staff", "triggers");
  mkdirSync(sharedDir, { recursive: true });
  mkdirSync(billingDir, { recursive: true });
  mkdirSync(cosTriggersDir, { recursive: true });

  const counterKey = `__fleetModeAllLoadCount_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  globalThis[counterKey] = 0;

  try {
    const sharedScripts = ["pr-watch.mjs", "repo-audit-watch.mjs", "bot-notify.mjs"];
    for (const name of sharedScripts) {
      copyFileSync(join(templatesDir, name), join(sharedDir, name));
    }
    copyFileSync(join(templatesDir, "morning-brief.mjs"), join(cosTriggersDir, "morning-brief.mjs"));
    copyFileSync(join(templatesDir, "calibration-and-cost-retro.mjs"), join(cosTriggersDir, "calibration-and-cost-retro.mjs"));

    const fmPath = join(sharedDir, "fleet-mode.mjs");
    const writeV1 = () => {
      writeFileSync(
        fmPath,
        [
          `globalThis[${JSON.stringify(counterKey)}] = (globalThis[${JSON.stringify(counterKey)}] || 0) + 1;`,
          `export function readFleetMode() { return { isNormal: false, mode: "vacation", notify: "silent", outbound: "ooo_facts", execution: "frozen" }; }`,
          `export function resolveFleetMode(raw) { return raw; }`,
          `export function prependFleetModeBanner(msg) { return msg; }`,
        ].join("\n"),
        "utf8",
      );
      const t1 = new Date("2026-12-17T08:00:00Z");
      utimesSync(fmPath, t1, t1);
    };
    const writeV2 = () => {
      const realFmSrc = readFileSync(join(templatesDir, "fleet-mode.mjs"), "utf8");
      writeFileSync(
        fmPath,
        `globalThis[${JSON.stringify(counterKey)}] = (globalThis[${JSON.stringify(counterKey)}] || 0) + 1;\n${realFmSrc}`,
        "utf8",
      );
      const t2 = new Date("2026-12-17T09:00:00Z");
      utimesSync(fmPath, t2, t2);
    };

    writeV1();

    const nowMs = Date.parse("2026-12-17T10:00:00Z"); // Thu 10:00 UTC
    writeFileSync(
      join(sharedDir, "mode.json"),
      JSON.stringify({
        mode: "vacation",
        until: "2026-12-20T14:00:00Z",
        bots: {
          billing: { execution: "normal", outbound: "normal", notify: "all" },
          "chief-of-staff": { execution: "normal", outbound: "normal", notify: "all" },
        },
      }),
    );

    writeFileSync(
      join(billingDir, "pr-watches.json"),
      JSON.stringify([{ id: "pr-1", url: "https://github.com/example-org/billing-api/pull/1", on: ["approved"], emitIfAlreadyApproved: true }]),
    );
    writeFileSync(
      join(billingDir, "repo-audit-watches.json"),
      JSON.stringify([{ id: "ra-1", repo: "example-org/billing-api", ownerBot: "billing" }]),
    );
    const fakePing = ["https://hooks.slack.com", "triggers", "T1", "1", "a"].join("/");
    const fakeLog = ["https://hooks.slack.com", "triggers", "T1", "2", "b"].join("/");
    writeFileSync(
      join(root, "bot-notify-webhooks.json"),
      JSON.stringify({ pingWebhookUrl: fakePing, logWebhookUrl: fakeLog }),
    );
    writeFileSync(
      join(sharedDir, "slack-inbox.config.json"),
      JSON.stringify({
        selfDmChannelId: "D_SELF",
        workspaceUrl: "https://example.slack.com",
        morningBrief: { timeZone: "UTC", workdays: [1, 2, 3, 4, 5], startHour: 9, catchupEndHour: 15, includeGitHubPrs: false },
        calibrationRetro: { timeZone: "UTC", workdays: [1, 2, 3, 4, 5], startHour: 12 },
      }),
    );

    const [prMod, repoAuditMod, notifyMod, briefMod, retroMod] = await Promise.all([
      import(pathToFileURL(join(sharedDir, "pr-watch.mjs")).href),
      import(pathToFileURL(join(sharedDir, "repo-audit-watch.mjs")).href),
      import(pathToFileURL(join(sharedDir, "bot-notify.mjs")).href),
      import(pathToFileURL(join(cosTriggersDir, "morning-brief.mjs")).href),
      import(pathToFileURL(join(cosTriggersDir, "calibration-and-cost-retro.mjs")).href),
    ]);

    let prCalls = 0;
    let auditCalls = 0;
    let notifyCalls = 0;
    const briefEmits = [];

    const makeBaseCtx = () => ({
      botsRoot: botsDir,
      bot: { id: "billing", dir: billingDir },
      now: () => nowMs,
      state: {},
      saveState: async () => {},
      emit: () => {},
    });
    const makeCosCtx = () => ({
      botsRoot: botsDir,
      bot: { id: "chief-of-staff", dir: join(botsDir, "chief-of-staff") },
      now: () => nowMs,
      state: {},
      saveState: async () => {},
      emit: (m) => briefEmits.push(m),
    });

    // Under v1 (stale frozen without overrides): every watcher skips, morning-brief skips, bot-notify suppresses self-DM ping
    await prMod.run(makeBaseCtx(), { nowMs, fetchPr: async () => { prCalls++; return { state: "OPEN", reviewDecision: "APPROVED", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", headRefOid: "abc", baseRefName: "main", statusCheckRollup: [] }; } });
    await repoAuditMod.run(makeBaseCtx(), { nowMs, fetchDefaultBranch: async () => "main", fetchHeadCommit: async () => { auditCalls++; return { sha: "1234567890abcdef", date: "2026-12-17T09:00:00Z" }; } });
    await briefMod.run(makeCosCtx());
    await retroMod.run(makeCosCtx());
    const v1Notify = await notifyMod.notifySlackSend({
      bot: "billing",
      channelId: "D_SELF",
      message: "🤖 *Decision: Ship release v2?*",
      agentDir: root,
      nowMs,
      fetchImpl: async () => { notifyCalls++; return { ok: true, status: 200 }; },
    });

    assert.equal(prCalls, 0);
    assert.equal(auditCalls, 0);
    assert.equal(briefEmits.length, 0);
    assert.equal(v1Notify.skipped, "mode_notify_silent");
    assert.equal(notifyCalls, 0);
    assert.equal(globalThis[counterKey], 1, "all 5 scripts share one ESM evaluation of fleet-mode v1");

    // Edit fleet-mode.mjs in place to v2 (with per-bot overrides) without reloading any script
    writeV2();

    await prMod.run(makeBaseCtx(), { nowMs, fetchPr: async () => { prCalls++; return { state: "OPEN", reviewDecision: "APPROVED", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", headRefOid: "abc", baseRefName: "main", statusCheckRollup: [] }; } });
    await repoAuditMod.run(makeBaseCtx(), { nowMs, fetchDefaultBranch: async () => "main", fetchHeadCommit: async () => { auditCalls++; return { sha: "1234567890abcdef", date: "2026-12-17T09:00:00Z" }; } });
    await briefMod.run(makeCosCtx());
    await retroMod.run(makeCosCtx());
    const v2Notify = await notifyMod.notifySlackSend({
      bot: "billing",
      channelId: "D_SELF",
      message: "🤖 *Decision: Ship release v2?*",
      agentDir: root,
      nowMs,
      fetchImpl: async () => { notifyCalls++; return { ok: true, status: 200 }; },
    });

    assert.equal(prCalls, 1, "pr-watch must live-reload fleet-mode v2");
    assert.equal(auditCalls, 1, "repo-audit-watch must live-reload fleet-mode v2");
    assert.equal(briefEmits.length, 1, "morning-brief must live-reload fleet-mode v2");
    assert.equal(v2Notify.ok, true, "bot-notify must live-reload fleet-mode v2");
    assert.equal(notifyCalls, 1);
    assert.equal(globalThis[counterKey], 2, "all 5 scripts share one ESM evaluation of fleet-mode v2");

    // Steady-state repeat calls with unchanged mtime must not re-evaluate fleet-mode.mjs
    await prMod.run(makeBaseCtx(), { nowMs, fetchPr: async () => { prCalls++; return { state: "OPEN", reviewDecision: "APPROVED", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", headRefOid: "abc", baseRefName: "main", statusCheckRollup: [] }; } });
    await repoAuditMod.run(makeBaseCtx(), { nowMs, fetchDefaultBranch: async () => "main", fetchHeadCommit: async () => { auditCalls++; return { sha: "1234567890abcdef", date: "2026-12-17T09:00:00Z" }; } });
    await briefMod.run(makeCosCtx());
    await retroMod.run(makeCosCtx());
    await notifyMod.notifySlackSend({
      bot: "billing",
      channelId: "D_SELF",
      message: "hello again",
      agentDir: root,
      nowMs,
      fetchImpl: async () => { notifyCalls++; return { ok: true, status: 200 }; },
    });
    assert.equal(globalThis[counterKey], 2, "steady-state repeat ticks must not leak new ESM module instances");
  } finally {
    delete globalThis[counterKey];
    rmSync(root, { recursive: true, force: true });
  }
});
