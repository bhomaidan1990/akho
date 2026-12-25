import { createHash } from "crypto";

import type { RunResult } from "@vscode/sqlite3";
import { v4 as uuidv4 } from "uuid";

import { isSupportedLanceDbCpuTargetForLinux } from "../config/util";
import {
  BranchAndDir,
  Chunk,
  ILLM,
  IDE,
  IndexTag,
  IndexingProgressUpdate,
} from "../index";
import { getLanceDbPath, migrate } from "../util/paths";
import { getUriPathBasename } from "@continuedev/shared/util/uri";

import { basicChunker } from "./chunk/basic.js";
import { chunkDocument, shouldChunk } from "./chunk/chunk.js";
import { DatabaseConnection, SqliteDb } from "./refreshIndex.js";
import {
  CodebaseIndex,
  IndexResultType,
  MarkCompleteCallback,
  PathAndCacheKey,
  RefreshIndexResults,
} from "./types";

import type * as LanceType from "@lancedb/lancedb";
import { tagToString } from "./utils";

interface LanceDbRow {
  uuid: string;
  path: string;
  cachekey: string;
  vector: number[];
  [key: string]: any;
}

type ItemWithChunks = { item: PathAndCacheKey; chunks: Chunk[] };

type ChunkMap = Map<string, ItemWithChunks>;
type LanceDatabase = Awaited<ReturnType<typeof LanceType.connect>>;
type LanceTable = Awaited<ReturnType<LanceDatabase["openTable"]>>;
type ImportedLance = typeof LanceType & { default?: typeof LanceType };

export class LanceDbIndex implements CodebaseIndex {
  private static lance: typeof LanceType | null = null;

  relativeExpectedTime: number = 13;
  get artifactId(): string {
    return `vectordb::${this.embeddingsProvider?.embeddingId}`;
  }

  /**
   * Factory method for creating LanceDbIndex instances.
   *
   * We dynamically import LanceDB only when supported to avoid native module loading errors
   * on incompatible platforms. LanceDB has CPU-specific native dependencies that can crash
   * the application if loaded on unsupported architectures.
   *
   * See isSupportedLanceDbCpuTargetForLinux() for platform compatibility details.
   */
  static async create(
    embeddingsProvider: ILLM,
    readFile: (filepath: string) => Promise<string>,
    ide?: IDE,
  ): Promise<LanceDbIndex | null> {
    if (!isSupportedLanceDbCpuTargetForLinux(ide)) {
      return null;
    }

    try {
      const importedLance = (await import("@lancedb/lancedb")) as ImportedLance;
      const lance =
        typeof importedLance.connect === "function"
          ? importedLance
          : importedLance.default;

      if (!lance || typeof lance.connect !== "function") {
        throw new Error(
          "The installed LanceDB module does not expose connect()",
        );
      }

      this.lance = lance;
      return new LanceDbIndex(embeddingsProvider, readFile);
    } catch (err) {
      console.warn(
        "LanceDB is unavailable; continuing without vector indexing:",
        err,
      );
      return null;
    }
  }

  private constructor(
    private readonly embeddingsProvider: ILLM,
    private readonly readFile: (filepath: string) => Promise<string>,
  ) {
    if (!LanceDbIndex.lance) {
      throw new Error("LanceDB not initialized");
    }
  }

  tableNameForTag(tag: IndexTag) {
    const raw = tagToString(tag);
    const sanitized = raw.replace(/[^\w-_.]/g, "");
    // LanceDB caps table names at 128 chars; long workspace paths /
    // branch names exceed it and indexing fails. Names that already
    // fit stay byte-identical (no reindex); only broken names change.
    if (sanitized.length <= 128) {
      return sanitized;
    }
    const hash = createHash("sha256").update(raw).digest("hex").slice(0, 16);
    return `${sanitized.slice(0, 111)}-${hash}`;
  }

