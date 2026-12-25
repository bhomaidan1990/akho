/**
 * Recorded token usage per provider/model, aggregated from the local
 * `tokens_generated` sqlite table (see backend/data/devdataSqlite.ts).
 *
 * This is the only usage source for the Providers dashboard: there is
 * no second store, and nothing here is estimated. Quota, cost, and
 * last-error are deliberately absent — Continue does not receive them
 * from providers, so the UI labels them unknown instead of inventing
 * values. No secret material ever appears in this payload.
 */

/** Number of trailing days (UTC, including today) in `daily`. */
export const PROVIDER_USAGE_DAYS = 14;

export interface ProviderUsageDay {
  /** UTC calendar day, `YYYY-MM-DD`. */
  day: string;
  promptTokens: number;
  generatedTokens: number;
  totalTokens: number;
}

export interface ProviderModelUsage {
  /** Provider name as logged at request time (ILLM.providerName). */
  provider: string;
  /** Model id as logged at request time. */
  model: string;
  /** All-time recorded prompt tokens for this provider/model. */
  promptTokens: number;
  /** All-time recorded generated tokens for this provider/model. */
  generatedTokens: number;
  totalTokens: number;
  /** All-time recorded requests (rows) for this provider/model. */
  requests: number;
  /** ISO timestamp of the most recent recorded request, if any. */
  lastUsedAt?: string;
  /**
   * Exactly PROVIDER_USAGE_DAYS entries, oldest first, ending today
   * (UTC). Days with no recorded usage are present with zeroes so the
   * sparkline never silently compresses time.
   */
  daily: ProviderUsageDay[];
}
