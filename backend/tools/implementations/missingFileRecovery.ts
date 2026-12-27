import {
  ContinueError,
  ContinueErrorReason,
} from "@continuedev/shared/util/errors";
import { joinPathsToUri } from "@continuedev/shared/util/uri";

import type { ContextItem, IDE } from "../..";
import {
  buildProtectedPathError,
  isProtectedPath,
  isSecurityConcern,
} from "../../indexing/ignore";

/**
 * Recovery for hallucinated / mistyped read paths (issue #91),
 * missing ls directories (issue #141), and missing read_image files
 * (issue #143).
 *
 * A missing-path error must not dead-end a small local model: it names
 * close real paths (bounded did-you-mean), tells the model to search
 * or answer from a real listing instead of guessing another path, and
 * refuses an identical repeat of a path that already failed in the
 * same session so the model cannot loop on its guess.
 *
 * Directory suggestions and workspace root entries are collected only
 * from inside ide.getWorkspaceDirs(). For confined workspaces that returns
 * the assigned worktree root, so recovery never names directories
 * outside the allowed workspace or worktree root.
 */

export const MAX_PATH_SUGGESTIONS = 5;
export const MAX_DIRECTORY_ROOT_ENTRIES = 30;
export const MAX_PARENT_LISTING_ENTRIES = 50;
const MAX_GLOB_CANDIDATES = 100;
const MAX_PARENT_DIR_ENTRIES = 200;
const SUGGESTION_SEARCH_TIMEOUT_MS = 5_000;
const MISSING_PATH_TTL_MS = 10 * 60 * 1_000;
const MAX_TRACKED_MISSING_PATHS = 200;

interface MissingPathRecord {
  suggestions: string[];
  rootEntries?: string[];
  rootEntriesTruncated?: boolean;
  parentListing?: string;
  directory?: string;
  requestedPath?: string;
  sessionId?: string;
  kind?: MissingPathKind;
  attempts?: number;
  expiresAt: number;
}

export type MissingPathKind = "file" | "directory" | "image";

// Keyed by session (falling back to a single process-wide bucket when
// the caller has no session id) + normalized requested path.
const missingPathRecords = new Map<string, MissingPathRecord>();

export function normalizeRequestedPath(filepath: string): string {
  let normalized = filepath.trim().replace(/\\/g, "/");
  normalized = normalized.replace(/^file:\/\//, "");
  try {
    normalized = decodeURIComponent(normalized);
  } catch {
    // Keep the raw path if it is not valid URI encoding.
  }
  normalized = normalized.replace(/^(\.\/)+/, "");
  return normalized;
}

function recordKey(
  sessionId: string | undefined,
  filepath: string,
  kind: MissingPathKind = "file",
): string {
  return `${sessionId ?? "default"}::${kind}::${normalizeRequestedPath(filepath).toLowerCase()}`;
}

export function hasMissingPathRecord(
  sessionId: string | undefined,
  filepath: string,
  kind: MissingPathKind = "file",
): boolean {
  return getMissingPathRecord(sessionId, filepath, kind) !== undefined;
}

export function clearMissingPathRecord(
  sessionId: string | undefined,
  filepath: string,
  kind: MissingPathKind = "file",
): void {
  missingPathRecords.delete(recordKey(sessionId, filepath, kind));
}

export function resetMissingPathRecordsForTests(): void {
  missingPathRecords.clear();
}

function getMissingPathRecord(
  sessionId: string | undefined,
  filepath: string,
  kind: MissingPathKind = "file",
): MissingPathRecord | undefined {
  const key = recordKey(sessionId, filepath, kind);
  const record = missingPathRecords.get(key);
  if (!record) {
    return undefined;
  }
  if (record.expiresAt <= Date.now()) {
    missingPathRecords.delete(key);
    return undefined;
  }
  return record;
}

function recordMissingPath(
  sessionId: string | undefined,
  filepath: string,
  suggestions: string[],
  kind: MissingPathKind = "file",
  extra?: Pick<
    MissingPathRecord,
    | "rootEntries"
    | "rootEntriesTruncated"
    | "parentListing"
    | "directory"
    | "requestedPath"
    | "sessionId"
  >,
): void {
  if (missingPathRecords.size >= MAX_TRACKED_MISSING_PATHS) {
    // Evict oldest entries first (Map preserves insertion order).
    for (const key of missingPathRecords.keys()) {
      missingPathRecords.delete(key);
      if (missingPathRecords.size < MAX_TRACKED_MISSING_PATHS) {
        break;
      }
    }
  }
  missingPathRecords.set(recordKey(sessionId, filepath, kind), {
    suggestions,
    ...extra,
    sessionId: extra?.sessionId ?? sessionId,
    kind,
    expiresAt: Date.now() + MISSING_PATH_TTL_MS,
  });
}

function splitTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^a-zA-Z0-9]+/)
    .map((token) => token.toLowerCase())
    .filter((token) => token.length >= 2);
}

