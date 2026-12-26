import { ToolImpl } from ".";
import { retrieveContextItemsFromEmbeddings } from "../../context/retrieval/retrieval";
import { getOptionalStringArg, getStringArg } from "../parseArgs";
import { resolveInputPath } from "../../util/pathResolver";

export const codebaseToolImpl: ToolImpl = async (args, extras) => {
  const query = getStringArg(args, "query");
  const directory = getOptionalStringArg(args, "directory");

  try {
    const contextExtras = {
      config: extras.config,
      fullInput: query,
      embeddingsProvider: extras.config.selectedModelByRole.embed,
      reranker: extras.config.selectedModelByRole.rerank,
      llm: extras.llm,
      ide: extras.ide,
      fetch: extras.fetch,
    };

    let filterDirectory: string | undefined;
    if (directory) {
      const resolved = await resolveInputPath(extras.ide, directory);
      if (!resolved) {
        return [
          {
            name: "Error",
            description: "Codebase search error",
            content: `Directory "${directory}" was not found in the workspace. Omit directory to search the whole workspace.`,
          },
        ];
      }
      filterDirectory = resolved.uri;
    }
    const results = await retrieveContextItemsFromEmbeddings(
      contextExtras,
      undefined,
      filterDirectory,
    );

    // If no results found, return helpful message
    if (results.length === 0) {
      return [
        {
          name: "No Results",
          description: "Codebase search",
          content: `No matches for "${query}". Try a specific symbol with grep_search or a file name with file_glob_search.`,
        },
      ];
    }

    return results;
  } catch (error) {
    return [
      {
        name: "Error",
        description: "Codebase search error",
        content: `Failed to search codebase: ${error instanceof Error ? error.message : String(error)}`,
      },
    ];
  }
};