  private async createSqliteCacheTable(db: DatabaseConnection) {
    await db.exec(`CREATE TABLE IF NOT EXISTS lance_db_cache (
        uuid TEXT PRIMARY KEY,
        cacheKey TEXT NOT NULL,
        path TEXT NOT NULL,
        artifact_id TEXT NOT NULL,
        vector TEXT NOT NULL,
        startLine INTEGER NOT NULL,
        endLine INTEGER NOT NULL,
        contents TEXT NOT NULL
    )`);

    await new Promise((resolve) => {
      void migrate(
        "lancedb_sqlite_artifact_id_column",
        async () => {
          try {
            const pragma = await db.all("PRAGMA table_info(lance_db_cache)");

            const hasArtifactIdCol = pragma.some(
              (pragma) => pragma.name === "artifact_id",
            );

            if (!hasArtifactIdCol) {
              await db.exec(
                "ALTER TABLE lance_db_cache ADD COLUMN artifact_id TEXT NOT NULL DEFAULT 'UNDEFINED'",
              );
            }
          } finally {
            resolve(undefined);
          }
        },
        () => resolve(undefined),
      );
    });
  }

  private async computeRows(items: PathAndCacheKey[]): Promise<LanceDbRow[]> {
    const chunkMap = await this.collectChunks(items);
    const allChunks = Array.from(chunkMap.values()).flatMap(
      ({ chunks }) => chunks,
    );
    const embeddings = await this.getEmbeddings(allChunks);

    for (let i = embeddings.length - 1; i >= 0; i--) {
      if (embeddings[i] === undefined) {
        const chunk = allChunks[i];
        const chunks = chunkMap.get(chunk.filepath)?.chunks;
        if (chunks) {
          const index = chunks.findIndex((c) => c === chunk);
          if (index !== -1) {
            chunks.splice(index, 1);
          }
        }

        embeddings.splice(i, 1);
      }
    }

    return this.createLanceDbRows(chunkMap, embeddings);
  }

  private async collectChunks(items: PathAndCacheKey[]): Promise<ChunkMap> {
    const chunkMap: ChunkMap = new Map();

    for (const item of items) {
      try {
        const content = await this.readFile(item.path);

        if (!shouldChunk(item.path, content)) {
          continue;
        }

        const chunks = await this.getChunks(item, content);
        chunkMap.set(item.path, { item, chunks });
      } catch (err) {
        console.log(`LanceDBIndex, skipping ${item.path}: ${err}`);
      }
    }

    return chunkMap;
  }

  private async getChunks(
    item: PathAndCacheKey,
    content: string,
  ): Promise<Chunk[]> {
    if (!this.embeddingsProvider) {
      return [];
    }
    const chunks: Chunk[] = [];

    const chunkParams = {
      filepath: item.path,
      contents: content,
      maxChunkSize: this.embeddingsProvider.maxEmbeddingChunkSize,
      digest: item.cacheKey,
    };

    for await (const chunk of chunkDocument(chunkParams)) {
      if (chunk.content.length === 0) {
        throw new Error("did not chunk properly");
      }

      chunks.push(chunk);
    }

    return chunks;
  }

  private async getEmbeddings(chunks: Chunk[]): Promise<number[][]> {
    if (!this.embeddingsProvider) {
      return [];
    }
    try {
      return await this.embeddingsProvider.embed(chunks.map((c) => c.content));
    } catch (err) {
      throw new Error(
        `Failed to generate embeddings for ${chunks.length} chunks with provider: ${this.embeddingsProvider.embeddingId}: ${err}`,
        { cause: err },
      );
    }
  }

  private createLanceDbRows(
    chunkMap: ChunkMap,
    embeddings: number[][],
  ): LanceDbRow[] {
    const results: LanceDbRow[] = [];
    let embeddingIndex = 0;

    for (const [path, { item, chunks }] of chunkMap) {
      for (const chunk of chunks) {
        results.push({
          path,
          cachekey: item.cacheKey,
          uuid: uuidv4(),
          vector: embeddings[embeddingIndex],
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          contents: chunk.content,
        });
        embeddingIndex++;
      }
    }

    return results;
  }

  /**
   * Due to a bug in indexing, some indexes have vectors
   * without the surrounding []. These would fail to parse
   * but this allows such existing indexes to function properly
   */
  private parseVector(vector: string): number[] {
    try {
      return JSON.parse(vector);
    } catch (err) {
      try {
        return JSON.parse(`[${vector}]`);
      } catch (err2) {
        throw new Error(`Failed to parse vector: ${vector}`, { cause: err2 });
      }
    }
  }

