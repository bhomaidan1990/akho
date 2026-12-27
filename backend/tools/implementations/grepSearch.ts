import { ToolImpl } from ".";
import { ContextItem } from "../..";
import {
  ContinueError,
  ContinueErrorReason,
} from "@continuedev/shared/util/errors";
import { throwIfFileIsSecurityConcern } from "../../indexing/ignore";
import { formatGrepSearchResults } from "../../util/grepSearch";
import { resolveInputPath } from "../../util/pathResolver";
import {
  escapeLiteralForRegex,
  prepareQueryForRipgrep,
} from "../../util/regexValidator";
import { getStringArg } from "../parseArgs";
import {
  isDirectoryReadError,
  missingFileRecoveryResult,
  toolRecoveryResult,
} from "./missingFileRecovery";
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

const MAX_SINGLE_FILE_MATCHES = 100;
const MAX_SINGLE_FILE_LINE_CHARS = 500;

/**
 * Search one text file (the filepath scope). Line-oriented and
 * case-insensitive like the workspace ripgrep search (-i -C 2), with
 * the same character budget. An invalid regex falls back to a literal
 * search, matching the single-PDF search, so a literal query with
 * regex punctuation still finds its text.
 */
function searchTextFile(
  displayPath: string,
  uri: string,
  content: string,
  rawQuery: string,
): ContextItem[] {
  const { query } = prepareQueryForRipgrep(rawQuery);
  let regex: RegExp;
  try {
    regex = new RegExp(query, "i");
  } catch {
    regex = new RegExp(escapeLiteralForRegex(query), "i");
  }
  const lines = content.split("\n");
  const matchIndexes: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (regex.test(lines[i])) {
      matchIndexes.push(i);
    }
  }
  const name = displayPath.split("/").filter(Boolean).pop() ?? displayPath;
  if (matchIndexes.length === 0) {
    return [
      {
        name: `Search results in ${name}`,
        description: `${displayPath} (no matches)`,
        content: `[No match for "${rawQuery}" in ${displayPath}.]`,
        uri: { type: "file", value: uri },
      },
    ];
  }
  const shown = matchIndexes.slice(0, MAX_SINGLE_FILE_MATCHES);
  const rendered: string[] = [];
  let chars = 0;
  let truncated = matchIndexes.length > shown.length;
  let lastRendered = -2;
  outer: for (const index of shown) {
    const start = Math.max(0, index - 2);
    const end = Math.min(lines.length - 1, index + 2);
    if (start > lastRendered + 1 && rendered.length > 0) {
      rendered.push("--");
    }
    for (let i = Math.max(start, lastRendered + 1); i <= end; i++) {
      const separator = i === index ? ":" : "-";
      const text =
        lines[i].length > MAX_SINGLE_FILE_LINE_CHARS
          ? `${lines[i].slice(0, MAX_SINGLE_FILE_LINE_CHARS)}... [line truncated]`
          : lines[i];
      const line = `${displayPath}${separator}${i + 1}${separator} ${text}`;
      if (chars + line.length > DEFAULT_GREP_SEARCH_CHAR_LIMIT) {
        truncated = true;
        break outer;
      }
      chars += line.length + 1;
      rendered.push(line);
      lastRendered = i;
    }
  }
  if (truncated) {
    rendered.push(
      `[Not every match is shown: ${matchIndexes.length} matching lines in ${displayPath}. Use a more specific query to see fewer.]`,
    );
  }
  return [
    {
      name: `Search results in ${name}`,
      description: `${displayPath} (${matchIndexes.length} matching lines)`,
      content: rendered.join("\n"),
      uri: { type: "file", value: uri },
    },
  ];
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
    // filepath scopes the search to that single file, text or PDF.
    // Leaving it out searches the whole workspace (below).
    const filepath = getStringArg(args, "filepath");
    const resolvedPath = await resolveInputPath(extras.ide, filepath);
    if (
      !resolvedPath ||
      (resolvedPath.isWithinWorkspace &&
        !(await extras.ide.fileExists(resolvedPath.uri)))
    ) {
      // Missing, or policy-denied and therefore indistinguishable from
      // missing: buildMissingFileError preserves a protected-path
      // denial instead of reporting a guessed path.
      return await missingFileRecoveryResult(
        extras.ide,
        filepath,
        extras.sessionId,
      );
    }
    throwIfFileIsSecurityConcern(resolvedPath.displayPath);
    throwIfFileIsSecurityConcern(filepath);
    if (hasPdfExtension(resolvedPath.uri)) {
      return searchPdf(
        extras.ide,
        resolvedPath,
        extras.config,
        rawQuery,
        DEFAULT_GREP_SEARCH_CHAR_LIMIT,
      );
    }
    let content: string;
    try {
      // Outside the workspace this read owns approval/denial, exactly
      // like read_file; sensitive paths were rejected above.
      content = await extras.ide.readFile(resolvedPath.uri);
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      const message = error instanceof Error ? error.message : String(error);
      // Desktop policy says "not a regular file", not EISDIR, for a directory.
      if (isDirectoryReadError(error)) {
        return toolRecoveryResult(
          filepath,
          `"${filepath}" is a directory, and filepath scopes grep_search to one file. Pass a single text or PDF file as filepath, or leave filepath out to search the whole workspace.`,
        );
      }
      if (code === "ENOENT" || /\bENOENT\b|no such file/i.test(message)) {
        return await missingFileRecoveryResult(
          extras.ide,
          filepath,
          extras.sessionId,
        );
      }
      throw error;
    }
    if (content.includes("\u0000")) {
      throw new Error(
        `"${filepath}" is a binary file, so grep_search cannot search it as text. Pass a single text or PDF file as filepath, or leave filepath out to search the whole workspace.`,
      );
    }
    return searchTextFile(
      resolvedPath.displayPath,
      resolvedPath.uri,
      content,
      rawQuery,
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