function basenameOf(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function stemAndExtension(basename: string): { stem: string; ext: string } {
  const dot = basename.lastIndexOf(".");
  if (dot <= 0) {
    return { stem: basename, ext: "" };
  }
  return { stem: basename.slice(0, dot), ext: basename.slice(dot + 1) };
}

function levenshtein(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  if (!a.length) {
    return b.length;
  }
  if (!b.length) {
    return a.length;
  }
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

function scoreCandidate(requested: string, candidate: string): number {
  const requestedBase = basenameOf(requested);
  const candidateBase = basenameOf(candidate);
  const requestedParts = requested.split("/").filter(Boolean);
  const candidateParts = candidate.split("/").filter(Boolean);
  const { stem: requestedStem, ext: requestedExt } =
    stemAndExtension(requestedBase);
  const { stem: candidateStem, ext: candidateExt } =
    stemAndExtension(candidateBase);

  let score = 0;
  let meaningful = false;

  if (candidateBase.toLowerCase() === requestedBase.toLowerCase()) {
    score += 100;
    meaningful = true;
  } else if (candidateStem.toLowerCase() === requestedStem.toLowerCase()) {
    score += 80;
    meaningful = true;
  }

  const requestedTokens = new Set(splitTokens(requestedStem));
  const candidateTokens = new Set(splitTokens(candidateStem));
  let tokenOverlap = 0;
  for (const token of requestedTokens) {
    if (candidateTokens.has(token)) {
      tokenOverlap++;
    }
  }
  if (tokenOverlap > 0) {
    score += tokenOverlap * 25;
    meaningful = true;
  }

  // Shared trailing directory segments (same folder the model meant).
  const requestedDirs = requestedParts.slice(0, -1);
  const candidateDirs = candidateParts.slice(0, -1);
  let sharedDirs = 0;
  while (
    sharedDirs < requestedDirs.length &&
    sharedDirs < candidateDirs.length &&
    requestedDirs[requestedDirs.length - 1 - sharedDirs].toLowerCase() ===
      candidateDirs[candidateDirs.length - 1 - sharedDirs].toLowerCase()
  ) {
    sharedDirs++;
  }
  if (sharedDirs > 0) {
    // Ranking bonus only: same directory alone is not a suggestion.
    score += sharedDirs * 10;
  }

  const distance = levenshtein(
    requestedBase.toLowerCase(),
    candidateBase.toLowerCase(),
  );
  const maxDistance = Math.max(2, Math.floor(requestedBase.length / 3));
  if (distance <= maxDistance) {
    score += (maxDistance - distance + 1) * 8;
    meaningful = true;
  }

  if (
    requestedExt &&
    candidateExt.toLowerCase() === requestedExt.toLowerCase()
  ) {
    score += 3;
  }

  return meaningful ? score : 0;
}

/**
 * Rank existing candidate paths against a requested (missing) path.
 * Pure and bounded: at most `limit` suggestions, best first.
 */
export function rankPathSuggestions(
  requestedPath: string,
  candidates: string[],
  limit: number = MAX_PATH_SUGGESTIONS,
): string[] {
  const requested = normalizeRequestedPath(requestedPath);
  const seen = new Set<string>();
  const scored: { path: string; score: number }[] = [];

  for (const rawCandidate of candidates) {
    const candidate = normalizeRequestedPath(rawCandidate);
    const dedupeKey = candidate.toLowerCase();
    if (
      !candidate ||
      dedupeKey === requested.toLowerCase() ||
      seen.has(dedupeKey) ||
      isSecurityConcern(candidate)
    ) {
      continue;
    }
    seen.add(dedupeKey);
    const score = scoreCandidate(requested, candidate);
    if (score > 0) {
      scored.push({ path: candidate, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length);
  return scored.slice(0, limit).map((entry) => entry.path);
}

async function withTimeout<T>(promise: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(
          () => resolve(fallback),
          SUGGESTION_SEARCH_TIMEOUT_MS,
        );
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

interface WorkspaceMatch {
  /** Workspace root URI the absolute path fell inside, when matched. */
  root?: string;
  /** Path relative to that root (or as requested, when relative). */
  relative: string;
}

/**
 * Workspace-relative form of a requested path plus the identity of
 * the workspace root it matched, or undefined when the path is
 * absolute and outside every workspace root (never listed).
 * Relative paths pass through (no matched root) unless they escape
 * with "..". Recovery for an absolute path must stay inside the
 * matched root: searching other roots would suggest files from a
 * workspace the requested path never pointed into.
 */
function workspaceRelativePath(
  requested: string,
  workspaceDirs: string[],
): WorkspaceMatch | undefined {
  const isAbsolute =
    requested.startsWith("/") || /^[a-zA-Z]:\//.test(requested);
  if (!isAbsolute) {
    return requested.split("/").includes("..")
      ? undefined
      : { relative: requested };
  }
  for (const dir of workspaceDirs.slice(0, 3)) {
    let root = normalizeRequestedPath(dir).replace(/\/+$/, "");
    if (!root.startsWith("/") && !/^[a-zA-Z]:\//.test(root)) continue;
    if (requested === root) return { root: dir, relative: "" };
    if (requested.startsWith(`${root}/`)) {
      return { root: dir, relative: requested.slice(root.length + 1) };
    }
  }
  return undefined;
}

/**
 * Collect a bounded set of real candidate paths near the requested one:
 * one glob search on the longest filename token, plus the entries of
 * the nearest existing ancestor directory. Never throws.
 */
export async function findPathSuggestions(
  ide: IDE,
  filepath: string,
): Promise<string[]> {
  const requested = normalizeRequestedPath(filepath);
  const candidates: string[] = [];

  // Resolve the matched workspace root first: an absolute path inside
  // one root must only ever suggest files from that root.
  let workspaceDirs: string[] = [];
  try {
    workspaceDirs = await ide.getWorkspaceDirs();
  } catch {
    workspaceDirs = [];
  }
  const match = workspaceRelativePath(requested, workspaceDirs);

  const { stem } = stemAndExtension(basenameOf(requested));
  const tokens = splitTokens(stem)
    .filter((token) => token.length >= 3)
    .sort((a, b) => b.length - a.length);
  if (tokens.length > 0 && typeof ide.getFileResults === "function") {
    const globResults = await withTimeout(
      ide.getFileResults(`**/*${tokens[0]}*`, MAX_GLOB_CANDIDATES),
      [] as string[],
    );
    if (match?.root) {
      // Glob results are root-relative and span every root, so a
      // candidate only counts when it actually exists under the
      // matched root.
      for (const candidate of globResults) {
        const normalized = normalizeRequestedPath(candidate);
        if (!normalized || normalized.split("/").includes("..")) continue;
        try {
          if (await ide.fileExists(joinPathsToUri(match.root, normalized))) {
            candidates.push(candidate);
          }
        } catch {
          // Existence check is best-effort; drop unverifiable names.
        }
      }
    } else {
      candidates.push(...globResults);
    }
  }

  // Entries of the nearest existing ancestor directory, workspace
  // confined: relative paths, and absolute paths that fall inside a
  // workspace root (converted to workspace-relative first, and
  // listed only under that matched root).
  try {
    const relative = match?.relative;
    if (relative !== undefined) {
      const dirParts = relative.split("/").filter(Boolean).slice(0, -1);
      const rootsToSearch = match?.root
        ? [match.root]
        : workspaceDirs.slice(0, 3);
      outer: for (const workspaceDir of rootsToSearch) {
        for (let depth = dirParts.length; depth >= 0; depth--) {
          const ancestorParts = dirParts.slice(0, depth);
          const ancestorUri =
            depth === 0
              ? workspaceDir
              : joinPathsToUri(workspaceDir, ancestorParts.join("/"));
          if (depth > 0 && !(await ide.fileExists(ancestorUri))) {
            continue;
          }
          const entries = await withTimeout(
            ide.listDir(ancestorUri),
            [] as [string, unknown][],
          );
          for (const [name, fileType] of entries.slice(
            0,
            MAX_PARENT_DIR_ENTRIES,
          )) {
            // FileType.Directory === 2; suggest files, not folders.
            if (fileType !== 2 && !isSecurityConcern(name)) {
              candidates.push(
                ancestorParts.length
                  ? `${ancestorParts.join("/")}/${name}`
                  : name,
              );
            }
          }
          break outer;
        }
      }
    }
  } catch {
    // Suggestions are best-effort; never mask the original error.
  }

  return rankPathSuggestions(requested, candidates);
}

function formatSuggestions(suggestions: string[]): string {
  if (suggestions.length === 0) {
    return "";
  }
  return `\nDid you mean one of these existing files?\n${suggestions
    .map((suggestion) => `- ${suggestion}`)
    .join("\n")}`;
}

function searchNextStep(filepath: string): string {
  const basename = basenameOf(normalizeRequestedPath(filepath));
  return (
    `Do not guess another path or a variant filename. Next, search ` +
    `once for the exact basename with file_glob_search pattern ` +
    `"**/${basename}", or ls the containing directory, then copy the ` +
    `exact path from the results. If that search finds nothing, the ` +
    `file does not exist in this workspace: report it missing, or ` +
    `create it if the task is to implement it.`
  );
}

const MAX_MISSING_RECOVERY_RESULTS = 2;

export function toolRecoveryResult(
  filepath: string,
  message: string,
): ContextItem[] {
  return [
    {
      name: `File not found: ${basenameOf(normalizeRequestedPath(filepath))}`,
      description: filepath,
      content:
        `${message}\nThis is a recovery result, not file content. ` +
        `No file was read and no state changed.`,
    },
  ];
}

// A guessed or mistyped read path is a recoverable model mistake, not
// a tool failure: return the discovery evidence as a normal result so
// the model can correct itself in the same turn without an error log
// or a dead end. Protected paths still throw, and guessing past the
// recovery limit in one directory hard-stops as a real error.
export async function missingFileRecoveryResult(
  ide: IDE,
  filepath: string,
  sessionId?: string,
): Promise<ContextItem[]> {
  const error = await buildMissingFileError(ide, filepath, sessionId);
  const attempts =
    (error as ContinueError & { recoveryAttempts?: number }).recoveryAttempts ??
    1;
  if (
    error.reason !== ContinueErrorReason.FileNotFound ||
    attempts > MAX_MISSING_RECOVERY_RESULTS
  ) {
    throw error;
  }
  return toolRecoveryResult(filepath, error.message);
}

// Desktop policy reports a directory read as "not a regular file", not EISDIR.
export function isDirectoryReadError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === "EISDIR") return true;
  const message = error instanceof Error ? error.message : "";
  return /is a directory|not a regular file/i.test(message);
}

interface ParentListing {
  directory: string;
  listing: string;
}

// Bounded real listing of the containing directory, workspace-confined; undefined when the parent is missing or outside every root.
async function findParentListing(
  ide: IDE,
  filepath: string,
): Promise<ParentListing | undefined> {
  try {
    const requested = normalizeRequestedPath(filepath);
    if (!requested || requested.startsWith("~")) return undefined;
    let workspaceDirs: string[] = [];
    try {
      workspaceDirs = await ide.getWorkspaceDirs();
    } catch {
      return undefined;
    }
    const match = workspaceRelativePath(requested, workspaceDirs);
    if (!match) return undefined;
    const parts = match.relative.split("/").filter(Boolean);
    if (parts.length < 2) return undefined;
    const directory = parts.slice(0, -1).join("/");
    if (isSecurityConcern(directory)) return undefined;
    const rootsToSearch = match.root ? [match.root] : workspaceDirs.slice(0, 3);
    for (const workspaceDir of rootsToSearch) {
      const parentUri = joinPathsToUri(workspaceDir, directory);
      let exists = false;
      try {
        exists = await ide.fileExists(parentUri);
      } catch {
        exists = false;
      }
      if (!exists) continue;
      const entries = await withTimeout(
        ide.listDir(parentUri),
        [] as [string, unknown][],
      );
      const visible = entries
        .filter(([name]) => !isSecurityConcern(name))
        .map(([name, fileType]) => (fileType === 2 ? `${name}/` : name))
        .sort((a, b) => a.localeCompare(b));
      if (visible.length === 0) continue;
      const shown = visible.slice(0, MAX_PARENT_LISTING_ENTRIES);
      const truncated =
        visible.length > shown.length
          ? `, ... (${visible.length - shown.length} more; call ls on that directory for the full listing)`
          : "";
      return {
        directory,
        listing:
          `\nDirectory "${directory}/" contains: ${shown.join(", ")}${truncated}. ` +
          `The requested file is not in that listing, so do not invent ` +
          `another filename in that directory. Read only a path copied ` +
          `from that listing or from search results, or say the file ` +
          `is missing.`,
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

// Earlier distinct missing file paths in the same session directory.
function previousMissingInDirectory(
  sessionId: string | undefined,
  directory: string,
  filepath: string,
): string[] {
  const previous: string[] = [];
  for (const [key, record] of missingPathRecords) {
    if (record.expiresAt <= Date.now()) {
      missingPathRecords.delete(key);
      continue;
    }
    if (
      record.kind === "file" &&
      record.sessionId === sessionId &&
      record.directory === directory &&
      record.requestedPath &&
      normalizeRequestedPath(record.requestedPath).toLowerCase() !==
        normalizeRequestedPath(filepath).toLowerCase()
    ) {
      previous.push(record.requestedPath);
    }
  }
  return previous.slice(-3);
}

/**
 * Build the FileNotFound error for a missing read path, recording the
 * failure so an identical repeat in the same session is refused with
 * guidance instead of looping.
 */
export async function buildMissingFileError(
  ide: IDE,
  filepath: string,
  sessionId?: string,
): Promise<ContinueError> {
  // A policy-denied path (for example .git/config, which the desktop
  // filesystem policy rejects as a sensitive segment) reaches here
  // because fileExists cannot distinguish denied from missing. Report
  // the denial itself: no guessed/mistyped claim, no did-you-mean
  // suggestions, no workspace listing, and no missing-path record.
  if (isProtectedPath(filepath)) {
    return buildProtectedPathError(filepath);
  }
  const previous = getMissingPathRecord(sessionId, filepath);
  if (previous) {
    previous.attempts = (previous.attempts ?? 1) + 1;
    previous.expiresAt = Date.now() + MISSING_PATH_TTL_MS;
    const error = new ContinueError(
      ContinueErrorReason.FileNotFound,
      `File "${filepath}" still does not exist. This exact path already ` +
        `failed in this session, so repeating it is blocked; it will not ` +
        `start existing by retrying.${formatSuggestions(previous.suggestions)}${previous.parentListing ?? ""}\n${searchNextStep(filepath)}`,
    );
    return Object.assign(error, { recoveryAttempts: previous.attempts });
  }

  let suggestions: string[] = [];
  try {
    suggestions = await findPathSuggestions(ide, filepath);
  } catch {
    suggestions = [];
  }
  // Parent listing first; workspace root listing only when the parent chain is missing too.
  const parent = await findParentListing(ide, filepath);
  let rootEntries: string[] = [];
  let rootEntriesTruncated = false;
  if (!parent) {
    try {
      const info = await findMissingDirectoryInfo(ide, filepath);
      rootEntries = info.rootEntries;
      rootEntriesTruncated = info.rootEntriesTruncated;
    } catch {
      rootEntries = [];
    }
  }
  const directory =
    parent?.directory ??
    normalizeRequestedPath(filepath).split("/").slice(0, -1).join("/");
  const earlierInDirectory = previousMissingInDirectory(
    sessionId,
    directory,
    filepath,
  );
  recordMissingPath(sessionId, filepath, suggestions, "file", {
    rootEntries,
    rootEntriesTruncated,
    parentListing: parent?.listing,
    directory,
    requestedPath: filepath,
    sessionId,
  });
  const rootListing =
    !parent && rootEntries.length
      ? `\nWorkspace root contains: ${rootEntries.join(", ")}${rootEntriesTruncated ? ", ..." : ""}. If the file is not listed or found by search, say it is missing instead of inventing it.`
      : "";
  const escalation = earlierInDirectory.length
    ? `\nAnother missing path in "${directory}/" already failed in this session (${earlierInDirectory.map((path) => `"${path}"`).join(", ")}), so stop guessing filenames in that directory: the listing below is the complete evidence for what exists there.`
    : "";

  const error = new ContinueError(
    ContinueErrorReason.FileNotFound,
    `File "${filepath}" does not exist or is not accessible. ` +
      `The path may have been guessed or mistyped; never invent file paths.` +
      `${formatSuggestions(suggestions)}${escalation}${parent?.listing ?? ""}${rootListing}\n${searchNextStep(filepath)}`,
  );
  return Object.assign(error, {
    recoveryAttempts: earlierInDirectory.length + 1,
  });
}

export interface MissingDirectoryInfo {
  suggestions: string[];
  rootEntries: string[];
  rootEntriesTruncated: boolean;
}

function isOutsideWorkspaceRequest(normalized: string): boolean {
  return (
    normalized.startsWith("/") ||
    normalized.startsWith("~") ||
    /^[a-zA-Z]:\//.test(normalized) ||
    normalized.split("/").includes("..")
  );
}

/**
 * Collect did-you-mean directory suggestions plus a bounded workspace
 * root listing for a missing relative directory. Only directories
 * inside ide.getWorkspaceDirs() are ever listed or named, so a
 * confined workspace cannot learn sibling names outside its
 * worktree. An absolute request inside one root is served from that
 * root only; absolute outside every root, tilde, and parent-escaping
 * requests get no suggestions and no root entries. Never throws.
 */
export async function findMissingDirectoryInfo(
  ide: IDE,
  dirPath: string,
): Promise<MissingDirectoryInfo> {
  const empty: MissingDirectoryInfo = {
    suggestions: [],
    rootEntries: [],
    rootEntriesTruncated: false,
  };
  const normalized = normalizeRequestedPath(dirPath).replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized.startsWith("~")) {
    return empty;
  }

  let workspaceDirs: string[] = [];
  try {
    workspaceDirs = await ide.getWorkspaceDirs();
  } catch {
    return empty;
  }

  // An absolute path inside one workspace root resolves against that
  // root only; an absolute path outside every root, or a relative
  // path escaping with "..", gets no suggestions and no listing.
  const match = workspaceRelativePath(normalized, workspaceDirs);
  if (match === undefined) {
    return empty;
  }
  const relative = match.relative.replace(/\/+$/, "");
  const parts = relative.split("/").filter((part) => part && part !== ".");
  if (parts.length === 0) {
    return empty;
  }
  const rootsToSearch = match.root ? [match.root] : workspaceDirs.slice(0, 3);

  const candidates: string[] = [];
  let rootEntries: string[] = [];
  let rootEntriesTruncated = false;

  // Bounded root listing from the matched root (first root for a
  // relative request) only.
  if (rootsToSearch.length > 0) {
    const rootList = await withTimeout(
      ide.listDir(rootsToSearch[0]),
      [] as [string, unknown][],
    );
    const visible = rootList.filter(([name]) => !isSecurityConcern(name));
    rootEntriesTruncated = visible.length > MAX_DIRECTORY_ROOT_ENTRIES;
    rootEntries = visible
      .slice(0, MAX_DIRECTORY_ROOT_ENTRIES)
      .map(([name, fileType]) => (fileType === 2 ? `${name}/` : name));
    for (const [name, fileType] of visible.slice(0, MAX_PARENT_DIR_ENTRIES)) {
      if (fileType === 2) {
        candidates.push(name);
      }
    }
  }

  for (const workspaceDir of rootsToSearch) {
    // Nearest existing ancestor, from the requested parent up to the
    // workspace root itself. The root is the shallowest we ever list.
    for (let depth = parts.length - 1; depth >= 0; depth--) {
      const ancestorParts = parts.slice(0, depth);
      const ancestorUri =
        depth === 0
          ? workspaceDir
          : joinPathsToUri(workspaceDir, ancestorParts.join("/"));
      let exists = false;
      try {
        exists = depth === 0 || (await ide.fileExists(ancestorUri));
      } catch {
        exists = false;
      }
      if (!exists) {
        continue;
      }
      const entries = await withTimeout(
        ide.listDir(ancestorUri),
        [] as [string, unknown][],
      );
      for (const [name, fileType] of entries.slice(0, MAX_PARENT_DIR_ENTRIES)) {
        if (isSecurityConcern(name)) {
          continue;
        }
        // FileType.Directory === 2; only directories are suggestions.
        if (fileType === 2) {
          candidates.push(
            ancestorParts.length > 0
              ? `${ancestorParts.join("/")}/${name}`
              : name,
          );
        }
      }
      break;
    }
  }

  return {
    suggestions: rankPathSuggestions(relative, candidates),
    rootEntries,
    rootEntriesTruncated,
  };
}

const SENSITIVE_DIRECTORY_NAMES = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".gpg",
  ".env",
  ".git",
  ".continue",
  "node_modules",
]);

function normalizeDirectorySegment(segment: string): string {
  return segment
    .toLowerCase()
    .replace(/[-_.\s]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Deterministic recovery for a missing relative directory whose last
 * segment differs from exactly one real directory in the same parent
 * only by case or separator (hyphen, underscore, dot, space), for
 * example tv-gui for tv_gui. Small models often ignore the
 * did-you-mean suggestion, so a unique unambiguous match is listed
 * directly with a correction note by the caller.
 *
 * Scope is narrow on purpose: relative paths only, the parent must
 * exist exactly as named, only plain directories (FileType 2, so
 * symlinked directories are excluded) inside the workspace roots are
 * considered, sensitive names are never resolved, and ambiguous or
 * weak matches return undefined so the did-you-mean error stands.
 * Never throws.
 */
export async function resolveUniqueDirectoryMatch(
  ide: IDE,
  dirPath: string,
): Promise<string | undefined> {
  const normalized = normalizeRequestedPath(dirPath).replace(/\/+$/, "");
  if (
    !normalized ||
    normalized === "." ||
    isOutsideWorkspaceRequest(normalized)
  ) {
    return undefined;
  }
  const parts = normalized.split("/").filter((part) => part && part !== ".");
  if (parts.length === 0) {
    return undefined;
  }
  const last = parts[parts.length - 1];
  const parentParts = parts.slice(0, -1);
  if (
    SENSITIVE_DIRECTORY_NAMES.has(last.toLowerCase()) ||
    isSecurityConcern(normalized)
  ) {
    return undefined;
  }
  const wanted = normalizeDirectorySegment(last);
  if (!wanted) {
    return undefined;
  }

  let workspaceDirs: string[] = [];
  try {
    workspaceDirs = await ide.getWorkspaceDirs();
  } catch {
    return undefined;
  }

  const matches = new Set<string>();
  for (const workspaceDir of workspaceDirs.slice(0, 3)) {
    const parentUri =
      parentParts.length === 0
        ? workspaceDir
        : joinPathsToUri(workspaceDir, parentParts.join("/"));
    if (parentParts.length > 0) {
      let parentExists = false;
      try {
        parentExists = await ide.fileExists(parentUri);
      } catch {
        parentExists = false;
      }
      if (!parentExists) {
        continue;
      }
    }
    const entries = await withTimeout(
      ide.listDir(parentUri),
      [] as [string, unknown][],
    );
    for (const [name, fileType] of entries.slice(0, MAX_PARENT_DIR_ENTRIES)) {
      // FileType.Directory === 2 exactly: files and symlinked
      // directories (66) are never auto-resolved.
      if (fileType !== 2 || name === last) {
        continue;
      }
      if (
        SENSITIVE_DIRECTORY_NAMES.has(name.toLowerCase()) ||
        isSecurityConcern(name)
      ) {
        continue;
      }
      if (normalizeDirectorySegment(name) === wanted) {
        matches.add(
          parentParts.length > 0 ? `${parentParts.join("/")}/${name}` : name,
        );
      }
    }
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}

function formatDirectorySuggestions(suggestions: string[]): string {
  if (suggestions.length === 0) {
    return "";
  }
  return `\nDid you mean one of these existing directories?\n${suggestions
    .map((suggestion) => `- ${suggestion}`)
    .join("\n")}`;
}

function formatRootEntries(rootEntries: string[], truncated: boolean): string {
  if (rootEntries.length === 0) {
    return "";
  }
  const lines = rootEntries.map((entry) => `- ${entry}`).join("\n");
  const note = truncated
    ? `\n(root listing truncated at ${MAX_DIRECTORY_ROOT_ENTRIES} entries; call ls with dirPath "." for the full listing)`
    : "";
  return `\nWorkspace root (".") contains:\n${lines}${note}`;
}

function directoryNextStep(dirPath: string, hasRootEntries: boolean): string {
  const base =
    `Do not guess another directory name, and do not call ls again ` +
    `for "${dirPath}" or for any name that is absent from a listing ` +
    `you already received. Copy directory names exactly from the ` +
    `user request or from a listing. `;
  if (hasRootEntries) {
    return (
      base +
      `If the user asked to list this repo or workspace, answer now ` +
      `from the workspace root listing above, or call ls with ` +
      `dirPath "." once and present that listing. Only call ls on a ` +
      `subdirectory whose exact name appears in a listing or was ` +
      `named by the user.`
    );
  }
  return (
    base +
    `If the user asked to list this repo or workspace, call ls with ` +
    `dirPath "." and present that listing instead of guessing a ` +
    `subdirectory name.`
  );
}

/**
 * Build the DirectoryNotFound error for a missing ls directory,
 * recording the failure so an identical repeat in the same session is
 * refused with guidance instead of looping (issue #141).
 */
export async function buildMissingDirectoryError(
  ide: IDE,
  dirPath: string,
  sessionId?: string,
): Promise<ContinueError> {
  if (isProtectedPath(dirPath)) {
    return buildProtectedPathError(dirPath);
  }
  const previous = getMissingPathRecord(sessionId, dirPath, "directory");
  if (previous) {
    const rootEntries = previous.rootEntries ?? [];
    return new ContinueError(
      ContinueErrorReason.DirectoryNotFound,
      `Directory "${dirPath}" still does not exist. This exact ` +
        `directory already failed in this session, so repeating it ` +
        `is blocked; it will not start existing by retrying.` +
        `${formatDirectorySuggestions(previous.suggestions)}` +
        `${formatRootEntries(rootEntries, previous.rootEntriesTruncated ?? false)}` +
        `\n${directoryNextStep(dirPath, rootEntries.length > 0)}`,
    );
  }

  let info: MissingDirectoryInfo = {
    suggestions: [],
    rootEntries: [],
    rootEntriesTruncated: false,
  };
  try {
    info = await findMissingDirectoryInfo(ide, dirPath);
  } catch {
    // Suggestions are best-effort; never mask the original error.
  }
  recordMissingPath(sessionId, dirPath, info.suggestions, "directory", {
    rootEntries: info.rootEntries,
    rootEntriesTruncated: info.rootEntriesTruncated,
  });

  return new ContinueError(
    ContinueErrorReason.DirectoryNotFound,
    `Directory "${dirPath}" does not exist or is not accessible. ` +
      `The directory name may have been guessed, mistyped, or taken ` +
      `from a typo in the request; never invent directory names.` +
      `${formatDirectorySuggestions(info.suggestions)}` +
      `${formatRootEntries(info.rootEntries, info.rootEntriesTruncated)}` +
      `\n${directoryNextStep(dirPath, info.rootEntries.length > 0)}`,
  );
}

const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp|bmp|tiff?|svg|heic|heif|avif)$/i;

/**
 * Collect did-you-mean image files for a missing relative image path:
 * image entries of the nearest existing ancestor directory inside the
 * workspace (the root itself when the parent chain is invented, as in
 * "photos/photo_0005.jpeg" in a flat photo folder), plus one bounded
 * glob search on the longest filename token. Only paths inside
 * ide.getWorkspaceDirs() are ever listed or named. Absolute, tilde,
 * and parent-escaping requests get no suggestions. Never throws.
 */
export async function findMissingImageSuggestions(
  ide: IDE,
  filepath: string,
): Promise<string[]> {
  const normalized = normalizeRequestedPath(filepath);
  if (!normalized || isOutsideWorkspaceRequest(normalized)) {
    return [];
  }
  const parts = normalized.split("/").filter((part) => part && part !== ".");
  if (parts.length === 0) {
    return [];
  }

  const candidates: string[] = [];

  const { stem } = stemAndExtension(basenameOf(normalized));
  const tokens = splitTokens(stem)
    .filter((token) => token.length >= 3)
    .sort((a, b) => b.length - a.length);
  if (tokens.length > 0 && typeof ide.getFileResults === "function") {
    const globResults = await withTimeout(
      ide.getFileResults(`**/*${tokens[0]}*`, MAX_GLOB_CANDIDATES),
      [] as string[],
    );
    candidates.push(
      ...globResults.filter((candidate) => IMAGE_EXTENSION.test(candidate)),
    );
  }

  let workspaceDirs: string[] = [];
  try {
    workspaceDirs = await ide.getWorkspaceDirs();
  } catch {
    return rankPathSuggestions(normalized, candidates);
  }

  for (const workspaceDir of workspaceDirs.slice(0, 3)) {
    // Nearest existing ancestor, from the requested parent up to the
    // workspace root itself. The root is the shallowest we ever list.
    for (let depth = parts.length - 1; depth >= 0; depth--) {
      const ancestorParts = parts.slice(0, depth);
      const ancestorUri =
        depth === 0
          ? workspaceDir
          : joinPathsToUri(workspaceDir, ancestorParts.join("/"));
      let exists = false;
      try {
        exists = depth === 0 || (await ide.fileExists(ancestorUri));
      } catch {
        exists = false;
      }
      if (!exists) {
        continue;
      }
      const entries = await withTimeout(
        ide.listDir(ancestorUri),
        [] as [string, unknown][],
      );
      for (const [name, fileType] of entries.slice(0, MAX_PARENT_DIR_ENTRIES)) {
        if (isSecurityConcern(name)) {
          continue;
        }
        // FileType.Directory === 2; suggest image files, not folders.
        if (fileType !== 2 && IMAGE_EXTENSION.test(name)) {
          candidates.push(
            ancestorParts.length > 0
              ? `${ancestorParts.join("/")}/${name}`
              : name,
          );
        }
      }
      break;
    }
  }

  return rankPathSuggestions(normalized, candidates);
}

const MAX_EXACT_IMAGE_MATCHES = 20;
const MAX_ROOT_SCAN_ENTRIES = 20_000;

/**
 * Glob segment matching `segment` case-insensitively, for IDE glob
 * implementations that match case-sensitively (NodeIde uses the ignore
 * package). Returns undefined when the name contains glob metacharacters
 * that cannot be expressed safely; the root scan below still applies.
 */
function caseInsensitiveGlobSegment(segment: string): string | undefined {
  if (/[*?\[\]{}!]/.test(segment) || segment !== segment.trim()) {
    return undefined;
  }
  return [...segment]
    .map((char) =>
      /[a-zA-Z]/.test(char)
        ? `[${char.toLowerCase()}${char.toUpperCase()}]`
        : char,
    )
    .join("");
}

/**
 * Find workspace image files whose name matches the requested image
 * basename exactly apart from case and extension variant (for example
 * a guessed `~/images/photo.JPG` for a workspace `photo.jpeg`): same
 * stem, image extension. This is the repair search for a guessed
 * read_image path, so unlike did-you-mean suggestions it also runs for
 * tilde, absolute, and parent-escaping requests. Candidates are only
 * ever collected from inside ide.getWorkspaceDirs() (glob search plus
 * a bounded workspace-root scan, which also covers root images that
 * ignore rules hide from glob), are relative, and exclude sensitive
 * names. Never throws.
 */
export async function findExactImageBasenameMatches(
  ide: IDE,
  filepath: string,
): Promise<string[]> {
  const requestedBase = basenameOf(normalizeRequestedPath(filepath));
  if (!IMAGE_EXTENSION.test(requestedBase)) {
    return [];
  }
  const { stem: requestedStem } = stemAndExtension(requestedBase);
  if (!requestedStem) {
    return [];
  }
  const candidates = new Set<string>();

  const globStem = caseInsensitiveGlobSegment(requestedStem);
  if (globStem && typeof ide.getFileResults === "function") {
    const globResults = await withTimeout(
      ide.getFileResults(`**/${globStem}.*`, MAX_GLOB_CANDIDATES),
      [] as string[],
    );
    for (const candidate of globResults) {
      candidates.add(candidate);
    }
  }

  try {
    const workspaceDirs = await ide.getWorkspaceDirs();
    for (const workspaceDir of workspaceDirs.slice(0, 3)) {
      const entries = await withTimeout(
        ide.listDir(workspaceDir),
        [] as [string, unknown][],
      );
      for (const [name, fileType] of entries.slice(0, MAX_ROOT_SCAN_ENTRIES)) {
        if (fileType !== 2) {
          candidates.add(name);
        }
      }
    }
  } catch {
    // Root scan is best-effort; glob candidates may still repair.
  }

  const matches: string[] = [];
  for (const rawCandidate of candidates) {
    const candidate = normalizeRequestedPath(rawCandidate);
    if (
      !candidate ||
      isOutsideWorkspaceRequest(candidate) ||
      !IMAGE_EXTENSION.test(candidate) ||
      isSecurityConcern(candidate)
    ) {
      continue;
    }
    const candidateBase = basenameOf(candidate);
    const { stem: candidateStem } = stemAndExtension(candidateBase);
    if (candidateStem.toLowerCase() === requestedStem.toLowerCase()) {
      matches.push(candidate);
    }
  }
  matches.sort((a, b) => {
    const rank = (candidate: string) => {
      const base = basenameOf(candidate);
      if (base === requestedBase) {
        return 0;
      }
      return base.toLowerCase() === requestedBase.toLowerCase() ? 1 : 2;
    };
    return rank(a) - rank(b) || a.length - b.length || a.localeCompare(b);
  });
  return matches.slice(0, MAX_EXACT_IMAGE_MATCHES);
}

function formatImageSuggestions(suggestions: string[]): string {
  if (suggestions.length === 0) {
    return "";
  }
  return `\nDid you mean one of these existing image files?\n${suggestions
    .map((suggestion) => `- ${suggestion}`)
    .join("\n")}`;
}

const IMAGE_NEXT_STEP =
  "Do not guess another path and do not add a folder or tilde prefix " +
  "that was not in a listing, such as ~/photos. Next, call ls on the " +
  'containing directory (dirPath "." for the workspace root), then ' +
  "copy the exact relative filename from that listing into " +
  "read_image. Use a tilde or absolute path only when the user gave " +
  "that exact path.";

/**
 * Build the FileNotFound error for a missing read_image file,
 * recording the failure so an identical repeat in the same session is
 * refused with guidance instead of looping (issue #143).
 * `suggestionPath` is the workspace-relative form used to collect
 * suggestions when the requested path was absolute but inside the
 * workspace; the error still names the path as requested.
 */
export async function buildMissingImageError(
  ide: IDE,
  filepath: string,
  sessionId?: string,
  suggestionPath: string = filepath,
  exactMatches?: string[],
): Promise<ContinueError> {
  if (isProtectedPath(filepath)) {
    return buildProtectedPathError(filepath);
  }
  const previous = getMissingPathRecord(sessionId, filepath, "image");
  if (previous) {
    return new ContinueError(
      ContinueErrorReason.FileNotFound,
      `Image file "${filepath}" still does not exist. This exact path ` +
        `already failed in this session, so repeating it is blocked; ` +
        `it will not start existing by retrying.` +
        `${formatImageSuggestions(previous.suggestions)}\n${IMAGE_NEXT_STEP}`,
    );
  }

  if (exactMatches && exactMatches.length > 1) {
    // Exact-name candidates exist but choosing one would be a guess, so
    // none was read. List them (bounded) for an exact retry instead of
    // fuzzy did-you-mean suggestions.
    const listed = exactMatches.slice(0, MAX_PATH_SUGGESTIONS * 2);
    recordMissingPath(sessionId, filepath, listed, "image");
    const more =
      exactMatches.length > listed.length
        ? `\n(and ${exactMatches.length - listed.length} more with that name; call ls to narrow it down)`
        : "";
    return new ContinueError(
      ContinueErrorReason.FileNotFound,
      `Image file "${filepath}" does not exist. More than one workspace ` +
        `image has that exact name, so none was read automatically:` +
        `\n${listed.map((match) => `- ${match}`).join("\n")}${more}` +
        `\nCall read_image again with one exact relative path above, ` +
        `copied character for character. Do not guess another path or ` +
        `add a folder or tilde prefix.`,
    );
  }

  let suggestions: string[] = [];
  try {
    suggestions = await findMissingImageSuggestions(ide, suggestionPath);
  } catch {
    suggestions = [];
  }
  recordMissingPath(sessionId, filepath, suggestions, "image");

  return new ContinueError(
    ContinueErrorReason.FileNotFound,
    `Image file "${filepath}" does not exist or is not accessible. ` +
      `The path may have been guessed or mistyped; never invent image ` +
      `paths or folder prefixes. Copy the exact relative filename ` +
      `from a directory listing instead.` +
      `${formatImageSuggestions(suggestions)}\n${IMAGE_NEXT_STEP}`,
  );
}
