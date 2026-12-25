import { BaseContextProvider } from "..";
import {
  ContextItem,
  ContextProviderDescription,
  ContextProviderExtras,
  ContinueConfig,
  FetchFunction,
} from "../..";
import {
  EXA_ENDPOINT,
  fetchWebSearchResults,
  WebSearchOptions,
} from "./webSearch";

export function webSearchOptions(
  config: ContinueConfig,
  params = config.contextProviders.find((p) => p instanceof WebContextProvider)
    ?.options ?? {},
): WebSearchOptions {
  return {
    preset: config.experimental?.webSearchPreset,
    searchProvider: params.searchProvider,
    engines: params.engines,
    timeoutMs: params.timeoutMs,
    maxResults: params.maxResults ?? params.n,
    region: params.region,
    safesearch: params.safesearch,
  };
}

/**
 * Backwards-compatible entry point used by the search_web tool.
 * Provider selection: Exa by default; DDGS only on explicit opt-in
 * (options here, @web params, or CONTINUE_WEB_SEARCH_PROVIDER=ddgs).
 * See webSearch.ts and docs/web-search.md.
 */
export const fetchSearchResults = async (
  query: string,
  n: number,
  fetchFn: FetchFunction,
  options: WebSearchOptions = {},
): Promise<ContextItem[]> => fetchWebSearchResults(query, n, fetchFn, options);

export default class WebContextProvider extends BaseContextProvider {
  public static ENDPOINT = EXA_ENDPOINT;
  private static DEFAULT_N = 6;

  static description: ContextProviderDescription = {
    title: "web",
    displayTitle: "Web",
    description:
      "Search the web (Exa by default; opt-in DDGS sends queries to the selected engines via your installed ddgs CLI)",
    type: "normal",
    renderInlineAs: "",
  };

  async getContextItems(
    query: string,
    extras: ContextProviderExtras,
  ): Promise<ContextItem[]> {
    return await fetchSearchResults(
      extras.fullInput,
      WebContextProvider.DEFAULT_N,
      extras.fetch,
      webSearchOptions(extras.config, this.options),
    );
  }
}
