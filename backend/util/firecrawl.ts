import { FetchFunction } from "../index.js";
import { PageData } from "../indexing/docs/crawlers/DocsCrawler";

export type FirecrawlConfig = {
  apiUrl: string;
  apiKey?: string;
};

type FirecrawlDocument = {
  markdown?: string;
  metadata?: {
    title?: string;
    url?: string;
    sourceURL?: string;
    statusCode?: number;
  };
};

type FirecrawlResponse = {
  success?: boolean;
  error?: string;
  id?: string;
  status?: "scraping" | "completed" | "failed" | "cancelled";
  next?: string | null;
  data?: FirecrawlDocument | FirecrawlDocument[];
};

export function getFirecrawlConfig(
  env: Record<string, string | undefined> = process.env,
): FirecrawlConfig | undefined {
  const rawUrl = env.CONTINUE_FIRECRAWL_API_URL?.trim();
  if (!rawUrl) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(
      `Invalid CONTINUE_FIRECRAWL_API_URL "${rawUrl}": expected e.g. http://localhost:3002 or https://api.firecrawl.dev.`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Invalid CONTINUE_FIRECRAWL_API_URL "${rawUrl}": only http and https are supported.`,
    );
  }
  return {
    apiUrl: rawUrl.replace(/\/+$/, ""),
    apiKey: env.CONTINUE_FIRECRAWL_API_KEY?.trim() || undefined,
  };
}

async function firecrawlRequest(
  config: FirecrawlConfig,
  pathOrUrl: string,
  fetchFn: FetchFunction,
  body?: object,
): Promise<FirecrawlResponse> {
  const url = pathOrUrl.startsWith("/")
    ? `${config.apiUrl}${pathOrUrl}`
    : pathOrUrl;
  if (new URL(url).origin !== new URL(config.apiUrl).origin) {
    throw new Error(`Firecrawl returned a URL outside ${config.apiUrl}`);
  }
  const resp = await fetchFn(url, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await resp.json().catch(() => ({}))) as FirecrawlResponse;
  if (!resp.ok || !json.success) {
    throw new Error(
      `Firecrawl request to ${config.apiUrl} failed (HTTP ${resp.status}): ${json.error ?? resp.statusText}`,
    );
  }
  return json;
}

export async function firecrawlScrape(
  url: string,
  config: FirecrawlConfig,
  fetchFn: FetchFunction,
): Promise<{ title?: string; markdown: string }> {
  const { data } = await firecrawlRequest(config, "/v2/scrape", fetchFn, {
    url,
    formats: ["markdown"],
  });
  const doc = data as FirecrawlDocument | undefined;
  const statusCode = doc?.metadata?.statusCode ?? 200;
  if (statusCode >= 400) {
    throw new Error(`HTTP ${statusCode}`);
  }
  return { title: doc?.metadata?.title, markdown: doc?.markdown ?? "" };
}

export async function* firecrawlCrawl(
  startUrl: URL,
  limit: number,
  maxDepth: number,
  config: FirecrawlConfig,
  fetchFn: FetchFunction = fetch,
): AsyncGenerator<PageData> {
  const { id } = await firecrawlRequest(config, "/v2/crawl", fetchFn, {
    url: startUrl.toString(),
    limit,
    maxDiscoveryDepth: maxDepth,
    scrapeOptions: { formats: ["markdown"] },
  });
  const statusPath = `/v2/crawl/${encodeURIComponent(id ?? "")}`;
  let page = await firecrawlRequest(config, statusPath, fetchFn);
  while (page.status === "scraping") {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    page = await firecrawlRequest(config, statusPath, fetchFn);
  }
  if (page.status !== "completed") {
    throw new Error(`Firecrawl crawl of ${startUrl} ended as ${page.status}`);
  }
  let pageUrl: string | null = null;
  for (;;) {
    for (const doc of (page.data ?? []) as FirecrawlDocument[]) {
      const url = doc.metadata?.url ?? doc.metadata?.sourceURL;
      if (!doc.markdown || !url || (doc.metadata?.statusCode ?? 200) >= 400) {
        continue;
      }
      yield { url, path: new URL(url).pathname, content: doc.markdown };
    }
    if (!page.next || page.next === pageUrl) {
      return;
    }
    pageUrl = page.next;
    page = await firecrawlRequest(config, pageUrl, fetchFn);
  }
}
