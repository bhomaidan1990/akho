import { Chunk } from "../../../";

import { RETRIEVAL_PARAMS } from "../../../util/parameters";
import { findUriInDirs } from "@continuedev/shared/util/uri";
import { requestFilesFromRepoMap } from "../repoMapRequest";
import { selectChunksWithLlm } from "../llmSelectChunks";
import { deduplicateChunks } from "../util";

import BaseRetrievalPipeline, {
  RetrievalPipelineRunArguments,
} from "./BaseRetrievalPipeline";

export default class NoRerankerRetrievalPipeline extends BaseRetrievalPipeline {
  async run(args: RetrievalPipelineRunArguments): Promise<Chunk[]> {
    const { input, nFinal, filterDirectory, config } = this.options;

    // We give 1/4 weight to recently edited files, 1/4 to full text search,
    // and the remaining 1/2 to embeddings. Reserve a whole FTS result for
    // small budgets: slice(0, 0.25) silently discards every match.
    const recentlyEditedNFinal = Math.floor(nFinal * 0.25);
    const ftsNFinal = Math.ceil(nFinal * 0.25);
    const embeddingsNFinal =
      Math.floor(nFinal) - recentlyEditedNFinal - ftsNFinal;

    let retrievalResults: Chunk[] = [];

    let ftsChunks: Chunk[] = [];
    try {
      ftsChunks = await this.retrieveFts(
        args,
        ftsNFinal * RETRIEVAL_PARAMS.llmSelectPoolFactor,
      );
    } catch (error) {
      // console.error("Error retrieving FTS chunks:", error);
    }

    let embeddingsChunks: Chunk[] = [];
    try {
      embeddingsChunks =
        embeddingsNFinal > 0 && !!config.selectedModelByRole.embed
          ? await this.retrieveEmbeddings(
              input,
              embeddingsNFinal * RETRIEVAL_PARAMS.llmSelectPoolFactor,
            )
          : [];
    } catch (error) {
      console.error("Error retrieving embeddings:", error);
    }

    let recentlyEditedFilesChunks: Chunk[] = [];
    try {
      recentlyEditedFilesChunks =
        await this.retrieveAndChunkRecentlyEditedFiles(recentlyEditedNFinal);
    } catch (error) {
      console.error("Error retrieving recently edited files:", error);
    }

    let repoMapChunks: Chunk[] = [];
    try {
      repoMapChunks = await requestFilesFromRepoMap(
        this.options.llm,
        this.options.config,
        this.options.ide,
        input,
        filterDirectory,
      );
    } catch (error) {
      console.error("Error retrieving repo map chunks:", error);
    }

    if (this.options.config.experimental?.codebaseToolCallingOnly) {
      let toolBasedChunks: Chunk[] = [];
      try {
        toolBasedChunks = await this.retrieveWithTools(input);
      } catch (error) {
        console.error("Error retrieving tool based chunks:", error);
      }
      retrievalResults.push(...toolBasedChunks);
    } else {
      retrievalResults.push(
        ...recentlyEditedFilesChunks,
        ...(await selectChunksWithLlm(
          input,
          ftsChunks,
          embeddingsChunks,
          ftsNFinal,
          embeddingsNFinal,
          this.options.llm,
        )),
        ...repoMapChunks,
      );
    }

    if (filterDirectory) {
      // Backup if the individual retrieval methods don't listen
      retrievalResults = retrievalResults.filter(
        (chunk) =>
          !!findUriInDirs(chunk.filepath, [filterDirectory]).foundInDir,
      );
    }

    const deduplicatedRetrievalResults: Chunk[] =
      deduplicateChunks(retrievalResults);

    return deduplicatedRetrievalResults;
  }
}
