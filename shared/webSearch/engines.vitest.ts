import { describe, expect, test } from "vitest";

import {
  classifyWebSearchFailure,
  normalizeWebSearchOrder,
  parseWebSearchEnvOverride,
  WEB_SEARCH_ENGINES,
  webSearchChipLabel,
  webSearchEngine,
  webSearchLowCredit,
} from "./engines";

describe("generic web search engine model", () => {
  test("every engine renders from one definition", () => {
    expect(WEB_SEARCH_ENGINES.map((e) => e.id)).toEqual([
      "exa",
      "ddgs",
      "ddgs-duckduckgo",
      "crawl4ai",
    ]);
    for (const engine of WEB_SEARCH_ENGINES) {
      expect(engine.name).toBeTruthy();
      expect(engine.typeLabel).toBeTruthy();
      expect(engine.toolLabel).toBeTruthy();
    }
    expect(
      WEB_SEARCH_ENGINES.find((e) => e.id === "exa")?.credential?.required,
    ).toBe(false);
    expect(
      WEB_SEARCH_ENGINES.find((e) => e.id === "crawl4ai")?.credential?.required,
    ).toBe(true);
  });

  test("order migration keeps saved order, appends missing, primary first", () => {
    expect(normalizeWebSearchOrder(["crawl4ai", "exa"], "exa")).toEqual([
      "exa",
      "crawl4ai",
      "ddgs",
      "ddgs-duckduckgo",
    ]);
    expect(normalizeWebSearchOrder(undefined, "ddgs")).toEqual([
      "ddgs",
      "exa",
      "ddgs-duckduckgo",
      "crawl4ai",
    ]);
    expect(normalizeWebSearchOrder(["bogus", "exa", "exa"], "exa")).toEqual([
      "exa",
      "ddgs",
      "ddgs-duckduckgo",
      "crawl4ai",
    ]);
  });

  test("environment override accepts crawl4ai and rejects unknown", () => {
    expect(parseWebSearchEnvOverride("crawl4ai")).toBe("crawl4ai");
    expect(parseWebSearchEnvOverride("")).toBeUndefined();
    expect(() => parseWebSearchEnvOverride("bing")).toThrow(
      /Unknown web search provider/,
    );
  });

  test("composer chip labels are generic per engine definition", () => {
    const format = (credits: number) => `${credits} credits`;
    expect(webSearchChipLabel(webSearchEngine("exa"), undefined, format)).toBe(
      "Keyless",
    );
    expect(
      webSearchChipLabel(
        webSearchEngine("exa"),
        {
          id: "exa",
          state: "ready",
          message: "",
          hasKey: true,
          connected: true,
        },
        format,
      ),
    ).toBe("API key");
    expect(webSearchChipLabel(webSearchEngine("ddgs"), undefined, format)).toBe(
      "Free",
    );
    expect(
      webSearchChipLabel(webSearchEngine("ddgs-duckduckgo"), undefined, format),
    ).toBe("Free");
    // Unknown paid balance hides, never a fake zero.
    expect(
      webSearchChipLabel(webSearchEngine("crawl4ai"), undefined, format),
    ).toBeUndefined();
    const low = {
      id: "crawl4ai" as const,
      state: "ready" as const,
      message: "",
      creditsLeft: 42.5,
      connected: true,
    };
    expect(webSearchChipLabel(webSearchEngine("crawl4ai"), low, format)).toBe(
      "42.5 credits",
    );
    expect(webSearchLowCredit(webSearchEngine("crawl4ai"), low)).toBe(true);
    expect(
      webSearchLowCredit(webSearchEngine("crawl4ai"), {
        ...low,
        creditsLeft: 1093.6,
      }),
    ).toBe(false);
  });

  test("failure classification is generic", () => {
    expect(classifyWebSearchFailure("invalid key 401")).toBe("invalid-key");
    expect(classifyWebSearchFailure("credits used up")).toBe("quota-exhausted");
    expect(classifyWebSearchFailure("rate limit 429")).toBe("rate-limited");
    expect(classifyWebSearchFailure("CLI not found, install it")).toBe(
      "needs-setup",
    );
    expect(classifyWebSearchFailure("socket closed")).toBe("connection-failed");
  });
});
