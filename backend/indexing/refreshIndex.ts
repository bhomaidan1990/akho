import crypto from "node:crypto";
import * as fs from "node:fs";

import plimit from "p-limit";
import { open, type Database } from "sqlite";
import * as sqlite3 from "@vscode/sqlite3";

import { FileStatsMap, IndexTag, IndexingProgressUpdate } from "../index.js";
import { getIndexSqlitePath, migrate } from "../util/paths.js";

import {
  CodebaseIndex,
  IndexResultType,
  MarkCompleteCallback,
  PathAndCacheKey,
  RefreshIndexResults,
} from "./types.js";

export type DatabaseConnection = Database<sqlite3.Database>;

export class SqliteDb {
  static db: DatabaseConnection | null = null;
  // Single-flight open: concurrent first callers (multi-workspace engines
  // share this DB) must share one open()/createTables() instead of racing
  // and leaking/overwriting connections.
  private static dbPromise: Promise<DatabaseConnection> | null = null;

  private static async createTables(db: DatabaseConnection) {
    await db.exec("PRAGMA journal_mode=WAL;");

    await db.exec(
      `CREATE TABLE IF NOT EXISTS tag_catalog (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            dir STRING NOT NULL,
            branch STRING NOT NULL,
            artifactId STRING NOT NULL,
            path STRING NOT NULL,
            cacheKey STRING NOT NULL,
            lastUpdated INTEGER NOT NULL
        )`,
    );

    await db.exec(
      `CREATE TABLE IF NOT EXISTS global_cache (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            cacheKey STRING NOT NULL,
            dir STRING NOT NULL,
            branch STRING NOT NULL,
            artifactId STRING NOT NULL
        )`,
    );

    await db.exec(
      `CREATE TABLE IF NOT EXISTS indexing_lock (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            locked BOOLEAN NOT NULL,
            timestamp INTEGER NOT NULL,
            dirs STRING NOT NULL,
            owner STRING,
            pid INTEGER
        )`,
    );

    // Migration for DBs created before owner tokens: additive column only,
    // so older engines sharing the DB keep working (their rows have a NULL
    // owner and can only be cleared via the stale-steal path).
    const lockColumns = (await db.all(`PRAGMA table_info(indexing_lock)`)) as {
      name: string;
    }[];
    if (!lockColumns.some((c) => c.name === "owner")) {
      await db.exec(`ALTER TABLE indexing_lock ADD COLUMN owner STRING`);
    }
    if (!lockColumns.some((c) => c.name === "pid")) {
      await db.exec(`ALTER TABLE indexing_lock ADD COLUMN pid INTEGER`);
    }

    // Legacy lock() INSERTed a row per run; duplicates mean concurrent
    // holders raced. Keep only the most recent row.
    await db.exec(
      `DELETE FROM indexing_lock
       WHERE id NOT IN (SELECT MAX(id) FROM indexing_lock)`,
    );

    // Delete duplicate rows from tag_catalog
    await db.exec(`
    DELETE FROM tag_catalog
    WHERE id NOT IN (
      SELECT MIN(id)
      FROM tag_catalog
      GROUP BY dir, branch, artifactId, path, cacheKey
    )
  `);

    // Delete duplicate rows from global_cache
    await db.exec(`
    DELETE FROM global_cache
    WHERE id NOT IN (
      SELECT MIN(id)
      FROM global_cache
      GROUP BY cacheKey, dir, branch, artifactId
    )
  `);

    // Add unique constraints if they don't exist
    await db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_tag_catalog_unique 
     ON tag_catalog(dir, branch, artifactId, path, cacheKey)`,
    );

    await db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_global_cache_unique 
     ON global_cache(cacheKey, dir, branch, artifactId)`,
    );
    await db.exec(
      `CREATE INDEX IF NOT EXISTS idx_tag_catalog_file ON tag_catalog(cacheKey, artifactId, path)`,
    );
    await migrate("retry_missing_file_chunks", async () => {
      const tables = await db.all(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      );
      if (tables.some((table) => table.name === "chunks")) {
        await db.exec(`
          DELETE FROM tag_catalog
          WHERE artifactId IN ('chunks', 'sqliteFts')
            AND (cacheKey, path) NOT IN (SELECT cacheKey, path FROM chunks)
        `);
      }
      if (tables.some((table) => table.name === "lance_db_cache")) {
        await db.exec(`
          DELETE FROM global_cache
          WHERE artifactId LIKE 'vectordb::%'
            AND (cacheKey, artifactId) NOT IN (SELECT cacheKey, artifact_id FROM lance_db_cache);
          DELETE FROM tag_catalog
          WHERE artifactId LIKE 'vectordb::%'
            AND (cacheKey, artifactId) NOT IN (SELECT cacheKey, artifact_id FROM lance_db_cache)
        `);
      }
    });
  }

  private static indexSqlitePath = getIndexSqlitePath();

  static async get(): Promise<DatabaseConnection> {
    if (SqliteDb.dbPromise) {
      // Reopen if the file was deleted under the open connection
      // (clearIndexes); otherwise share the single in-flight/resolved open.
      if (!SqliteDb.db || fs.existsSync(SqliteDb.indexSqlitePath)) {
        return SqliteDb.dbPromise;
      }
      SqliteDb.dbPromise = null;
    }

    SqliteDb.dbPromise = (async () => {
      // The file may have been deleted by clearIndexes() while a previous
      // connection was open; close it instead of leaking it / writing to
      // an unlinked inode.
      if (SqliteDb.db) {
        const stale = SqliteDb.db;
        SqliteDb.db = null;
        if (fs.existsSync(SqliteDb.indexSqlitePath)) {
          SqliteDb.db = stale;
          return stale;
        }
        await stale.close().catch(() => undefined);
      }

      SqliteDb.indexSqlitePath = getIndexSqlitePath();
      const db = await open({
        filename: SqliteDb.indexSqlitePath,
        driver: sqlite3.Database,
      });

      try {
        await db.exec("PRAGMA busy_timeout = 3000;");
        await SqliteDb.createTables(db);
      } catch (e) {
        await db.close().catch(() => undefined);
        throw e;
      }

      SqliteDb.db = db;
      return db;
    })();

    try {
      return await SqliteDb.dbPromise;
    } catch (e) {
      // Clear the memoized promise so a later caller can retry the open.
      SqliteDb.dbPromise = null;
      throw e;
    }
  }

  /** Close and forget the shared connection (used by clearIndexes). */
  static async close(): Promise<void> {
    const promise = SqliteDb.dbPromise;
    SqliteDb.dbPromise = null;
    const db =
      SqliteDb.db ?? (promise ? await promise.catch(() => null) : null);
    SqliteDb.db = null;
    if (db) {
      await db.close().catch(() => undefined);
    }
  }
}

