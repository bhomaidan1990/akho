import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { isAbsolute, join, normalize, sep } from "node:path";
import { readAuthorizedBytes } from "../security/safeFs.ts";
import {
  createWorkspaceFsPolicy,
  type WorkspaceFsPolicy,
} from "../security/workspaceFsPolicy.ts";

export interface GitFileChange {
  path: string;
  origPath?: string;
  index: string;
  worktree: string;
  additions?: number;
  deletions?: number;
}

export interface GitCommitInfo {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  date: string;
}

export interface GitStashInfo {
  index: number;
  message: string;
}

export interface GitHunk {
  path: string;
  header: string;
  patch: string;
  additions: number;
  deletions: number;
}

export interface GitState {
  isRepo: boolean;
  gitMissing?: boolean;
  branch: string;
  detached: boolean;
  head?: string;
  upstream?: string;
  protectedBranch?: boolean;
  ahead: number;
  behind: number;
  files: GitFileChange[];
  truncated: boolean;
  branches: string[];
  history: GitCommitInfo[];
  stashes: GitStashInfo[];
  error?: string;
}

export type GitRequest =
  | { action: "state" }
  | { action: "diff"; path: string; staged: boolean }
  | { action: "stage" | "unstage"; path: string }
  | { action: "discard" | "deleteUntracked"; path: string; confirm: boolean }
  | {
      action: "stageHunk" | "unstageHunk" | "discardHunk";
      path: string;
      patch: string;
      confirm?: boolean;
    }
  | { action: "commit"; message: string }
  | { action: "switchBranch"; name: string; create?: boolean }
  | { action: "fetch" | "pull" }
  | { action: "push"; confirmProtected?: boolean }
  | { action: "commitDiff"; hash: string }
  | { action: "stashPush"; message?: string }
  | {
      action: "stashApply" | "stashPop" | "stashDrop";
      index: number;
      confirm?: boolean;
    };

export interface GitResult {
  ok: boolean;
  message?: string;
  state?: GitState;
  diff?: {
    path: string;
    staged: boolean;
    original: string;
    modified: string;
    hunks: GitHunk[];
    binary: boolean;
  };
  commitDiff?: { hash: string; text: string };
}

const MAX_FILES = 2000;
const MAX_OUTPUT = 8 * 1024 * 1024;
const DEFAULT_PROTECTED_BRANCHES = new Set(["devel", "main", "master"]);

/**
 * Match a Git-config protected-branch glob. Only "*" is special; all other
 * characters are treated literally so configuration cannot inject regex.
 * Configure additional names/patterns with:
 *   git config --add akho.protectedBranch 'release/*'
 */
export function matchesProtectedBranchPattern(
  branch: string,
  pattern: string,
): boolean {
  if (!pattern || pattern.length > 200 || pattern.includes("\0")) {
    return false;
  }
  const segments = pattern.split("*");
  if (segments.length === 1) return branch === pattern;
  let cursor = 0;
  let segmentIndex = 0;
  if (!pattern.startsWith("*")) {
    if (!branch.startsWith(segments[0])) return false;
    cursor = segments[0].length;
    segmentIndex = 1;
  }
  const finalIndex = segments.length - 1;
  for (; segmentIndex <= finalIndex; segmentIndex++) {
    const segment = segments[segmentIndex];
    if (segmentIndex === finalIndex && !pattern.endsWith("*")) {
      return (
        branch.endsWith(segment) &&
        branch.length - segment.length >= cursor
      );
    }
    if (!segment) continue;
    const found = branch.indexOf(segment, cursor);
    if (found < 0) return false;
    cursor = found + segment.length;
  }
  return true;
}

