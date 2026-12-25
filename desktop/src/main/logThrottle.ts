/**
 * Dedupe repeated log lines (e.g. engine-stop send failures):
 * first occurrence logs, repeats within the window are counted and
 * suppressed, next log after the window reports the suppressed count.
 */
export class LogThrottle {
  private entries = new Map<string, { last: number; suppressed: number }>();
  private windowMs: number;
  constructor(windowMs = 30_000) {
    this.windowMs = windowMs;
  }
  /** Returns suppressed count to report, or -1 to suppress this line. */
  check(key: string, now = Date.now()): number {
    const entry = this.entries.get(key);
    if (!entry || now - entry.last >= this.windowMs) {
      const suppressed = entry?.suppressed ?? 0;
      this.entries.set(key, { last: now, suppressed: 0 });
      if (this.entries.size > 256) this.entries.clear();
      return suppressed;
    }
    entry.suppressed += 1;
    return -1;
  }
}
