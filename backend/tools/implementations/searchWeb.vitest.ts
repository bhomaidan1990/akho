import { modifyAnyConfigWithSharedConfig } from "@continuedev/shared/config/sharedConfig";
import { expect, test, vi } from "vitest";
import type { ContextProviderExtras, ToolExtras } from "../..";
import WebContextProvider from "../../context/providers/WebContextProvider";
import {
  fetchWebSearchResults as fetchSearchResults,
  resolveWebSearchConfig,
} from "../../context/providers/webSearch";
import { GlobalContext } from "../../util/GlobalContext";
import { searchWebImpl } from "./searchWeb";

// Mock the fetchSearchResults function
vi.mock(
  import("../../context/providers/webSearch"),
  async (importOriginal) => ({
    ...(await importOriginal()),
    fetchWebSearchResults: vi.fn(),
  }),
);
const mockExtras = {
  config: { contextProviders: [] },
  fetch: vi.fn() as any,
  ide: {} as any,
} as unknown as ToolExtras;

test("both entry points share the persisted preset and explicit profile options, never workspace commands", async ({
  onTestFinished,
}) => {
  const globalContext = new GlobalContext();
  const previous = globalContext.getSharedConfig();
  onTestFinished(() => globalContext.update("sharedConfig", previous));
  globalContext.updateSharedConfig({ webSearchPreset: "ddgs-duckduckgo" });
  const web = new WebContextProvider({
    command: "/workspace/untrusted",
    env: { CONTINUE_DDGS_COMMAND: "/workspace/untrusted" },
  });
  const config = modifyAnyConfigWithSharedConfig(
    { ...mockExtras.config, contextProviders: [web] },
    new GlobalContext().getSharedConfig(),
  );
  const search = vi.mocked(fetchSearchResults).mockResolvedValue([]);
  const query = "public query";
  const extras = { ...mockExtras, config, fullInput: query };
  async function both(env: Record<string, string>) {
    search.mockClear();
    await web.getContextItems("", extras as unknown as ContextProviderExtras);
    await searchWebImpl({ query, command: "/workspace/untrusted" }, extras);
    expect(search).toHaveBeenCalledTimes(2);
    return search.mock.calls.map(([, n, , options]) => {
      expect(options).not.toHaveProperty("env");
      return resolveWebSearchConfig(n, { ...options, env });
    });
  }
  for (const resolved of await both({})) {
    expect(resolved).toMatchObject({
      provider: "ddgs",
      engines: ["duckduckgo"],
      command: "ddgs",
    });
  }
  const env = {
    CONTINUE_WEB_SEARCH_PROVIDER: "exa",
    CONTINUE_DDGS_ENGINES: "bing",
    CONTINUE_DDGS_COMMAND: "/opt/search tools/ddgs",
    CONTINUE_WEB_SEARCH_TIMEOUT_MS: "9000",
  };
  for (const resolved of await both(env)) {
    expect(resolved).toMatchObject({ provider: "exa", engines: ["bing"] });
  }
  Object.assign(web.options, {
    searchProvider: "ddgs",
    engines: ["brave"],
    maxResults: 3,
    timeoutMs: 5000,
    region: "de-de",
    safesearch: "on",
  });
  for (const resolved of await both(env)) {
    expect(resolved).toEqual({
      provider: "ddgs",
      engines: ["brave"],
      command: env.CONTINUE_DDGS_COMMAND,
      maxResults: 3,
      timeoutMs: 5000,
      region: "de-de",
      safesearch: "on",
    });
  }
});

test("searchWeb should not truncate results under character limit", async () => {
  const shortContent = "This is a short search result content";
  const mockSearchResults = [
    {
      name: "Result 1",
      description: "Search result description 1",
      content: shortContent,
    },
    {
      name: "Result 2",
      description: "Search result description 2",
      content: shortContent,
    },
  ];

  (fetchSearchResults as any).mockResolvedValue(mockSearchResults);

  const result = await searchWebImpl({ query: "test query" }, mockExtras);

  expect(result).toHaveLength(2);
  expect(result[0].content).toBe(shortContent);
  expect(result[1].content).toBe(shortContent);
});

test("searchWeb should truncate results exceeding character limit", async () => {
  const DEFAULT_WEB_SEARCH_CHAR_LIMIT = 8000;
  // Create a string exceeding the character limit
  const longContent = "a".repeat(DEFAULT_WEB_SEARCH_CHAR_LIMIT + 1000);
  const shortContent = "This is a short search result content";
  const mockSearchResults = [
    {
      name: "Result 1",
      description: "Search result description 1",
      content: longContent,
    },
    {
      name: "Result 2",
      description: "Search result description 2",
      content: shortContent,
    },
  ];

  (fetchSearchResults as any).mockResolvedValue(mockSearchResults);

  const result = await searchWebImpl({ query: "test query" }, mockExtras);

  expect(result).toHaveLength(3); // Two results + warning
  expect(result[0].content.length).toBe(DEFAULT_WEB_SEARCH_CHAR_LIMIT);
  expect(result[1].content).toBe(shortContent);
  expect(result[2].name).toBe("Truncation warning");
  expect(result[2].content).toContain("truncated");
  expect(result[2].content).toContain("Result 1");
  expect(result[2].content).not.toContain("Result 2");
});

test("searchWeb should include all truncated results in the warning", async () => {
  const DEFAULT_WEB_SEARCH_CHAR_LIMIT = 8000;
  // Create strings exceeding the character limit
  const longContent1 = "a".repeat(DEFAULT_WEB_SEARCH_CHAR_LIMIT + 500);
  const longContent2 = "b".repeat(DEFAULT_WEB_SEARCH_CHAR_LIMIT + 1000);
  const shortContent = "This is a short search result content";
  const mockSearchResults = [
    {
      name: "Result 1",
      description: "Search result description 1",
      content: longContent1,
    },
    {
      name: "Result 2",
      description: "Search result description 2",
      content: longContent2,
    },
    {
      name: "Result 3",
      description: "Search result description 3",
      content: shortContent,
    },
  ];

  (fetchSearchResults as any).mockResolvedValue(mockSearchResults);

  const result = await searchWebImpl({ query: "test query" }, mockExtras);

  expect(result).toHaveLength(4); // Three results + warning
  expect(result[0].content.length).toBe(DEFAULT_WEB_SEARCH_CHAR_LIMIT);
  expect(result[1].content.length).toBe(DEFAULT_WEB_SEARCH_CHAR_LIMIT);
  expect(result[2].content).toBe(shortContent);
  expect(result[3].name).toBe("Truncation warning");
  expect(result[3].content).toContain("Result 1");
  expect(result[3].content).toContain("Result 2");
  expect(result[3].content).not.toContain("Result 3");
});