async function isProtectedBranch(
  cwd: string,
  branch: string,
): Promise<boolean> {
  if (!branch) return false;
  if (DEFAULT_PROTECTED_BRANCHES.has(branch)) return true;
  const [configured, originHead] = await Promise.all([
    runGit(cwd, ["config", "--get-all", "akho.protectedBranch"]),
    runGit(cwd, [
      "symbolic-ref",
      "--quiet",
      "--short",
      "refs/remotes/origin/HEAD",
    ]),
  ]);
  const remoteHead = originHead.stdout.trim();
  const slash = remoteHead.indexOf("/");
  const defaultBranch = slash >= 0 ? remoteHead.slice(slash + 1) : remoteHead;
  if (defaultBranch && branch === defaultBranch) return true;
  return configured.stdout
    .split("\n")
    .map((pattern) => pattern.trim())
    .filter(Boolean)
    .some((pattern) => matchesProtectedBranchPattern(branch, pattern));
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  missing?: boolean;
}

function runGit(
  cwd: string,
  args: string[],
  options: { input?: string; timeoutMs?: number } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      args,
      {
        cwd,
        timeout: options.timeoutMs ?? 30000,
        maxBuffer: MAX_OUTPUT,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM ?? "",
          LC_ALL: "C",
        },
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as { code?: unknown }).code === "number"
            ? ((error as { code: number }).code as number)
            : error
              ? 1
              : 0;
        resolve({
          code,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? error?.message ?? ""),
          missing: (error as NodeJS.ErrnoException | null)?.code === "ENOENT",
        });
      },
    );
    if (options.input !== undefined) child.stdin?.end(options.input);
  });
}

export function validateRelPath(path: unknown): string {
  if (typeof path !== "string" || !path || path.includes("\0")) {
    throw new Error("Invalid git path");
  }
  const normalized = normalize(path);
  if (
    isAbsolute(path) ||
    normalized === ".." ||
    normalized.startsWith(`..${sep}`) ||
    normalized === ".git" ||
    normalized.startsWith(`.git${sep}`)
  ) {
    throw new Error(`Path outside workspace: ${path}`);
  }
  return normalized.split(sep).join("/");
}

function authorizeGitPath(
  policy: WorkspaceFsPolicy,
  value: unknown,
  intent: "read" | "write" | "delete",
): string {
  const path = validateRelPath(value);
  policy.authorize(path, intent);
  return path;
}

export function validateBranchName(name: unknown): string {
  if (
    typeof name !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name) ||
    name.includes("..") ||
    name.endsWith("/") ||
    name.endsWith(".lock")
  ) {
    throw new Error(`Invalid branch name: ${String(name)}`);
  }
  return name;
}

export function parsePorcelain(output: string): {
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  detached: boolean;
  files: GitFileChange[];
} {
  const parts = output.split("\0");
  let branch = "";
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;
  let detached = false;
  const files: GitFileChange[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    if (entry.startsWith("## ")) {
      const header = entry.slice(3);
      if (header.startsWith("HEAD")) {
        detached = true;
        branch = "HEAD";
      } else if (header.startsWith("No commits yet on ")) {
        branch = header.slice("No commits yet on ".length);
      } else {
        const [names, counts] = header.split(" [");
        const [local, remote] = names.split("...");
        branch = local;
        upstream = remote;
        if (counts) {
          ahead = Number(/ahead (\d+)/.exec(counts)?.[1] ?? 0);
          behind = Number(/behind (\d+)/.exec(counts)?.[1] ?? 0);
        }
      }
      continue;
    }
    const index = entry[0] ?? " ";
    const worktree = entry[1] ?? " ";
    const path = entry.slice(3);
    const renamed = index === "R" || index === "C" || worktree === "R";
    const origPath = renamed ? parts[++i] : undefined;
    files.push({ path, origPath, index, worktree });
  }
  return { branch, upstream, ahead, behind, detached, files };
}

export function parseNumstat(output: string): Map<string, [number, number]> {
  const map = new Map<string, [number, number]>();
  for (const line of output.split("\n")) {
    const [add, del, ...rest] = line.split("\t");
    const path = rest.join("\t");
    if (!path) continue;
    const clean = path.includes(" => ")
      ? path.replace(/\{[^}]* => ([^}]*)\}/, "$1").replace(/^.* => /, "")
      : path;
    map.set(clean, [Number(add) || 0, Number(del) || 0]);
  }
  return map;
}

