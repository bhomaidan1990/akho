import { ContextItem, ContinueConfig, FetchFunction, IDE, ILLM } from "../../";
import { getUriDescription } from "@continuedev/shared/util/uri";
import { pruneStringFromBottom } from "../../llm/countTokens";
import { formatGrepSearchResults } from "../../util/grepSearch";
import { RETRIEVAL_PARAMS } from "../../util/parameters";

import { resolveBranchTags } from "./branchTags";
import {
  liveSearchTerms,
  RetrievalPipelineOptions,
} from "./pipelines/BaseRetrievalPipeline";
import NoRerankerRetrievalPipeline from "./pipelines/NoRerankerRetrievalPipeline";
import RerankerRetrievalPipeline from "./pipelines/RerankerRetrievalPipeline";

const DEFAULT_N_FINAL = 25;

/** Inputs the codebase Agent tool supplies for embedding retrieval. */
export interface CodebaseRetrievalExtras {
  config: ContinueConfig;
  fullInput: string;
  embeddingsProvider: ILLM | null;
  reranker: ILLM | null;
  llm: ILLM;
  ide: IDE;
  fetch: FetchFunction;
}

export async function retrieveContextItemsFromEmbeddings(
  extras: CodebaseRetrievalExtras,
  options: any | undefined,
  filterDirectory: string | undefined,
): Promise<ContextItem[]> {
  // Currently you can use codebase without an embeddings provider and it will just skip the embeddings inputs
  // if (!extras.embeddingsProvider) {
  //   void extras.ide.showToast(
  //     "warning",
  //     "Set up an embeddings model to use this feature. Visit the docs to learn more: " +
  //       "https://docs.continue.dev/customize/model-roles/embeddings",
  //   );
  //   return [];
  // }
  const includeEmbeddings = !!extras.config.selectedModelByRole.embed;

  // Get tags to retrieve for
  const workspaceDirs = await extras.ide.getWorkspaceDirs();

  if (workspaceDirs.length === 0) {
    throw new Error("No workspace directories found");
  }

  // Fill half of the context length, up to a max of 100 snippets
  const contextLength = extras.llm.contextLength;
  const tokensPerSnippet = 512;
  const nFinal =
    options?.nFinal ??
    Math.min(DEFAULT_N_FINAL, contextLength / tokensPerSnippet / 2);

  async function searchLive(): Promise<ContextItem[]> {
    const query = liveSearchTerms(extras.fullInput).join("|");
    if (!query) {
      return [];
    }
    const raw = await extras.ide.getSearchResults(
      query,
      Math.ceil(nFinal),
      filterDirectory,
    );
    const { formatted } = formatGrepSearchResults(raw);
    const budget = Math.min(
      RETRIEVAL_PARAMS.llmSelectPromptTokenBudgetMax,
      Math.floor(contextLength * RETRIEVAL_PARAMS.llmSelectContextBudgetRatio),
    );
    const matches = pruneStringFromBottom(extras.llm.model, budget, formatted);
    if (!matches) {
      return [];
    }
    return [
      {
        name: "Live code search",
        description: "Keyword matches in workspace files",
        content: `Live keyword matches${matches.length < formatted.length ? " (truncated)" : ""}:\n${matches}`,
      },
    ];
  }

  if (extras.config.disableIndexing) {
    return searchLive();
  }

  const useReranking =
    !!extras.config.selectedModelByRole.rerank &&
    (options?.useReranking ?? !!extras.reranker);
  const nRetrieve = useReranking ? options?.nRetrieve || 2 * nFinal : nFinal;

  // Per-dir branch lookup with individual timeout + last-known fallback;
  // never yields an undefined branch for dirs past the first.
  const tags = await resolveBranchTags(workspaceDirs, (dir) =>
    extras.ide.getBranch(dir),
  );

  const pipelineType = useReranking
    ? RerankerRetrievalPipeline
    : NoRerankerRetrievalPipeline;

  const pipelineOptions: RetrievalPipelineOptions = {
    nFinal,
    nRetrieve,
    tags,
    filterDirectory,
    ide: extras.ide,
    input: extras.fullInput,
    llm: extras.llm,
    config: extras.config,
  };

  const pipeline = new pipelineType(pipelineOptions);
  const results = await pipeline.run({
    tags,
    filterDirectory,
    query: extras.fullInput,
    includeEmbeddings,
  });

  if (
    !results.length ||
    (!pipeline.hasIndexMatches &&
      !extras.config.experimental?.codebaseToolCallingOnly)
  ) {
    const live = await searchLive();
    if (live.length || !results.length) {
      return live;
    }
  }

  return [
    {
      name: "Instructions",
      description: "Instructions",
      hidden: true,
      content:
        "Use the above code to answer the following question. You should not reference any files outside of what is shown, unless they are commonly known files, like a .gitignore or package.json. Reference the filenames whenever possible. If there isn't enough information to answer the question, suggest where the user might look to learn more.",
    },
    ...results
      .sort((a, b) => a.filepath.localeCompare(b.filepath))
      .map((r) => {
        const { relativePathOrBasename, last2Parts, baseName } =
          getUriDescription(r.filepath, workspaceDirs);

        if (baseName === "package.json") {
          console.warn("Retrieval pipeline: package.json detected");
        }

        return {
          // Don't show line numbers for tool calls where startLine = -1
          name:
            r.startLine === -1
              ? baseName
              : `${baseName} (${r.startLine + 1}-${r.endLine + 1})`,
          description: last2Parts,
          content: `\`\`\`${relativePathOrBasename}\n${r.content}\n\`\`\``,
          uri: {
            type: "file" as const,
            value: r.filepath,
          },
        };
      }),
  ];
}
