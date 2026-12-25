import * as fs from "fs/promises";

import { ConfigHandler } from "../config/ConfigHandler.js";
import {
  ContextIndexingType,
  ContinueConfig,
  IDE,
  IndexingProgressUpdate,
  IndexTag,
} from "../index.js";
import type { FromCoreProtocol, ToCoreProtocol } from "../protocol";
import type { IMessenger } from "../protocol/messenger";
import { extractMinimalStackTraceInfo } from "../util/extractMinimalStackTraceInfo.js";
import { Logger } from "../util/Logger.js";
import { getIndexSqlitePath, getLanceDbPath } from "../util/paths.js";
import { DEFAULT_MAX_CHUNK_SIZE } from "@continuedev/shared/llm/constants";
import {
  findUriInDirs,
  getUriPathBasename,
} from "@continuedev/shared/util/uri";

import { ConfigResult } from "../config/yaml-schema";
import { ContinueServerClient } from "../continueServer/stubs/client";
import { LLMError } from "../llm/index.js";
import { getRootCause } from "@continuedev/shared/util/errors";
import {
  normalizeBranchTag,
  rememberBranchTag,
} from "../context/retrieval/branchTags.js";
import { sleepAbortable, waitWhilePaused } from "./cancelTimers.js";
import { ChunkCodebaseIndex } from "./chunk/ChunkCodebaseIndex.js";
import { CodeSnippetsCodebaseIndex } from "./CodeSnippetsIndex.js";
import { embedModelsAreEqual } from "./docs/DocsService.js";
import { FullTextSearchCodebaseIndex } from "./FullTextSearchCodebaseIndex.js";
import { LanceDbIndex } from "./LanceDbIndex.js";
import {
  getComputeDeleteAddRemove,
  IndexLock,
  SqliteDb,
} from "./refreshIndex.js";
import {
  CodebaseIndex,
  IndexResultType,
  PathAndCacheKey,
  RefreshIndexResults,
} from "./types.js";
import { walkDirAsync } from "./walkDir.js";

/**
 * Guidance shown when no embeddings model is configured. Only the
 * vector (embeddings) index needs an embed model: chunk, full-text
 * search and code-snippet indexes still build, and retrieval already
 * degrades to FTS-only without one. Indexing must therefore stay
 * enabled in this state, with this as a warning — not `disabled`.
 */
export const NO_EMBEDDINGS_MODEL_MESSAGE =
  "Vector indexing skipped: no embeddings model configured. " +
  "Chunk, full-text search and code-snippet indexing still run; " +
  "add a model with the embed role to enable semantic @codebase search.";

export class PauseToken {
  constructor(private _paused: boolean) {}

  set paused(value: boolean) {
    this._paused = value;
  }

  get paused(): boolean {
    return this._paused;
  }
}

export class CodebaseIndexer {
  /**
   * We batch for two reasons:
   * - To limit memory usage for indexes that perform computations locally, e.g. FTS
   * - To make as few requests as possible to the embeddings providers
   */
  filesPerBatch = 50;
  // We normally allow this to run in the background,
  // and only need to `await` it for tests.
  public initPromise: Promise<void>;
  private config!: ContinueConfig;
  private indexingCancellationController: AbortController;
  private codebaseIndexingState: IndexingProgressUpdate;
  private readonly pauseToken: PauseToken;
  private builtIndexes: CodebaseIndex[] = [];

  /**
   * One indexing run at a time per workspace (engine): the active run
   * (full refresh or file refresh) plus at most one queued full refresh
   * with the latest paths. Previously refreshCodebaseIndex aborted the
   * previous controller but did not await its settle, so two refreshDirs
   * ran concurrently against the same sqlite/LanceDB and lock.
   */
  private activeRun: {
    controller: AbortController;
    promise: Promise<void>;
  } | null = null;
  private queuedRefresh: {
    paths: string[];
    promise: Promise<void>;
    resolve: () => void;
    reject: (e: unknown) => void;
  } | null = null;

  /** Serializes handleConfigUpdate so config changes cannot interleave. */
  private configUpdateTail: Promise<void> = Promise.resolve();

  /** Single-flight getIndexesToBuild (concurrent callers share one build). */
  private indexesToBuildPromise: Promise<CodebaseIndex[]> | null = null;

  private getUserFriendlyIndexName(artifactId: string): string {
    if (artifactId === FullTextSearchCodebaseIndex.artifactId)
      return "Full text search";
    if (artifactId === CodeSnippetsCodebaseIndex.artifactId)
      return "Code snippets";
    if (artifactId === ChunkCodebaseIndex.artifactId) return "Chunking";
    if (artifactId.startsWith("vectordb")) return "Embedding";
    return artifactId; // fallback to original
  }

