import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import type { Tool } from "..";
import { redactSecrets } from "@continuedev/shared/util/errorReport";

import { isProtectedPath } from "../indexing/ignore";
import { WorkerToolExecutor } from "./orchestrator";
import { guardWorkerArgs } from "./toolExecutor";
import { assertNoSymlinkComponents, resolveContainedPath } from "./worktree";

export { resolveContainedPath as resolveInWorktree };

/**
 * Phase B write-worker tools. Direct filesystem access confined to
 * the worker's isolated git worktree: the main tree, terminal, MCP,
 * browser, and every other tool are unreachable by construction.
 * Paths get the same Windows, UNC, home, URI, and traversal guards
 * as Phase A, plus realpath containment so symlinks cannot escape.
 * Test execution is NOT a sandbox: an allowlisted id still runs the
 * repository's own package.json script with host permissions, which
 * is arbitrary code execution. It therefore requires the user's
 * explicit opt-in (experimental.enableSubagentsPhaseBTestExecution,
 * off by default) before any test command runs. When enabled, abort
 * and timeout terminate the whole spawned process tree.
 */

export const WRITE_WORKER_TOOL_ALLOWLIST = [
  "ls",
  "grep_search",
  "read_file",
  "write_file",
  "edit_file",
  "delete_file",
  "run_tests",
] as const;

const MAX_WRITE_CHARS = 20000;
const MAX_READ_CHARS = 12000;

function toolDef(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
): Tool {
  return {
    type: "function",
    displayTitle: name,
    readonly: false,
    group: "Built-In",
    function: {
      name,
      description,
      parameters: { type: "object", required, properties },
    },
    defaultToolPolicy: "allowedWithoutPermission",
  } as Tool;
}

export function writeWorkerToolDefinitions(): Tool[] {
  return [
    toolDef(
      "ls",
      "List files in a worktree directory.",
      { dirPath: { type: "string" } },
      [],
    ),
    toolDef(
      "grep_search",
      "Search file contents in the worktree for a literal string. Pass filepath to search only that single file; leave it out to search the whole worktree.",
      { query: { type: "string" }, filepath: { type: "string" } },
      ["query"],
    ),
    toolDef(
      "read_file",
      "Read a worktree file by relative path.",
      { filepath: { type: "string" } },
      ["filepath"],
    ),
    toolDef(
      "write_file",
      "Create or overwrite a worktree file with full content. Relative path only.",
      {
        filepath: { type: "string" },
        content: { type: "string" },
      },
      ["filepath", "content"],
    ),
    toolDef(
      "edit_file",
      "Replace one exact occurrence of oldText with newText in a worktree file.",
      {
        filepath: { type: "string" },
        oldText: { type: "string" },
        newText: { type: "string" },
      },
      ["filepath", "oldText", "newText"],
    ),
    toolDef(
      "delete_file",
      "Delete a worktree file by relative path.",
      { filepath: { type: "string" } },
      ["filepath"],
    ),
    toolDef(
      "run_tests",
      "Run the repository test script in the worktree. This executes repository code with host permissions and requires explicit user approval in Settings; without it this returns a blocked message. commandId must be npm-test.",
      { commandId: { type: "string", enum: ["npm-test"] } },
      ["commandId"],
    ),
  ];
}

/** Allowlisted test commands: id to argv, never a shell string. */
export const ALLOWED_TEST_COMMANDS: Record<string, string[]> = {
  "npm-test": ["npm", "test", "--silent"],
};

export const TEST_EXECUTION_BLOCKED_MESSAGE =
  "Blocked: host test execution is off. To allow write workers to run repository tests, enable “Allow write workers to run tests (host execution)” in Settings > Experimental. Tests execute with your user permissions and are not sandboxed (no OS sandbox isolation); otherwise submit the change without running tests.";