  async *update(
    tag: IndexTag,
    results: RefreshIndexResults,
    markComplete: MarkCompleteCallback,
    repoName: string | undefined,
  ): AsyncGenerator<IndexingProgressUpdate> {
    const lance = LanceDbIndex.lance!;
    const sqliteDb = await SqliteDb.get();
    await this.createSqliteCacheTable(sqliteDb);

    const lanceTableName = this.tableNameForTag(tag);
    const lanceDb = await lance.connect(getLanceDbPath());

    yield {
      progress: 0,
      desc: `Computing embeddings for ${
        results.compute.length
      } ${this.formatListPlurality("file", results.compute.length)}`,
      status: "indexing",
    };

    const dbRows = await this.computeRows(results.compute);
    await this.insertRows(sqliteDb, dbRows);
    let accumulatedProgress = 0;

    for (const { path, cacheKey } of results.addTag) {
      const stmt = await sqliteDb.prepare(
        "SELECT * FROM lance_db_cache WHERE cacheKey = ? AND artifact_id = ?",
        cacheKey,
        this.artifactId,
      );
      const cachedItems = await stmt.all();

      for (const item of cachedItems) {
        try {
          const vector = this.parseVector(item.vector);
          const { uuid, startLine, endLine, contents } = item;

          dbRows.push({
            path,
            uuid,
            startLine,
            endLine,
            contents,
            cachekey: cacheKey,
            vector,
          });
        } catch (err) {
          console.warn(
            `LanceDBIndex, skipping ${item.path} due to invalid vector JSON:\n${item.vector}\n\nError: ${err}`,
          );
        }
      }

      accumulatedProgress += 1 / results.addTag.length / 3;
      yield {
        progress: accumulatedProgress,
        desc: `Indexing ${getUriPathBasename(path)}`,
        status: "indexing",
      };
    }

    let lanceTable = await this.openExistingTable(lanceDb, lanceTableName);
    if (dbRows.length > 0) {
      if (lanceTable) {
        await lanceTable.add(dbRows);
      } else {
        lanceTable = await lanceDb.createTable(lanceTableName, dbRows);
      }
    }
    await markComplete(results.compute, IndexResultType.Compute);
    await markComplete(results.addTag, IndexResultType.AddTag);

    if (lanceTable) {
      const toDel = [...results.removeTag, ...results.del];
      for (const { path, cacheKey } of toDel) {
        await lanceTable.delete(
          `cachekey = '${cacheKey}' AND path = '${path}'`,
        );

        accumulatedProgress += 1 / toDel.length / 3;
        yield {
          progress: accumulatedProgress,
          desc: `Stashing ${getUriPathBasename(path)}`,
          status: "indexing",
        };
      }
    }

    await markComplete(results.removeTag, IndexResultType.RemoveTag);

    for (const { path, cacheKey } of results.del) {
      await sqliteDb.run(
        "DELETE FROM lance_db_cache WHERE cacheKey = ? AND path = ? AND artifact_id = ?",
        cacheKey,
        path,
        this.artifactId,
      );
      accumulatedProgress += 1 / results.del.length / 3;
      yield {
        progress: accumulatedProgress,
        desc: `Removing ${getUriPathBasename(path)}`,
        status: "indexing",
      };
    }

    await markComplete(results.del, IndexResultType.Delete);

    yield {
      progress: 1,
      desc: "Completed Calculating Embeddings",
      status: "done",
    };
  }

  private async openExistingTable(db: LanceDatabase, name: string) {
    if ((await db.tableNames()).includes(name)) {
      return db.openTable(name);
    }
  }

  async optimize(tag: IndexTag) {
    const db = await LanceDbIndex.lance!.connect(getLanceDbPath());
    let table: LanceTable | undefined;
    try {
      table = await this.openExistingTable(db, this.tableNameForTag(tag));
      if (table && (await table.stats()).fragmentStats.numSmallFragments > 1) {
        await table.optimize();
      }
    } finally {
      table?.close();
      db.close();
    }
  }