  // Note that we exclude certain Sqlite errors that we do not want to clear the indexes on,
  // e.g. a `SQLITE_BUSY` error.
  errorsRegexesToClearIndexesOn = [
    /Invalid argument error: Values length (\d+) is less than the length ((\d+)) multiplied by the value size (\d+)/,
    /SQLITE_CONSTRAINT/,
    /SQLITE_ERROR/,
    /SQLITE_CORRUPT/,
    /SQLITE_IOERR/,
    /SQLITE_FULL/,
  ];

  constructor(
    private readonly configHandler: ConfigHandler,
    protected readonly ide: IDE,
    private readonly messenger?: IMessenger<ToCoreProtocol, FromCoreProtocol>,
    initialPaused: boolean = false,
  ) {
    this.codebaseIndexingState = {
      status: "loading",
      desc: "loading",
      progress: 0,
    };

    // Initialize pause token
    this.pauseToken = new PauseToken(initialPaused);

    this.indexingCancellationController = new AbortController();
    this.indexingCancellationController.abort(); // initialize and abort so that a new one can be created

    this.initPromise = this.init(configHandler);
  }

  // Initialization - attach config listener first (updates during the
  // initial load were previously missed), then load. Both paths go
  // through the serialized handleConfigUpdate queue; a duplicate initial
  // update is harmless because needsReindex is then false.
  private async init(configHandler: ConfigHandler) {
    configHandler.onConfigUpdate(
      this.handleConfigUpdate.bind(this) as (arg: any) => void,
    );
    const result = await configHandler.loadConfig();
    await this.handleConfigUpdate(result);
  }

  set paused(value: boolean) {
    this.pauseToken.paused = value;
  }

  get paused(): boolean {
    return this.pauseToken.paused;
  }