async function getSavedItemsForTag(
  tag: IndexTag,
): Promise<{ path: string; cacheKey: string; lastUpdated: number }[]> {
  const db = await SqliteDb.get();
  const stmt = await db.prepare(
    `SELECT path, cacheKey, lastUpdated FROM tag_catalog
    WHERE dir = ? AND branch = ? AND artifactId = ?`,
    tag.directory,
    tag.branch,
    tag.artifactId,
  );
  const rows = await stmt.all();
  return rows;
}

enum AddRemoveResultType {
  Add = "add",
  Remove = "remove",
  UpdateNewVersion = "updateNewVersion",
  UpdateOldVersion = "updateOldVersion",
  UpdateLastUpdated = "updateLastUpdated",
  Compute = "compute",
}

// Don't attempt to index anything over 5MB
const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024;

async function getAddRemoveForTag(
  tag: IndexTag,
  currentFiles: FileStatsMap,
  readFile: (path: string) => Promise<string>,
): Promise<
  [
    PathAndCacheKey[],
    PathAndCacheKey[],
    PathAndCacheKey[],
    MarkCompleteCallback,
  ]
> {
  const newLastUpdatedTimestamp = Date.now();
  const files = { ...currentFiles };

  for (const path in files) {
    if (files[path].size > MAX_FILE_SIZE_BYTES) {
      delete files[path];
    }
  }

  const saved = await getSavedItemsForTag(tag);

  const updateNewVersion: PathAndCacheKey[] = [];
  const updateOldVersion: PathAndCacheKey[] = [];
  const remove: PathAndCacheKey[] = [];
  const updateLastUpdated: PathAndCacheKey[] = [];

  // First, group items by path and find latest timestamp for each
  const pathGroups = new Map<
    string,
    {
      latest: { lastUpdated: number; cacheKey: string };
      allVersions: Array<{ cacheKey: string }>;
    }
  >();

  for (const item of saved) {
    const { lastUpdated, path, cacheKey } = item;

    if (!pathGroups.has(path)) {
      pathGroups.set(path, {
        latest: { lastUpdated, cacheKey },
        allVersions: [{ cacheKey }],
      });
    } else {
      const group = pathGroups.get(path)!;
      group.allVersions.push({ cacheKey });
      if (lastUpdated > group.latest.lastUpdated) {
        group.latest = { lastUpdated, cacheKey };
      }
    }
  }

  // Now process each unique path
  for (const [path, group] of pathGroups) {
    if (files[path] === undefined) {
      // Was indexed, but no longer exists. Remove all versions
      for (const version of group.allVersions) {
        remove.push({ path, cacheKey: version.cacheKey });
      }
    } else {
      // Exists in old and new, so determine whether it was updated
      if (group.latest.lastUpdated < files[path].lastModified) {
        // Change was made after last update
        const newHash = calculateHash(await readFile(path));
        if (group.latest.cacheKey !== newHash) {
          updateNewVersion.push({
            path,
            cacheKey: newHash,
          });
          for (const version of group.allVersions) {
            updateOldVersion.push({ path, cacheKey: version.cacheKey });
          }
        } else {
          // File contents did not change
          updateLastUpdated.push({ path, cacheKey: group.latest.cacheKey });
          for (const version of group.allVersions) {
            if (version.cacheKey !== group.latest.cacheKey) {
              updateOldVersion.push({ path, cacheKey: version.cacheKey });
            }
          }
        }
      } else {
        // Already updated, do nothing
      }

      // Remove path, so that only newly created paths remain
      delete files[path];
    }
  }

  // limit to only 10 concurrent file reads to avoid issues such as
  // "too many file handles". A large number here does not improve
  // throughput due to the nature of disk or network i/o -- huge
  // amounts of readers generally does not improve performance
  const limit = plimit(10);
  const promises = Object.keys(files).map(async (path) => {
    const fileContents = await limit(() => readFile(path));
    return { path, cacheKey: calculateHash(fileContents) };
  });
  const add: PathAndCacheKey[] = await Promise.all(promises);

  // Create the markComplete callback function
  const db = await SqliteDb.get();
  const itemToAction: {
    [key in AddRemoveResultType]: PathAndCacheKey[];
  } = {
    [AddRemoveResultType.Add]: [],
    [AddRemoveResultType.Remove]: [],
    [AddRemoveResultType.UpdateNewVersion]: [],
    [AddRemoveResultType.UpdateOldVersion]: [],
    [AddRemoveResultType.UpdateLastUpdated]: [],
    [AddRemoveResultType.Compute]: [],
  };

  async function markComplete(
    items: PathAndCacheKey[],
    resultType: IndexResultType,
  ) {
    const addRemoveResultType =
      mapIndexResultTypeToAddRemoveResultType(resultType);

    const actionItems = itemToAction[addRemoveResultType];
    if (!actionItems) {
      console.warn(`No action items found for result type: ${resultType}`);
      return;
    }

    for (const item of items) {
      const { path, cacheKey } = item;
      switch (addRemoveResultType) {
        case AddRemoveResultType.Compute:
          await db.run(
            "REPLACE INTO tag_catalog (path, cacheKey, lastUpdated, dir, branch, artifactId) VALUES (?, ?, ?, ?, ?, ?)",
            path,
            cacheKey,
            newLastUpdatedTimestamp,
            tag.directory,
            tag.branch,
            tag.artifactId,
          );
          break;
        case AddRemoveResultType.Add:
          await db.run(
            "REPLACE INTO tag_catalog (path, cacheKey, lastUpdated, dir, branch, artifactId) VALUES (?, ?, ?, ?, ?, ?)",
            path,
            cacheKey,
            newLastUpdatedTimestamp,
            tag.directory,
            tag.branch,
            tag.artifactId,
          );
          break;
        case AddRemoveResultType.Remove:
          await db.run(
            `DELETE FROM tag_catalog WHERE
              cacheKey = ? AND
              path = ? AND
              dir = ? AND
              branch = ? AND
              artifactId = ?
          `,
            cacheKey,
            path,
            tag.directory,
            tag.branch,
            tag.artifactId,
          );
          break;
        case AddRemoveResultType.UpdateLastUpdated:
        case AddRemoveResultType.UpdateNewVersion:
          await db.run(
            `UPDATE tag_catalog SET
                cacheKey = ?,
                lastUpdated = ?
             WHERE
                path = ? AND
                dir = ? AND
                branch = ? AND
                artifactId = ?
            `,
            cacheKey,
            newLastUpdatedTimestamp,
            path,
            tag.directory,
            tag.branch,
            tag.artifactId,
          );
          break;
        case AddRemoveResultType.UpdateOldVersion:
          break;
      }
    }
  }

  for (const item of updateNewVersion) {
    itemToAction[AddRemoveResultType.UpdateNewVersion].push(item);
  }
  for (const item of add) {
    itemToAction[AddRemoveResultType.Add].push(item);
  }
  for (const item of updateOldVersion) {
    itemToAction[AddRemoveResultType.UpdateOldVersion].push(item);
  }
  for (const item of remove) {
    itemToAction[AddRemoveResultType.Remove].push(item);
  }

  return [
    [...add, ...updateNewVersion],
    [...remove, ...updateOldVersion],
    updateLastUpdated,
    markComplete,
  ];
}

