import ignore from "ignore";

import { ToolImpl } from ".";
import { walkDir } from "../../indexing/walkDir";
import { findUriInDirs } from "@continuedev/shared/util/uri";

import { resolveInputPath } from "../../util/pathResolver";
import {
  buildMissingDirectoryError,
  clearMissingPathRecord,
  hasMissingPathRecord,
  resolveUniqueDirectoryMatch,
} from "./missingFileRecovery";

export function resolveLsToolDirPath(dirPath: string | undefined) {
  if (!dirPath || dirPath === ".") {
    return ".";
  }
  return dirPath.replace(/\\/g, "/");
}

const MAX_LS_TOOL_LINES = 5;

function clampIntArg(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(n)));
}

// Pattern is a glob when it contains * or ?, otherwise a plain
// case-insensitive substring. It matches the entry path or its basename,
// so "*.jpg" and "photo_01" both work on a flat folder.
export function lsPatternMatches(pattern: string, entry: string) {
  const needle = pattern.trim().toLowerCase();
  if (!needle) {
    return true;
  }
  const basename = entry.split("/").pop() ?? entry;
  if (!needle.includes("*") && !needle.includes("?")) {
    return (
      entry.toLowerCase().includes(needle) ||
      basename.toLowerCase().includes(needle)
    );
  }
  const regex = new RegExp(
    "^" +
      needle
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".") +
      "$",
  );
  return regex.test(entry.toLowerCase()) || regex.test(basename.toLowerCase());
}

