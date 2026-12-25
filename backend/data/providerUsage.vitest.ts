import { describe, expect, it } from "vitest";

import {
  assembleProviderUsage,
  providerUsageWindowDays,
} from "./providerUsage.js";

const NOW = new Date("2026-12-16T22:30:00Z");

describe("providerUsageWindowDays", () => {
  it("returns 14 UTC days ending today, oldest first", () => {
    const days = providerUsageWindowDays(NOW);
    expect(days).toHaveLength(14);
    expect(days[0]).toBe("2026-12-03");
    expect(days[13]).toBe("2026-12-16");
  });
});

describe("assembleProviderUsage", () => {
  it("aggregates totals, requests, last-used and a zero-filled 14-day series", () => {
    const [row] = assembleProviderUsage(
      [
        {
          provider: "ollama",
          model: "llama3",
          promptTokens: 1000,
          generatedTokens: 500,
          requests: 7,
          lastUsedAt: "2026-12-16 21:05:00",
        },
      ],
      [
        {
          provider: "ollama",
          model: "llama3",
          day: "2026-12-16",
          promptTokens: 300,
          generatedTokens: 100,
        },
        {
          provider: "ollama",
          model: "llama3",
          day: "2026-12-03",
          promptTokens: 10,
          generatedTokens: 5,
        },
        // Outside the 14-day window: must not leak into the series.
        {
          provider: "ollama",
          model: "llama3",
          day: "2026-11-01",
          promptTokens: 999,
          generatedTokens: 999,
        },
      ],
      NOW,
    );
    expect(row).toMatchObject({
      provider: "ollama",
      model: "llama3",
      promptTokens: 1000,
      generatedTokens: 500,
      totalTokens: 1500,
      requests: 7,
      lastUsedAt: "2026-12-16T21:05:00Z",
    });
    expect(row.daily).toHaveLength(14);
    expect(row.daily[0]).toEqual({
      day: "2026-12-03",
      promptTokens: 10,
      generatedTokens: 5,
      totalTokens: 15,
    });
    expect(row.daily[1]).toEqual({
      day: "2026-12-04",
      promptTokens: 0,
      generatedTokens: 0,
      totalTokens: 0,
    });
    expect(row.daily[13].totalTokens).toBe(400);
  });

  it("handles null sums and missing last-used without inventing values", () => {
    const [row] = assembleProviderUsage(
      [
        {
          provider: "gemini",
          model: "gemini-flash",
          promptTokens: null,
          generatedTokens: null,
          requests: 1,
          lastUsedAt: null,
        },
      ],
      [],
      NOW,
    );
    expect(row.totalTokens).toBe(0);
    expect(row.lastUsedAt).toBeUndefined();
    expect(row.daily.every((d) => d.totalTokens === 0)).toBe(true);
  });

  it("returns an empty list for no recorded usage", () => {
    expect(assembleProviderUsage([], [], NOW)).toEqual([]);
  });
});
