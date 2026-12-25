/**
 * Shell panel service (Phase 3 slice 3E).
 *
 * The workbench terminal panel runs in the main process and spawns
 * only through the processExecution service (ADR-02 / PR-1.2,
 * `../security/processExecution.ts`). This module is Electron-free so
 * the deny paths are unit-testable with `node --test`; main.ts injects
 * the native confirmation dialog.
 *
 * Security contract:
 *  - Argv mode is the default: an executable plus an argument array,
 *    never a shell string, confined to the workspace root.
 *  - Raw shell runs only after the injected `confirmRawShell` (a
 *    native dialog showing the exact command, in main.ts) resolves
 *    true for that one run. Grants are never cached or remembered:
 *    every raw-shell run re-confirms. With no confirmation channel
 *    configured, raw shell is always denied.
 *  - Every run is bounded by panel caps (tighter than the service
 *    ceilings): timeout, per-stream output bytes, arg count/length,
 *    and a concurrency limit. CWD is confined to the workspace root.
 *    The child environment is the processExecution allowlist; the
 *    renderer cannot add env vars, so provider secrets are never
 *    inherited.
 *  - Runs are cancellable by id (AbortSignal -> process-tree kill in
 *    the service). Cancelling an unknown/finished id is a no-op
 *    `false`.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";

import {
  executeArgv,
  executeRawShell,
  type ProcessAuditEvent,
  type ProcessRunResult,
  type RawShellPermission,
} from "../security/processExecution.ts";

export const SHELL_PANEL_LIMITS = {
  defaultTimeoutMs: 60_000,
  maxTimeoutMs: 300_000,
  defaultMaxOutputBytesPerStream: 262_144,
  maxOutputBytesPerStream: 1_048_576,
  maxArgs: 64,
  maxArgLength: 4_096,
  maxExecutableLength: 512,
  maxCommandLength: 8_192,
  maxConcurrentRuns: 4,
} as const;

export type ShellServiceErrorCode =
  | "INVALID_REQUEST"
  | "FORBIDDEN_FIELD"
  | "RAW_SHELL_NOT_GRANTED"
  | "TOO_MANY_RUNS";

export class ShellServiceError extends Error {
  readonly code: ShellServiceErrorCode;

  constructor(code: ShellServiceErrorCode, message: string) {
    super(message);
    this.name = "ShellServiceError";
    this.code = code;
  }
}

export type ShellRunKind = "argv" | "raw-shell";

export interface ShellRunOutcome extends ProcessRunResult {
  runId: string;
  kind: ShellRunKind;
}

export interface ShellRunHandle {
  runId: string;
  done: Promise<ShellRunOutcome>;
}

/**
 * Renderer-supplied requests. Deliberately no permission, grant, env or
 * shell fields: presence of any of those keys is a deny, not an ignore,
 * so a compromised renderer cannot smuggle a grant past validation.
 */
export interface ArgvRunRequest {
  executable: string;
  args?: string[];
  /** Relative to the workspace root, or absolute inside it. */
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytesPerStream?: number;
}

export interface RawShellRunRequest {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytesPerStream?: number;
}

export interface ShellServiceOptions {
  /**
   * Explicit per-run user confirmation for raw shell (native dialog in
   * main). Must show the exact command. Absent = raw shell always denied.
   */
  confirmRawShell?: (request: {
    command: string;
    cwd: string;
  }) => Promise<boolean>;
  onAudit?: (event: ProcessAuditEvent) => void;
}

const FORBIDDEN_FIELDS = [
  "permission",
  "grant",
  "grantedBy",
  "autoApprove",
  "remember",
  "env",
  "envGrantNames",
  "shell",
  "allowWorkspaceExecutable",
] as const;

const CONFIRMED_COMMANDS = new Set(
  (
    "sh bash zsh dash ksh ash fish csh tcsh busybox cmd powershell pwsh " +
    "sudo doas su pkexec rm rmdir dd shred diskpart " +
    "shutdown reboot"
  ).split(" "),
);