export function parseHunks(diff: string, path: string): GitHunk[] {
  const lines = diff.split("\n");
  const headerEnd = lines.findIndex((line) => line.startsWith("@@ "));
  if (headerEnd < 0) return [];
  const fileHeader = lines.slice(0, headerEnd).join("\n") + "\n";
  const hunks: GitHunk[] = [];
  let current: string[] = [];
  const flush = () => {
    if (!current.length) return;
    hunks.push({
      path,
      header: current[0],
      patch: fileHeader + current.join("\n") + "\n",
      additions: current.filter(
        (line) => line.startsWith("+") && !line.startsWith("+++"),
      ).length,
      deletions: current.filter(
        (line) => line.startsWith("-") && !line.startsWith("---"),
      ).length,
    });
    current = [];
  };
  for (const line of lines.slice(headerEnd)) {
    if (line.startsWith("@@ ") && current.length) flush();
    if (line.startsWith("diff --git ")) break;
    current.push(line);
  }
  flush();
  return hunks;
}

export function parseLog(output: string): GitCommitInfo[] {
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [hash, shortHash, subject, author, date] = line.split("\x1f");
      return { hash, shortHash, subject, author, date };
    });
}

export function parseStashList(output: string): GitStashInfo[] {
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const match = /^stash@\{(\d+)\}: ?(.*)$/.exec(line);
      return { index: Number(match?.[1] ?? 0), message: match?.[2] ?? line };
    });
}

async function gitState(cwd: string): Promise<GitState> {
  const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.missing) {
    return emptyState({ gitMissing: true, error: "git binary not found" });
  }
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    return emptyState({ error: "Not a git repository" });
  }
  const [status, stagedStats, workStats, branchList, log, stash, head] =
    await Promise.all([
      runGit(cwd, [
        "status",
        "--porcelain=v1",
        "-z",
        "--branch",
        "--untracked-files=all",
      ]),
      runGit(cwd, ["diff", "--cached", "--numstat"]),
      runGit(cwd, ["diff", "--numstat"]),
      runGit(cwd, ["branch", "--format=%(refname:short)"]),
      runGit(cwd, [
        "log",
        "-20",
        "--date=short",
        "--format=%H%x1f%h%x1f%s%x1f%an%x1f%ad",
      ]),
      runGit(cwd, ["stash", "list"]),
      runGit(cwd, ["rev-parse", "--short", "HEAD"]),
    ]);
  const parsed = parsePorcelain(status.stdout);
  const staged = parseNumstat(stagedStats.stdout);
  const work = parseNumstat(workStats.stdout);
  const truncated = parsed.files.length > MAX_FILES;
  const protectedBranch = await isProtectedBranch(cwd, parsed.branch);
  const files = parsed.files.slice(0, MAX_FILES).map((file) => {
    const counts = staged.get(file.path) ?? work.get(file.path);
    return counts
      ? { ...file, additions: counts[0], deletions: counts[1] }
      : file;
  });
  return {
    isRepo: true,
    branch: parsed.branch,
    detached: parsed.detached,
    head: head.code === 0 ? head.stdout.trim() : undefined,
    upstream: parsed.upstream,
    protectedBranch,
    ahead: parsed.ahead,
    behind: parsed.behind,
    files,
    truncated,
    branches: branchList.stdout.split("\n").filter(Boolean),
    history: log.code === 0 ? parseLog(log.stdout) : [],
    stashes: parseStashList(stash.stdout),
  };
}

function emptyState(extra: Partial<GitState>): GitState {
  return {
    isRepo: false,
    branch: "",
    detached: false,
    ahead: 0,
    behind: 0,
    files: [],
    truncated: false,
    branches: [],
    history: [],
    stashes: [],
    ...extra,
  };
}

async function showFile(
  cwd: string,
  ref: string,
  path: string,
): Promise<string> {
  const result = await runGit(cwd, ["show", `${ref}:${path}`]);
  return result.code === 0 ? result.stdout : "";
}

