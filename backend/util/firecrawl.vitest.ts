import { afterEach, describe, expect, test, vi } from "vitest";

import {
  firecrawlCrawl,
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

describe("firecrawlCrawl", () => {
  test("waits for the job, follows pages and skips unusable documents", async () => {
    vi.useFakeTimers();
    const responses = [
      reply({ success: true, id: "job/1" }),
      reply({ success: true, status: "scraping", data: [] }),
      reply({
        success: true,
        status: "completed",
        next: "http://localhost:3002/v2/crawl/job%2F1?skip=2",
        data: [
          {
            markdown: "# A",
            metadata: { url: "https://docs.example.com/a", statusCode: 200 },
          },
          {
            markdown: "Not found",
            metadata: { url: "https://docs.example.com/b", statusCode: 404 },
          },
        ],
      }),
      reply({
        success: true,
        status: "completed",
        next: null,
        data: [
          { metadata: { url: "https://docs.example.com/empty" } },
          {
            markdown: "# C",
            metadata: { sourceURL: "https://docs.example.com/c" },
          },
        ],
      }),
    ];
    const fetchFn = vi.fn(async () => responses.shift());

    const pagesPromise = collect(
      firecrawlCrawl(
        new URL("https://docs.example.com"),
        50,
        3,
        local,
        fetchFn,
      ),
    );
    await vi.runAllTimersAsync();
    const pages = await pagesPromise;

    expect(pages).toEqual([
      { url: "https://docs.example.com/a", path: "/a", content: "# A" },
      { url: "https://docs.example.com/c", path: "/c", content: "# C" },
    ]);
    const calls = fetchFn.mock.calls as any[][];
    expect(JSON.parse(calls[0][1].body)).toEqual({
      url: "https://docs.example.com/",
      limit: 50,
      maxDiscoveryDepth: 3,
      scrapeOptions: { formats: ["markdown"] },
    });
    expect(calls[1][0]).toBe("http://localhost:3002/v2/crawl/job%2F1");
    expect(calls[3][0]).toBe("http://localhost:3002/v2/crawl/job%2F1?skip=2");
  });

  test("never sends the key to another origin", async () => {
    const responses = [
      reply({ success: true, id: "1" }),
      reply({
        success: true,
        status: "completed",
        next: "https://elsewhere.example/v2/crawl/1?skip=1",
        data: [],
      }),
    ];
    const fetchFn = vi.fn(async () => responses.shift());

    await expect(
      collect(
        firecrawlCrawl(
          new URL("https://docs.example.com"),
          10,
          1,
          { ...local, apiKey: "fc-key" },
          fetchFn,
        ),
      ),
    ).rejects.toThrow(/outside http:\/\/localhost:3002/);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  test("fails when the crawl job fails", async () => {
    const responses = [
      reply({ success: true, id: "1" }),
      reply({ success: true, status: "failed" }),
    ];

    await expect(
      collect(
        firecrawlCrawl(
          new URL("https://docs.example.com"),
          10,
          1,
          local,
          async () => responses.shift(),
        ),
      ),
    ).rejects.toThrow(/ended as failed/);
  });
});