export function argvNeedsConfirmation(argv: string[]): boolean {
  const nameOf = (word: string) =>
    word
      .split(/[\\/]/)
      .pop()!
      .toLowerCase()
      .replace(/\.(exe|com|cmd|bat)$/, "");
  const words =
    nameOf(argv[0]) === "env"
      ? argv.flatMap((arg) => arg.replace(/^-S/, "").split(/[\s=]+/))
      : argv;
  return (
    nameOf(argv[0]) === "format" ||
    words
      .map(nameOf)
      .some((name) => CONFIRMED_COMMANDS.has(name) || name.startsWith("mkfs"))
  );
}

function assertPlainRequest(request: unknown): asserts request is object {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new ShellServiceError(
      "INVALID_REQUEST",
      "Shell request must be an object.",
    );
  }
  for (const field of FORBIDDEN_FIELDS) {
    if (field in request) {
      throw new ShellServiceError(
        "FORBIDDEN_FIELD",
        `Shell requests may not carry "${field}": grants and environment ` +
          "are decided in the main process, never by the renderer. Raw " +
          "shell is never auto-approved.",
      );
    }
  }
}

function boundedString(
  value: unknown,
  label: string,
  maxLength: number,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxLength ||
    value.includes("\0")
  ) {
    throw new ShellServiceError(
      "INVALID_REQUEST",
      `${label} must be a non-empty string of at most ${maxLength} chars.`,
    );
  }
  return value;
}

function clampCap(
  value: number | undefined,
  fallback: number,
  ceiling: number,
  label: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isFinite(value) || value <= 0) {
    throw new ShellServiceError(
      "INVALID_REQUEST",
      `${label} must be a positive number; unbounded runs are not permitted.`,
    );
  }
  return Math.min(Math.floor(value), ceiling);
}

function resolveCwd(workspaceRoot: string, cwd: string | undefined): string {
  if (cwd === undefined) {
    return workspaceRoot;
  }
  boundedString(cwd, "cwd", 4_096);
  // Containment (incl. symlink escapes) is re-checked by
  // processExecution against workspaceRoots; resolve relative here so
  // the confirmation dialog shows the real directory.
  return path.isAbsolute(cwd) ? cwd : path.resolve(workspaceRoot, cwd);
}

export class ShellRunManager {
  private readonly options: ShellServiceOptions;
  private readonly runs = new Map<string, AbortController>();

  constructor(options: ShellServiceOptions = {}) {
    this.options = options;
  }

  /** Cancel every running run (window close / quit). */
  cancelAll(): void {
    for (const controller of this.runs.values()) {
      controller.abort();
    }
  }

  get activeRuns(): number {
    return this.runs.size;
  }

  /** Cancel a running run by id. Unknown/finished ids return false. */
  cancel(runId: string): boolean {
    const controller = this.runs.get(runId);
    if (!controller) {
      return false;
    }
    controller.abort();
    return true;
  }

  private begin(kind: ShellRunKind): {
    runId: string;
    signal: AbortSignal;
    finish: (result: ProcessRunResult) => ShellRunOutcome;
    fail: (error: unknown) => never;
  } {
    if (this.runs.size >= SHELL_PANEL_LIMITS.maxConcurrentRuns) {
      throw new ShellServiceError(
        "TOO_MANY_RUNS",
        `At most ${SHELL_PANEL_LIMITS.maxConcurrentRuns} shell runs may ` +
          "run at once; cancel one first.",
      );
    }
    const runId = randomUUID();
    const controller = new AbortController();
    this.runs.set(runId, controller);
    return {
      runId,
      signal: controller.signal,
      finish: (result) => {
        this.runs.delete(runId);
        return { ...result, runId, kind };
      },
      fail: (error) => {
        this.runs.delete(runId);
        throw error;
      },
    };
  }

  private bounds(request: {
    timeoutMs?: number;
    maxOutputBytesPerStream?: number;
  }): { timeoutMs: number; maxOutputBytesPerStream: number } {
    return {
      timeoutMs: clampCap(
        request.timeoutMs,
        SHELL_PANEL_LIMITS.defaultTimeoutMs,
        SHELL_PANEL_LIMITS.maxTimeoutMs,
        "timeoutMs",
      ),
      maxOutputBytesPerStream: clampCap(
        request.maxOutputBytesPerStream,
        SHELL_PANEL_LIMITS.defaultMaxOutputBytesPerStream,
        SHELL_PANEL_LIMITS.maxOutputBytesPerStream,
        "maxOutputBytesPerStream",
      ),
    };
  }

