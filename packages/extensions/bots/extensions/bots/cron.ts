// Pure 5-field cron expression parser and schedule calculator (minute hour dom month dow).
// Uses local time, supports *, strict non-negative integer literals, ranges (1-5), lists (1,3,5),
// and steps (*/15, 1-10/2).
import { ValidationError } from "./types.ts";

export interface ParsedCron {
  expression: string;
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  daysOfMonth: ReadonlySet<number>;
  months: ReadonlySet<number>;
  daysOfWeek: ReadonlySet<number>;
}

const DIGITS_ONLY = /^\d+$/;

function parseUnsignedInt(token: string, fieldName: string): number {
  if (!DIGITS_ONLY.test(token)) {
    throw new ValidationError(`Cron ${fieldName} invalid integer "${token}".`);
  }
  return Number(token);
}

function parseField(raw: string, min: number, max: number, fieldName: string, normalizeDow = false): Set<number> {
  const out = new Set<number>();
  const parts = raw.split(",");
  if (parts.length === 0) throw new ValidationError(`Cron ${fieldName} field is empty.`);

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) throw new ValidationError(`Cron ${fieldName} has an empty list item.`);

    const stepSplit = trimmed.split("/");
    if (stepSplit.length > 2) throw new ValidationError(`Cron ${fieldName} invalid token "${trimmed}".`);
    const rangePart = stepSplit[0]!;
    const step = stepSplit.length === 2 ? parseUnsignedInt(stepSplit[1]!, fieldName) : 1;
    if (step <= 0) {
      throw new ValidationError(`Cron ${fieldName} step must be > 0 in "${trimmed}".`);
    }

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2) throw new ValidationError(`Cron ${fieldName} invalid range "${rangePart}".`);
      start = parseUnsignedInt(bounds[0]!, fieldName);
      end = parseUnsignedInt(bounds[1]!, fieldName);
      if (start > end) {
        throw new ValidationError(`Cron ${fieldName} invalid range "${rangePart}".`);
      }
    } else {
      const single = parseUnsignedInt(rangePart, fieldName);
      start = single;
      end = stepSplit.length === 2 ? max : single;
    }

    const upperLimit = normalizeDow ? 7 : max;
    if (start < min || end > upperLimit) {
      throw new ValidationError(`Cron ${fieldName} value "${trimmed}" out of bounds (${min}-${max}).`);
    }

    for (let v = start; v <= end; v += step) {
      out.add(normalizeDow && v === 7 ? 0 : v);
    }
  }

  if (out.size === 0) throw new ValidationError(`Cron ${fieldName} matched no values.`);
  return out;
}

export function parseCronExpression(expression: string): ParsedCron {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new ValidationError(
      `Invalid cron expression "${expression}": expected 5 numeric fields (minute hour day-of-month month day-of-week).`,
    );
  }
  return {
    expression: fields.join(" "),
    minutes: parseField(fields[0]!, 0, 59, "minute"),
    hours: parseField(fields[1]!, 0, 23, "hour"),
    daysOfMonth: parseField(fields[2]!, 1, 31, "day-of-month"),
    months: parseField(fields[3]!, 1, 12, "month"),
    daysOfWeek: parseField(fields[4]!, 0, 6, "day-of-week", true),
  };
}

export function matchesCron(parsed: ParsedCron, date: Date): boolean {
  return (
    parsed.minutes.has(date.getMinutes()) &&
    parsed.hours.has(date.getHours()) &&
    parsed.daysOfMonth.has(date.getDate()) &&
    parsed.months.has(date.getMonth() + 1) &&
    parsed.daysOfWeek.has(date.getDay())
  );
}

/**
 * Computes the next timestamp strictly after `afterMs` (rounded to the next minute boundary)
 * that matches `parsed`, searching up to 4 years ahead.
 */
export function nextCronTime(parsed: ParsedCron, afterMs: number): number | undefined {
  const cursor = new Date(afterMs);
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  const limitYear = cursor.getFullYear() + 4;
  while (cursor.getFullYear() <= limitYear) {
    if (!parsed.months.has(cursor.getMonth() + 1)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    if (!parsed.daysOfMonth.has(cursor.getDate()) || !parsed.daysOfWeek.has(cursor.getDay())) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    if (!parsed.hours.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!parsed.minutes.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      continue;
    }
    return cursor.getTime();
  }
  return undefined;
}
