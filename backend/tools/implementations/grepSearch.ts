import { ToolImpl } from ".";
import { ContextItem } from "../..";
import {
  ContinueError,
  ContinueErrorReason,
} from "@continuedev/shared/util/errors";
import { throwIfFileIsSecurityConcern } from "../../indexing/ignore";
import { formatGrepSearchResults } from "../../util/grepSearch";
import { resolveInputPath } from "../../util/pathResolver";
import { prepareQueryForRipgrep } from "../../util/regexValidator";
import { getStringArg } from "../parseArgs";
import { buildMissingFileError } from "./missingFileRecovery";
import { hasPdfExtension, searchPdf } from "./readPdf";

const DEFAULT_GREP_SEARCH_RESULTS_LIMIT = 100;
const DEFAULT_GREP_SEARCH_CHAR_LIMIT = 7500; // ~1500 tokens, will keep truncation simply for now

function splitGrepResultsByFile(content: string): ContextItem[] {
  const matches = [...content.matchAll(/^\.\/([^\n]+)$/gm)];

  const contextItems: ContextItem[] = [];

  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const filepath = match[1];
    const startIndex = match.index!;
    const endIndex =
      i < matches.length - 1 ? matches[i + 1].index! : content.length;

    // Extract grepped content for this file
    const fileContent = content
      .substring(startIndex, endIndex)
      .replace(/^\.\/[^\n]+\n/, "") // remove the line with file path
      .trim();

    if (fileContent) {
      contextItems.push({
        name: `Search results in ${filepath}`,
        description: `Grep search results from ${filepath}`,
        content: fileContent,
        uri: { type: "file", value: filepath },
      });
    }
  }

  return contextItems;
}

export const grepSearchImpl: ToolImpl = async (args, extras) => {
  // Small models use alias keys; normalize before validating.
  const normalizedArgs = { ...args };
  if (
    typeof normalizedArgs.query !== "string" ||
    !normalizedArgs.query.trim()
  ) {
    for (const alias of ["pattern", "search", "text", "q"]) {
      if (
        typeof normalizedArgs[alias] === "string" &&
        normalizedArgs[alias].trim()
      ) {
        normalizedArgs.query = normalizedArgs[alias];
        break;
      }
    }
  }
  if (
    typeof normalizedArgs.query !== "string" ||
    !normalizedArgs.query.trim()
  ) {
    throw new Error(
      'Invalid arguments: `query` argument is required and must not be empty. Example: {"query":"delegate_write"}. No search ran and no state changed; retry with corrected arguments.',
    );
  }
  const rawQuery = getStringArg(normalizedArgs, "query");

  if (args.filepath) {
    const filepath = getStringArg(args, "filepath");
    if (!hasPdfExtension(filepath)) {
      throw new Error(
        `filepath is only for searching inside one PDF, and "${filepath}" is not a PDF. Leave filepath out to search all text files.`,
      );
    }
    const resolvedPath = await resolveInputPath(extras.ide, filepath);
    if (
      !resolvedPath ||
      (resolvedPath.isWithinWorkspace &&
        !(await extras.ide.fileExists(resolvedPath.uri)))
    ) {
      throw await buildMissingFileError(extras.ide, filepath, extras.sessionId);
    }
    throwIfFileIsSecurityConcern(resolvedPath.displayPath);
    return searchPdf(
      extras.ide,
      resolvedPath,
      extras.config,
      rawQuery,
      DEFAULT_GREP_SEARCH_CHAR_LIMIT,
    );
  }

  const { query, warning } = prepareQueryForRipgrep(rawQuery);

  let results: string;
  try {
    results = await extras.ide.getSearchResults(
      query,
      DEFAULT_GREP_SEARCH_RESULTS_LIMIT,
    );
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    // Helpful error for common ripgrep exit code
    if (errorMessage.includes("Process exited with code 2")) {
      return [
        {
          name: "Search error",
          description: "The search query could not be processed",
          content: `The search failed due to an invalid regex pattern.\n\nOriginal query: ${rawQuery}\nProcessed query: ${query}\n\nError: ${errorMessage}\n\nTip: If you're searching for literal text with special characters, the query was automatically escaped. If you need regex patterns, ensure they use proper regex syntax.`,
        },
      ];
    }

    throw new ContinueError(
      ContinueErrorReason.SearchExecutionFailed,
      errorMessage,
    );
  }

  const { formatted, numResults, truncated } = formatGrepSearchResults(
    results,
    DEFAULT_GREP_SEARCH_CHAR_LIMIT,
  );

  if (numResults === 0) {
    return [
      {
        name: "Search results",
        description: "Results from grep search",
        content:
          "The search returned no results. PDF files were not searched: to search one, call grep_search again with its path as filepath.",
      },
    ];
  }

  const truncationReasons: string[] = [];
  if (numResults === DEFAULT_GREP_SEARCH_RESULTS_LIMIT) {
    truncationReasons.push(
      `the number of results exceeded ${DEFAULT_GREP_SEARCH_RESULTS_LIMIT}`,
    );
  }
  if (truncated) {
    truncationReasons.push(
      `the number of characters exceeded ${DEFAULT_GREP_SEARCH_CHAR_LIMIT}`,
    );
  }

  let contextItems: ContextItem[];

  const splitByFile: boolean = args?.splitByFile || false;
  if (splitByFile) {
    contextItems = splitGrepResultsByFile(formatted);
  } else {
    contextItems = [
      {
        name: "Search results",
        description: "Results from grep search",
        content: formatted,
      },
    ];
  }

  // Add warnings about query modifications or truncation
  const warnings: string[] = [];
  if (warning) {
    warnings.push(warning);
  }
  if (truncationReasons.length > 0) {
    warnings.push(
      `Results were truncated because ${truncationReasons.join(" and ")}`,
    );
  }

  if (truncationReasons.length > 0) {
    contextItems.push({
      name: "Truncation warning",
      description: "",
      content: `The above search results were truncated because ${truncationReasons.join(" and ")}. If the results are not satisfactory, try refining your search query.`,
    });
  }
  return contextItems;
};