  private async _retrieveForTag(
    tag: IndexTag,
    n: number,
    directory: string | undefined,
    vector: number[],
    db: any,
  ): Promise<LanceDbRow[]> {
    const tableName = this.tableNameForTag(tag);
    const tableNames = await db.tableNames();
    if (!tableNames.includes(tableName)) {
      console.warn("Table not found in LanceDB", tableName);
      return [];
    }

    const table = await db.openTable(tableName);
    let query = table.vectorSearch(vector);
    if (directory) {
      // Match a literal directory boundary before top-k, including URI
      // escapes and underscores that LIKE would treat as wildcards.
      const prefix = directory.replace(/\/?$/, "/").replace(/'/g, "''");
      query = query.where(`starts_with(path, '${prefix}')`);
    }
    return query.limit(Math.ceil(n)).toArray();
  }

  async retrieve(
    query: string,
    n: number,
    tags: BranchAndDir[],
    filterDirectory: string | undefined,
  ): Promise<Chunk[]> {
    const lance = LanceDbIndex.lance!;
    if (!this.embeddingsProvider) {
      return [];
    }

    // Use just the first chunk of the user query in case it is too long
    const chunks = [];
    for await (const chunk of basicChunker(
      query,
      this.embeddingsProvider.maxEmbeddingChunkSize,
    )) {
      chunks.push(chunk);
    }
    let vector = null;
    try {
      [vector] = await this.embeddingsProvider.embed(
        chunks.map((c) => c.content),
      );
    } catch (err) {
      // If we fail to chunk, we just use what was happening before.
      [vector] = await this.embeddingsProvider.embed([query]);
    }

    const db = await lance.connect(getLanceDbPath());

    let allResults = [];
    for (const tag of tags) {
      const results = await this._retrieveForTag(
        { ...tag, artifactId: this.artifactId },
        n,
        filterDirectory,
        vector,
        db,
      );
      allResults.push(...results);
    }

    allResults = allResults
      .sort((a, b) => a._distance - b._distance)
      .slice(0, n);

    if (!allResults.length) {
      return [];
    }

    const sqliteDb = await SqliteDb.get();
    const data = await sqliteDb.all(
      `SELECT * FROM lance_db_cache WHERE uuid in (${allResults
        .map(() => "?")
        .join(",")})`,
      allResults.map((r) => r.uuid),
    );

    // SQLite can return the cache rows in UUID order. Keep LanceDB's
    // distance order and the path associated with the matching tag.
    const cache = new Map(data.map((row) => [row.uuid, row]));
    return allResults.flatMap(({ uuid, path }) => {
      const d = cache.get(uuid);
      if (!d) {
        return [];
      }
      return {
        digest: d.cacheKey,
        filepath: path,
        startLine: d.startLine,
        endLine: d.endLine,
        index: 0,
        content: d.contents,
      };
    });
  }

  private async insertRows(
    db: DatabaseConnection,
    rows: LanceDbRow[],
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      db.db.serialize(() => {
        db.db.exec("BEGIN", (err: Error | null) => {
          if (err) {
            reject(new Error("error creating transaction", { cause: err }));
          }
        });

        const sql =
          "INSERT INTO lance_db_cache (uuid, cacheKey, path, artifact_id, vector, startLine, endLine, contents) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
        rows.map((r) => {
          db.db.run(
            sql,
            [
              r.uuid,
              r.cachekey,
              r.path,
              this.artifactId,
              JSON.stringify(r.vector),
              r.startLine,
              r.endLine,
              r.contents,
            ],
            (result: RunResult, err: Error) => {
              if (err) {
                reject(
                  new Error("error inserting into lance_db_cache table", {
                    cause: err,
                  }),
                );
              }
            },
          );
        });
        db.db.exec("COMMIT", (err: Error | null) => {
          if (err) {
            reject(
              new Error(
                "error while committing insert into lance_db_rows transaction",
                { cause: err },
              ),
            );
          } else {
            resolve();
          }
        });
      });
    });
  }

  private formatListPlurality(word: string, length: number): string {
    return length <= 1 ? word : `${word}s`;
  }
}