/**
 * Check the global cache for items with this cacheKey for the given artifactId.
 * Return all of the tags that it exists under, which could be an empty array
 */
async function getTagsFromGlobalCache(
  cacheKey: string,
  artifactId: string,
  path: string,
): Promise<IndexTag[]> {
  const db = await SqliteDb.get();
  if (artifactId === "chunks" || artifactId === "sqliteFts") {
    return db.all(
      "SELECT dir, branch, artifactId FROM tag_catalog WHERE cacheKey = ? AND artifactId = ? AND path = ?",
      [cacheKey, artifactId, path],
    );
  }
  const stmt = await db.prepare(
    "SELECT dir, branch, artifactId FROM global_cache WHERE cacheKey = ? AND artifactId = ?",
  );
  const rows = await stmt.all(cacheKey, artifactId);
  return rows;
}

function calculateHash(fileContents: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(fileContents);
  return hash.digest("hex");
}

function mapIndexResultTypeToAddRemoveResultType(
  resultType: IndexResultType,
): AddRemoveResultType {
  switch (resultType) {
    case "updateLastUpdated":
      return AddRemoveResultType.UpdateLastUpdated;
    case "compute":
      return AddRemoveResultType.Compute;
    case "addTag":
      return AddRemoveResultType.Add;
    case "del":
    case "removeTag":
      return AddRemoveResultType.Remove;
    default:
      throw new Error(`Unexpected result type: ${resultType}`);
  }
}

