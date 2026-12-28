import { ContextItem, ContinueConfig, FetchFunction } from "..";
import { fetchWebSearchResults, WebSearchOptions } from "./webSearch";

/**
 * Options for the search_web Agent tool. Engine order comes from shared config; failures fall back
 * automatically through that order with a user notification.
 */
export function webSearchOptions(
  config: ContinueConfig,
  onFallback?: (message: string) => void,
): WebSearchOptions {
  return {
    preset: config.experimental?.webSearchPreset,
    order: config.experimental?.webSearchOrder,
    connectedEngines: config.experimental?.webSearchConnectedEngines,
    onFallback,
  };
}

export const fetchSearchResults = async (
  query: string,
  n: number,
  fetchFn: FetchFunction,
  options: WebSearchOptions = {},
): Promise<ContextItem[]> => fetchWebSearchResults(query, n, fetchFn, options);
