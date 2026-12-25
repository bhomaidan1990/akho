import { afterEach, beforeEach, expect, test, vi } from "vitest";

import type { ContinueConfig, IDE } from "../../..";
import DocsCrawler, { type PageData } from "./DocsCrawler";

let firecrawlEnvironment: { url?: string; key?: string };

beforeEach(() => {
  firecrawlEnvironment = {
    url: process.env.CONTINUE_FIRECRAWL_API_URL,
    key: process.env.CONTINUE_FIRECRAWL_API_KEY,
  };
  delete process.env.CONTINUE_FIRECRAWL_API_URL;
  delete process.env.CONTINUE_FIRECRAWL_API_KEY;
});

afterEach(() => {
  if (firecrawlEnvironment.url === undefined) {
    delete process.env.CONTINUE_FIRECRAWL_API_URL;
  } else {
    process.env.CONTINUE_FIRECRAWL_API_URL = firecrawlEnvironment.url;
  }
  if (firecrawlEnvironment.key === undefined) {
    delete process.env.CONTINUE_FIRECRAWL_API_KEY;
  } else {
    process.env.CONTINUE_FIRECRAWL_API_KEY = firecrawlEnvironment.key;
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Stub fetch at the crawler boundary to keep the loopback test independent of runner proxy settings.
test("docs crawling stays local and never calls a remote crawl proxy", async () => {
  const origin = "http://127.0.0.1:43127";
  const requested: string[] = [];
  const remote: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      requested.push(url.href);
      if (url.origin !== origin) {
        remote.push(url.href);
        throw new Error("remote fetch blocked in test");
      }
      return new Response("<html><body><h1>Local docs</h1></body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    }),
  );

  const config = {
    experimental: { useChromiumForDocsCrawling: false },
  } as ContinueConfig;
  const crawler = new DocsCrawler({} as IDE, config, 1, 2);
  const generator = crawler.crawl(new URL(`${origin}/`));
  const pages: PageData[] = [];
  let result = await generator.next();
  while (!result.done) {
    pages.push(result.value);
    result = await generator.next();
  }

  expect(remote).toEqual([]);
  expect(requested).toEqual([`${origin}/`]);
  expect(result.value).toBe("cheerio");
  expect(pages[0]?.content).toContain("Local docs");
});