export async function getComputeDeleteAddRemove(
  tag: IndexTag,
  currentFiles: FileStatsMap,
  readFile: (path: string) => Promise<string>,
  repoName: string | undefined,
): Promise<[RefreshIndexResults, PathAndCacheKey[], MarkCompleteCallback]> {
  const [add, remove, lastUpdated, markComplete] = await getAddRemoveForTag(
    tag,
    currentFiles,
    readFile,
  );

  const compute: PathAndCacheKey[] = [];
  const del: PathAndCacheKey[] = [];
  const addTag: PathAndCacheKey[] = [];
  const removeTag: PathAndCacheKey[] = [];

  for (const { path, cacheKey } of add) {
    const existingTags = await getTagsFromGlobalCache(
      cacheKey,
      tag.artifactId,
      path,
    );
    if (existingTags.length > 0) {
      addTag.push({ path, cacheKey });
    } else {
      compute.push({ path, cacheKey });
    }
  }

  for (const { path, cacheKey } of remove) {
    const existingTags = await getTagsFromGlobalCache(
      cacheKey,
      tag.artifactId,
      path,
    );
    if (existingTags.length > 1) {
      removeTag.push({ path, cacheKey });
    } else {
      if (existingTags.length === 0) {
        // console.warn("Existing tags should not be empty when trying to remove");
      }

      del.push({ path, cacheKey });
    }
  }

  const results = {
    compute,
    del,
    addTag,
    removeTag,
  };

  const globalCacheIndex = await GlobalCacheCodeBaseIndex.create();

  return [
    results,
    lastUpdated,
    async (items, resultType) => {
      // Update tag catalog
      await markComplete(items, resultType);

      // Update the global cache
      const results: any = {
        compute: [],
        del: [],
        addTag: [],
        removeTag: [],
      };
      results[resultType] = items;
      for await (const _ of globalCacheIndex.update(
        tag,
        results,
        async () => {},
        repoName,
      )) {
      }
    },
  ];
}

