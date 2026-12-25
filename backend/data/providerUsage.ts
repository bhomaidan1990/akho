import {
  PROVIDER_USAGE_DAYS,
  ProviderModelUsage,
  ProviderUsageDay,
} from "@continuedev/shared/contracts/providerUsage";

/**
 * Pure assembly of Providers-dashboard usage from `tokens_generated`
 * aggregate rows. Kept separate from devdataSqlite.ts so it can be
 * unit-tested without loading the native sqlite addon.
 *
 * Timestamps in tokens_generated are sqlite CURRENT_TIMESTAMP values
 * (UTC, `YYYY-MM-DD HH:MM:SS`), and daily buckets are UTC days; the
 * 14-day window therefore ends on the current UTC day.
 */

export interface ProviderUsageTotalsRow {
  provider: string;
  model: string;
  promptTokens: number | null;
  generatedTokens: number | null;
  requests: number;
  lastUsedAt: string | null;
}

export interface ProviderUsageDailyRow {
  provider: string;
  model: string;
  day: string;
  promptTokens: number | null;
  generatedTokens: number | null;
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** The PROVIDER_USAGE_DAYS UTC days ending on `now`'s UTC day, oldest first. */
export function providerUsageWindowDays(now: Date): string[] {
  const days: string[] = [];
  const end = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  for (let i = PROVIDER_USAGE_DAYS - 1; i >= 0; i--) {
    days.push(utcDay(new Date(end - i * 24 * 60 * 60 * 1000)));
  }
  return days;
}

function toIsoTimestamp(value: string | null): string | undefined {
  if (!value) {
    return undefined;
  }
  // sqlite CURRENT_TIMESTAMP: "YYYY-MM-DD HH:MM:SS" in UTC.
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(value);
  if (match) {
    return `${match[1]}T${match[2]}Z`;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

export function assembleProviderUsage(
  totals: ProviderUsageTotalsRow[],
  dailyRows: ProviderUsageDailyRow[],
  now: Date = new Date(),
): ProviderModelUsage[] {
  const windowDays = providerUsageWindowDays(now);
  const inWindow = new Set(windowDays);

  const dailyByKey = new Map<string, Map<string, ProviderUsageDay>>();
  for (const row of dailyRows) {
    if (!inWindow.has(row.day)) {
      continue;
    }
    const key = `${row.provider}\n${row.model}`;
    let byDay = dailyByKey.get(key);
    if (!byDay) {
      byDay = new Map();
      dailyByKey.set(key, byDay);
    }
    const promptTokens = row.promptTokens ?? 0;
    const generatedTokens = row.generatedTokens ?? 0;
    const existing = byDay.get(row.day);
    if (existing) {
      existing.promptTokens += promptTokens;
      existing.generatedTokens += generatedTokens;
      existing.totalTokens += promptTokens + generatedTokens;
    } else {
      byDay.set(row.day, {
        day: row.day,
        promptTokens,
        generatedTokens,
        totalTokens: promptTokens + generatedTokens,
      });
    }
  }

  return totals.map((row) => {
    const promptTokens = row.promptTokens ?? 0;
    const generatedTokens = row.generatedTokens ?? 0;
    const byDay = dailyByKey.get(`${row.provider}\n${row.model}`);
    return {
      provider: row.provider,
      model: row.model,
      promptTokens,
      generatedTokens,
      totalTokens: promptTokens + generatedTokens,
      requests: row.requests ?? 0,
      lastUsedAt: toIsoTimestamp(row.lastUsedAt),
      daily: windowDays.map(
        (day) =>
          byDay?.get(day) ?? {
            day,
            promptTokens: 0,
            generatedTokens: 0,
            totalTokens: 0,
          },
      ),
    };
  });
}
