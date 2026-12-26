import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { WorkerDiffSummary } from "@continuedev/shared/subagents/workerResult";
import {
  assessApplyVerification,
  CheckOutcome,
  CheckRecord,
  parseCheckRecords,
} from "@continuedev/shared/subagents/verification";

import { getContinueGlobalPath } from "../util/paths";

/**
 * Phase B write-worker worktree isolation.
 *
 * Exactly one write worker runs at a time, inside a detached git
 * worktree created outside the repository (under ~/.continue), at a
 * recorded base commit. The main tree is never touched by the worker.
 * A human reviews the diff and explicitly applies or rejects it.
 *
 * Apply is crash-transactional: every source and destination is
 * validated (including symlink escapes) and staged in a durable
 * transaction directory next to the marker, the transaction record
 * (originals plus intended changes) is fsynced and the marker is
 * persisted as "applying" before the first main-tree mutation, HEAD
 * and dirty paths are revalidated immediately before mutation, and
 * applies are serialized. If the process dies mid-apply, startup
 * recovery rolls the main tree back to the recorded originals from
 * the transaction record before the run is treated as pending again;
 * a transaction recorded as applied is completed as applied, never
 * rolled back or reported as failed. In-process failures roll back
 * immediately. Nothing here commits or pushes.
 *
 * Lifecycle state is persisted in the marker file next to each
 * worktree, so a pending approval or an interrupted run survives a
 * restart and keeps blocking a second writer until the human applies,
 * rejects, or explicitly abandons it. Cleanup only removes terminal
 * states (applied, rejected, abandoned, failed) after expiry; it
 * never deletes an unresolved approval.
 */

export type WriteRunState =
  | "running"
  | "pending_approval"
  | "applying"
  | "applied"
  | "rejected"
  | "interrupted"
  | "failed"
  | "abandoned";

export interface WriteWorktree {
  id: string;
  mainDir: string;
  worktreeDir: string;
  baseCommit: string;
  markerFile: string;
  createdAt: number;
  state?: WriteRunState;
  runId?: string;
  /** Unique ownership identity for this writer attempt, issue #24. */
  workerId?: string;
  attempt?: number;
  /** Managed root the worktree and marker must live directly under. */
  managedRoot?: string;
  /** Git common dir proving main and worktree are the same repository. */
  repoCommonDir?: string;
  diff?: WorkerDiffSummary;
  /**
   * Verification evidence bound to the pending diff, issue #26.
   * Persisted in the marker so Apply gating survives restart.
   * Absent means unverified: Apply stays unavailable, Reject and
   * Abandon remain available.
   */
  verification?: {
    outcome: CheckOutcome;
    checks: CheckRecord[];
    diffContentHash?: string;
  };
  title?: string;
  applyTransaction?: { dir: string; phase: "prepared" | "applied" };
  lastError?: string;
  updatedAt?: number;
  ownerPid?: number;
}

export interface PendingDiff {
  record: WriteWorktree;
  diff?: WorkerDiffSummary;
  verification?: WriteWorktree["verification"];
  onStateChange?: (
    state: "applied" | "rejected" | "conflict" | "abandoned",
  ) => void;
}

const pending = new Map<string, PendingDiff>();
const activeRecordIds = new Set<string>();
const applyingRecordIds = new Set<string>();
const APPLY_IN_PROGRESS =
  "This diff is being applied right now. Wait for it to finish.";
/**
 * Writer slots, scoped per session. Phase B uses one global scope
 * with a cap of exactly one writer. Phase C gives each session
 * its own cap (default 2, hard max 3) so one session cannot change
 * another session limit; a process-wide hard maximum of 3 active
 * writers still protects the machine across sessions. Every
 * unresolved run holds a slot until a human applies, rejects, or
 * abandons it. Recovered runs hold slots in the recovered scope
 * and count toward the process-wide maximum.
 */
export const PHASE_B_WRITE_SCOPE = "__phase_b__";
const RECOVERED_WRITE_SCOPE = "__recovered__";
const HARD_MAX_WRITERS = 3;
const activeWriteRunScopes = new Map<string, string>();
const writeSlotCaps = new Map<string, number>();

function clampWriteCap(value: number): number {
  return Math.min(HARD_MAX_WRITERS, Math.max(1, Math.floor(value) || 1));
}

export function setMaxWriteSlots(
  value: number,
  scope: string = PHASE_B_WRITE_SCOPE,
): number {
  const cap = clampWriteCap(value);
  writeSlotCaps.set(scope, cap);
  return cap;
}

export function activeWriteSlotCount(scope?: string): number {
  if (!scope) {
    return activeWriteRunScopes.size;
  }
  return [...activeWriteRunScopes.values()].filter((value) => value === scope)
    .length;
}
let applyChain: Promise<unknown> = Promise.resolve();

export function worktreeRoot(): string {
  return path.join(getContinueGlobalPath(), "subagent-worktrees");
}

function git(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      { cwd, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(
            new Error(
              `git ${args[0]} failed: ${(error as { stderr?: string }).stderr ?? error.message}`,
            ),
          );
        } else {
          resolve(stdout);
        }
      },
    );
    if (signal) {
      const onAbort = () => child.kill("SIGTERM");
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
        child.on("close", () => signal.removeEventListener("abort", onAbort));
      }
    }
  });
}

export async function resolveRepoRoot(dir: string): Promise<string> {
  const top = (await git(dir, ["rev-parse", "--show-toplevel"])).trim();
  if (!top) {
    throw new Error("Workspace is not inside a git repository.");
  }
  return top;
}

function realpathOrResolve(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

async function gitCommonDir(dir: string): Promise<string> {
  const out = (await git(dir, ["rev-parse", "--git-common-dir"])).trim();
  return realpathOrResolve(path.resolve(dir, out));
}

/**
 * Repository identity validation for every worktree operation,
 * issue #24: the main dir must be the repository top level, the
 * worktree must be registered with that same repository (same git
 * common dir), and its HEAD must still be the recorded base commit
 * on a detached HEAD. A forged or stale marker pointing at another
 * repository, an unregistered directory, or a switched branch is
 * refused before any read, mutation, or removal.
 */
export async function assertWriteRecordIdentity(
  record: WriteWorktree,
  options: { requireWorktree?: boolean } = {},
): Promise<void> {
  if (!validateWorktreeOwnership(record)) {
    throw new Error(
      "Refusing operation: worktree ownership cannot be validated under the managed root.",
    );
  }
  const top = await resolveRepoRoot(record.mainDir);
  if (realpathOrResolve(top) !== realpathOrResolve(record.mainDir)) {
    throw new Error(
      "Refusing operation: recorded main dir is not the repository top level.",
    );
  }
  const common = await gitCommonDir(record.mainDir);
  if (
    record.repoCommonDir &&
    realpathOrResolve(record.repoCommonDir) !== common
  ) {
    throw new Error(
      "Refusing operation: recorded repository identity does not match the main tree.",
    );
  }
  if (!fs.existsSync(record.worktreeDir)) {
    if (options.requireWorktree !== false) {
      throw new Error("Refusing operation: owned worktree is missing.");
    }
    return;
  }
  const worktreeCommon = await gitCommonDir(record.worktreeDir);
  if (worktreeCommon !== common) {
    throw new Error(
      "Refusing operation: worktree belongs to a different repository.",
    );
  }
  const list = await git(record.mainDir, ["worktree", "list", "--porcelain"]);
  const registered = list
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => realpathOrResolve(line.slice("worktree ".length).trim()));
  if (!registered.includes(realpathOrResolve(record.worktreeDir))) {
    throw new Error(
      "Refusing operation: worktree is not registered with the recorded repository.",
    );
  }
  const head = (await git(record.worktreeDir, ["rev-parse", "HEAD"])).trim();
  if (head !== record.baseCommit) {
    throw new Error(
      "Refusing operation: worktree HEAD moved from the recorded base commit.",
    );
  }
}

