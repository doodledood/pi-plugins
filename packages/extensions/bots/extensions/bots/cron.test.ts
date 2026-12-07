import assert from "node:assert/strict";
import test from "node:test";
import { matchesCron, nextCronTime, parseCronExpression } from "./cron.ts";
import { parseTrigger } from "./store.ts";
import { ValidationError } from "./types.ts";

test("parseCronExpression validates syntax, strict unsigned integers, and bounds", () => {
  const every15 = parseCronExpression("*/15 9-17 * * 1-5");
  assert.deepEqual([...every15.minutes], [0, 15, 30, 45]);
  assert.deepEqual([...every15.hours], [9, 10, 11, 12, 13, 14, 15, 16, 17]);
  assert.deepEqual([...every15.daysOfWeek], [1, 2, 3, 4, 5]);

  const sunday7 = parseCronExpression("0 0 * * 7");
  assert.equal(sunday7.daysOfWeek.has(0), true, "day-of-week 7 normalizes to Sunday (0)");

  assert.throws(() => parseCronExpression("* * * *"), ValidationError);
  assert.throws(() => parseCronExpression("60 * * * *"), ValidationError);
  assert.throws(() => parseCronExpression("*/0 * * * *"), ValidationError);
  assert.throws(() => parseCronExpression("5-2 * * * *"), ValidationError);
  assert.throws(() => parseCronExpression("mon * * * *"), ValidationError);
  // Strict unsigned integers: reject -5, scientific notation, and hex!
  assert.throws(() => parseCronExpression("-5 * * * *"), ValidationError);
  assert.throws(() => parseCronExpression("1e1 * * * *"), ValidationError);
  assert.throws(() => parseCronExpression("0x10 * * * *"), ValidationError);
  // Reject impossible calendar date (Feb 31) in parseTrigger!
  assert.throws(() => parseTrigger({ id: "bad-feb", kind: "cron", cron: "0 0 31 2 *", prompt: "never" }), ValidationError);
});

test("matchesCron and nextCronTime compute exact next matching minute", () => {
  const parsed = parseCronExpression("30 14 * * *");
  const base = new Date(2026, 5, 10, 14, 29, 10, 0);
  const next = nextCronTime(parsed, base.getTime());
  assert.ok(next !== undefined);
  const nextDate = new Date(next);
  assert.equal(nextDate.getFullYear(), 2026);
  assert.equal(nextDate.getMonth(), 5);
  assert.equal(nextDate.getDate(), 10);
  assert.equal(nextDate.getHours(), 14);
  assert.equal(nextDate.getMinutes(), 30);
  assert.equal(matchesCron(parsed, nextDate), true);

  // Immediately after 14:30 advances to next day's 14:30.
  const nextDay = nextCronTime(parsed, next);
  assert.ok(nextDay !== undefined);
  const nextDayDate = new Date(nextDay);
  assert.equal(nextDayDate.getDate(), 11);
  assert.equal(nextDayDate.getHours(), 14);
  assert.equal(nextDayDate.getMinutes(), 30);
});
