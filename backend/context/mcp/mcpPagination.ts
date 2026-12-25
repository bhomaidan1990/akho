/**
 * Collect every page from an MCP list operation.
 *
 * Kept independent of the MCP SDK so the adapter can use it without
 * leaking SDK request/response types across the adapter boundary.
 */
export interface McpPage<T> {
  items: readonly T[];
  nextCursor?: string | null;
}

export type McpPageFetcher<T> = (
  cursor: string | undefined,
  signal?: AbortSignal,
) => Promise<McpPage<T>>;

const DEFAULT_MAX_PAGES = 100;
const DEFAULT_MAX_ITEMS = 10_000;

export interface CollectMcpPagesOptions<T> {
  signal?: AbortSignal;
  maxPages?: number;
  /** Fail closed once more than this many items have been collected. */
  maxItems?: number;
  /**
   * Stable identity for de-duplication across pages (e.g. tool name,
   * resource URI). Later duplicates are dropped; first occurrence wins
   * so page order stays authoritative. Items whose key is `undefined`
   * are always kept.
   */
  dedupeKey?: (item: T) => string | undefined;
}

/**
 * Fetches pages in protocol order and fails closed on cursor cycles or
 * unexpectedly long result sets. Callers should surface failures through
 * their existing connection error path rather than silently truncating data.
 */
export async function collectMcpPages<T>(
  fetchPage: McpPageFetcher<T>,
  options: CollectMcpPagesOptions<T> = {},
): Promise<T[]> {
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
    throw new RangeError("maxPages must be a positive safe integer");
  }
  const maxItems = options.maxItems ?? DEFAULT_MAX_ITEMS;
  if (!Number.isSafeInteger(maxItems) || maxItems < 1) {
    throw new RangeError("maxItems must be a positive safe integer");
  }

  const items: T[] = [];
  const seenCursors = new Set<string>();
  const seenKeys = new Set<string>();
  let cursor: string | undefined;

  for (let pageNumber = 0; pageNumber < maxPages; pageNumber += 1) {
    if (options.signal?.aborted) {
      const error = new Error("MCP pagination was aborted");
      error.name = "AbortError";
      throw error;
    }

    const page = await fetchPage(cursor, options.signal);
    for (const item of page.items) {
      const key = options.dedupeKey?.(item);
      if (key !== undefined) {
        if (seenKeys.has(key)) {
          continue;
        }
        seenKeys.add(key);
      }
      items.push(item);
      if (items.length > maxItems) {
        throw new Error(
          `MCP pagination exceeded the ${maxItems}-item safety limit`,
        );
      }
    }

    // Absent (or defensively, empty) nextCursor means the list is complete.
    if (!page.nextCursor) {
      return items;
    }

    if (pageNumber === maxPages - 1) {
      throw new Error(
        `MCP pagination exceeded the ${maxPages}-page safety limit`,
      );
    }
    if (seenCursors.has(page.nextCursor)) {
      throw new Error("MCP pagination returned a repeated cursor");
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  return items;
}
