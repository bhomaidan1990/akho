import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getUrlContextItems } from "../tools/urlContent";
import {
  getWebReaderStatus,
  noteWebReaderKeySaved,
  refreshWebReader,
  resetWebReader,
  webReaderEvents,
} from "./crawl4ai";

vi.mock("./fetchFavicon", () => ({ fetchFavicon: async () => undefined }));

const PAGE = "https://93.184.216.34/page";

let credits: number;
let scrape: () => Response;
let requests: { url: string; init?: RequestInit }[];
let notices: string[];

const fetchFn = async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  requests.push({ url, init });
  if (url.endsWith("/tools/balance")) {
    return Response.json({
      credits_left: credits,
      monthly_allowance_left: null,
    });
  }
  if (url.endsWith("/tools/scrape")) {
    return scrape();
  }
  return new Response("<title>Free</title><p>free reader text</p>", {
    headers: { "content-type": "text/html" },
  });
};

const paidPage = () =>
  Response.json(
    { data: { markdown: "# Paid title\n\npaid reader text" } },
    { headers: { "x-c4-balance": "12.5", "x-c4-allowance-left": "20" } },
  );
const usedUp = () =>
  Response.json({ error: "no_credit", message: "No credit" }, { status: 402 });
const paidUrls = () =>
  requests.filter(({ url }) => url.startsWith("https://api.crawl4ai.com"));
const read = async (url = PAGE, allowPrivate = false) =>
  (await getUrlContextItems(url, fetchFn as any, allowPrivate))[0];
const onNotice = (message: string) => notices.push(message);

beforeEach(() => {
  vi.stubEnv("CRAWL4AI_API_KEY", "test-key");
  vi.stubEnv("CONTINUE_FIRECRAWL_API_URL", "");
  resetWebReader();
  credits = 100;
  scrape = paidPage;
  requests = [];
  notices = [];
  webReaderEvents.on("switched", onNotice);
});

afterEach(() => {
  webReaderEvents.off("switched", onNotice);
  vi.unstubAllEnvs();
});

describe("Crawl4AI page reader", () => {
  it("reads with Crawl4AI and reports the lower remaining credit figure", async () => {
    const item = await read();
    expect(item.content).toContain("paid reader text");
    expect(item.name).toBe("Paid title");
    expect(getWebReaderStatus()).toMatchObject({
      hasKey: true,
      mode: "paid",
      creditsLeft: 12.5,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0].init?.headers).toMatchObject({
      Authorization: "Bearer test-key",
    });
    expect(notices).toEqual([]);
  });

  it("switches to the free reader once credits end and returns when they renew", async () => {
    scrape = usedUp;
    credits = 0;
    expect((await read()).content).toContain("free reader text");
    expect((await read()).content).toContain("free reader text");
    expect(getWebReaderStatus()).toMatchObject({
      mode: "free",
      creditsLeft: 0,
    });
    expect(notices).toEqual([expect.stringMatching(/used up/)]);
    expect(
      paidUrls().filter(({ url }) => url.endsWith("/tools/scrape")),
    ).toHaveLength(1);

    scrape = paidPage;
    credits = 1000;
    expect((await read()).content).toContain("paid reader text");
    expect(getWebReaderStatus().mode).toBe("paid");
    expect(notices).toHaveLength(2);
    expect(notices[1]).toMatch(/available again/);
  });

  it("does not repeat the notice while a spending cap still blocks reads", async () => {
    scrape = () =>
      Response.json({ error: "spend_cap", message: "Cap" }, { status: 402 });
    await read();
    await read();
    expect(notices).toEqual([expect.stringMatching(/spending cap/)]);
  });

  it("starts quietly in free mode when the balance is already zero", async () => {
    credits = 0;
    expect(await refreshWebReader(fetchFn as any)).toMatchObject({
      mode: "free",
      creditsLeft: 0,
    });
    expect(notices).toEqual([]);
  });

  it("uses the free reader for one read when Crawl4AI fails, without switching", async () => {
    for (const failure of [
      () => Response.json({ error: "target" }, { status: 424 }),
      () => new Response("not json", { status: 502 }),
      () => {
        throw new Error("offline");
      },
    ]) {
      scrape = failure;
      expect((await read()).content).toContain("free reader text");
      expect(getWebReaderStatus().mode).toBe("paid");
    }
    expect(notices).toEqual([]);
  });

  it("reports a rejected key and still reads the page", async () => {
    scrape = () =>
      Response.json(
        { error: "unauthorized", message: "No valid API key" },
        { status: 401 },
      );
    expect((await read()).content).toContain("free reader text");
    expect(getWebReaderStatus().error).toBe("No valid API key");
  });

  it("never sends private addresses or URLs with credentials", async () => {
    await read("http://127.0.0.1:3000/", true);
    await read("https://user:pass@93.184.216.34/");
    await expect(read("http://127.0.0.1:3000/")).rejects.toThrow(/private/);
    expect(paidUrls()).toEqual([]);
  });

  it("contacts Crawl4AI only when a key is set", async () => {
    vi.stubEnv("CRAWL4AI_API_KEY", "");
    expect((await read()).content).toContain("free reader text");
    expect(await refreshWebReader(fetchFn as any)).toEqual({
      hasKey: false,
      mode: "free",
      preference: "automatic",
      error: undefined,
    });
    expect(paidUrls()).toEqual([]);
  });
});

describe("saved key missing from engine env", () => {
  it("reports the cause instead of silently showing the free reader", () => {
    vi.stubEnv("CRAWL4AI_API_KEY", "");
    resetWebReader();
    noteWebReaderKeySaved(true);
    const status = getWebReaderStatus();
    expect(status.hasKey).toBe(false);
    expect(status.error).toContain("not available to the engine");
  });
});