async function fileDiff(
  cwd: string,
  path: string,
  staged: boolean,
  policy: WorkspaceFsPolicy,
) {
  policy.authorize(path, "read");
  const state = await gitState(cwd);
  const change = state.files.find((file) => file.path === path);
  const untracked = change?.index === "?" && change?.worktree === "?";
  const diffArgs = staged
    ? ["diff", "--cached", "--", path]
    : ["diff", "--", path];
  const diff = untracked
    ? { code: 0, stdout: "", stderr: "" }
    : await runGit(cwd, diffArgs);
  const original = staged
    ? await showFile(cwd, "HEAD", path)
    : await showFile(cwd, "", path).then(
        async (indexContent) =>
          indexContent || (await showFile(cwd, "HEAD", path)),
      );
  let modified = "";
  let modifiedBytes: Buffer | undefined;
  if (staged) {
    modified = await showFile(cwd, "", path);
  } else {
    try {
      modifiedBytes = Buffer.from(
        await readAuthorizedBytes(policy, path, MAX_OUTPUT),
      );
      modified = modifiedBytes.toString("utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const binary =
    diff.stdout.includes("Binary files") ||
    (modifiedBytes?.includes(0) ?? modified.includes("\0"));
  return {
    path,
    staged,
    original: binary ? "" : original,
    modified: binary ? "" : modified,
    hunks: binary ? [] : parseHunks(diff.stdout, path),
    binary,
  };
}

function fail(message: string): GitResult {
  return { ok: false, message: message.trim().slice(0, 4000) };
}

export async function handleGitRequest(
  cwd: string,
  request: GitRequest,
): Promise<GitResult> {
  try {
    if (!request || typeof request.action !== "string") {
      return fail("Invalid git request");
    }
    const fsPolicy = createWorkspaceFsPolicy({
      workspaceRoot: cwd,
      denySegments: ["node_modules"],
    });
    if (request.action === "state") {
      return { ok: true, state: await gitState(cwd) };
    }
    if (request.action === "diff") {
      const path = authorizeGitPath(fsPolicy, request.path, "read");
      return {
        ok: true,
        diff: await fileDiff(cwd, path, !!request.staged, fsPolicy),
      };
    }
    if (request.action === "commitDiff") {
      if (!/^[0-9a-f]{4,64}$/i.test(request.hash)) {
        return fail("Invalid commit hash");
      }
      const result = await runGit(cwd, [
        "show",
        "--stat",
        "--name-status",
        "--format=%H%n%s%n%an %ad%n",
        "--date=short",
        request.hash,
      ]);
      return result.code === 0
        ? {
            ok: true,
            commitDiff: {
              hash: request.hash,
              text: result.stdout.slice(0, 200000),
            },
          }
        : fail(result.stderr || "git show failed");
    }
    let result: RunResult;
    let message = "";
    switch (request.action) {
      case "stage": {
        const path = authorizeGitPath(fsPolicy, request.path, "write");
        result = await runGit(cwd, ["add", "--", path]);
        break;
      }
      case "unstage": {
        const path = authorizeGitPath(fsPolicy, request.path, "write");
        result = await runGit(cwd, ["restore", "--staged", "--", path]);
        // On an unborn branch, restore --staged cannot resolve HEAD. In
        // that one case, remove the path from the index without deleting
        // the worktree file. Preserve every other failure as-is: falling
        // back after a lock or permission error can stage a deletion.
        if (
          result.code !== 0 &&
          /could not resolve HEAD/i.test(result.stderr)
        ) {
          result = await runGit(cwd, [
            "rm",
            "--cached",
            "-r",
            "--ignore-unmatch",
            "--",
            path,
          ]);
        }
        break;
      }
      case "discard": {
        if (!request.confirm) return fail("Discard needs confirmation");
        const path = authorizeGitPath(fsPolicy, request.path, "write");
        result = await runGit(cwd, ["restore", "--worktree", "--", path]);
        break;
      }
      case "deleteUntracked": {
        if (!request.confirm) return fail("Delete needs confirmation");
        const path = authorizeGitPath(fsPolicy, request.path, "delete");
        const state = await gitState(cwd);
        const change = state.files.find((file) => file.path === path);
        if (!change || change.index !== "?") {
          return fail("Only untracked files can be deleted here");
        }
        await rm(join(cwd, path), { force: true });
        result = { code: 0, stdout: "", stderr: "" };
        break;
      }
      case "stageHunk":
      case "unstageHunk":
      case "discardHunk": {
        if (request.action === "discardHunk" && !request.confirm) {
          return fail("Discard hunk needs confirmation");
        }
        const path = authorizeGitPath(fsPolicy, request.path, "write");
        if (
          typeof request.patch !== "string" ||
          !request.patch.startsWith("diff --git ") ||
          request.patch.length > 1024 * 1024
        ) {
          return fail("Invalid hunk patch");
        }
        // Never apply renderer-supplied patch text directly. Recompute the
        // current diff for the authorized path and accept only an exact hunk
        // produced by this service, preventing patch-path substitution.
        const staged = request.action === "unstageHunk";
        const currentDiff = await fileDiff(cwd, path, staged, fsPolicy);
        if (
          !currentDiff.hunks.some((hunk) => hunk.patch === request.patch)
        ) {
          return fail("Hunk is stale or does not match the authorized file");
        }
        const args = ["apply", "--unidiff-zero", "--whitespace=nowarn"];
        if (request.action !== "discardHunk") args.push("--cached");
        if (request.action !== "stageHunk") args.push("--reverse");
        args.push("-");
        result = await runGit(cwd, args, { input: request.patch });
        break;
      }
      case "commit": {
        const text = String(request.message ?? "").trim();
        if (!text) return fail("Commit message is empty");
        const stagedCheck = await runGit(cwd, ["diff", "--cached", "--quiet"]);
        if (stagedCheck.code === 0) return fail("Nothing staged to commit");
        result = await runGit(cwd, ["commit", "-m", text], {
          timeoutMs: 120000,
        });
        message = result.stdout.trim();
        break;
      }
      case "switchBranch": {
        const name = validateBranchName(request.name);
        result = await runGit(
          cwd,
          request.create ? ["switch", "-c", name] : ["switch", name],
        );
        break;
      }
      case "fetch":
        result = await runGit(cwd, ["fetch", "--prune"], {
          timeoutMs: 180000,
        });
        break;
      case "pull":
        result = await runGit(cwd, ["pull", "--ff-only"], {
          timeoutMs: 180000,
        });
        message = result.stdout.trim();
        break;
      case "push": {
        const state = await gitState(cwd);
        if (state.protectedBranch && !request.confirmProtected) {
          return fail(
            `Protected branch ${state.branch}: confirm push in the panel`,
          );
        }
        result = state.upstream
          ? await runGit(cwd, ["push"], { timeoutMs: 180000 })
          : await runGit(cwd, ["push", "-u", "origin", state.branch], {
              timeoutMs: 180000,
            });
        break;
      }
      case "stashPush":
        result = await runGit(cwd, [
          "stash",
          "push",
          "--include-untracked",
          "-m",
          String(request.message ?? "akho stash").slice(0, 200),
        ]);
        break;
      case "stashApply":
      case "stashPop":
      case "stashDrop": {
        if (request.action !== "stashApply" && !request.confirm) {
          return fail("Stash action needs confirmation");
        }
        if (!Number.isInteger(request.index) || request.index < 0) {
          return fail("Invalid stash index");
        }
        const verb =
          request.action === "stashApply"
            ? "apply"
            : request.action === "stashPop"
              ? "pop"
              : "drop";
        result = await runGit(cwd, ["stash", verb, `stash@{${request.index}}`]);
        break;
      }
      default:
        return fail("Unknown git action");
    }
    const state = await gitState(cwd);
    if (result.code !== 0) {
      return {
        ok: false,
        message: (result.stderr || result.stdout || "git command failed")
          .trim()
          .slice(0, 4000),
        state,
      };
    }
    return { ok: true, message: message || undefined, state };
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