/**
 * Centralized contained-path resolution, shared by the write worker
 * tools, evidence verification, and apply. Rejects empty, absolute,
 * drive-letter, UNC, home, URI, NUL, and traversal shapes on every
 * host, then checks lexical containment and realpath containment of
 * the nearest existing ancestor so symlinked parents cannot escape.
 * Returns the lexical resolved path (never a followed symlink target
 * for the final component check; callers that mutate must also use
 * assertNoSymlinkComponents).
 */
export function resolveContainedPath(
  root: string,
  value: string,
  options: { allowFinalSymlink?: boolean } = {},
): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const v = value.trim().replace(/\\/g, "/");
  if (
    v.length === 0 ||
    v.includes("\0") ||
    v.startsWith("/") ||
    v.startsWith("~") ||
    /^[a-zA-Z]:/.test(v) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(v) ||
    v.split("/").includes("..") ||
    v.split("/").some((part) => part.toLowerCase() === ".git") ||
    // Windows drive-relative and alternate data stream shapes, reserved
    // device names, trailing dot or space, and control characters are
    // rejected on every host so a path reviewed on one OS cannot mean
    // something else when applied on Windows.
    v
      .split("/")
      .some(
        (part) =>
          part.includes(":") ||
          /[\u0000-\u001f]/.test(part) ||
          /[. ]$/.test(part) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(part),
      )
  ) {
    return undefined;
  }
  const rootResolved = path.resolve(root);
  const resolved = path.resolve(rootResolved, v);
  if (
    resolved !== rootResolved &&
    !resolved.startsWith(rootResolved + path.sep)
  ) {
    return undefined;
  }
  let ancestor = resolved;
  if (options.allowFinalSymlink) {
    // The caller unlinks and replaces a final symlink without ever
    // following it; containment is judged on the parent directory.
    ancestor = path.dirname(resolved);
  }
  while (!fs.existsSync(ancestor) && ancestor !== rootResolved) {
    ancestor = path.dirname(ancestor);
  }
  try {
    const realRoot = fs.realpathSync(rootResolved);
    const realAncestor = fs.realpathSync(ancestor);
    if (
      realAncestor !== realRoot &&
      !realAncestor.startsWith(realRoot + path.sep)
    ) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return resolved;
}

/**
 * Reject when any existing component between root (exclusive) and
 * target (inclusive, unless includeFinal is false) is a symlink.
 * Apply uses this so a destination symlink or symlinked parent can
 * never redirect a write outside the repository.
 */