export const lsToolImpl: ToolImpl = async (args, extras) => {
  let dirPath = resolveLsToolDirPath(args?.dirPath);
  let resolvedPath = await resolveInputPath(extras.ide, dirPath);
  let correctionNote = "";
  if (!resolvedPath) {
    // Unique case or separator variant in the same parent, for
    // example tv-gui for tv_gui: list the real directory with a
    // correction note instead of relying on the model to retry the
    // did-you-mean suggestion. Ambiguous or weak matches keep the
    // recovery error below.
    const match = hasMissingPathRecord(extras.sessionId, dirPath, "directory")
      ? undefined
      : await resolveUniqueDirectoryMatch(extras.ide, dirPath);
    if (match) {
      correctionNote =
        `Directory "${dirPath}" does not exist. Listing "${match}" ` +
        `instead, the only directory in the same folder whose name ` +
        `differs only by case or separator. Use "${match}" exactly ` +
        `in later calls.\n`;
      dirPath = match;
      resolvedPath = await resolveInputPath(extras.ide, dirPath);
    }
  }
  if (!resolvedPath) {
    // Missing relative directory: answer with did-you-mean
    // suggestions, the bounded workspace root listing, and guidance
    // instead of a generic dead-end (issue #141).
    throw await buildMissingDirectoryError(
      extras.ide,
      dirPath,
      extras.sessionId,
    );
  }

  // Absolute, tilde, and file:// paths resolve without an existence
  // check, so a guessed absolute directory inside the workspace would
  // otherwise surface as a generic walk failure. Outside the
  // workspace, fileExists cannot distinguish denied from missing and
  // listDir owns the read-approval flow, so do not pre-empt it here.
  let relativeToWorkspace: string | undefined;
  try {
    const workspaceDirs = await extras.ide.getWorkspaceDirs();
    const { foundInDir, relativePathOrBasename } = findUriInDirs(
      resolvedPath.uri,
      workspaceDirs,
    );
    if (foundInDir) {
      relativeToWorkspace = relativePathOrBasename;
    }
  } catch {
    relativeToWorkspace = resolvedPath.isWithinWorkspace ? dirPath : undefined;
  }
  if (
    relativeToWorkspace !== undefined &&
    !(await extras.ide.fileExists(resolvedPath.uri))
  ) {
    const match = hasMissingPathRecord(
      extras.sessionId,
      relativeToWorkspace,
      "directory",
    )
      ? undefined
      : await resolveUniqueDirectoryMatch(extras.ide, relativeToWorkspace);
    const matchedPath = match
      ? await resolveInputPath(extras.ide, match)
      : undefined;
    if (match && matchedPath) {
      correctionNote =
        `Directory "${relativeToWorkspace}" does not exist. Listing ` +
        `"${match}" instead, the only directory in the same folder ` +
        `whose name differs only by case or separator. Use ` +
        `"${match}" exactly in later calls.\n`;
      dirPath = match;
      resolvedPath = matchedPath;
      relativeToWorkspace = match;
    } else {
      throw await buildMissingDirectoryError(
        extras.ide,
        relativeToWorkspace,
        extras.sessionId,
      );
    }
  }
  clearMissingPathRecord(extras.sessionId, dirPath, "directory");
  if (relativeToWorkspace && relativeToWorkspace !== dirPath) {
    clearMissingPathRecord(extras.sessionId, relativeToWorkspace, "directory");
  }

  const directoriesOnly = args?.directoriesOnly === true;
  const recursive = args?.recursive ?? false;
  const entries = await walkDir(resolvedPath.uri, extras.ide, {
    returnRelativeUrisPaths: true,
    include: directoriesOnly ? "dirs" : "both",
    recursive,
    overrideDefaultIgnores: ignore(), // Show all directories including dist/, build/, etc.
  });

  // Sort so offset paging is deterministic across calls (issue #147).
  const sorted = [...entries].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const pattern =
    typeof args?.pattern === "string" && args.pattern.trim()
      ? args.pattern.trim()
      : undefined;
  const filtered = pattern
    ? sorted.filter((entry) => lsPatternMatches(pattern, entry))
    : sorted;
  const total = filtered.length;
  const offset = clampIntArg(args?.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = clampIntArg(
    args?.limit,
    MAX_LS_TOOL_LINES,
    1,
    MAX_LS_TOOL_LINES,
  );
  const page = filtered.slice(offset, offset + limit);
  const shownStart = page.length > 0 ? offset + 1 : 0;
  const shownEnd = offset + page.length;
  const truncated = shownEnd < total;
  const displayPath = resolvedPath.displayPath;

  const entryLabel = directoriesOnly
    ? "directories"
    : "entries (files and folders)";
  const countLabel = directoriesOnly ? "directories" : "entries";
  const matchNote = pattern
    ? ` matching "${pattern}" (${sorted.length} ${countLabel} in folder before filtering)`
    : "";
  let header: string;
  if (total === 0) {
    header = `0 ${entryLabel}${matchNote} in ${displayPath} (complete)`;
  } else if (page.length === 0) {
    header = `${total} ${entryLabel}${matchNote} in ${displayPath} (showing none: offset ${offset} is past the end of ${total} ${countLabel}, complete)`;
  } else if (truncated) {
    header = `${total} ${entryLabel}${matchNote} in ${displayPath} (showing ${shownStart}-${shownEnd} of ${total}, truncated: ${total - shownEnd} not shown)`;
  } else {
    header = `${total} ${entryLabel}${matchNote} in ${displayPath} (showing ${shownStart}-${shownEnd} of ${total}, complete)`;
  }

  const lines = page.map((entry) => (directoriesOnly ? `${entry}/` : entry));
  const body =
    lines.length > 0
      ? lines.join("\n")
      : total === 0
        ? directoriesOnly
          ? `No directories found in ${displayPath}`
          : `No files/folders found in ${displayPath}`
        : "";

  let footer = "";
  if (truncated) {
    footer =
      `\nTruncated listing: this is NOT the complete folder. ` +
      `Next page: call ls again with the same dirPath and offset=${shownEnd}` +
      (pattern ? ` and the same pattern` : ``) +
      `. Or narrow with pattern, for example pattern="*.jpg". ` +
      `Do not assume entries after ${shownEnd} do not exist, and do not ` +
      `restart from this same first page. Start processing from the ` +
      `first entry shown unless the user says otherwise.`;
    if (recursive) {
      footer +=
        ` This was a recursive listing; a non-recursive ls of one ` +
        `subdirectory, or a pattern, will be smaller.`;
    }
  }

  // Keep the listing and its truncation guidance in one context item.
  return [
    {
      name: "File/folder list",
      description: `${
        directoriesOnly ? "Directories" : "Files/folders"
      } in ${displayPath}`,
      content:
        correctionNote +
        (body ? `${header}\n${body}${footer}` : `${header}${footer}`),
    },
  ];
};
