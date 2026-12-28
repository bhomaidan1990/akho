import { ToolImpl } from ".";
import { getUrlContextItems } from "../urlContent";
import { getNumberArg, getStringArg } from "../parseArgs";

const DEFAULT_FETCH_URL_CHAR_LIMIT = 20000;

export const fetchUrlContentImpl: ToolImpl = async (args, extras) => {
  const url = getStringArg(args, "url");
  const offset =
    args.offset === undefined ? 0 : Math.max(0, getNumberArg(args, "offset"));
  const end = offset + DEFAULT_FETCH_URL_CHAR_LIMIT;

  const contextItems = await getUrlContextItems(
    url,
    extras.fetch,
    false,
    extras.config?.experimental?.webReaderMode,
  );

  // Track truncated content
  const truncatedUrls: string[] = [];

  // Check and truncate each context item
  const processedItems = contextItems.map((item) => {
    if (offset > 0 && offset >= item.content.length) {
      throw new Error(
        `offset ${offset} is past the end of ${url}, which has ${item.content.length} characters`,
      );
    }
    if (item.content.length > end) {
      truncatedUrls.push(url);
    }
    return { ...item, content: item.content.slice(offset, end) };
  });

  // Add truncation warning if needed
  if (truncatedUrls.length > 0) {
    processedItems.push({
      name: "Truncation warning",
      description: "",
      content: `The content from ${truncatedUrls.join(", ")} was truncated because it exceeded the ${DEFAULT_FETCH_URL_CHAR_LIMIT} character limit. To read the next part, call this tool again with the same url and offset ${end}.`,
    });
  }

  return processedItems;
};