export function assertNoSymlinkComponents(
  root: string,
  target: string,
  includeFinal = true,
): void {
  const rootResolved = path.resolve(root);
  const rel = path.relative(rootResolved, path.resolve(target));
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path escapes its root: ${target}`);
  }
  const parts = rel.split(path.sep).filter(Boolean);
  const limit = includeFinal ? parts.length : parts.length - 1;
  let current = rootResolved;
  for (let i = 0; i < limit; i++) {
    current = path.join(current, parts[i]);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return; // Missing component: nothing below it can be a symlink.
    }
    if (stat.isSymbolicLink()) {
      throw new Error(
        `Refusing to follow symlink at ${parts.slice(0, i + 1).join("/")}. Resolve the symlink manually, then apply again or reject.`,
      );
    }
  }
}

function fsyncPath(target: string): void {
  try {
    const fd = fs.openSync(target, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Best effort: some filesystems/platforms refuse directory fsync.
  }
}

function writeFileDurable(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  fsyncPath(path.dirname(file));
}

function persistRecord(record: WriteWorktree): void {
  record.updatedAt = Date.now();
  record.ownerPid = process.pid;
  writeFileDurable(record.markerFile, JSON.stringify(record, null, 2));
}

function ownedByOtherLiveProcess(record: WriteWorktree): boolean {
  const bootTime = Date.now() - os.uptime() * 1000;
  if (
    !record.ownerPid ||
    record.ownerPid === process.pid ||
    (record.updatedAt ?? 0) < bootTime
  ) {
    return false;
  }
  try {
    process.kill(record.ownerPid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function setWriteRunState(
  record: WriteWorktree,
  state: WriteRunState,
  extra: Partial<WriteWorktree> = {},
): void {
  Object.assign(record, extra, { state });
  persistRecord(record);
}

async function statusPaths(dir: string): Promise<string[]> {
  const out = await git(dir, ["status", "--porcelain=v1", "-z"]);
  const entries = out.split("\0").filter(Boolean);
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    paths.push(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C") {
      i++; // rename/copy source follows in -z mode
      if (entries[i]) {
        paths.push(entries[i]);
      }
    }
  }
  return paths;
}

export async function createWriteWorktree(
  workspaceDir: string,
  root: string = worktreeRoot(),
  id: string = randomUUID(),
  ownership: { runId?: string; workerId?: string; attempt?: number } = {},
): Promise<WriteWorktree> {
  if (!/^[A-Za-z0-9-]+$/.test(id)) {
    throw new Error("Write worker refused: invalid worktree id.");
  }
  if (
    ownership.attempt !== undefined &&
    (!Number.isInteger(ownership.attempt) || ownership.attempt < 1)
  ) {
    throw new Error("Write worker refused: invalid attempt identity.");
  }
  const mainDir = await resolveRepoRoot(workspaceDir);
  const rootResolved = path.resolve(root);
  const mainResolved = realpathOrResolve(mainDir);
  if (
    rootResolved === mainResolved ||
    rootResolved.startsWith(mainResolved + path.sep) ||
    mainResolved.startsWith(rootResolved + path.sep)
  ) {
    throw new Error(
      "Write worker refused: managed worktree root must be outside the repository.",
    );
  }
  if (
    fs.existsSync(path.join(rootResolved, id)) ||
    fs.existsSync(path.join(rootResolved, `${id}.json`))
  ) {
    throw new Error(
      "Write worker refused: worktree identity already exists; ownership is unique per run, worker, and attempt.",
    );
  }
  const dirty = await statusPaths(mainDir);
  if (dirty.length > 0) {
    throw new Error(
      `Write worker refused: main tree is dirty (${dirty.slice(0, 5).join(", ")}). Commit or stash first so the diff base is unambiguous.`,
    );
  }
  const baseCommit = (await git(mainDir, ["rev-parse", "HEAD"])).trim();
  fs.mkdirSync(rootResolved, { recursive: true });
  const managedRoot = realpathOrResolve(rootResolved);
  const worktreeDir = path.join(managedRoot, id);
  const record: WriteWorktree = {
    id,
    mainDir,
    worktreeDir,
    baseCommit,
    markerFile: path.join(managedRoot, `${id}.json`),
    createdAt: Date.now(),
    state: "running",
    runId: ownership.runId,
    workerId: ownership.workerId,
    attempt: ownership.attempt ?? 1,
    managedRoot,
    repoCommonDir: await gitCommonDir(mainDir),
  };
  // Persist the marker before creating the worktree: if registration
  // fails, no orphaned worktree is left behind, and a crash between
  // the two steps leaves a marker recovery can classify (missing
  // worktree, no transaction) instead of an untracked worktree.
  persistRecord(record);
  activeRecordIds.add(id);
  try {
    await git(mainDir, [
      "worktree",
      "add",
      "--detach",
      worktreeDir,
      baseCommit,
    ]);
  } catch (error) {
    activeRecordIds.delete(id);
    fs.rmSync(record.markerFile, { force: true });
    throw error;
  }
  await assertWriteRecordIdentity(record);
  return record;
}

export async function diffSummary(
  record: WriteWorktree,
): Promise<WorkerDiffSummary> {
  await assertWriteRecordIdentity(record);
  // Intent-to-add makes untracked files visible to diff; index-only,
  // inside the disposable worktree. Failures propagate: a silently
  // empty diff would discard recoverable worker changes.
  await git(record.worktreeDir, ["add", "--intent-to-add", "."]);
  // Ignored files the worker created are invisible to ordinary git
  // status and would silently vanish with the worktree. Surface them
  // explicitly (excluding dependency trees) and intent-to-add them
  // with --force so they appear in the reviewable diff and apply
  // like any other new file.
  const ignoredOut = await git(record.worktreeDir, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "-z",
  ]);
  const ignored = ignoredOut
    .split("\0")
    .filter(Boolean)
    .filter(
      (file) =>
        !file.startsWith("node_modules/") &&
        !file.includes("/node_modules/") &&
        file.split("/")[0] !== ".git",
    );
  if (ignored.length > 200) {
    throw new Error(
      `Write worker created ${ignored.length} ignored files, too many to review safely. Reject or abandon this run.`,
    );
  }
  for (const file of ignored) {
    if (resolveContainedPath(record.worktreeDir, file)) {
      await git(record.worktreeDir, [
        "add",
        "--intent-to-add",
        "--force",
        "--",
        file,
      ]);
    }
  }
  const status = await git(record.worktreeDir, [
    "status",
    "--porcelain=v1",
    "-z",
  ]);
  // NUL-delimited numstat: "add\tdel\tpath\0", and for renames
  // "add\tdel\t\0old\0new\0". Safe for unusual filenames.
  const numstat = await git(record.worktreeDir, [
    "diff",
    "--numstat",
    "-z",
    "--find-renames",
    record.baseCommit,
  ]);
  const stats = new Map<
    string,
    { additions?: number; deletions?: number; binary?: boolean }
  >();
  const numEntries = numstat.split("\0");
  for (let i = 0; i < numEntries.length; i++) {
    const entry = numEntries[i];
    if (!entry) {
      continue;
    }
    const [add, del, ...rest] = entry.split("\t");
    let filePath = rest.join("\t");
    if (!filePath) {
      // Rename: old and new paths follow as separate NUL fields.
      i += 2;
      filePath = numEntries[i] ?? "";
    }
    if (!filePath) {
      continue;
    }
    stats.set(filePath, {
      additions: add === "-" ? undefined : Number(add),
      deletions: del === "-" ? undefined : Number(del),
      binary: add === "-" || del === "-",
    });
  }
  const files: WorkerDiffSummary["files"] = [];
  const entries = status.split("\0").filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const code = entry.slice(0, 2).trim() || "modified";
    const filePath = entry.slice(3);
    let renamedFrom: string | undefined;
    if (entry[0] === "R" || entry[0] === "C") {
      renamedFrom = entries[++i];
    }
    const stat = stats.get(filePath);
    let binary = stat?.binary;
    if (binary === undefined) {
      const full = resolveContainedPath(record.worktreeDir, filePath);
      if (full) {
        try {
          const lst = fs.lstatSync(full);
          if (lst.isFile()) {
            binary = fs.readFileSync(full).includes(0);
          }
        } catch {
          // Deleted file: no binary flag.
        }
      }
    }
    files.push({
      path: filePath,
      status: code,
      additions: stat?.additions,
      deletions: stat?.deletions,
      ...(binary ? { binary: true } : {}),
      ...(renamedFrom ? { renamedFrom } : {}),
    });
  }
  let patch = await git(record.worktreeDir, [
    "diff",
    "--find-renames",
    record.baseCommit,
  ]);
  const truncated = patch.length > 12000;
  if (truncated) {
    patch = patch.slice(0, 12000) + "\n[diff truncated in preview]";
  }
  // Content hash over the complete diff, issue #24: Apply recomputes
  // and compares it so content changed after human review, including
  // binary bytes and modes the patch preview cannot show, is refused.
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    hash.update(
      `${file.path}\0${file.status}\0${file.renamedFrom ?? ""}\0${file.binary ? "binary" : "text"}\0`,
    );
    const full = resolveContainedPath(record.worktreeDir, file.path, {
      allowFinalSymlink: true,
    });
    try {
      const lst = full ? fs.lstatSync(full) : undefined;
      if (!lst) {
        hash.update("missing\0");
      } else if (lst.isSymbolicLink()) {
        hash.update(`symlink:${fs.readlinkSync(full!)}\0`);
      } else if (lst.isFile()) {
        hash.update(`file:${lst.mode & 0o7777}:`);
        hash.update(fs.readFileSync(full!));
        hash.update("\0");
      } else {
        hash.update("other\0");
      }
    } catch {
      hash.update("missing\0");
    }
  }
  return {
    baseCommit: record.baseCommit,
    files,
    patchPreview: patch,
    contentHash: hash.digest("hex"),
    ...(truncated ? { truncated: true } : {}),
  };
}

export async function removeWorktree(
  record: WriteWorktree,
  options: { keepMarker?: boolean; root?: string } = {},
): Promise<void> {
  if (!validateWorktreeOwnership(record, options.root)) {
    throw new Error(
      "Refusing to remove a worktree whose ownership cannot be validated under the managed root.",
    );
  }
  await assertWriteRecordIdentity(record, { requireWorktree: false });
  activeRecordIds.delete(record.id);
  await git(record.mainDir, [
    "worktree",
    "remove",
    "--force",
    record.worktreeDir,
  ]).catch(() => undefined);
  fs.rmSync(record.worktreeDir, { recursive: true, force: true });
  fs.rmSync(applyTransactionDir(record), { recursive: true, force: true });
  if (!options.keepMarker) {
    fs.rmSync(record.markerFile, { force: true });
  }
  await git(record.mainDir, ["worktree", "prune"]).catch(() => undefined);
}

interface PlannedChange {
  relativePath: string;
  target: string;
  kind: "write" | "delete" | "symlink";
  stagedFile?: string;
  linkTarget?: string;
  mode?: number;
  original:
    | { exists: false }
    | { exists: true; kind: "file"; stagedFile: string; mode: number }
    | { exists: true; kind: "symlink"; linkTarget: string };
  createdDirs: string[];
}

/** M3 journal sink for pending approval and Apply outcomes, issue #24. */
export interface WriteJournalSink {
  recordWorkspaceState(input: {
    runId: string;
    attempt?: number;
    pendingApproval: boolean;
    unresolvedDiffIds: string[];
    baseCommit?: string;
  }): unknown;
  recordDiffRegistered?(input: {
    runId: string;
    attempt?: number;
    diffId: string;
    baseCommit: string;
    filePaths: string[];
  }): unknown;
  recordCheckProvenance?(input: {
    runId: string;
    attempt?: number;
    workerId?: string;
    checkId: string;
    provenanceRef: string;
    status: string;
    record?: CheckRecord;
  }): unknown;
  recordApplyOutcome?(input: {
    runId: string;
    attempt?: number;
    diffId: string;
    outcome: "applied" | "rejected" | "abandoned" | "conflict";
    appliedFiles?: string[];
    error?: string;
  }): unknown;
}

export interface ApplyHooks {
  journal?: WriteJournalSink;
  /** Test seam: runs after preflight and staging, before revalidation. */
  afterPreflight?: () => void | Promise<void>;
  /** Test seam: runs before mutating each planned change. */
  beforeApplyChange?: (index: number, relativePath: string) => void;
  /**
   * Test seam: runs after each mutation. Throwing an error with
   * `simulateCrash: true` simulates process death: no in-process
   * rollback, cleanup, or state change happens, leaving the durable
   * transaction for startup recovery.
   */
  afterApplyChange?: (index: number, relativePath: string) => void;
  /** Test seam: fault injection for post-apply cleanup steps. */
  failCleanupStep?: "marker" | "worktree";
}

interface ApplyTransactionRecord {
  phase: "prepared" | "applied";
  changes: {
    relativePath: string;
    kind: PlannedChange["kind"];
    stagedFile?: string;
    linkTarget?: string;
    mode?: number;
    original:
      | { exists: false }
      | { exists: true; kind: "file"; stagedFile: string; mode: number }
      | { exists: true; kind: "symlink"; linkTarget: string };
  }[];
}

function applyTransactionDir(record: WriteWorktree): string {
  return path.join(path.dirname(record.markerFile), `${record.id}.apply-txn`);
}

function writeTransactionRecord(
  dir: string,
  txn: ApplyTransactionRecord,
): void {
  writeFileDurable(path.join(dir, "txn.json"), JSON.stringify(txn, null, 2));
  fsyncPath(dir);
}

function readTransactionRecord(
  dir: string,
): ApplyTransactionRecord | undefined {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(dir, "txn.json"), "utf8"),
    ) as ApplyTransactionRecord;
  } catch {
    return undefined;
  }
}

async function assertApplyStillValid(
  record: WriteWorktree,
  diff: WorkerDiffSummary,
): Promise<void> {
  const head = (await git(record.mainDir, ["rev-parse", "HEAD"])).trim();
  if (head !== record.baseCommit) {
    throw new Error(
      `Conflict: main moved from base ${record.baseCommit.slice(0, 9)} to ${head.slice(0, 9)} before apply. Reject and re-delegate on the new base.`,
    );
  }
  const dirty = new Set(await statusPaths(record.mainDir));
  const overlap = diff.files.filter(
    (file) =>
      dirty.has(file.path) ||
      (file.renamedFrom !== undefined && dirty.has(file.renamedFrom)),
  );
  if (overlap.length > 0) {
    throw new Error(
      `Conflict: main tree has local changes in ${overlap.map((f) => f.path).join(", ")}. Resolve them, then apply again or reject.`,
    );
  }
}

function planChange(
  record: WriteWorktree,
  relativePath: string,
  deleted: boolean,
  stagingDir: string,
  index: number,
): PlannedChange {
  const target = resolveContainedPath(record.mainDir, relativePath, {
    allowFinalSymlink: true,
  });
  if (!target) {
    throw new Error(
      `Refusing to apply unsafe path "${relativePath}": absolute, traversal, drive, UNC, symlink-escaping, and escaping paths are rejected.`,
    );
  }
  // Destination: no symlinked parent, and a destination symlink is
  // only ever unlinked and replaced, never written through. The
  // final component is handled by unlink-before-write below, but a
  // symlinked parent would redirect the write, so reject it.
  assertNoSymlinkComponents(record.mainDir, target, false);

  let original: PlannedChange["original"] = { exists: false };
  try {
    const lst = fs.lstatSync(target);
    if (lst.isSymbolicLink()) {
      original = {
        exists: true,
        kind: "symlink",
        linkTarget: fs.readlinkSync(target),
      };
    } else if (lst.isFile()) {
      const stagedFile = path.join(stagingDir, `original-${index}`);
      fs.copyFileSync(target, stagedFile);
      original = {
        exists: true,
        kind: "file",
        stagedFile,
        mode: lst.mode & 0o7777,
      };
    } else {
      throw new Error(
        `Refusing to apply over non-file destination "${relativePath}".`,
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  if (deleted) {
    return { relativePath, target, kind: "delete", original, createdDirs: [] };
  }
  const source = resolveContainedPath(record.worktreeDir, relativePath, {
    allowFinalSymlink: true,
  });
  if (!source) {
    throw new Error(`Refusing to apply unsafe source path "${relativePath}".`);
  }
  assertNoSymlinkComponents(record.worktreeDir, source, false);
  const lst = fs.lstatSync(source);
  if (lst.isSymbolicLink()) {
    // Source symlinks are rejected at integration, issue #24. The
    // write worker cannot create one, so a symlink in the diff came
    // from outside the worker boundary and is never recreated.
    throw new Error(
      `Refusing to apply symlink source "${relativePath}". Resolve it manually, then apply again or reject.`,
    );
  }
  if (!lst.isFile()) {
    throw new Error(`Refusing to apply non-file source "${relativePath}".`);
  }
  const stagedFile = path.join(stagingDir, `staged-${index}`);
  fs.copyFileSync(source, stagedFile);
  return {
    relativePath,
    target,
    kind: "write",
    stagedFile,
    mode: lst.mode & 0o7777,
    original,
    createdDirs: [],
  };
}

function ensureParentDirs(change: PlannedChange, mainDir: string): void {
  const parent = path.dirname(change.target);
  const missing: string[] = [];
  let current = parent;
  while (!fs.existsSync(current) && current !== path.resolve(mainDir)) {
    missing.push(current);
    current = path.dirname(current);
  }
  if (missing.length > 0) {
    fs.mkdirSync(parent, { recursive: true });
    change.createdDirs = missing;
  }
}

function mutateChange(change: PlannedChange, mainDir: string): void {
  ensureParentDirs(change, mainDir);
  // Re-check parents at mutation time; never write through a symlink.
  assertNoSymlinkComponents(mainDir, change.target, false);
  try {
    fs.unlinkSync(change.target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  if (change.kind === "delete") {
    return;
  }
  if (change.kind === "symlink") {
    fs.symlinkSync(change.linkTarget!, change.target);
    return;
  }
  fs.copyFileSync(
    change.stagedFile!,
    change.target,
    fs.constants.COPYFILE_EXCL,
  );
  if (change.mode !== undefined) {
    fs.chmodSync(change.target, change.mode);
  }
}

function verifyChange(change: PlannedChange): void {
  if (change.kind === "delete") {
    if (fs.existsSync(change.target)) {
      throw new Error(`Apply verification failed for ${change.relativePath}.`);
    }
    return;
  }
  const lst = fs.lstatSync(change.target);
  if (change.kind === "symlink") {
    if (
      !lst.isSymbolicLink() ||
      fs.readlinkSync(change.target) !== change.linkTarget
    ) {
      throw new Error(`Apply verification failed for ${change.relativePath}.`);
    }
    return;
  }
  const expected = fs.readFileSync(change.stagedFile!);
  if (!lst.isFile() || !fs.readFileSync(change.target).equals(expected)) {
    throw new Error(`Apply verification failed for ${change.relativePath}.`);
  }
}

function rollbackChange(change: PlannedChange, mainDir: string): void {
  try {
    fs.unlinkSync(change.target);
  } catch {
    // Already gone or never created.
  }
  if (change.original.exists) {
    ensureParentDirs(change, mainDir);
    if (change.original.kind === "symlink") {
      fs.symlinkSync(change.original.linkTarget, change.target);
    } else {
      fs.copyFileSync(
        change.original.stagedFile,
        change.target,
        fs.constants.COPYFILE_EXCL,
      );
      fs.chmodSync(change.target, change.original.mode);
    }
  }
  for (const dir of change.createdDirs) {
    try {
      fs.rmdirSync(dir);
    } catch {
      // Non-empty or already removed: leave it.
    }
  }
}

function rollbackTransactionChange(
  record: WriteWorktree,
  change: ApplyTransactionRecord["changes"][number],
): void {
  const target = resolveContainedPath(record.mainDir, change.relativePath, {
    allowFinalSymlink: true,
  });
  if (!target) {
    throw new Error(`Unsafe path in apply transaction: ${change.relativePath}`);
  }
  assertNoSymlinkComponents(record.mainDir, target, false);
  try {
    fs.unlinkSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  if (change.original.exists) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (change.original.kind === "symlink") {
      fs.symlinkSync(change.original.linkTarget, target);
    } else {
      fs.copyFileSync(
        change.original.stagedFile,
        target,
        fs.constants.COPYFILE_EXCL,
      );
      fs.chmodSync(target, change.original.mode);
    }
  } else {
    // Remove directories the interrupted apply may have created,
    // deepest first; rmdir only succeeds while they are empty.
    let dir = path.dirname(target);
    const mainResolved = path.resolve(record.mainDir);
    while (dir !== mainResolved && dir.startsWith(mainResolved + path.sep)) {
      try {
        fs.rmdirSync(dir);
      } catch {
        break;
      }
      dir = path.dirname(dir);
    }
  }
}

/**
 * Deterministic recovery of an interrupted Apply, from the durable
 * transaction record. A transaction recorded as applied is completed
 * as applied (never rolled back, never pending again). A prepared
 * transaction is rolled back to the recorded originals, after which
 * the run returns to pending_approval for a fresh human decision.
 * Returns false when recovery could not establish the main-tree
 * state; the run then stays in "applying" and keeps blocking.
 */
export function recoverApplyTransaction(record: WriteWorktree): boolean {
  const dir = record.applyTransaction?.dir ?? applyTransactionDir(record);
  const txn = readTransactionRecord(dir);
  if (!txn) {
    if (record.state === "applying") {
      record.lastError =
        "Interrupted apply transaction record is missing or unreadable; main-tree state cannot be established automatically.";
      return false;
    }
    return true;
  }
  if (txn.phase === "applied" || record.applyTransaction?.phase === "applied") {
    try {
      setWriteRunState(record, "applied", {
        applyTransaction: undefined,
        lastError: undefined,
      });
    } catch {
      record.state = "applied";
      return false;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }
  try {
    for (const change of [...txn.changes].reverse()) {
      rollbackTransactionChange(record, change);
    }
  } catch (error) {
    record.state = "applying";
    record.lastError = `Apply recovery rollback failed: ${error instanceof Error ? error.message : String(error)}`;
    try {
      persistRecord(record);
    } catch {
      // Keep the in-memory applying state; recovery retries next start.
    }
    return false;
  }
  fs.rmSync(dir, { recursive: true, force: true });
  setWriteRunState(record, "pending_approval", {
    applyTransaction: undefined,
    lastError:
      "Recovered an interrupted apply: main tree restored to its original state. Apply again or reject.",
  });
  return true;
}

/**
 * Human-owned transactional apply. Serialized across calls.
 * Validates and stages everything first, revalidates HEAD and dirty
 * paths immediately before mutation, rolls back to the exact
 * original state on any failure, and keeps the pending worktree
 * intact when application fails. Removes the worktree only after a
 * verified successful apply. Never commits.
 */
export function applyWorktreeDiff(
  record: WriteWorktree,
  diff: WorkerDiffSummary,
  hooks: ApplyHooks = {},
): Promise<{ appliedFiles: string[]; cleanupWarning?: string }> {
  const run = applyChain.then(() =>
    applyWorktreeDiffInner(record, diff, hooks),
  );
  applyChain = run.catch(() => undefined);
  return run;
}

function canonicalDiffFiles(diff: WorkerDiffSummary): string {
  return diff.files
    .map(
      (file) =>
        `${file.path}\0${file.status}\0${file.renamedFrom ?? ""}\0${file.binary ? "binary" : "text"}`,
    )
    .sort()
    .join("\n");
}

/**
 * Complete-diff recheck immediately before mutation, issue #24:
 * recompute the diff from the owned worktree and require the exact
 * reviewed file list and content hash. Anything changed after
 * review, including a new file or binary bytes, refuses Apply and
 * preserves the pending diff for a fresh human review.
 */
async function assertCompleteDiffUnchanged(
  record: WriteWorktree,
  diff: WorkerDiffSummary,
): Promise<void> {
  if (diff.baseCommit !== record.baseCommit) {
    throw new Error(
      "Conflict: reviewed diff base does not match the owned worktree base. Review the diff again.",
    );
  }
  if (diff.files.length === 0) {
    throw new Error(
      "Refusing to apply an empty diff. There is nothing reviewed to apply; reject or abandon this run.",
    );
  }
  // Path and symlink validation first: a malicious hand-built diff
  // is rejected for its paths, not merely for a missing hash.
  for (const file of diff.files) {
    for (const relativePath of [file.path, file.renamedFrom]) {
      if (!relativePath) {
        continue;
      }
      const target = resolveContainedPath(record.mainDir, relativePath, {
        allowFinalSymlink: true,
      });
      if (!target) {
        throw new Error(
          `Refusing to apply unsafe path "${relativePath}": absolute, traversal, drive, UNC, symlink-escaping, and escaping paths are rejected.`,
        );
      }
      assertNoSymlinkComponents(record.mainDir, target, false);
      const source = resolveContainedPath(record.worktreeDir, relativePath, {
        allowFinalSymlink: true,
      });
      if (!source) {
        throw new Error(
          `Refusing to apply unsafe source path "${relativePath}".`,
        );
      }
      assertNoSymlinkComponents(record.worktreeDir, source, false);
    }
  }
  if (!diff.contentHash) {
    throw new Error(
      "Conflict: reviewed diff has no content hash, so it cannot be proven unchanged. Review the refreshed diff again before applying.",
    );
  }
  const current = await diffSummary(record);
  if (
    canonicalDiffFiles(current) !== canonicalDiffFiles(diff) ||
    current.contentHash !== diff.contentHash
  ) {
    throw new Error(
      "Conflict: worktree diff changed after review. The pending diff is preserved; review the refreshed diff, then apply again or reject.",
    );
  }
}

async function applyWorktreeDiffInner(
  record: WriteWorktree,
  diff: WorkerDiffSummary,
  hooks: ApplyHooks,
): Promise<{ appliedFiles: string[]; cleanupWarning?: string }> {
  // A previous interrupted apply must be recovered before any new
  // mutation, so the main tree is never mutated on unknown state.
  if (record.state === "applying" && !recoverApplyTransaction(record)) {
    throw new Error(
      record.lastError ??
        "An interrupted apply could not be recovered; refusing to apply again.",
    );
  }
  await assertWriteRecordIdentity(record);
  await assertApplyStillValid(record, diff);
  await assertCompleteDiffUnchanged(record, diff);
  const stagingDir = applyTransactionDir(record);
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  const planned: PlannedChange[] = [];
  let index = 0;
  for (const file of diff.files) {
    if (file.renamedFrom) {
      planned.push(
        planChange(record, file.renamedFrom, true, stagingDir, index++),
      );
    }
    const source = resolveContainedPath(record.worktreeDir, file.path);
    let sourceExists = false;
    if (source) {
      try {
        fs.lstatSync(source);
        sourceExists = true;
      } catch {
        sourceExists = false;
      }
    }
    const deleted = file.status.includes("D") || !sourceExists;
    planned.push(planChange(record, file.path, deleted, stagingDir, index++));
  }
  const txn: ApplyTransactionRecord = {
    phase: "prepared",
    changes: planned.map((change) => ({
      relativePath: change.relativePath,
      kind: change.kind,
      stagedFile: change.stagedFile,
      linkTarget: change.linkTarget,
      mode: change.mode,
      original: change.original,
    })),
  };
  // Durable transaction record plus "applying" marker, fsynced
  // before the first main-tree mutation. If either write fails,
  // nothing has been mutated yet and apply aborts cleanly.
  try {
    writeTransactionRecord(stagingDir, txn);
    setWriteRunState(record, "applying", {
      diff,
      applyTransaction: { dir: stagingDir, phase: "prepared" },
      lastError: undefined,
    });
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    record.state = "pending_approval";
    record.applyTransaction = undefined;
    throw new Error(
      `Apply aborted before any file was changed: could not persist the apply transaction (${error instanceof Error ? error.message : String(error)}). The pending diff is preserved.`,
    );
  }
  await hooks.afterPreflight?.();
  // Close the race window: HEAD or affected paths may have changed
  // between preflight and mutation.
  try {
    await assertWriteRecordIdentity(record);
    await assertApplyStillValid(record, diff);
    await assertCompleteDiffUnchanged(record, diff);
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    setWriteRunState(record, "pending_approval", {
      diff,
      applyTransaction: undefined,
    });
    throw error;
  }
  const touched: PlannedChange[] = [];
  try {
    for (let i = 0; i < planned.length; i++) {
      hooks.beforeApplyChange?.(i, planned[i].relativePath);
      touched.push(planned[i]);
      mutateChange(planned[i], record.mainDir);
      hooks.afterApplyChange?.(i, planned[i].relativePath);
    }
    for (const change of planned) {
      verifyChange(change);
    }
  } catch (error) {
    if ((error as { simulateCrash?: boolean }).simulateCrash) {
      // Simulated process death: leave marker "applying" and the
      // durable transaction exactly as a crash would.
      throw error;
    }
    const rollbackErrors: string[] = [];
    for (const change of [...touched].reverse()) {
      try {
        rollbackChange(change, record.mainDir);
      } catch (rollbackError) {
        rollbackErrors.push(
          `${change.relativePath}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        );
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    if (rollbackErrors.length > 0) {
      // Keep the transaction so startup recovery can finish the
      // rollback; do not pretend the run is simply pending.
      record.lastError = `Apply failed and rollback was incomplete (${rollbackErrors.join("; ")}). Original error: ${message}.`;
      try {
        persistRecord(record);
      } catch {
        // In-memory state stays "applying".
      }
      throw new Error(
        `${record.lastError} The pending worktree and apply transaction are preserved for recovery.`,
      );
    }
    fs.rmSync(stagingDir, { recursive: true, force: true });
    setWriteRunState(record, "pending_approval", {
      diff,
      applyTransaction: undefined,
      lastError: message,
    });
    throw new Error(
      `Apply failed and the main tree was restored unchanged: ${message}. The pending diff is preserved; fix the cause and apply again or reject.`,
    );
  }
  // Files are applied and verified. From here on, failures are
  // cleanup failures, never apply failures: record the applied
  // outcome durably (transaction phase first, then marker) before
  // attempting worktree removal, and never return to pending.
  const warnings: string[] = [];
  txn.phase = "applied";
  try {
    writeTransactionRecord(stagingDir, txn);
  } catch (error) {
    warnings.push(
      `could not record applied transaction phase (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  try {
    if (hooks.failCleanupStep === "marker") {
      throw new Error("injected marker write failure");
    }
    setWriteRunState(record, "applied", {
      diff,
      applyTransaction: { dir: stagingDir, phase: "applied" },
      lastError: undefined,
    });
  } catch (error) {
    record.state = "applied";
    record.applyTransaction = { dir: stagingDir, phase: "applied" };
    warnings.push(
      `could not persist applied marker (${error instanceof Error ? error.message : String(error)}); recovery will complete it from the transaction record`,
    );
  }
  try {
    if (hooks.failCleanupStep === "worktree") {
      throw new Error("injected worktree removal failure");
    }
    await removeWorktree(record, { keepMarker: true });
    fs.rmSync(stagingDir, { recursive: true, force: true });
    if (record.state === "applied") {
      try {
        setWriteRunState(record, "applied", { applyTransaction: undefined });
      } catch {
        // Marker still says applied with a transaction dir that is
        // gone; recovery treats applied phase as applied.
      }
    }
  } catch (error) {
    warnings.push(
      `worktree cleanup failed (${error instanceof Error ? error.message : String(error)}); the applied files are in the main tree and cleanup will retry on expiry`,
    );
  }
  return {
    appliedFiles: diff.files.map((file) => file.path),
    ...(warnings.length > 0
      ? {
          cleanupWarning: `Applied, with cleanup warning: ${warnings.join("; ")}.`,
        }
      : {}),
  };
}

const TERMINAL_STATES: ReadonlySet<WriteRunState> = new Set([
  "applied",
  "rejected",
  "abandoned",
  "failed",
]);

function readMarkers(root: string): WriteWorktree[] {
  if (!fs.existsSync(root)) {
    return [];
  }
  const records: WriteWorktree[] = [];
  for (const name of fs.readdirSync(root)) {
    if (!name.endsWith(".json")) {
      continue;
    }
    try {
      const record = JSON.parse(
        fs.readFileSync(path.join(root, name), "utf8"),
      ) as WriteWorktree;
      if (record && record.id && record.worktreeDir && record.mainDir) {
        records.push(record);
      }
    } catch {
      // Skip unreadable markers; never delete what we cannot parse.
    }
  }
  return records;
}

/**
 * Recover unresolved write runs from persisted markers after a
 * restart. Pending approvals are re-registered so Apply and Reject
 * keep working from the old chat row; runs that were executing when
 * the process died become interrupted and stay recoverable. Either
 * way the single-writer slot is held until resolution. Records
 * actively running in this process are left alone.
 */
export function recoverPendingDiffs(root: string = worktreeRoot()): number {
  let recovered = 0;
  for (const record of readMarkers(root)) {
    if (
      activeRecordIds.has(record.id) ||
      applyingRecordIds.has(record.id) ||
      ownedByOtherLiveProcess(record)
    ) {
      continue;
    }
    const state = record.state ?? "interrupted";
    if (TERMINAL_STATES.has(state)) {
      continue;
    }
    if (state === "applying") {
      // Establish the main-tree state from the durable transaction
      // before classifying the run. Applied transactions complete as
      // applied and free the slot; prepared ones roll back and only
      // then become pending again. Unrecoverable ones stay
      // "applying", registered so the user can see and abandon them
      // only after recovery succeeds, and keep blocking writers.
      const ok = recoverApplyTransaction(record);
      if (record.state === "applied") {
        continue;
      }
      const runId = record.runId ?? record.id;
      if (!pending.has(runId)) {
        pending.set(runId, { record, diff: record.diff });
        recovered++;
      }
      activeWriteRunScopes.set(record.id, RECOVERED_WRITE_SCOPE);
      void ok;
      continue;
    }
    if (!fs.existsSync(record.worktreeDir)) {
      // Marker persisted but the worktree never appeared (crash
      // during creation) or was removed externally: no recoverable
      // changes exist, so classify terminal instead of blocking
      // writers forever.
      try {
        setWriteRunState(record, "failed", {
          lastError: "Worktree missing at recovery; no changes to recover.",
        });
      } catch {
        // Retry classification on next start.
      }
      continue;
    }
    const runId = record.runId ?? record.id;
    if (pending.has(runId)) {
      continue;
    }
    if (state === "running") {
      setWriteRunState(record, "interrupted");
    }
    pending.set(runId, { record, diff: record.diff });
    activeWriteRunScopes.set(record.id, RECOVERED_WRITE_SCOPE);
    recovered++;
  }
  return recovered;
}

/**
 * Remove expired terminal-state worktrees. Pending approvals,
 * interrupted runs, and anything unparseable are never deleted:
 * they may hold the only copy of recoverable changes.
 */
export async function cleanupStaleWorktrees(
  root: string = worktreeRoot(),
  maxAgeMs = 24 * 60 * 60 * 1000,
  now = Date.now(),
): Promise<number> {
  let removed = 0;
  for (const record of readMarkers(root)) {
    const state = record.state;
    if (
      state &&
      TERMINAL_STATES.has(state) &&
      now - (record.updatedAt ?? record.createdAt) > maxAgeMs
    ) {
      // Ordinary cleanup refuses a dirty or unresolved worktree,
      // issue #24: terminal state alone does not prove the only
      // copy of a change is safe to delete.
      if (fs.existsSync(record.worktreeDir)) {
        try {
          if ((await statusPaths(record.worktreeDir)).length > 0) {
            continue;
          }
        } catch {
          continue;
        }
      }
      await removeWorktree(record, { root });
      removed++;
    }
  }
  return removed;
}

/**
 * Claim a writer slot in a session scope. Synchronous
 * check-and-set: callers must claim before any await so concurrent
 * requests cannot both pass. The scope cap is 1 in Phase B and at
 * most 3 in Phase C, with a process-wide hard maximum of 3.
 */
export function claimWriteSlot(
  runId: string,
  scope: string = PHASE_B_WRITE_SCOPE,
): boolean {
  if (activeWriteRunScopes.has(runId)) {
    return true;
  }
  const cap = writeSlotCaps.get(scope) ?? 1;
  // Recovered unresolved runs block the Phase B single-writer
  // scope exactly as before; Phase C sessions are bounded by
  // their own cap plus the process-wide hard maximum.
  const recovered =
    scope === PHASE_B_WRITE_SCOPE
      ? activeWriteSlotCount(RECOVERED_WRITE_SCOPE)
      : 0;
  if (activeWriteSlotCount(scope) + recovered >= cap) {
    return false;
  }
  if (activeWriteRunScopes.size >= HARD_MAX_WRITERS) {
    return false;
  }
  activeWriteRunScopes.set(runId, scope);
  return true;
}

export function releaseWriteSlot(runId: string): void {
  activeWriteRunScopes.delete(runId);
}

/**
 * Files this pending diff shares with other pending diffs (Phase C
 * overlap detection). Applies stay serialized; the first human
 * Apply wins and a later overlapping Apply is refused by the
 * existing HEAD and dirty-path revalidation instead of silently
 * overwriting.
 */
export function pendingOverlapFiles(runId: string): string[] {
  const entry = pending.get(runId);
  if (!entry?.diff) {
    return [];
  }
  const mine = new Set(entry.diff.files.map((file) => file.path));
  const overlap = new Set<string>();
  for (const [otherId, other] of pending) {
    if (otherId === runId || !other.diff) {
      continue;
    }
    for (const file of other.diff.files) {
      if (mine.has(file.path)) {
        overlap.add(file.path);
      }
    }
  }
  return [...overlap].sort();
}

/**
 * Ownership validation before destroy or abandon (issue #444
 * residual): marker and worktree must live directly under the
 * managed root and match the record id. Never delete a path merely
 * because a stale marker claims it belongs to Continue.
 */
export function validateWorktreeOwnership(
  record: WriteWorktree,
  root?: string,
): boolean {
  const resolvedRoot = path.resolve(
    root ?? record.managedRoot ?? path.dirname(path.resolve(record.markerFile)),
  );
  return (
    path.resolve(record.worktreeDir) === path.join(resolvedRoot, record.id) &&
    path.resolve(record.markerFile) ===
      path.join(resolvedRoot, `${record.id}.json`) &&
    /^[A-Za-z0-9-]+$/.test(record.id) &&
    (record.managedRoot === undefined ||
      path.resolve(record.managedRoot) === resolvedRoot) &&
    (record.attempt === undefined ||
      (Number.isInteger(record.attempt) && record.attempt >= 1)) &&
    (record.workerId === undefined ||
      (typeof record.workerId === "string" &&
        record.workerId.length > 0 &&
        record.workerId.length <= 128))
  );
}

export function registerPendingDiff(runId: string, entry: PendingDiff): void {
  // Register in memory first: if marker persistence fails, the entry
  // (and the writer slot) must survive so the worktree is preserved
  // for explicit recovery instead of being discarded by the caller.
  pending.set(runId, entry);
  setWriteRunState(entry.record, "pending_approval", {
    runId,
    diff: entry.diff,
    ...(entry.verification ? { verification: entry.verification } : {}),
  });
}

export function pendingDiffCount(): number {
  return pending.size;
}

function journalWriteOutcome(
  journal: WriteJournalSink | undefined,
  runId: string,
  record: WriteWorktree,
  outcome: "applied" | "rejected" | "abandoned" | "conflict",
  extra: { appliedFiles?: string[]; error?: string } = {},
): void {
  if (!journal) {
    return;
  }
  try {
    journal.recordApplyOutcome?.({
      runId,
      attempt: record.attempt,
      diffId: record.id,
      outcome,
      ...extra,
    });
    journal.recordWorkspaceState({
      runId,
      attempt: record.attempt,
      pendingApproval: outcome === "conflict",
      unresolvedDiffIds: outcome === "conflict" ? [record.id] : [],
      baseCommit: record.baseCommit,
    });
  } catch {
    // Marker state remains authoritative for recovery; a journal
    // failure must not turn a completed human action into a retry
    // that could apply twice.
  }
}

/**
 * Verification gate for one pending diff, issue #26. Checks are
 * read from the persisted marker record (normalized on the way
 * in, so a hand-edited inconsistent PASS downgrades) and assessed
 * against the exact run, attempt, base revision, and complete
 * diff content hash. No recorded evidence means Apply is
 * unavailable; the pending diff is retained for Reject or
 * Abandon, never silently applied.
 */
export function assessPendingDiffVerification(
  runId: string,
  record: WriteWorktree,
  diff: WorkerDiffSummary | undefined,
) {
  return assessApplyVerification(
    parseCheckRecords(record.verification?.checks ?? []),
    {
      runId,
      attempt: record.attempt ?? 1,
      revision: record.baseCommit,
      diffContentHash: diff?.contentHash,
      changedFiles: diff?.files.map((file) => file.path) ?? [],
    },
  );
}

export async function applyPendingDiff(
  runId: string,
  root: string = worktreeRoot(),
  hooks: ApplyHooks = {},
): Promise<{
  applied: boolean;
  appliedFiles?: string[];
  error?: string;
  cleanupWarning?: string;
  overlapFiles?: string[];
  verificationReasons?: string[];
}> {
  recoverPendingDiffs(root);
  const entry = pending.get(runId);
  if (!entry) {
    return {
      applied: false,
      error: "No pending write-worker diff for this run.",
    };
  }
  if (applyingRecordIds.has(entry.record.id)) {
    return { applied: false, error: APPLY_IN_PROGRESS };
  }
  applyingRecordIds.add(entry.record.id);
  try {
    const diff = entry.diff ?? (await diffSummary(entry.record));
    entry.diff = diff;
    // Verification gate, issue #26: human Apply is unavailable
    // until provenance-backed required checks pass for this exact
    // run, attempt, base revision, and diff. Refusal happens
    // before any mutation and retains the pending diff and
    // worktree for Reject or Abandon.
    const gate = assessPendingDiffVerification(runId, entry.record, diff);
    if (!gate.applicable) {
      const message = `Apply unavailable: verification did not pass for this exact diff. ${gate.reasons.join(" ")} The pending diff and worktree are preserved; Reject or Abandon it, or rerun the write task to produce verified evidence.`;
      try {
        setWriteRunState(entry.record, "pending_approval", {
          runId,
          diff,
          lastError: message,
        });
      } catch {
        // Marker failure must not mask the gate refusal.
      }
      journalWriteOutcome(hooks.journal, runId, entry.record, "conflict", {
        error: message,
      });
      entry.onStateChange?.("conflict");
      return {
        applied: false,
        error: message,
        verificationReasons: gate.reasons,
      };
    }
    const { appliedFiles, cleanupWarning } = await applyWorktreeDiff(
      entry.record,
      diff,
      hooks,
    );
    const overlapFiles = pendingOverlapFiles(runId);
    journalWriteOutcome(hooks.journal, runId, entry.record, "applied", {
      appliedFiles,
    });
    pending.delete(runId);
    releaseWriteSlot(entry.record.id);
    releaseWriteSlot(runId);
    entry.onStateChange?.("applied");
    return {
      applied: true,
      appliedFiles,
      cleanupWarning,
      ...(overlapFiles.length > 0 ? { overlapFiles } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (entry.record.state === "applied") {
      // Files were applied and verified; a later failure is cleanup,
      // never an apply failure and never back to pending.
      journalWriteOutcome(hooks.journal, runId, entry.record, "applied");
      pending.delete(runId);
      releaseWriteSlot(entry.record.id);
      releaseWriteSlot(runId);
      entry.onStateChange?.("applied");
      return {
        applied: true,
        cleanupWarning: `Applied, with cleanup warning: ${message}`,
      };
    }
    if (entry.record.state !== "applying") {
      // Failed application keeps the pending diff and worktree for
      // retry; state stays pending_approval with the error recorded.
      // An "applying" record keeps its transaction for recovery and
      // is not reclassified as ordinary pending.
      try {
        setWriteRunState(entry.record, "pending_approval", {
          runId,
          diff: entry.diff,
          lastError: message,
        });
      } catch {
        // Marker write failure must not mask the apply error.
      }
    }
    journalWriteOutcome(hooks.journal, runId, entry.record, "conflict", {
      error: message,
    });
    entry.onStateChange?.("conflict");
    return { applied: false, error: message };
  } finally {
    applyingRecordIds.delete(entry.record.id);
  }
}

export async function rejectPendingDiff(
  runId: string,
  root: string = worktreeRoot(),
  journal?: WriteJournalSink,
): Promise<{ rejected: boolean; error?: string }> {
  recoverPendingDiffs(root);
  const entry = pending.get(runId);
  if (!entry) {
    return {
      rejected: false,
      error: "No pending write-worker diff for this run.",
    };
  }
  if (applyingRecordIds.has(entry.record.id)) {
    return { rejected: false, error: APPLY_IN_PROGRESS };
  }
  if (
    entry.record.state === "applying" &&
    !recoverApplyTransaction(entry.record)
  ) {
    return {
      rejected: false,
      error:
        entry.record.lastError ??
        "An interrupted apply could not be recovered yet; reject is unavailable until recovery establishes the main-tree state.",
    };
  }
  if (entry.record.state === "applied") {
    pending.delete(runId);
    releaseWriteSlot(entry.record.id);
    releaseWriteSlot(runId);
    return {
      rejected: false,
      error: "This diff was already applied to the main tree.",
    };
  }
  try {
    setWriteRunState(entry.record, "rejected", { runId });
  } catch {
    // Marker failure must not deadlock the writer slot: discarding
    // the worktree below is the resolution the user asked for.
    entry.record.state = "rejected";
  }
  await removeWorktree(entry.record, { keepMarker: true });
  journalWriteOutcome(journal, runId, entry.record, "rejected");
  pending.delete(runId);
  releaseWriteSlot(entry.record.id);
  releaseWriteSlot(runId);
  entry.onStateChange?.("rejected");
  return { rejected: true };
}

/** Explicitly abandon an unresolved write run, discarding its worktree. */
export async function abandonPendingDiff(
  runId: string,
  root: string = worktreeRoot(),
  journal?: WriteJournalSink,
): Promise<{ abandoned: boolean; error?: string }> {
  recoverPendingDiffs(root);
  const entry = pending.get(runId);
  if (!entry) {
    return {
      abandoned: false,
      error: "No pending write-worker diff for this run.",
    };
  }
  if (applyingRecordIds.has(entry.record.id)) {
    return { abandoned: false, error: APPLY_IN_PROGRESS };
  }
  if (
    entry.record.state === "applying" &&
    !recoverApplyTransaction(entry.record)
  ) {
    return {
      abandoned: false,
      error:
        entry.record.lastError ??
        "An interrupted apply could not be recovered yet; abandon is unavailable until recovery establishes the main-tree state.",
    };
  }
  if (entry.record.state === "applied") {
    pending.delete(runId);
    releaseWriteSlot(entry.record.id);
    releaseWriteSlot(runId);
    return { abandoned: true };
  }
  try {
    setWriteRunState(entry.record, "abandoned", { runId });
  } catch {
    entry.record.state = "abandoned";
  }
  await removeWorktree(entry.record, { keepMarker: true });
  journalWriteOutcome(journal, runId, entry.record, "abandoned");
  pending.delete(runId);
  releaseWriteSlot(entry.record.id);
  releaseWriteSlot(runId);
  entry.onStateChange?.("abandoned");
  return { abandoned: true };
}

export interface RecoveredWriteRun {
  runId: string;
  title: string;
  state: WriteRunState;
  baseCommit: string;
  createdAt: number;
  diff?: WorkerDiffSummary;
  lastError?: string;
  /** Verification evidence recovered with the diff, issue #26. */
  checks?: CheckRecord[];
  verificationOutcome?: CheckOutcome;
  /** True only when the verification gate allows human Apply. */
  applyApplicable: boolean;
  applyBlockedReason?: string;
}

/**
 * Reconstruct unresolved write runs from persisted markers for the
 * UI after a restart: interrupted and pending runs get a row with
 * their recoverable diff (computed from the worktree when the marker
 * has none) so the user can apply, reject, or abandon them instead
 * of being deadlocked by the single-writer slot.
 */
export async function listRecoveredWriteRuns(
  root: string = worktreeRoot(),
): Promise<RecoveredWriteRun[]> {
  recoverPendingDiffs(root);
  const runs: RecoveredWriteRun[] = [];
  for (const [runId, entry] of pending) {
    let diff = entry.diff ?? entry.record.diff;
    if (
      (!diff || !diff.contentHash) &&
      fs.existsSync(entry.record.worktreeDir)
    ) {
      try {
        diff = await diffSummary(entry.record);
        entry.diff = diff;
      } catch (error) {
        entry.record.lastError =
          error instanceof Error ? error.message : String(error);
      }
    }
    const gate = assessPendingDiffVerification(runId, entry.record, diff);
    runs.push({
      runId,
      title: entry.record.title ?? "Write worker",
      state: entry.record.state ?? "interrupted",
      baseCommit: entry.record.baseCommit,
      createdAt: entry.record.createdAt,
      diff,
      lastError: entry.record.lastError,
      checks: gate.checks,
      verificationOutcome: entry.record.verification?.outcome,
      applyApplicable: gate.applicable,
      ...(gate.applicable
        ? {}
        : {
            applyBlockedReason: `Apply unavailable: verification did not pass for this exact diff. ${gate.reasons.join(" ")}`,
          }),
    });
  }
  return runs;
}

/** Test seam: simulate a process restart losing in-memory state. */
export function __resetWriteLifecycleForTests(): void {
  pending.clear();
  activeRecordIds.clear();
  applyingRecordIds.clear();
  activeWriteRunScopes.clear();
  writeSlotCaps.clear();
}