export class GlobalCacheCodeBaseIndex implements CodebaseIndex {
  relativeExpectedTime: number = 1;

  constructor(private db: DatabaseConnection) {}

  artifactId = "globalCache";

  static async create(): Promise<GlobalCacheCodeBaseIndex> {
    return new GlobalCacheCodeBaseIndex(await SqliteDb.get());
  }

  async *update(
    tag: IndexTag,
    results: RefreshIndexResults,
    _: MarkCompleteCallback,
    repoName: string | undefined,
  ): AsyncGenerator<IndexingProgressUpdate> {
    const add = [...results.compute, ...results.addTag];
    const remove = [...results.del, ...results.removeTag];
    await Promise.all([
      ...remove.map(({ cacheKey }) => {
        return this.deleteOrRemoveTag(cacheKey, tag);
      }),
      ...add.map(({ cacheKey }) => {
        return this.computeOrAddTag(cacheKey, tag);
      }),
    ]);
    yield { progress: 1, desc: "Done updating global cache", status: "done" };
  }

  private async computeOrAddTag(
    cacheKey: string,
    tag: IndexTag,
  ): Promise<void> {
    await this.db.run(
      "REPLACE INTO global_cache (cacheKey, dir, branch, artifactId) VALUES (?, ?, ?, ?)",
      cacheKey,
      tag.directory,
      tag.branch,
      tag.artifactId,
    );
  }
  private async deleteOrRemoveTag(
    cacheKey: string,
    tag: IndexTag,
  ): Promise<void> {
    await this.db.run(
      "DELETE FROM global_cache WHERE cacheKey = ? AND dir = ? AND branch = ? AND artifactId = ?",
      cacheKey,
      tag.directory,
      tag.branch,
      tag.artifactId,
    );
  }
}

const SQLITE_MAX_LIKE_PATTERN_LENGTH = 50000;

export function truncateToLastNBytes(input: string, maxBytes: number): string {
  let bytes = 0;
  let startIndex = 0;

  for (let i = input.length - 1; i >= 0; i--) {
    bytes += new TextEncoder().encode(input[i]).length;
    if (bytes > maxBytes) {
      startIndex = i + 1;
      break;
    }
  }

  return input.substring(startIndex, input.length);
}

export function truncateSqliteLikePattern(input: string, safety: number = 100) {
  return truncateToLastNBytes(input, SQLITE_MAX_LIKE_PATTERN_LENGTH - safety);
}