function killProcessTree(
  pid: number | undefined,
  signal: NodeJS.Signals,
): void {
  if (!pid) {
    return;
  }
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
      });
    } catch {
      // Best effort on Windows.
    }
    return;
  }
  try {
    // Negative pid: the child was spawned detached as a process
    // group leader, so this reaches grandchildren too.
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

export function runAllowlistedTest(
  cwd: string,
  commandId: string,
  signal: AbortSignal,
  commands: Record<string, string[]> = ALLOWED_TEST_COMMANDS,
  timeoutMs = 120000,
): Promise<string> {
  const argv = commands[commandId];
  if (!argv) {
    return Promise.resolve(
      `Blocked: test command "${commandId}" is not allowlisted. Allowed: ${Object.keys(commands).join(", ")}.`,
    );
  }
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let settled = false;
    let killReason: string | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    const append = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-64 * 1024);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const terminate = (reason: string) => {
      if (settled || killReason) {
        return;
      }
      killReason = reason;
      killProcessTree(child.pid, "SIGTERM");
      graceTimer = setTimeout(() => {
        killProcessTree(child.pid, "SIGKILL");
      }, 1500);
      graceTimer.unref?.();
    };
    const timeoutTimer = setTimeout(() => {
      terminate(`timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    timeoutTimer.unref?.();
    const onAbort = () => terminate("cancelled");
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const finish = (message: string) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      if (graceTimer) {
        clearTimeout(graceTimer);
      }
      signal.removeEventListener("abort", onAbort);
      resolve(message);
    };
    child.on("error", (error) => {
      finish(
        `Test command ${commandId} failed (${error.message}):\n${redactSecrets(output).slice(-4000)}`,
      );
    });
    child.on("close", (code) => {
      const out = redactSecrets(output).slice(-4000);
      if (killReason) {
        finish(
          `Test command ${commandId} failed (${killReason}; process tree terminated):\n${out}`,
        );
      } else if (code === 0) {
        finish(`Test command ${commandId} passed:\n${out}`);
      } else {
        finish(`Test command ${commandId} failed (exit code ${code}):\n${out}`);
      }
    });
  });
}

function walk(root: string, dir: string, out: string[], depth = 0): void {
  if (depth > 8 || out.length > 2000) {
    return;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(root, full, out, depth + 1);
    } else if (entry.isFile()) {
      out.push(path.relative(root, full));
    }
  }
}

export interface WriteWorkerExecutorOptions {
  /**
   * Explicit user approval for host-level test execution. Defaults
   * to false: run_tests is blocked, never silently sandboxed.
   */
  allowTestExecution?: boolean;
}

export function createWriteWorkerToolExecutor(
  worktreeDir: string,
  options: WriteWorkerExecutorOptions = {},
): WorkerToolExecutor {
  return async (toolName, args, signal) => {
    if (signal.aborted) {
      throw new Error("Worker aborted");
    }
    if (!WRITE_WORKER_TOOL_ALLOWLIST.includes(toolName as never)) {
      return `Blocked: tool "${toolName}" is not available to write workers.`;
    }
    const blocked = guardWorkerArgs(toolName, args, [worktreeDir]);
    if (blocked) {
      return blocked;
    }
    const filepath =
      typeof args.filepath === "string" ? args.filepath : undefined;
    const resolved = filepath
      ? resolveContainedPath(worktreeDir, filepath)
      : undefined;
    if (filepath && !resolved) {
      return `Blocked: "${filepath}" is outside the worker worktree. Use a relative path inside the worktree.`;
    }
    if (resolved) {
      // Symlink rejection at the worker boundary, issue #24: never
      // read, write, edit, or delete through a symlink component,
      // even one whose target stays inside the worktree.
      try {
        assertNoSymlinkComponents(worktreeDir, resolved);
      } catch {
        return `Blocked: "${filepath}" crosses a symlink. Symlink paths are not available to write workers.`;
      }
    }
    let output: string;
    switch (toolName) {
      case "ls": {
        const dirPath =
          typeof args.dirPath === "string" && args.dirPath ? args.dirPath : ".";
        const dir = resolveContainedPath(worktreeDir, dirPath);
        if (dir) {
          try {
            assertNoSymlinkComponents(worktreeDir, dir);
          } catch {
            output = `Blocked: "${dirPath}" crosses a symlink.`;
            break;
          }
        }
        if (!dir || !fs.existsSync(dir)) {
          output = `Tool error: directory "${dirPath}" not found in worktree.`;
          break;
        }
        const files: string[] = [];
        walk(worktreeDir, dir, files);
        output = files.slice(0, 200).join("\n") || "(empty)";
        break;
      }
      case "grep_search": {
        const query = String(args.query ?? "");
        if (!query) {
          output = "Tool error: grep_search requires a query.";
          break;
        }
        if (filepath && isProtectedPath(filepath)) {
          output = `Blocked: "${filepath}" is a protected path and cannot be searched.`;
          break;
        }
        const files: string[] = [];
        if (filepath) {
          // filepath scopes the search to that single file, matching
          // the main grep_search contract; never widen to the tree.
          if (!resolved || !fs.existsSync(resolved)) {
            output = `Tool error: file "${filepath}" not found in worktree.`;
            break;
          }
          if (!fs.statSync(resolved).isFile()) {
            output = `Tool error: "${filepath}" is a directory, and filepath scopes grep_search to one file. Leave filepath out to search the whole worktree.`;
            break;
          }
          files.push(filepath);
        } else {
          walk(worktreeDir, worktreeDir, files);
        }
        const hits: string[] = [];
        for (const file of files) {
          try {
            const content = fs.readFileSync(
              path.join(worktreeDir, file),
              "utf8",
            );
            content.split("\n").forEach((line, index) => {
              if (line.includes(query) && hits.length < 50) {
                hits.push(`${file}:${index + 1}: ${line.trim().slice(0, 200)}`);
              }
            });
          } catch {
            // Binary or unreadable files are skipped.
          }
        }
        output = hits.join("\n") || "No matches.";
        break;
      }
      case "read_file": {
        if (!resolved || !fs.existsSync(resolved)) {
          output = `Tool error: file "${filepath}" not found in worktree.`;
          break;
        }
        output = fs.readFileSync(resolved, "utf8").slice(0, MAX_READ_CHARS);
        break;
      }
      case "write_file": {
        const content = String(args.content ?? "");
        if (content.length > MAX_WRITE_CHARS) {
          output = `Blocked: content exceeds ${MAX_WRITE_CHARS} characters. Split the change.`;
          break;
        }
        fs.mkdirSync(path.dirname(resolved!), { recursive: true });
        fs.writeFileSync(resolved!, content);
        output = `Wrote ${filepath} (${content.length} chars) in worktree. Main tree unchanged until human apply.`;
        break;
      }
      case "edit_file": {
        if (!resolved || !fs.existsSync(resolved)) {
          output = `Tool error: file "${filepath}" not found in worktree.`;
          break;
        }
        const before = fs.readFileSync(resolved, "utf8");
        const oldText = String(args.oldText ?? "");
        const occurrences = oldText ? before.split(oldText).length - 1 : 0;
        if (occurrences !== 1) {
          output = `Tool error: oldText occurs ${occurrences} times in ${filepath}; exactly one occurrence is required.`;
          break;
        }
        fs.writeFileSync(
          resolved,
          before.replace(oldText, () => String(args.newText ?? "")),
        );
        output = `Edited ${filepath} in worktree. Main tree unchanged until human apply.`;
        break;
      }
      case "delete_file": {
        if (!resolved || !fs.existsSync(resolved)) {
          output = `Tool error: file "${filepath}" not found in worktree.`;
          break;
        }
        fs.rmSync(resolved);
        output = `Deleted ${filepath} in worktree. Main tree unchanged until human apply.`;
        break;
      }
      case "run_tests": {
        if (!options.allowTestExecution) {
          output = TEST_EXECUTION_BLOCKED_MESSAGE;
          break;
        }
        output = await runAllowlistedTest(
          worktreeDir,
          String(args.commandId ?? ""),
          signal,
        );
        break;
      }
      default:
        output = `Blocked: tool "${toolName}" is not available to write workers.`;
    }
    if (signal.aborted) {
      throw new Error("Worker aborted");
    }
    return redactSecrets(output).slice(0, 12000);
  };
}
