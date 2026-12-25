import * as path from "node:path";

import type { ContextItem, Tool, ToolExtras } from "..";
import {
  grepSearchTool,
  globSearchTool,
  lsTool,
  readFileRangeTool,
  readFileTool,
} from "@continuedev/shared/tools/definitions";
import { redactSecrets } from "@continuedev/shared/util/errorReport";

import { fileGlobSearchImpl } from "../tools/implementations/globSearch";
import { grepSearchImpl } from "../tools/implementations/grepSearch";
import { lsToolImpl } from "../tools/implementations/lsTool";
import { readFileImpl } from "../tools/implementations/readFile";
import { readFileRangeImpl } from "../tools/implementations/readFileRange";

import {
  raceAbort,
  WORKER_TOOL_ALLOWLIST,
  WorkerToolExecutor,
} from "./orchestrator";

/**
 * Read-only tool execution for Phase A workers (issue #418).
 *
 * Workers never reach the general callTool dispatch, so MCP, terminal,
 * browser, web, screenshot, computer control, skills, and every write
 * tool are unreachable by construction, not by prompt. The five tools
 * here are all allowedWithoutPermission in their definitions, and the
 * implementations keep their existing workspace and sensitive-path
 * policy. Paths outside the workspace are rejected before execution,
 * so a worker can never trigger an external-read approval dialog.
 *
 * Path policy is enforced here, independently of the underlying IDE
 * implementations, on both Unix and Windows shapes: drive-letter and
 * UNC paths are rejected even on a Unix host, because the same code
 * ships on Windows where they would resolve outside the workspace.
 * Relative paths are additionally resolved against the workspace
 * directories and checked for containment after normalization.
 */

export function workerToolDefinitions(): Tool[] {
  return [
    lsTool,
    grepSearchTool,
    globSearchTool,
    readFileTool,
    readFileRangeTool,
  ];
}

/** Normalize separators for analysis only; never rewrites user input. */
function normalized(value: string): string {
  return value.replace(/\\/g, "/");
}

/**
 * True when a worker-supplied path is absolute, home-relative, a URI,
 * a Windows drive or UNC path, or contains a traversal segment.
 * Workers may only use workspace-relative paths.
 */
export function isOutsideWorkspacePath(value: string): boolean {
  const v = normalized(value.trim());
  return (
    v.length === 0 ||
    v.includes("\0") ||
    v.startsWith("/") || // Unix absolute, and UNC after normalization (//server/share)
    v.startsWith("~") || // home-relative
    /^[a-zA-Z]:/.test(v) || // Windows drive-letter, absolute or drive-relative (C:\x, C:/x, C:x)
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(v) || // URI scheme
    v.split("/").includes("..")
  );
}

/**
 * Glob patterns get the same boundary: no absolute, drive, UNC, home,
 * URI, or traversal pattern. Workspace-relative patterns such as
 * workspace-relative patterns stay legitimate.
 */
export function isOutsideWorkspaceGlob(pattern: string): boolean {
  const v = normalized(pattern.trim());
  return (
    isOutsideWorkspacePath(v) || /(^|[/{,])\.\.([/},]|$)/.test(v) // traversal inside brace expansion
  );
}

function workspaceFsPath(dir: string): string {
  if (dir.startsWith("file://")) {
    try {
      return decodeURIComponent(new URL(dir).pathname);
    } catch {
      return dir;
    }
  }
  return dir;
}

/**
 * Containment after resolution: the relative path, resolved against a
 * workspace directory, must stay inside that directory. Lexical, so it
 * also holds for remote workspaces; string checks above already reject
 * every absolute and traversal shape before this runs.
 */
export function resolvesInsideWorkspace(
  value: string,
  workspaceDirs: string[],
): boolean {
  if (workspaceDirs.length === 0) {
    // No workspace dirs known: the string checks are the boundary.
    return !isOutsideWorkspacePath(value);
  }
  const rel = normalized(value.trim());
  return workspaceDirs.some((dir) => {
    const root = path.resolve(workspaceFsPath(dir));
    const resolved = path.resolve(root, rel);
    return resolved === root || resolved.startsWith(root + path.sep);
  });
}

export function guardWorkerArgs(
  toolName: string,
  args: Record<string, unknown>,
  workspaceDirs: string[] = [],
): string | undefined {
  if (toolName === "file_glob_search") {
    const pattern = args.pattern;
    if (
      typeof pattern === "string" &&
      pattern &&
      isOutsideWorkspaceGlob(pattern)
    ) {
      return `Blocked: glob pattern "${pattern}" is outside the workspace. Read-only workers use workspace-relative glob patterns without "..".`;
    }
    return undefined;
  }
  const pathKeys =
    toolName === "ls"
      ? ["dirPath"]
      : toolName === "grep_search"
        ? ["filepath"]
        : ["filepath", "dirPath"];
  for (const key of pathKeys) {
    const value = args[key];
    if (
      typeof value === "string" &&
      value &&
      (isOutsideWorkspacePath(value) ||
        !resolvesInsideWorkspace(value, workspaceDirs))
    ) {
      return `Blocked: "${value}" is outside the workspace. Read-only workers stay inside the workspace and cannot request external-read approval. Use a workspace-relative path.`;
    }
  }
  return undefined;
}

function renderItems(items: ContextItem[]): string {
  return redactSecrets(items.map((item) => item.content).join("\n\n")).slice(
    0,
    12000,
  );
}

export function createWorkerToolExecutor(
  extras: ToolExtras,
): WorkerToolExecutor {
  return async (toolName, args, signal) => {
    if (signal.aborted) {
      throw new Error("Worker aborted");
    }
    if (!WORKER_TOOL_ALLOWLIST.includes(toolName as never)) {
      return `Blocked: tool "${toolName}" is not available to read-only workers.`;
    }
    let workspaceDirs: string[] = [];
    try {
      workspaceDirs = await raceAbort(extras.ide.getWorkspaceDirs(), signal);
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      // String checks still apply when workspace dirs are unavailable.
    }
    const blocked = guardWorkerArgs(toolName, args, workspaceDirs);
    if (blocked) {
      return blocked;
    }
    if (signal.aborted) {
      throw new Error("Worker aborted");
    }
    const tool = workerToolDefinitions().find(
      (candidate) => candidate.function.name === toolName,
    );
    const workerExtras: ToolExtras = {
      ...extras,
      tool: tool ?? extras.tool,
      abortSignal: signal,
    };
    const run = async (): Promise<string> => {
      switch (toolName) {
        case "ls":
          return renderItems(await lsToolImpl(args, workerExtras));
        case "grep_search":
          return renderItems(await grepSearchImpl(args, workerExtras));
        case "file_glob_search":
          return renderItems(await fileGlobSearchImpl(args, workerExtras));
        case "read_file":
          return renderItems(await readFileImpl(args, workerExtras));
        case "read_file_range":
          return renderItems(await readFileRangeImpl(args, workerExtras));
        default:
          return `Blocked: tool "${toolName}" is not available to read-only workers.`;
      }
    };
    const output = await raceAbort(run(), signal);
    if (signal.aborted) {
      throw new Error("Worker aborted");
    }
    return output;
  };
}