  /**
   * Delete the shared index DB + LanceDB. Only under lock ownership:
   * another workspace's engine may be indexing into these files, and
   * unlinking them mid-run corrupts its index. Returns false (and
   * deletes nothing) if the lock is held elsewhere.
   */
  async clearIndexes(): Promise<boolean> {
    // Stop our own run first so we are not deleting under ourselves.
    // A queued refresh is dropped (callers re-trigger refresh after a
    // clear); otherwise it would start on settle and race the delete.
    if (this.queuedRefresh) {
      const queued = this.queuedRefresh;
      this.queuedRefresh = null;
      queued.resolve();
    }
    while (this.activeRun) {
      const run = this.activeRun;
      run.controller.abort();
      await run.promise.catch(() => undefined);
    }

    const owner = await IndexLock.tryLock("clearIndexes");
    if (!owner) {
      console.warn(
        "clearIndexes skipped: another workspace holds the index lock",
      );
      return false;
    }

    const sqliteFilepath = getIndexSqlitePath();
    const lanceDbFolder = getLanceDbPath();

    try {
      // Close our connection before unlinking so we don't keep writing
      // to an unlinked inode; the lock row goes away with the file, so
      // there is no unlock afterwards.
      await SqliteDb.close();
      // WAL sidecars must go too, or a reopened DB could replay them.
      for (const suffix of ["", "-wal", "-shm"]) {
        await fs.unlink(sqliteFilepath + suffix).catch((error) => {
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
            Logger.error(error, { filepath: sqliteFilepath + suffix });
            console.error(
              `Error deleting ${sqliteFilepath + suffix}: ${error}`,
            );
          }
        });
      }

      await fs.rm(lanceDbFolder, { recursive: true, force: true });
      return true;
    } catch (error) {
      Logger.error(error, { folderPath: lanceDbFolder });
      console.error(`Error deleting ${lanceDbFolder}: ${error}`);
      // Best effort: release the lock if the DB file still exists.
      await IndexLock.unlock(owner).catch(() => undefined);
      return false;
    }
  }

  protected async getIndexesToBuild(): Promise<CodebaseIndex[]> {
    // Single-flight: concurrent callers (refreshFile vs refreshDirs vs
    // wasAnyOneIndexAdded) previously rebuilt index objects in parallel
    // and raced on builtIndexes / LanceDB open.
    if (!this.indexesToBuildPromise) {
      this.indexesToBuildPromise = this.buildIndexes().finally(() => {
        this.indexesToBuildPromise = null;
      });
    }
    return this.indexesToBuildPromise;
  }

  private async buildIndexes(): Promise<CodebaseIndex[]> {
    const { config } = await this.configHandler.loadConfig();
    if (!config) {
      return [];
    }

    // No embed model only gates the embeddings index below; chunk/FTS/
    // code-snippet indexes do not need one and must still build.
    const embeddingsModel = config.selectedModelByRole.embed;

    const ideSettings = await this.ide.getIdeSettings();
    if (!ideSettings) {
      return [];
    }
    const continueServerClient = new ContinueServerClient(
      ideSettings.remoteConfigServerUrl,
      ideSettings.userToken,
    );
    if (!continueServerClient) {
      return [];
    }

    const indexTypesToBuild = new Set(
      // use set to remove duplicates
      config.contextProviders
        .map((provider) => provider.description.dependsOnIndexing)
        .filter((indexType) => Array.isArray(indexType)) // remove undefined indexTypes
        .flat(),
    );

    const indexTypeToIndexerMapping: Record<
      ContextIndexingType,
      () => Promise<CodebaseIndex | null>
    > = {
      chunk: async () =>
        new ChunkCodebaseIndex(
          this.ide.readFile.bind(this.ide),
          continueServerClient,
          embeddingsModel?.maxEmbeddingChunkSize ?? DEFAULT_MAX_CHUNK_SIZE,
        ),
      codeSnippets: async () => new CodeSnippetsCodebaseIndex(this.ide),
      fullTextSearch: async () => new FullTextSearchCodebaseIndex(),
      embeddings: async () => {
        if (!embeddingsModel) {
          return null;
        }
        const lanceDbIndex = await LanceDbIndex.create(
          embeddingsModel,
          this.ide.readFile.bind(this.ide),
          this.ide,
        );
        return lanceDbIndex;
      },
    };

    // FTS reads the chunk rows created during this same refresh. Provider
    // declaration order is not dependency order (even on a cold database).
    if (indexTypesToBuild.has("fullTextSearch")) indexTypesToBuild.add("chunk");
    const indexes: CodebaseIndex[] = [];
    // Dependency order, not provider-declaration order: FTS reads the
    // `chunks` table the chunk index creates, so chunk must run first
    // (providers declare ["embeddings", "fullTextSearch", "chunk"],
    // which on a fresh DB made FTS fail with "no such table: chunks").
    const orderedIndexTypes = (
      ["chunk", "codeSnippets", "fullTextSearch", "embeddings"] as const
    ).filter((indexType) => indexTypesToBuild.has(indexType));
    // not parallelizing to avoid race conditions in sqlite
    for (const indexType of orderedIndexTypes) {
      if (indexType && indexType in indexTypeToIndexerMapping) {
        const index = await indexTypeToIndexerMapping[indexType]();
        if (index) {
          indexes.push(index);
        }
      }
    }

    this.builtIndexes = indexes;
    return indexes;
  }

  private totalIndexOps(results: RefreshIndexResults): number {
    return (
      results.compute.length +
      results.del.length +
      results.addTag.length +
      results.removeTag.length
    );
  }

  private singleFileIndexOps(
    results: RefreshIndexResults,
    lastUpdated: PathAndCacheKey[],
    filePath: string,
  ): [RefreshIndexResults, PathAndCacheKey[]] {
    const filterFn = (item: PathAndCacheKey) => item.path === filePath;
    const compute = results.compute.filter(filterFn);
    const del = results.del.filter(filterFn);
    const addTag = results.addTag.filter(filterFn);
    const removeTag = results.removeTag.filter(filterFn);
    const newResults = {
      compute,
      del,
      addTag,
      removeTag,
    };
    const newLastUpdated = lastUpdated.filter(filterFn);
    return [newResults, newLastUpdated];
  }

  public async refreshFile(
    file: string,
    workspaceDirs: string[],
  ): Promise<void> {
    if (this.pauseToken.paused) {
      // FIXME: by returning here, there is a chance that while paused a file is modified and
      // then after unpausing the file is not reindexed
      return;
    }
    const { foundInDir } = findUriInDirs(file, workspaceDirs);
    if (!foundInDir) {
      return;
    }
    const branch = normalizeBranchTag(await this.ide.getBranch(foundInDir));
    rememberBranchTag(foundInDir, branch);
    const repoName = await this.ide.getRepoName(foundInDir);
    const indexesToBuild = await this.getIndexesToBuild();
    const stats = await this.ide.getFileStats([file]);
    const filePath = Object.keys(stats)[0];
    for (const index of indexesToBuild) {
      const tag = {
        directory: foundInDir,
        branch,
        artifactId: index.artifactId,
      };
      const [fullResults, fullLastUpdated, markComplete] =
        await getComputeDeleteAddRemove(
          tag,
          { ...stats },
          (filepath) => this.ide.readFile(filepath),
          repoName,
        );

      const [results, lastUpdated] = this.singleFileIndexOps(
        fullResults,
        fullLastUpdated,
        filePath,
      );
      // Don't update if nothing to update. Some of the indices might do unnecessary setup work
      if (this.totalIndexOps(results) + lastUpdated.length === 0) {
        continue;
      }

      for await (const _ of index.update(
        tag,
        results,
        markComplete,
        repoName,
      )) {
      }
    }
  }

  private async *refreshFiles(
    files: string[],
    abortSignal?: AbortSignal,
  ): AsyncGenerator<IndexingProgressUpdate> {
    let progress = 0;
    if (files.length === 0) {
      yield {
        progress: 1,
        desc: "Indexing Complete",
        status: "done",
      };
    }

    const workspaceDirs = await this.ide.getWorkspaceDirs();

    const progressPer = 1 / files.length;
    try {
      for (const file of files) {
        if (abortSignal?.aborted) {
          yield {
            progress: 0,
            desc: "Indexing cancelled",
            status: "cancelled",
          };
          return;
        }
        yield {
          progress,
          desc: `Indexing file ${file}...`,
          status: "indexing",
        };
        await this.refreshFile(file, workspaceDirs);

        progress += progressPer;

        if (this.pauseToken.paused) {
          yield* this.yieldUpdateAndPause(abortSignal);
          if (abortSignal?.aborted) {
            yield {
              progress: 0,
              desc: "Indexing cancelled",
              status: "cancelled",
            };
            return;
          }
        }
      }

      yield {
        progress: 1,
        desc: "Indexing Complete",
        status: "done",
      };
    } catch (err) {
      yield this.handleErrorAndGetProgressUpdate(err);
    }
  }

  async *refreshDirs(
    dirs: string[],
    abortSignal: AbortSignal,
  ): AsyncGenerator<IndexingProgressUpdate> {
    let progress = 0;

    if (dirs.length === 0) {
      yield {
        progress: 1,
        desc: "Nothing to index",
        status: "done",
      };
      return;
    }

    const { config } = await this.configHandler.loadConfig();
    if (!config) {
      return;
    }
    if (config.disableIndexing) {
      yield {
        progress,
        desc: "Indexing is disabled",
        status: "disabled",
      };
      return;
    }
    // Without an embed model only vector indexing is degraded; chunk/
    // FTS/code-snippet indexing still runs, so carry the guidance as a
    // warning through to the final status instead of disabling indexing.
    const initialWarnings = config.selectedModelByRole.embed
      ? []
      : [NO_EMBEDDINGS_MODEL_MESSAGE];
    yield {
      progress,
      desc: "Starting indexing",
      status: "loading",
      warnings: initialWarnings.length ? initialWarnings : undefined,
    };

    // Wait until Git Extension has loaded to report progress
    // so we don't appear stuck at 0% while waiting
    await this.ide.getRepoName(dirs[0]);

    yield {
      progress,
      desc: "Starting indexing...",
      status: "loading",
    };
    const beginTime = Date.now();
    let collectedWarnings: string[] = [...initialWarnings];

    for (const directory of dirs) {
      // Branch metadata is captured before walking and re-checked after
      // the walk and after indexing. A branch switch mid-run previously
      // wrote new-branch files under the old (stale) tag; now the dir is
      // re-queued once under the new branch instead.
      for (let attempt = 0; attempt < 2; attempt++) {
        const branch = normalizeBranchTag(await this.ide.getBranch(directory));
        rememberBranchTag(directory, branch);

        const dirBasename = getUriPathBasename(directory);
        yield {
          progress,
          desc: `Discovering files in ${dirBasename}...`,
          status: "indexing",
        };
        const directoryFiles: string[] = [];
        for await (const p of walkDirAsync(directory, this.ide, {
          source: "codebase indexing: refresh dirs",
        })) {
          directoryFiles.push(p);
          if (directoryFiles.length % this.filesPerBatch === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          if (abortSignal.aborted) {
            yield {
              progress: 0,
              desc: "Indexing cancelled",
              status: "cancelled",
            };
            return;
          }
          if (this.pauseToken.paused) {
            yield* this.yieldUpdateAndPause(abortSignal);
            if (abortSignal.aborted) {
              yield {
                progress: 0,
                desc: "Indexing cancelled",
                status: "cancelled",
              };
              return;
            }
          }
        }

        const branchAfterWalk = normalizeBranchTag(
          await this.ide.getBranch(directory),
        );
        if (branchAfterWalk !== branch && attempt === 0) {
          // Files were discovered under a different branch than the tag
          // we would write; re-walk under the new branch.
          continue;
        }
        rememberBranchTag(directory, branchAfterWalk);

        const repoName = await this.ide.getRepoName(directory);
        let nextLogThreshold = 0;

        for await (const updateDesc of this.indexFiles(
          directory,
          directoryFiles,
          branchAfterWalk,
          repoName,
          abortSignal,
        )) {
          // Handle pausing in this loop because it's the only one really taking time
          if (abortSignal.aborted) {
            yield {
              progress: 0,
              desc: "Indexing cancelled",
              status: "cancelled",
            };
            return;
          }
          if (this.pauseToken.paused) {
            yield* this.yieldUpdateAndPause(abortSignal);
            if (abortSignal.aborted) {
              yield {
                progress: 0,
                desc: "Indexing cancelled",
                status: "cancelled",
              };
              return;
            }
          }

          // Collect warnings from indexFiles, keeping any initial
          // warnings (e.g. no embed model) they do not repeat.
          if (updateDesc.warnings && updateDesc.warnings.length > 0) {
            collectedWarnings = [
              ...new Set([...collectedWarnings, ...updateDesc.warnings]),
            ];
          }

          progress = updateDesc.progress;
          yield updateDesc;
          if (updateDesc.progress >= nextLogThreshold) {
            // log progress every 2.5%
            nextLogThreshold += 0.025;
            this.logProgress(
              beginTime,
              Math.floor(directoryFiles.length * updateDesc.progress),
              updateDesc.progress,
            );
          }
        }

        const branchAfterIndex = normalizeBranchTag(
          await this.ide.getBranch(directory),
        );
        rememberBranchTag(directory, branchAfterIndex);
        if (branchAfterIndex !== branchAfterWalk && attempt === 0) {
          // Branch switched while indexing: what we just wrote is tagged
          // with the old branch, so re-index once under the new tag
          // rather than leaving retrieval pointing at a stale/empty tag.
          continue;
        }
        break;
      }
    }

    // Final completion message with preserved warnings
    yield {
      progress: 1,
      desc:
        collectedWarnings.length > 0
          ? `Indexing completed with ${collectedWarnings.length} warning(s)`
          : "Indexing Complete",
      status: "done",
      warnings: collectedWarnings.length > 0 ? collectedWarnings : undefined,
    };
    this.logProgress(beginTime, 0, 1);
  }

  private handleErrorAndGetProgressUpdate(
    err: unknown,
  ): IndexingProgressUpdate {
    console.log("error when indexing: ", err);
    if (err instanceof Error) {
      const cause = getRootCause(err);
      if (cause instanceof LLMError) {
        throw cause;
      }
      return this.errorToProgressUpdate(err);
    }
    return {
      progress: 0,
      desc: `Indexing failed: ${err}`,
      status: "failed",
      debugInfo: extractMinimalStackTraceInfo((err as any)?.stack),
    };
  }

  private errorToProgressUpdate(err: Error): IndexingProgressUpdate {
    const cause = getRootCause(err);
    let errMsg: string = `${cause}`;
    let shouldClearIndexes = false;

    // Check if any of the error regexes match
    for (const regexStr of this.errorsRegexesToClearIndexesOn) {
      const regex = new RegExp(regexStr);
      const match = err.message.match(regex);

      if (match !== null) {
        shouldClearIndexes = true;
        break;
      }
    }

    return {
      progress: 0,
      desc: errMsg,
      status: "failed",
      shouldClearIndexes,
      debugInfo: extractMinimalStackTraceInfo(err.stack),
    };
  }

  private logProgress(
    beginTime: number,
    completedFileCount: number,
    progress: number,
  ) {
    const timeTaken = Date.now() - beginTime;
    const seconds = Math.round(timeTaken / 1000);
    const progressPercentage = (progress * 100).toFixed(1);
    const filesPerSec = (completedFileCount / seconds).toFixed(2);
    // console.debug(
    //   `Indexing: ${progressPercentage}% complete, elapsed time: ${seconds}s, ${filesPerSec} file/sec`,
    // );
  }

  private async *yieldUpdateAndPause(
    abortSignal?: AbortSignal,
  ): AsyncGenerator<IndexingProgressUpdate> {
    yield {
      progress: 0,
      desc: "Indexing Paused",
      status: "paused",
    };
    // Abort-aware: pause + cancel previously hung here forever, holding
    // the index lock with the heartbeat running.
    await waitWhilePaused(() => this.pauseToken.paused, abortSignal);
  }

  /*
   * Enables the indexing operation to be completed in batches, this is important in large
   * repositories where indexing can quickly use up all the memory available
   */
  private *batchRefreshIndexResults(
    results: RefreshIndexResults,
  ): Generator<RefreshIndexResults> {
    let curPos = 0;
    while (
      curPos < results.compute.length ||
      curPos < results.del.length ||
      curPos < results.addTag.length ||
      curPos < results.removeTag.length
    ) {
      yield {
        compute: results.compute.slice(curPos, curPos + this.filesPerBatch),
        del: results.del.slice(curPos, curPos + this.filesPerBatch),
        addTag: results.addTag.slice(curPos, curPos + this.filesPerBatch),
        removeTag: results.removeTag.slice(curPos, curPos + this.filesPerBatch),
      };
      curPos += this.filesPerBatch;
    }
  }

  private async *indexFiles(
    directory: string,
    files: string[],
    branch: string,
    repoName: string | undefined,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<IndexingProgressUpdate> {
    const stats = await this.ide.getFileStats(files);
    const indexesToBuild = await this.getIndexesToBuild();
    let completedIndexCount = 0;
    let progress = 0;
    const warnings: string[] = [];

    for (const codebaseIndex of indexesToBuild) {
      const tag: IndexTag = {
        directory,
        branch,
        artifactId: codebaseIndex.artifactId,
      };
      yield {
        progress: progress,
        desc: `Planning changes for ${codebaseIndex.artifactId} index...`,
        status: "indexing",
        warnings: warnings.length > 0 ? [...warnings] : undefined,
      };

      try {
        const [results, lastUpdated, markComplete] =
          await getComputeDeleteAddRemove(
            tag,
            { ...stats },
            (filepath) => this.ide.readFile(filepath),
            repoName,
          );
        const totalOps = this.totalIndexOps(results);
        let completedOps = 0;

        // Don't update if nothing to update. Some of the indices might do unnecessary setup work
        if (totalOps > 0) {
          for (const subResult of this.batchRefreshIndexResults(results)) {
            if (abortSignal?.aborted) {
              return;
            }
            try {
              for await (const { desc } of codebaseIndex.update(
                tag,
                subResult,
                markComplete,
                repoName,
              )) {
                yield {
                  progress,
                  desc,
                  status: "indexing",
                  warnings: warnings.length > 0 ? [...warnings] : undefined,
                };
              }
              completedOps +=
                subResult.compute.length +
                subResult.del.length +
                subResult.addTag.length +
                subResult.removeTag.length;
              progress =
                (completedIndexCount + completedOps / totalOps) *
                (1 / indexesToBuild.length);
              // Give VS Code's extension host time to process UI and editor events
              // between indexing batches, especially in large workspaces.
              await new Promise<void>((resolve) => setImmediate(resolve));
            } catch (err) {
              // Collect non-fatal errors as warnings and continue
              const warningMsg =
                err instanceof Error ? err.message : String(err);
              const friendlyName = this.getUserFriendlyIndexName(
                codebaseIndex.artifactId,
              );
              // Same failure repeats per batch (50 files): report once.
              const warning = `${friendlyName}: ${warningMsg}`;
              if (!warnings.includes(warning)) {
                warnings.push(warning);
                console.warn(warning, err);
              }

              // Complete this batch and continue with next
              completedOps +=
                subResult.compute.length +
                subResult.del.length +
                subResult.addTag.length +
                subResult.removeTag.length;
              progress =
                (completedIndexCount + completedOps / totalOps) *
                (1 / indexesToBuild.length);
            }
          }
        }

        if (abortSignal?.aborted) {
          return;
        }
        await markComplete(lastUpdated, IndexResultType.UpdateLastUpdated);
        if (codebaseIndex instanceof LanceDbIndex) {
          await codebaseIndex.optimize(tag);
        }
        completedIndexCount += 1;
      } catch (err) {
        // Handle errors during planning phase
        const cause = getRootCause(err as Error);
        if (cause instanceof LLMError) {
          // LLM errors are critical, re-throw them
          throw cause;
        }

        // Collect planning errors as warnings and continue to next index
        const errorMsg = err instanceof Error ? err.message : String(err);
        const friendlyName = this.getUserFriendlyIndexName(
          codebaseIndex.artifactId,
        );
        const warning = `${friendlyName}: ${errorMsg}`;
        if (!warnings.includes(warning)) {
          warnings.push(warning);
          console.warn(
            `Warning during ${codebaseIndex.artifactId} planning:`,
            err,
          );
        }
        completedIndexCount += 1;
        progress = completedIndexCount * (1 / indexesToBuild.length);
      }
    }

    // Final update with any collected warnings
    if (warnings.length > 0) {
      yield {
        progress: 1,
        desc: `Indexing completed with ${warnings.length} warning(s)`,
        status: "done",
        warnings: [...warnings],
      };
    }
  }

  // New methods using messenger directly

  private updateProgress(update: IndexingProgressUpdate) {
    this.codebaseIndexingState = update;
    if (this.messenger) {
      void this.messenger.request("indexProgress", update);
    }
  }

  private async sendIndexingErrorTelemetry(update: IndexingProgressUpdate) {
    console.debug(
      "Indexing failed with error: ",
      update.desc,
      update.debugInfo,
    );
  }

  /**
   * Acquire the cross-engine index lock, waiting for another workspace's
   * engine to finish. Prevents sqlite concurrent-write errors when two
   * windows/projects index into the shared DB.
   *
   * Acquisition is an atomic tryLock (no wait-then-lock race between two
   * waiters). A held lock is only stolen after IndexLock.STALE_AFTER_MS
   * without a heartbeat, via a conditional delete of the exact observed
   * row. Waiting is abort-aware: cancel while waiting returns promptly
   * instead of polling forever. Returns the owner token, or null if
   * aborted before acquiring.
   */
  private async acquireIndexLock(
    paths: string[],
    abortSignal: AbortSignal,
  ): Promise<string | null> {
    while (!abortSignal.aborted) {
      const owner = await IndexLock.tryLock(paths.join(", "));
      if (owner) {
        return owner;
      }
      const foundLock = await IndexLock.isLocked();
      if (!foundLock?.locked) {
        continue; // released between tryLock and isLocked; retry claim
      }
      if (await IndexLock.stealIfStale(foundLock)) {
        console.log(
          `Reclaimed the index lock for ${foundLock.dirs}: its previous holder stopped without releasing it; recovered, no action needed`,
        );
        continue;
      }
      this.updateProgress({
        progress: 0,
        desc: "",
        status: "waiting",
      });
      if (!(await sleepAbortable(1000, abortSignal))) {
        return null;
      }
    }
    return null;
  }

  public async wasAnyOneIndexAdded() {
    const indexes = await this.getIndexesToBuild();
    return !indexes.every((index) =>
      this.builtIndexes.some(
        (builtIndex) => builtIndex.artifactId === index.artifactId,
      ),
    );
  }

  /**
   * Claim the single active-run slot synchronously (before any await),
   * so check-then-set races between full and file refreshes cannot both
   * start. On settle, drains the queued full refresh if one arrived.
   */
  private startRun(run: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const controller = new AbortController();
    this.indexingCancellationController = controller;
    const promise = (async () => {
      try {
        await run(controller.signal);
      } finally {
        if (this.indexingCancellationController === controller) {
          controller.abort();
        }
        if (this.activeRun?.controller === controller) {
          this.activeRun = null;
        }
        if (this.queuedRefresh && !this.activeRun) {
          const queued = this.queuedRefresh;
          this.queuedRefresh = null;
          this.startRun((signal) =>
            this.refreshCodebaseIndexInner(queued.paths, signal),
          ).then(queued.resolve, queued.reject);
        }
      }
    })();
    this.activeRun = { controller, promise };
    return promise;
  }

  public refreshCodebaseIndex(paths: string[]): Promise<void> {
    if (!this.activeRun) {
      return this.startRun((signal) =>
        this.refreshCodebaseIndexInner(paths, signal),
      );
    }
    // A run is active: cancel it and queue this refresh to start only
    // after it settles. Concurrent calls collapse to the latest paths;
    // every queued caller resolves when that run completes.
    this.activeRun.controller.abort();
    if (this.queuedRefresh) {
      this.queuedRefresh.paths = paths;
      return this.queuedRefresh.promise;
    }
    let resolve!: () => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.queuedRefresh = { paths, promise, resolve, reject };
    return promise;
  }

  private async refreshCodebaseIndexInner(
    paths: string[],
    signal: AbortSignal,
  ): Promise<void> {
    let owner: string | null;
    try {
      owner = await this.acquireIndexLock(paths, signal);
    } catch (e: any) {
      console.log(`Failed acquiring index lock: ${e}`);
      await this.handleIndexingError(e);
      return;
    }
    if (!owner) {
      this.updateProgress({
        progress: 0,
        desc: "Indexing cancelled",
        status: "cancelled",
      });
      return;
    }

    const heartbeat = setInterval(() => {
      void IndexLock.updateTimestamp(owner)
        .then((stillOwner) => {
          if (!stillOwner && !signal.aborted) {
            // Lock was stolen (heartbeat stale too long); stop writing
            // rather than racing the new holder.
            console.warn("Index lock ownership lost; cancelling indexing");
            this.activeRun?.controller.abort();
          }
        })
        .catch(() => undefined);
    }, 5_000);

    try {
      for await (const update of this.refreshDirs(paths, signal)) {
        this.updateProgress(update);

        if (update.status === "failed") {
          await this.sendIndexingErrorTelemetry(update);
        }
      }
    } catch (e: any) {
      console.log(`Failed refreshing codebase index directories: ${e}`);
      await this.handleIndexingError(e);
    } finally {
      // Heartbeat + owner-conditional unlock on every path, including
      // errors in unlock/messenger send (previously leaked the interval
      // and could delete another run's lock).
      clearInterval(heartbeat);
      await IndexLock.unlock(owner).catch(() => undefined);
    }

    // Directly refresh submenu items
    if (this.messenger) {
      this.messenger.send("refreshSubmenuItems", {
        providers: "all",
      });
    }
  }

  public async refreshCodebaseIndexFiles(files: string[]): Promise<void> {
    // Can be cancelled by codebase index but not vice versa. The slot is
    // claimed synchronously in startRun, so a full refresh starting in
    // the same tick cannot slip between the check and the claim.
    if (this.activeRun) {
      return;
    }
    return this.startRun(async (signal) => {
      try {
        for await (const update of this.refreshFiles(files, signal)) {
          this.updateProgress(update);

          if (update.status === "failed") {
            await this.sendIndexingErrorTelemetry(update);
          }
        }
      } catch (e: any) {
        console.log(`Failed refreshing codebase index files: ${e}`);
        await this.handleIndexingError(e);
      }

      // Directly refresh submenu items
      if (this.messenger) {
        this.messenger.send("refreshSubmenuItems", {
          providers: "all",
        });
      }
    });
  }

  public async handleIndexingError(e: any) {
    // broadcast indexing error
    const updateToSend: IndexingProgressUpdate = {
      progress: 0,
      status: "failed",
      desc: e.message,
    };

    this.updateProgress(updateToSend);
    void this.sendIndexingErrorTelemetry(updateToSend);
  }

  public get currentIndexingState(): IndexingProgressUpdate {
    return this.codebaseIndexingState;
  }

  private hasIndexingContextProvider() {
    return !!this.config.contextProviders?.some(
      ({ description: { dependsOnIndexing } }) => dependsOnIndexing,
    );
  }

  private isIndexingConfigSame(
    config1: ContinueConfig | undefined,
    config2: ContinueConfig,
  ) {
    return embedModelsAreEqual(
      config1?.selectedModelByRole.embed,
      config2.selectedModelByRole.embed,
    );
  }

  private handleConfigUpdate(
    result: ConfigResult<ContinueConfig>,
  ): Promise<void> {
    // Serialize: a second config change must not interleave with the
    // first one's this.config assignment / needsReindex computation.
    const run = this.configUpdateTail.then(() =>
      this.handleConfigUpdateOnce(result),
    );
    this.configUpdateTail = run.catch(() => undefined);
    return run;
  }

  private async handleConfigUpdateOnce({
    config: newConfig,
  }: ConfigResult<ContinueConfig>) {
    if (newConfig) {
      const ideSettings = await this.ide.getIdeSettings();
      const pauseCodebaseIndexOnStart = ideSettings.pauseCodebaseIndexOnStart;
      if (pauseCodebaseIndexOnStart) {
        this.paused = true;
      }

      // First config always indexes: with no embed model on either side
      // embedModelsAreEqual(undefined, undefined) is true, which would
      // otherwise skip the initial chunk/FTS/code-snippet build entirely.
      const needsReindex =
        !this.config ||
        this.config.disableIndexing ||
        !this.isIndexingConfigSame(this.config, newConfig);

      this.config = newConfig; // IMPORTANT - need to set up top, other methods below use this without passing it in
      if (newConfig.disableIndexing) {
        this.queuedRefresh?.resolve();
        this.queuedRefresh = null;
        this.activeRun?.controller.abort();
        return;
      }

      // No point in indexing if no codebase context provider
      const hasIndexingProviders = this.hasIndexingContextProvider();
      if (!hasIndexingProviders) {
        return;
      }

      // No embed model does not skip indexing: chunk/FTS/code-snippet
      // indexes still build (refreshDirs reports the vector guidance as
      // a warning), and adding/removing an embed model reindexes via
      // needsReindex above.
      if (needsReindex) {
        const dirs = await this.ide.getWorkspaceDirs();
        void this.refreshCodebaseIndex(dirs);
      }
    }
  }
}
