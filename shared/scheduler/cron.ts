/**
 * Minimal 5-field cron parser (minute hour day-of-month month day-of-week).
 *
 * Design adapted from aaif-goose/goose scheduler (Apache-2.0):
 * https://github.com/aaif-goose/goose/tree/main/crates/goose/src/scheduler
 * Reimplemented in TypeScript; no goose code copied.
 *
 * Supports: `*`, `?` (= `*`), lists `1,15`, ranges `1-5`, steps
 * `*\/15`, `1-30/2`, `2/3` (from 2 to max), month names JAN-DEC and
 * weekday names SUN-SAT. Day-of-week 0 and 7 both mean Sunday.
 * When both day-of-month and day-of-week are restricted, standard cron
 * OR semantics apply (a day matches if either field matches).
 * Times are local time, matching desktop expectations.
 */

const MONTH_NAMES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};
const DOW_NAMES: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

export interface CronExpression {
  source: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
}

function parseValue(
  token: string,
  names: Record<string, number> | undefined,
  field: string,
): number {
  const upper = token.toUpperCase();
  if (names && upper in names) {
    return names[upper];
  }
  if (!/^\d+$/.test(token)) {
    throw new Error(`Invalid cron ${field} value: "${token}"`);
  }
  return Number(token);
}

function parseField(
  field: string,
  min: number,
  max: number,
  label: string,
  names?: Record<string, number>,
): { values: Set<number>; restricted: boolean } {
  const values = new Set<number>();
  const restricted = field !== "*" && field !== "?";
  for (const part of field.split(",")) {
    if (!part) {
      throw new Error(`Invalid cron ${label} field: "${field}"`);
    }
    const [rangePart, stepPart, ...rest] = part.split("/");
    if (rest.length > 0) {
      throw new Error(`Invalid cron ${label} field: "${part}"`);
    }
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart) || Number(stepPart) < 1) {
        throw new Error(`Invalid cron ${label} step: "${part}"`);
      }
      step = Number(stepPart);
    }
    let lo: number;
    let hi: number;
    if (rangePart === "*" || rangePart === "?") {
      lo = min;
      hi = max;
    } else if (rangePart.includes("-")) {
      const [a, b, ...extra] = rangePart.split("-");
      if (extra.length > 0 || !a || !b) {
        throw new Error(`Invalid cron ${label} range: "${part}"`);
      }
      lo = parseValue(a, names, label);
      hi = parseValue(b, names, label);
    } else {
      lo = parseValue(rangePart, names, label);
      hi = stepPart !== undefined ? max : lo;
    }
    if (lo < min || hi > max || lo > hi) {
      throw new Error(
        `Cron ${label} value out of range ${min}-${max}: "${part}"`,
      );
    }
    for (let v = lo; v <= hi; v += step) {
      values.add(v);
    }
  }
  if (values.size === 0) {
    throw new Error(`Cron ${label} field matches nothing: "${field}"`);
  }
  return { values, restricted };
}

export function parseCron(expression: string): CronExpression {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Cron expression must have 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}: "${expression}"`,
    );
  }
  const minutes = parseField(fields[0], 0, 59, "minute");
  const hours = parseField(fields[1], 0, 23, "hour");
  const dom = parseField(fields[2], 1, 31, "day-of-month");
  const months = parseField(fields[3], 1, 12, "month", MONTH_NAMES);
  const dowRaw = parseField(fields[4], 0, 7, "day-of-week", DOW_NAMES);
  const daysOfWeek = new Set<number>();
  for (const d of dowRaw.values) {
    daysOfWeek.add(d === 7 ? 0 : d);
  }
  return {
    source: expression.trim(),
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: dom.values,
    months: months.values,
    daysOfWeek,
    domRestricted: dom.restricted,
    dowRestricted: dowRaw.restricted,
  };
}

export function isValidCron(expression: string): boolean {
  try {
    parseCron(expression);
    return true;
  } catch {
    return false;
  }
}

export function cronMatches(cron: CronExpression, date: Date): boolean {
  if (!cron.minutes.has(date.getMinutes())) return false;
  if (!cron.hours.has(date.getHours())) return false;
  if (!cron.months.has(date.getMonth() + 1)) return false;
  const domMatch = cron.daysOfMonth.has(date.getDate());
  const dowMatch = cron.daysOfWeek.has(date.getDay());
  if (cron.domRestricted && cron.dowRestricted) {
    return domMatch || dowMatch;
  }
  if (cron.domRestricted) return domMatch;
  if (cron.dowRestricted) return dowMatch;
  return true;
}

/**
 * Next fire time strictly after `from`, at minute granularity (seconds 0).
 * Searches up to ~5 years (covers Feb 29 schedules); returns null if the
 * expression can never fire (e.g. Feb 30).
 */
export function nextCronRun(
  expression: string | CronExpression,
  from: Date = new Date(),
): Date | null {
  const cron =
    typeof expression === "string" ? parseCron(expression) : expression;
  const candidate = new Date(
    (Math.floor(from.getTime() / 60_000) + 1) * 60_000,
  );
  const limitMinutes = 5 * 366 * 24 * 60;
  for (let i = 0; i < limitMinutes; i++) {
    if (cronMatches(cron, candidate)) {
      return new Date(candidate);
    }
    candidate.setTime(candidate.getTime() + 60_000);
  }
  return null;
}

/** Human-readable summary for common patterns; falls back to the raw cron. */
export function describeCron(expression: string): string {
  const trimmed = expression.trim();
  const presets: Record<string, string> = {
    "* * * * *": "Every minute",
    "*/5 * * * *": "Every 5 minutes",
    "*/15 * * * *": "Every 15 minutes",
    "*/30 * * * *": "Every 30 minutes",
    "0 * * * *": "Every hour",
    "0 9 * * *": "Daily at 09:00",
    "0 9 * * 1-5": "Weekdays at 09:00",
    "0 9 * * 1": "Mondays at 09:00",
    "0 0 * * *": "Daily at midnight",
    "0 0 * * 0": "Sundays at midnight",
  };
  return presets[trimmed] ?? `Cron: ${trimmed}`;
}

export const CRON_PRESETS: { label: string; cron: string }[] = [
  { label: "Every minute", cron: "* * * * *" },
  { label: "Every 5 minutes", cron: "*/5 * * * *" },
  { label: "Every 15 minutes", cron: "*/15 * * * *" },
  { label: "Every hour", cron: "0 * * * *" },
  { label: "Daily at 09:00", cron: "0 9 * * *" },
  { label: "Weekdays at 09:00", cron: "0 9 * * 1-5" },
  { label: "Mondays at 09:00", cron: "0 9 * * 1" },
  { label: "Custom…", cron: "" },
];