  private async confirmed(
    command: string,
    cwd: string,
    signal: AbortSignal,
  ): Promise<void> {
    const confirm = this.options.confirmRawShell;
    let granted = false;
    if (confirm) {
      try {
        granted = (await confirm({ command, cwd })) === true;
      } catch {
        granted = false; // A broken dialog denies, never grants.
      }
    }
    if (!granted || signal.aborted) {
      throw new ShellServiceError(
        "RAW_SHELL_NOT_GRANTED",
        "Raw shell requires explicit per-run user confirmation of the " +
          "exact command; it is never auto-approved.",
      );
    }
  }

  /**
   * Argv execution: the panel default. No shell. Shell interpreters and
   * destructive commands need the same per-run confirmation as raw shell.
   */
  startArgv(workspaceRoot: string, request: ArgvRunRequest): ShellRunHandle {
    assertPlainRequest(request);
    const executable = boundedString(
      request.executable,
      "executable",
      SHELL_PANEL_LIMITS.maxExecutableLength,
    );
    const args = request.args ?? [];
    if (!Array.isArray(args) || args.length > SHELL_PANEL_LIMITS.maxArgs) {
      throw new ShellServiceError(
        "INVALID_REQUEST",
        `args must be an array of at most ${SHELL_PANEL_LIMITS.maxArgs} strings.`,
      );
    }
    for (const arg of args) {
      if (
        typeof arg !== "string" ||
        arg.length > SHELL_PANEL_LIMITS.maxArgLength ||
        arg.includes("\0")
      ) {
        throw new ShellServiceError(
          "INVALID_REQUEST",
          `Each arg must be a string of at most ${SHELL_PANEL_LIMITS.maxArgLength} chars.`,
        );
      }
    }
    const cwd = resolveCwd(workspaceRoot, request.cwd);
    const bounds = this.bounds(request);
    const run = this.begin("argv");
    const done = (async (): Promise<ShellRunOutcome> => {
      if (argvNeedsConfirmation([executable, ...args])) {
        const command = [executable, ...args]
          .map((arg) =>
            /^[\w@%+=:,./-]+$/.test(arg) ? arg : JSON.stringify(arg),
          )
          .join(" ");
        await this.confirmed(command, cwd, run.signal);
      }
      const result = await executeArgv({
        executable,
        args,
        cwd,
        workspaceRoots: [workspaceRoot],
        ...bounds,
        signal: run.signal,
        context: { permissionMode: "argv", approver: "user" },
        onAudit: this.options.onAudit,
      });
      return run.finish(result);
    })().catch(run.fail);
    return { runId: run.runId, done };
  }

  /**
   * Raw shell: denied unless the injected confirmation approves this
   * exact command for this run. The grant object is minted here, after
   * confirmation, and is never accepted from the caller or remembered.
   */
  startRawShell(
    workspaceRoot: string,
    request: RawShellRunRequest,
  ): ShellRunHandle {
    assertPlainRequest(request);
    const command = boundedString(
      request.command,
      "command",
      SHELL_PANEL_LIMITS.maxCommandLength,
    );
    const cwd = resolveCwd(workspaceRoot, request.cwd);
    const bounds = this.bounds(request);
    const run = this.begin("raw-shell");
    const done = (async (): Promise<ShellRunOutcome> => {
      await this.confirmed(command, cwd, run.signal);
      const permission: RawShellPermission = {
        kind: "raw-shell",
        grantedBy: "user-explicit",
      };
      const result = await executeRawShell({
        command,
        permission,
        cwd,
        workspaceRoots: [workspaceRoot],
        ...bounds,
        signal: run.signal,
        context: { permissionMode: "raw-shell", approver: "user-explicit" },
        onAudit: this.options.onAudit,
      });
      return run.finish(result);
    })().catch(run.fail);
    return { runId: run.runId, done };
  }
}