export interface IndexLockRow {
  locked: boolean;
  dirs: string;
  timestamp: number;
  /** Owner token of the holding run; null for rows from older engines. */
  owner: string | null;
  pid: number | null;
}

function processExited(pid: number | null): boolean {
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Cross-engine indexing lock (one row in the shared index DB).
 *
 * Every run holds the lock under a unique owner token: heartbeat and
 * unlock are conditional on ownership, so a run whose lock was stolen
 * cannot delete or refresh the thief's lock. Stealing is only allowed
 * after a generous stale margin (heartbeat is every 5s; a busy/GC-paused
 * or suspended engine must not lose its lock at 10s) and is claimed with
 * a conditional DELETE keyed on the exact row observed, so two waiters
 * cannot both steal.
 */
export class IndexLock {
  /** Heartbeat age after which a lock may be stolen. */
  static readonly STALE_AFTER_MS = 60_000;

  private static getLockTableName() {
    return "indexing_lock";
  }

  static async isLocked(): Promise<IndexLockRow | undefined> {
    const db = await SqliteDb.get();
    const row = (await db.get(
      `SELECT locked, dirs, timestamp, owner, pid FROM ${IndexLock.getLockTableName()} WHERE locked = ? ORDER BY id DESC LIMIT 1`,
      true,
    )) as IndexLockRow | undefined;
    return row;
  }

  /**
   * Atomically claim the lock if free. Returns the owner token, or null
   * if another run holds it. Single INSERT...SELECT statement, so two
   * engines racing after both observed "unlocked" cannot both win.
   */
  static async tryLock(dirs: string): Promise<string | null> {
    const owner = crypto.randomUUID();
    const db = await SqliteDb.get();
    const result = await db.run(
      `INSERT INTO ${IndexLock.getLockTableName()} (locked, timestamp, dirs, owner, pid)
       SELECT ?, ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM ${IndexLock.getLockTableName()} WHERE locked = ?)`,
      true,
      Date.now(),
      dirs,
      owner,
      process.pid,
      true,
    );
    return result.changes === 1 ? owner : null;
  }

  /** Conditional heartbeat; false means ownership was lost (stolen). */
  static async updateTimestamp(owner: string): Promise<boolean> {
    const db = await SqliteDb.get();
    const result = await db.run(
      `UPDATE ${IndexLock.getLockTableName()} SET timestamp = ? WHERE locked = ? AND owner = ?`,
      Date.now(),
      true,
      owner,
    );
    return result.changes === 1;
  }

  /** Conditional unlock; a non-owner unlock is a no-op returning false. */
  static async unlock(owner: string): Promise<boolean> {
    const db = await SqliteDb.get();
    const result = await db.run(
      `DELETE FROM ${IndexLock.getLockTableName()} WHERE locked = ? AND owner = ?`,
      true,
      owner,
    );
    return result.changes === 1;
  }

  /**
   * Steal the observed lock row iff its holder process has exited or its
   * heartbeat is older than `staleAfterMs`. The DELETE is keyed on the observed owner+timestamp,
   * so if the holder heartbeated (or a new holder claimed) since the
   * observation, nothing is deleted. Caller must still tryLock() after.
   */
  static async stealIfStale(
    observed: IndexLockRow,
    staleAfterMs: number = IndexLock.STALE_AFTER_MS,
    now: number = Date.now(),
  ): Promise<boolean> {
    if (processExited(observed.pid)) {
      staleAfterMs = -1;
    }
    if (now - observed.timestamp <= staleAfterMs) {
      return false;
    }
    const db = await SqliteDb.get();
    const result = await db.run(
      `DELETE FROM ${IndexLock.getLockTableName()}
       WHERE locked = ? AND timestamp = ? AND owner IS ? AND timestamp < ?`,
      true,
      observed.timestamp,
      observed.owner,
      now - staleAfterMs,
    );
    return result.changes === 1;
  }
}
