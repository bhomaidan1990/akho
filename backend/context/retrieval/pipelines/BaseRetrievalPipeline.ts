// @ts-ignore
import nlp from "wink-nlp-utils";

import {
  BranchAndDir,
  Chunk,
  ContextItem,
  ContinueConfig,
  IDE,
  ILLM,
  Tool,
  ToolExtras,
} from "../../../";
import { openedFilesLruCache } from "../../../autocomplete/util/openedFilesLruCache";
import { chunkDocument } from "../../../indexing/chunk/chunk";
import { FullTextSearchCodebaseIndex } from "../../../indexing/FullTextSearchCodebaseIndex";
import { LanceDbIndex } from "../../../indexing/LanceDbIndex";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { findUriInDirs } from "@continuedev/shared/util/uri";
import { callBuiltInTool } from "../../../tools/callTool";
import { globSearchTool } from "@continuedev/shared/tools/definitions/globSearch";
import { grepSearchTool } from "@continuedev/shared/tools/definitions/grepSearch";
import { lsTool } from "../../../tools/definitions/ls";
import { readFileTool } from "../../../tools/definitions/readFile";
import { viewRepoMapTool } from "@continuedev/shared/tools/definitions/viewRepoMap";
import { viewSubdirectoryTool } from "../../../tools/definitions/viewSubdirectory";

const DEFAULT_CHUNK_SIZE = 384;
const MAX_TOOL_CALLS = 5;

const AVAILABLE_TOOLS: Tool[] = [
  globSearchTool,
  grepSearchTool,
  lsTool,
  readFileTool,
  viewRepoMapTool,
  viewSubdirectoryTool,
];

export interface RetrievalPipelineOptions {
  llm: ILLM;
  config: ContinueConfig;
  ide: IDE;
  input: string;
  nRetrieve: number;
  nFinal: number;
  tags: BranchAndDir[];
  filterDirectory?: string;
}

export interface RetrievalPipelineRunArguments {
  query: string;
  tags: BranchAndDir[];
  filterDirectory?: string;
  includeEmbeddings: boolean;
}

export interface IRetrievalPipeline {
  run(args: RetrievalPipelineRunArguments): Promise<Chunk[]>;
}

export function liveSearchTerms(query: string): string[] {
  const words = query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  const keywords: string[] = nlp.tokens.removeWords(words);
  return [...new Set(keywords.length ? keywords : words)];
}

export default class BaseRetrievalPipeline implements IRetrievalPipeline {
  hasIndexMatches = false;
  private ftsIndex = new FullTextSearchCodebaseIndex();
  private lanceDbIndex: LanceDbIndex | null = null;
  private lanceDbInitPromise: Promise<void> | null = null;

  constructor(protected readonly options: RetrievalPipelineOptions) {}

  private scopedMatches(chunks: Chunk[]) {
    const { filterDirectory } = this.options;
    const matches = filterDirectory
      ? chunks.filter(
          (chunk) =>
            findUriInDirs(chunk.filepath, [filterDirectory]).foundInDir,
        )
      : chunks;
    this.hasIndexMatches ||= matches.length > 0;
    return matches;
  }

  protected async initLanceDb() {
    const embedModel = this.options.config.selectedModelByRole.embed;

    if (!embedModel) {
      return;
    }

    this.lanceDbIndex = await LanceDbIndex.create(embedModel, (uri) =>
      this.options.ide.readFile(uri),
    );
  }

  protected async ensureLanceDbInitialized(): Promise<boolean> {
    if (this.lanceDbIndex) {
      return true;
    }

    if (this.lanceDbInitPromise) {
      await this.lanceDbInitPromise;
      return this.lanceDbIndex !== null;
    }

    this.lanceDbInitPromise = this.initLanceDb();
    await this.lanceDbInitPromise;
    this.lanceDbInitPromise = null; // clear after init

    return this.lanceDbIndex !== null;
  }

