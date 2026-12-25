import { afterEach, describe, expect, test, vi } from "vitest";

import {
  firecrawlScrape,
  getFirecrawlConfig,
} from "./firecrawl";

function reply(body: object, status = 200) {
  return { ok: status < 400, status, statusText: "", json: async () => body };
}

async function collect<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of gen) {
    out.push(item);
  }
  return out;
}

const local = { apiUrl: "http://localhost:3002" };

afterEach(() => {
  vi.useRealTimers();
});

describe("getFirecrawlConfig", () => {
  test("is off unless the API URL is set", () => {
    expect(getFirecrawlConfig({})).toBeUndefined();
    expect(
      getFirecrawlConfig({ CONTINUE_FIRECRAWL_API_URL: "  " }),
    ).toBeUndefined();
  });

  test("trims the URL and key", () => {
    expect(
      getFirecrawlConfig({
        CONTINUE_FIRECRAWL_API_URL: " https://api.firecrawl.dev/ ",
        CONTINUE_FIRECRAWL_API_KEY: " fc-key ",
      }),
    ).toEqual({ apiUrl: "https://api.firecrawl.dev", apiKey: "fc-key" });
  });

  test("rejects URLs that are not http or https", () => {
    expect(() =>
      getFirecrawlConfig({ CONTINUE_FIRECRAWL_API_URL: "localhost:3002" }),
    ).toThrow(/only http and https/);
    expect(() =>
      getFirecrawlConfig({ CONTINUE_FIRECRAWL_API_URL: "not a url" }),
    ).toThrow(/Invalid CONTINUE_FIRECRAWL_API_URL/);
  });
});

describe("firecrawlScrape", () => {
  test("sends the key only when one is configured", async () => {
    const fetchFn = vi.fn(async () =>
      reply({
        success: true,
        data: { markdown: "# Hi", metadata: { title: "Hi", statusCode: 200 } },
      }),
    );

    await expect(
      firecrawlScrape("https://example.com", local, fetchFn),
    ).resolves.toEqual({ title: "Hi", markdown: "# Hi" });
    await firecrawlScrape(
      "https://example.com",
      { ...local, apiKey: "fc-key" },
      fetchFn,
    );

    const [url, first] = fetchFn.mock.calls[0] as any[];
    const second = (fetchFn.mock.calls[1] as any[])[1];
    expect(url).toBe("http://localhost:3002/v2/scrape");
    expect(JSON.parse(first.body)).toEqual({
      url: "https://example.com",
      formats: ["markdown"],
    });
    expect(first.headers.Authorization).toBeUndefined();
    expect(second.headers.Authorization).toBe("Bearer fc-key");
  });

  test("fails on an error page or a failed request", async () => {
    await expect(
      firecrawlScrape("https://example.com/missing", local, async () =>
        reply({ success: true, data: { metadata: { statusCode: 404 } } }),
      ),
    ).rejects.toThrow("HTTP 404");
    await expect(
      firecrawlScrape("https://example.com", local, async () =>
        reply({ success: false, error: "Payment required" }, 402),
      ),
    ).rejects.toThrow(/HTTP 402.*Payment required/);
  });
});

