/**
 * safeFs — TOCTOU-mitigating filesystem operations on policy-authorized
 * paths (companion to workspaceFsPolicy, ADR-01).
 *
 * workspaceFsPolicy.authorize() returns the canonical (realpath) path, but
 * check-then-open by name is still racy: a local actor who can write to
 * the workspace concurrently could swap a path component for a symlink
 * between the check and the open. These helpers narrow that window:
 *
 * - Reads/stats open the canonical path with `O_NOFOLLOW` (POSIX) and
 *   then verify, before returning any data, that (a) re-authorizing the
 *   original target still yields the same canonical path and (b) the
 *   opened fd's dev+inode match a fresh lstat of that path and it is not
 *   a symlink. Data is read from the fd, which pins the inode: later
 *   path swaps cannot redirect the read.
 * - Writes go to a random temp sibling created `O_CREAT|O_EXCL|O_NOFOLLOW`,
 *   are fsynced, and are renamed over the destination only after
 *   re-authorizing the target and verifying the parent directory's
 *   dev+inode are unchanged since before the temp was created.
 * - Listings verify the directory fd the same way and re-verify after
 *   readdir; a swap mid-listing discards the result.
 * - Deletes re-authorize and compare dev+inode immediately before unlink.
 *
 * Residual risk (NOT eliminated): Node/Electron have no portable
 * openat2/dirfd-relative open, so intermediate components are still
 * resolved by name at open/rename/unlink time. A swap in the final
 * instant before rename/unlink, or of an intermediate directory before
 * the open that also defeats the re-authorization/inode comparison
 * (e.g. replaced by a different in-workspace directory), can still
 * redirect the operation within the checks' blind spot. On Windows
 * `O_NOFOLLOW` is unavailable and junction/reparse-point behavior is
 * unverified. This is mitigation against a concurrent local writer, not
 * a sandbox; do not describe it as closing TOCTOU.
 */
import { randomUUID } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { dirname } from "node:path";

import {
  WorkspaceFsPolicyError,
  type AuthorizedPath,
  type WorkspaceFsPolicy,
} from "./workspaceFsPolicy.ts";

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;

function swapped(): WorkspaceFsPolicyError {
  return new WorkspaceFsPolicyError(
    "path changed between authorization and open (possible symlink swap)",
  );
}

async function verifyOpened(
  policy: WorkspaceFsPolicy,
  target: string,
  intent: "read" | "list",
  authorized: AuthorizedPath,
  handle: FileHandle,
): Promise<void> {
  const fdStat = await handle.stat();
  // Re-authorize the original spelling: a swapped component pointing
  // outside (or at a sensitive path) denies or canonicalizes elsewhere.
  if (policy.authorize(target, intent) !== authorized) {
    throw swapped();
  }
  const pathStat = await lstat(authorized);
  if (
    pathStat.isSymbolicLink() ||
    pathStat.dev !== fdStat.dev ||
    pathStat.ino !== fdStat.ino
  ) {
    throw swapped();
  }
}

/**
 * Open an authorized file for reading. The returned handle pins the
 * verified inode; callers must read from it, never re-open by name.
 */
