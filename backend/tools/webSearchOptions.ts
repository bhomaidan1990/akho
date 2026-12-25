import { ContextItem, ContinueConfig, FetchFunction } from "..";
import {
  fetchWebSearchResults,
  WebSearchOptions,
} from "./webSearch";

/**
 * Options for the search_web Agent tool. Provider selection: Exa by
 * default; DDGS only on explicit opt-in (shared config preset or
 * CONTINUE_WEB_SEARCH_PROVIDER=ddgs). See webSearch.ts.
 */
export function webSearchOptions(config: ContinueConfig): WebSearchOptions {
  return {
    preset: config.experimental?.webSearchPreset,
  };
}

export const fetchSearchResults = async (
  query: string,
  n: number,
  fetchFn: FetchFunction,
  options: WebSearchOptions = {},
): Promise<ContextItem[]> => fetchWebSearchResults(query, n, fetchFn, options);
