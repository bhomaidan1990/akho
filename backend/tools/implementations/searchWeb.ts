import { ToolImpl } from ".";
import { fetchSearchResults, webSearchOptions } from "../webSearchOptions";
import { getStringArg } from "../parseArgs";
import { getUrlContextItems } from "../urlContent";

const DEFAULT_WEB_SEARCH_CHAR_LIMIT = 8000;

export const searchWebImpl: ToolImpl = async (args, extras) => {
  const query = getStringArg(args, "query");

  const webResults = await fetchSearchResults(
    query,
    5,
    extras.fetch,
    webSearchOptions(extras.config, (message) => {
      void extras.ide.showToast("warning", message);
    }),
  );

  // Track truncated results
  const truncatedResults: string[] = [];

  // Check and truncate each result
  const processedResults = webResults.map((result, index) => {
    if (result.content.length > DEFAULT_WEB_SEARCH_CHAR_LIMIT) {
      truncatedResults.push(
        result.name || result.description || `Result #${index + 1}`,
      );
      return {
        ...result,
        content: result.content.substring(0, DEFAULT_WEB_SEARCH_CHAR_LIMIT),
      };
    }
    return result;
  });

  // Add truncation warning if needed
  if (truncatedResults.length > 0) {
    processedResults.push({
      name: "Truncation warning",
      description: "",
      content: `The content from the following search results was truncated because it exceeded the ${DEFAULT_WEB_SEARCH_CHAR_LIMIT} character limit: ${truncatedResults.join(", ")}. For more detailed information, consider refining your search query.`,
    });
  }

  // Search snippets are often generic landing-page text with no
  // answer-bearing facts. When they are thin, read the top source
  // page with the free reader so synthesis has real evidence. A
  // fetch failure is non-fatal: snippets plus strict grounding
  // still apply, and the model must say insufficient if needed.
  const evidence = processedResults.filter(
    (r) => r.name !== "Web search warning",
  );
  const snippetChars = evidence.reduce((n, r) => n + r.content.length, 0);
  const topUrl = evidence.find((r) =>
    /^https?:\/\/\S+$/.test(r.description ?? ""),
  )?.description;
  if (topUrl && snippetChars < 2500) {
    try {
      const pages = await getUrlContextItems(
        topUrl,
        extras.fetch,
        false,
        "free",
      );
      for (const page of pages) {
        processedResults.push({
          ...page,
          name: `Source page: ${page.name}`,
          content:
            `Source page fetched for grounding. URL: ${topUrl}\n` +
            page.content.slice(0, 6000),
        });
      }
    } catch {
      processedResults.push({
        name: "Web search warning",
        description: "",
        content:
          "The top search result page could not be read. Answer only from the snippets above, or say they are insufficient.",
      });
    }
  }

  return processedResults;
};