export async function openAuthorizedFile(
  policy: WorkspaceFsPolicy,
  target: string,
): Promise<FileHandle> {
  const authorized = policy.authorize(target, "read");
  const handle = await open(
    authorized,
    constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
  );
  try {
    await verifyOpened(policy, target, "read", authorized, handle);
    if (!(await handle.stat()).isFile()) {
      throw new WorkspaceFsPolicyError("not a regular file");
    }
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

export async function readAuthorizedText(
  policy: WorkspaceFsPolicy,
  target: string,
): Promise<string> {
  const handle = await openAuthorizedFile(policy, target);
  try {
    return await handle.readFile("utf8");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function readAuthorizedBytes(
  policy: WorkspaceFsPolicy,
  target: string,
  maxBytes?: number,
): Promise<Uint8Array> {
  const handle = await openAuthorizedFile(policy, target);
  try {
    if (maxBytes !== undefined) {
      // Cap via stat on the pinned fd, before reading into memory.
      const { size } = await handle.stat();
      if (size > maxBytes) {
        throw new WorkspaceFsPolicyError(
          `file is ${size} bytes, over the ${maxBytes}-byte limit; downscale it first (e.g. ImageMagick convert -resize 1024x) and read the smaller copy`,
        );
      }
    }
    return await handle.readFile();
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function statAuthorized(
  policy: WorkspaceFsPolicy,
  target: string,
): Promise<{ mtimeMs: number; size: number }> {
  const authorized = policy.authorize(target, "read");
  const handle = await open(
    authorized,
    constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
  );
  try {
    await verifyOpened(policy, target, "read", authorized, handle);
    const stats = await handle.stat();
    return { mtimeMs: stats.mtimeMs, size: stats.size };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function listAuthorized(
  policy: WorkspaceFsPolicy,
  target: string,
): Promise<Dirent[]> {
  const authorized = policy.authorize(target, "list");
  const handle = await open(
    authorized,
    constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
  );
  try {
    await verifyOpened(policy, target, "list", authorized, handle);
    if (!(await handle.stat()).isDirectory()) {
      throw new WorkspaceFsPolicyError("not a directory");
    }
    const entries = await readdir(authorized, { withFileTypes: true });
    // readdir resolves by name; if the directory was swapped while
    // listing, discard rather than leak the replacement's entry names.
    await verifyOpened(policy, target, "list", authorized, handle);
    return entries;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function writeAuthorizedText(
  policy: WorkspaceFsPolicy,
  target: string,
  contents: string,
): Promise<void> {
  const authorized = policy.authorize(target, "write");
  const parent = dirname(authorized);
  await mkdir(parent, { recursive: true });
  // mkdir by name is itself racy; the destination must still authorize
  // to the same canonical path before anything is created.
  if (policy.authorize(target, "write") !== authorized) {
    throw swapped();
  }
  const parentHandle = await open(
    parent,
    constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
  );
  const tmp = `${authorized}.continue-tmp-${randomUUID()}`;
  try {
    const parentStat = await parentHandle.stat();
    if (!parentStat.isDirectory()) {
      throw new WorkspaceFsPolicyError("parent is not a directory");
    }
    const existing = await lstat(authorized).catch(() => undefined);
    if (existing?.isSymbolicLink()) {
      throw swapped();
    }
    const handle = await open(
      tmp,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(contents, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tmp, existing ? existing.mode & 0o777 : 0o644);
    // Final check immediately before the rename: same authorization,
    // same parent inode, destination not swapped for a symlink.
    if (policy.authorize(target, "write") !== authorized) {
      throw swapped();
    }
    const parentNow = await lstat(parent);
    if (
      parentNow.isSymbolicLink() ||
      parentNow.dev !== parentStat.dev ||
      parentNow.ino !== parentStat.ino
    ) {
      throw swapped();
    }
    const destinationNow = await lstat(authorized).catch(() => undefined);
    if (destinationNow?.isSymbolicLink()) {
      throw swapped();
    }
    await rename(tmp, authorized);
    await parentHandle.sync().catch(() => undefined);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  } finally {
    await parentHandle.close().catch(() => undefined);
  }
}

export async function deleteAuthorized(
  policy: WorkspaceFsPolicy,
  target: string,
): Promise<void> {
  const authorized = policy.authorize(target, "delete");
  const before = await lstat(authorized);
  if (before.isSymbolicLink()) {
    throw swapped();
  }
  if (policy.authorize(target, "delete") !== authorized) {
    throw swapped();
  }
  const now = await lstat(authorized);
  if (
    now.isSymbolicLink() ||
    now.dev !== before.dev ||
    now.ino !== before.ino
  ) {
    throw swapped();
  }
  await unlink(authorized);
}

/**
 * Rename a file inside the workspace, no-overwrite (#151). Both paths
 * are authorized for write; the source must be a regular file, not a
 * symlink, and the destination must not exist. link+unlink gives
 * no-overwrite semantics rename() lacks on POSIX: if the destination
 * appears in the race window, link fails with EEXIST instead of
 * clobbering it. Parent inodes and authorizations are re-verified
 * immediately before the link, same mitigation shape as delete/write.
 */
export async function renameAuthorized(
  policy: WorkspaceFsPolicy,
  oldTarget: string,
  newTarget: string,
): Promise<void> {
  const oldAuthorized = policy.authorize(oldTarget, "write");
  const newAuthorized = policy.authorize(newTarget, "write");
  const lexicalSource = await lstat(policy.lexicalPath(oldTarget)).catch(
    () => undefined,
  );
  if (lexicalSource?.isSymbolicLink()) {
    throw new WorkspaceFsPolicyError(
      "rename source is a symlink; rename the real file instead",
    );
  }
  const before = await lstat(oldAuthorized);
  if (before.isSymbolicLink() || !before.isFile()) {
    throw new WorkspaceFsPolicyError("rename source is not a regular file");
  }
  const destinationBefore = await lstat(newAuthorized).catch(() => undefined);
  if (destinationBefore) {
    throw new WorkspaceFsPolicyError(
      "rename destination already exists; rename never overwrites",
    );
  }
  const newParent = dirname(newAuthorized);
  const parentBefore = await lstat(newParent);
  if (parentBefore.isSymbolicLink() || !parentBefore.isDirectory()) {
    throw new WorkspaceFsPolicyError(
      "rename destination parent is not a directory",
    );
  }
  if (
    policy.authorize(oldTarget, "write") !== oldAuthorized ||
    policy.authorize(newTarget, "write") !== newAuthorized
  ) {
    throw swapped();
  }
  const now = await lstat(oldAuthorized);
  if (
    now.isSymbolicLink() ||
    now.dev !== before.dev ||
    now.ino !== before.ino
  ) {
    throw swapped();
  }
  const parentNow = await lstat(newParent);
  if (
    parentNow.isSymbolicLink() ||
    parentNow.dev !== parentBefore.dev ||
    parentNow.ino !== parentBefore.ino
  ) {
    throw swapped();
  }
  await link(oldAuthorized, newAuthorized);
  try {
    await unlink(oldAuthorized);
  } catch (error) {
    // Roll back the link so a failed rename leaves one copy, not two.
    await unlink(newAuthorized).catch(() => undefined);
    throw error;
  }
}

/** Create a new text file without replacing an existing destination. */
export async function createAuthorizedText(
  policy: WorkspaceFsPolicy,
  target: string,
  contents: string,
): Promise<void> {
  policy.authorize(target, "write");
  const temporary = `${target}.continue-create-${randomUUID()}`;
  try {
    await writeAuthorizedText(policy, temporary, contents);
    await renameAuthorized(policy, temporary, target);
  } catch (error) {
    await deleteAuthorized(policy, temporary).catch(() => undefined);
    throw error;
  }
}
