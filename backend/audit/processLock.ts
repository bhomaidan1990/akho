import {
  closeSync,
  constants,
  lstatSync,
  chmodSync,
  mkdirSync,
  openSync,
} from "node:fs";
import { join } from "node:path";

import { open } from "sqlite";
import sqlite3 from "@vscode/sqlite3";

const BUSY_TIMEOUT_MS = 1_000;
const LOCK_DEADLINE_MS = 30_000;

function isBusy(error: unknown): boolean {
  const e = error as { code?: string; message?: string };
  return (
    e?.code === "SQLITE_BUSY" || /database is locked/i.test(e?.message ?? "")
  );
}

/**
 * Serialize audit operations across independent Node processes.
 *
 * SQLite's BEGIN IMMEDIATE obtains a database write reservation using the
 * platform VFS locking implementation. If the owner exits or is killed,
 * SQLite releases the OS lock and rolls back the incomplete transaction;
 * there is no PID-based stale-lock stealing.
 */
export async function withAuditProcessLock<T>(
  auditDirectory: string,
  operation: () => T | Promise<T>,
): Promise<T> {
  mkdirSync(auditDirectory, { recursive: true, mode: 0o700 });

  const directoryStat = lstatSync(auditDirectory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error("Audit directory must be a real directory");
  }
  if (
    typeof process.getuid === "function" &&
    directoryStat.uid !== process.getuid()
  ) {
    throw new Error("Audit directory is not owned by the current user");
  }

  chmodSync(auditDirectory, 0o700);
  const lockPath = join(auditDirectory, ".writer-lock.sqlite");
  try {
    const current = lstatSync(lockPath);
    if (
      current.isSymbolicLink() ||
      !current.isFile() ||
      (typeof process.getuid === "function" && current.uid !== process.getuid())
    ) {
      throw new Error("Audit writer lock path is not a trusted regular file");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  // Create the lock database before SQLite opens it. This makes the file
  // available for permission checks even when multiple processes race on
  // first use; O_NOFOLLOW prevents a symlink substitution at creation.
  const lockFd = openSync(
    lockPath,
    constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  closeSync(lockFd);
  const lockStat = lstatSync(lockPath);
  if (
    lockStat.isSymbolicLink() ||
    !lockStat.isFile() ||
    (typeof process.getuid === "function" && lockStat.uid !== process.getuid())
  ) {
    throw new Error("Audit writer lock path is not a trusted regular file");
  }
  chmodSync(lockPath, 0o600);

  const db = await open({
    filename: lockPath,
    driver: sqlite3.Database,
  });
  let transactionOpen = false;
  try {
    await db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    await db.exec("PRAGMA synchronous = FULL;");
    // Retry with backoff: many writers queue on this lock.
    const deadline = Date.now() + LOCK_DEADLINE_MS;
    for (let attempt = 0; ; attempt++) {
      try {
        await db.exec("BEGIN IMMEDIATE;");
        break;
      } catch (error) {
        if (!isBusy(error) || Date.now() >= deadline) throw error;
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(500, 50 * 2 ** attempt)),
        );
      }
    }
    transactionOpen = true;

    const result = await operation();
    await db.exec("COMMIT;");
    transactionOpen = false;
    return result;
  } catch (error) {
    if (transactionOpen) {
      try {
        await db.exec("ROLLBACK;");
      } catch {
        // Preserve the original operation error. Closing also releases any
        // SQLite lock and rolls back an unfinished transaction.
      }
    }
    throw error;
  } finally {
    await db.close();
  }
}