  private getCleanedTrigrams(
    query: RetrievalPipelineRunArguments["query"],
  ): string[] {
    let text = nlp.string.removeExtraSpaces(query);
    text = nlp.string.stem(text);

    let tokens = nlp.string
      .tokenize(text, true)
      .filter((token: any) => token.tag === "word")
      .map((token: any) => token.value);

    tokens = nlp.tokens.removeWords(tokens);
    tokens = nlp.tokens.setOfWords(tokens);

    const cleanedTokens = [...tokens].join(" ");
    const trigrams = nlp.string.ngram(cleanedTokens, 3);

    return trigrams.map(this.escapeFtsQueryString);
  }

  private escapeFtsQueryString(query: string): string {
    const escapedDoubleQuotes = query.replace(/"/g, '""');
    return `"${escapedDoubleQuotes}"`;
  }

  protected async retrieveFts(
    args: RetrievalPipelineRunArguments,
    n: number,
  ): Promise<Chunk[]> {
    if (args.query.trim() === "") {
      return [];
    }

    const tokens = this.getCleanedTrigrams(args.query).join(" OR ");

    const chunks = await this.ftsIndex.retrieve({
      n,
      text: tokens,
      tags: args.tags,
      directory: args.filterDirectory,
    });
    return this.scopedMatches(chunks);
  }

  protected async retrieveAndChunkRecentlyEditedFiles(
    n: number,
  ): Promise<Chunk[]> {
    const recentlyEditedFilesSlice = [
      ...openedFilesLruCache.entriesDescending(),
    ]
      .map(([filepath]) => filepath)
      .slice(0, n);

    // If the number of recently edited files is less than the retrieval limit,
    // include additional open files. This is useful in the case where a user
    // has many tabs open and reloads their IDE. They now have 0 recently edited files,
    // but many open tabs that represent what they were working on prior to reload.
    if (recentlyEditedFilesSlice.length < n) {
      const openFiles = await this.options.ide.getOpenFiles();
      recentlyEditedFilesSlice.push(
        ...openFiles
          .filter((filepath) => !openedFilesLruCache.has(filepath))
          .slice(0, n - recentlyEditedFilesSlice.length),
      );
    }

    const chunks: Chunk[] = [];

    for (const filepath of recentlyEditedFilesSlice) {
      const contents = await this.options.ide.readFile(filepath);
      const fileChunks = chunkDocument({
        filepath,
        contents,
        maxChunkSize:
          this.options.config.selectedModelByRole.embed
            ?.maxEmbeddingChunkSize ?? DEFAULT_CHUNK_SIZE,
        digest: filepath,
      });

      for await (const chunk of fileChunks) {
        chunks.push(chunk);
      }
    }

    return chunks.slice(0, n);
  }

  protected async retrieveEmbeddings(
    input: string,
    n: number,
  ): Promise<Chunk[]> {
    const initialized = await this.ensureLanceDbInitialized();

    if (!initialized || !this.lanceDbIndex) {
      console.warn(
        "LanceDB index not available, skipping embeddings retrieval",
      );
      return [];
    }

    const chunks = await this.lanceDbIndex.retrieve(
      input,
      n,
      this.options.tags,
      this.options.filterDirectory,
    );
    return this.scopedMatches(chunks);
  }

  run(args: RetrievalPipelineRunArguments): Promise<Chunk[]> {
    throw new Error("Not implemented");
  }

  private async isAllowedToolCall(
    tool: Tool,
    args: Record<string, unknown>,
  ): Promise<boolean> {
    const required: string[] = tool.function.parameters?.required ?? [];
    if (
      typeof args !== "object" ||
      Array.isArray(args) ||
      !required.every((name) => typeof args[name] === "string")
    ) {
      return false;
    }
    const processed = await tool.preprocessArgs?.(args, {
      ide: this.options.ide,
      fetch,
    });
    const policy = tool.evaluateToolCallPolicy?.(
      "allowedWithoutPermission",
      args,
      processed,
    );
    return !policy || policy === "allowedWithoutPermission";
  }

  protected async retrieveWithTools(input: string): Promise<Chunk[]> {
    const toolSelectionPrompt = `Given the following user input: "${input}"

Available tools:
${AVAILABLE_TOOLS.map((tool) => {
  const requiredParams = tool.function.parameters?.required || [];
  const properties = tool.function.parameters?.properties || {};
  const paramDescriptions = requiredParams
    .map(
      (param: any) => `${param}: ${properties[param]?.description || "string"}`,
    )
    .join(", ");

  return `- ${tool.function.name}: ${tool.function.description}
  Required arguments: ${paramDescriptions || "none"}`;
}).join("\n")}

Determine which tools should be used to answer this query. You should feel free to use multiple tools when they would be helpful for comprehensive results. Respond ONLY a JSON object containing the following and nothing else:
{
  "tools": [
    {
      "name": "<tool_name>",
      "args": { "<required_parameter_name>": "<required_parameter_value>" }
    }
  ]
}`;

    // Get LLM response for tool selection
    const toolSelectionResponse = await this.options.llm.chat(
      [{ role: "user", content: toolSelectionPrompt }],
      new AbortController().signal,
    );

    let toolCalls: { name: string; args: any }[] = [];
    try {
      const responseContent =
        typeof toolSelectionResponse.content === "string"
          ? toolSelectionResponse.content
          : toolSelectionResponse.content
              .map((part) => (part.type === "text" ? part.text : ""))
              .join("");
      const parsed = JSON.parse(responseContent);
      toolCalls = Array.isArray(parsed.tools) ? parsed.tools : [];
    } catch (e) {
      // Model returned non-JSON tool selection: no retrieval tools,
      // no console noise in the user log.
      return [];
    }

    // Execute tools and collect results
    const allContextItems: ContextItem[] = [];

    const toolExtras: ToolExtras = {
      ide: this.options.ide,
      llm: this.options.llm,
      fetch: fetch,
      tool: grepSearchTool,
      config: this.options.config,
    };

    const seenToolCalls = new Set<string>();
    for (const toolCall of toolCalls.slice(0, MAX_TOOL_CALLS)) {
      const dedupeKey = `${toolCall?.name}:${JSON.stringify(toolCall?.args ?? {})}`;
      if (seenToolCalls.has(dedupeKey)) {
        continue;
      }
      seenToolCalls.add(dedupeKey);
      const tool = AVAILABLE_TOOLS.find(
        (t) => t.function.name === toolCall?.name,
      );
      const args = toolCall?.args ?? {};
      if (!tool || !(await this.isAllowedToolCall(tool, args))) {
        continue;
      }

      if (toolCall.name === BuiltInToolNames.GrepSearch) {
        args.splitByFile = true;
      }

      toolExtras.tool = tool;
      const contextItems = await callBuiltInTool(
        toolCall.name,
        args,
        toolExtras,
      );
      allContextItems.push(...contextItems);
    }

    const chunks: Chunk[] = [];
    const seenChunks = new Set<string>();

    // Transform ContextItem[] to Chunk[], dropping exact duplicates
    // returned by overlapping tool calls.
    for (let i = 0; i < allContextItems.length; i++) {
      const contextItem = allContextItems[i];
      const chunkKey = `${contextItem.uri?.value || contextItem.name || ""}\n${contextItem.content}`;
      if (seenChunks.has(chunkKey)) {
        continue;
      }
      seenChunks.add(chunkKey);
      const filepath = contextItem.uri?.value || contextItem.name || "unknown";
      const cleanedFilepath = filepath.replace(/^file:\/\/\//, "");

      chunks.push({
        content: contextItem.content,
        startLine: -1,
        endLine: -1,
        digest: `file:///${cleanedFilepath}`,
        filepath: `file:///${cleanedFilepath}`,
        index: chunks.length,
      });
    }

    return chunks;
  }
}
