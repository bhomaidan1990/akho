import { EventEmitter } from "node:events";

import type { WebReaderStatus } from "@continuedev/shared/contracts/webReader";
import type { WebReaderMode } from "@continuedev/shared/webSearch/engines";

import { FetchFunction } from "../index.js";
import { readBounded } from "./safeFetch";

const API_URL = "https://api.crawl4ai.com";

export const webReaderEvents = new EventEmitter<{
  status: [WebReaderStatus];
  switched: [string];
}>();

let state: Partial<Omit<WebReaderStatus, "hasKey">> = {};
let preference: WebReaderMode = "automatic";

export function setWebReaderMode(mode: WebReaderMode | undefined): void {
  preference = mode ?? "automatic";
  if (preference === "free") {
    state.mode = "free";
  } else if (preference === "crawl4ai" && apiKey()) {
    state.mode = "paid";
  }
}
export function getWebReaderMode(): WebReaderMode {
  return preference;
}

function apiKey(): string | undefined {
  return process.env.CRAWL4AI_API_KEY?.trim() || undefined;
}

export function getWebReaderStatus(): WebReaderStatus {
  return apiKey()
    ? {
        ...state,
        hasKey: true,
        preference,
        mode: preference === "free" ? "free" : (state.mode ?? "paid"),
      }
    : { hasKey: false, mode: "free", preference, error: state.error };
}

/**
 * Record a key save from Settings. The value reaches this engine via
 * main's secrets/setEnv injection; when it is missing here, the save
 * must not look successful while the free reader stays in use.
 */
export function noteWebReaderKeySaved(expected: boolean): void {
  if (expected && !apiKey()) {
    state.error =
      "The Crawl4AI key was saved but is not available to the engine. " +
      "Restart Continue, or save the key again under Settings > Web " +
      "search > Web page reader.";
  } else if (!expected) {
    state.error = undefined;
  }
}

export function resetWebReader(): void {
  state = {};
  preference = "automatic";
}

function publishStatus(): void {
  webReaderEvents.emit("status", getWebReaderStatus());
}

function switchTo(mode: WebReaderStatus["mode"], message: string): void {
  const changed = mode !== (state.mode ?? "paid");
  state.mode = mode;
  if (changed) {
    webReaderEvents.emit("switched", message);
  }
}

function lowestCredits(
  ...values: (string | number | null | undefined)[]
): number | undefined {
  const credits = values
    .filter((value) => value !== null && value !== undefined && value !== "")
    .map(Number)
    .filter(Number.isFinite);
  return credits.length ? Math.max(0, Math.min(...credits)) : undefined;
}

async function request(path: string, fetchFn: FetchFunction, body?: object) {
  const response = await fetchFn(`${API_URL}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey()}`,
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(70_000),
  });
  const json = JSON.parse(
    (await readBounded(response, 10_000_000)).toString("utf8"),
  );
  return { response, json };
}

const CREDITS_USED_UP =
  "Crawl4AI credits are used up. Web pages are now read with the free built-in reader.";

export async function refreshWebReader(
  fetchFn: FetchFunction,
): Promise<WebReaderStatus> {
  if (apiKey()) {
    try {
      const { response, json } = await request("/tools/balance", fetchFn);
      if (!response.ok) {
        throw new Error(json.message ?? `HTTP ${response.status}`);
      }
      state.error = undefined;
      state.creditsLeft = lowestCredits(
        json.credits_left,
        json.monthly_allowance_left,
      );
      const usedUp = state.creditsLeft === 0;
      if (preference === "free") {
        state.mode = "free";
      } else if (state.mode === undefined) {
        state.mode = usedUp && preference === "automatic" ? "free" : "paid";
      } else if (usedUp && preference === "automatic") {
        switchTo("free", CREDITS_USED_UP);
      }
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
    }
  }
  publishStatus();
  return getWebReaderStatus();
}

export async function crawl4aiScrape(
  url: URL,
  fetchFn: FetchFunction,
): Promise<string | undefined> {
  if (state.mode === "free") {
    await refreshWebReader(fetchFn);
    if (state.creditsLeft === 0) {
      return undefined;
    }
  }
  try {
    const { response, json } = await request("/tools/scrape", fetchFn, {
      url: url.href,
      format: "md",
      timeout: 60,
    });
    const creditsLeft = lowestCredits(
      response.headers.get("x-c4-balance"),
      response.headers.get("x-c4-allowance-left"),
    );
    state.creditsLeft = creditsLeft ?? state.creditsLeft;
    if (response.status === 402) {
      const capped = json.error === "spend_cap";
      if (!capped) {
        state.creditsLeft = 0;
      }
      switchTo(
        "free",
        capped
          ? "Your Crawl4AI spending cap is reached. Web pages are now read with the free built-in reader."
          : CREDITS_USED_UP,
      );
      return undefined;
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        state.error = json.message ?? `HTTP ${response.status}`;
      }
      return undefined;
    }
    state.error = undefined;
    switchTo(
      "paid",
      "Crawl4AI credits are available again. Web pages are now read with Crawl4AI.",
    );
    return json.data?.markdown || undefined;
  } catch (error) {
    console.warn(
      `Crawl4AI request failed, using the built-in reader: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  } finally {
    publishStatus();
  }
}
