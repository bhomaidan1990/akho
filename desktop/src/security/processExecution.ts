/**
 * Sole desktop entry point for spawning agent-initiated processes
 * (ADR-02 / PR-1.2).
 *
 * Rules enforced here, below every caller (NodeIde, IPC, MCP stdio launch,
 * scheduler/headless):
 *  - argv form only, spawned with `shell: false`; no string interpolation,
 *    no implicit `sh -c`. Shell metacharacters in argv are inert data.
 *  - Raw shell is a separate permission class (`executeRawShell`): it is
 *    never implied by argv-exec approval, never auto-approved by a
 *    remembered rule or autonomous mode, and requires an explicit
 *    per-run user grant. Callers without an approval channel cannot use it.
 *  - Environment is an allowlist: provider tokens and other secrets in the
 *    parent environment are never inherited. A command that needs a
 *    variable declares it by name (`envGrantNames`, copied from the parent)
 *    or by value (`env`); only the *names* are audited.
 *  - Every run is bounded: mandatory timeout with a hard ceiling,
 *    stdout/stderr byte caps with truncation markers, stdin closed unless
 *    input is explicitly provided, and CWD confined to caller-supplied
 *    workspace roots (realpath-checked, so symlink escapes are denied).
 *  - Timeout / AbortSignal cancellation kills the whole process tree
 *    (process group on POSIX, `taskkill /T` on Windows), escalating
 *    SIGTERM -> SIGKILL after a grace period.
 *  - Audit hook receives metadata only: argv with secret-looking values
 *    redacted, env var names, bounds applied, exit/duration/byte counts.
 *    Never secret values, never output.
 *
 * Direct `child_process` use elsewhere for agent-initiated work is
 * review-blocking; route it through this module instead.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PROCESS_EXECUTION_LIMITS = {
  defaultTimeoutMs: 120_000,
  maxTimeoutMs: 600_000,
  defaultMaxOutputBytesPerStream: 1_048_576,
  maxOutputBytesPerStream: 16 * 1_048_576,
  defaultKillGraceMs: 2_000,
} as const;

/** Parent variables a child inherits without an explicit grant. */
export const DEFAULT_ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  // Windows process startup.
  "SystemRoot",
  "windir",
  "PATHEXT",
];

export type ProcessExecutionErrorCode =
  | "INVALID_COMMAND"
  | "CWD_OUTSIDE_WORKSPACE"
  | "CWD_INVALID"
  | "WORKSPACE_EXECUTABLE_NOT_PERMITTED"
  | "RAW_SHELL_NOT_PERMITTED"
  | "SPAWN_FAILED";

export class ProcessExecutionError extends Error {
  readonly code: ProcessExecutionErrorCode;

  constructor(code: ProcessExecutionErrorCode, message: string) {
    super(message);
    this.name = "ProcessExecutionError";
    this.code = code;
  }
}

/**
 * The only grant that unlocks raw shell. Deliberately not satisfiable by
 * a remembered rule, a permission mode, or autonomous mode: the user must
 * approve this exact command, shown verbatim, for this run.
 */
export interface RawShellPermission {
  kind: "raw-shell";
  grantedBy: "user-explicit";
  approverId?: string;
}

export interface ProcessAuditContext {
  workspaceId?: string;
  sessionId?: string;
  /** e.g. "argv", "raw-shell"; recorded verbatim, never a secret. */
  permissionMode?: string;
  /** e.g. "user", "rule", "autonomous", "internal". */
  approver?: string;
}

export interface ProcessAuditEvent {
  timestamp: string;
  mode: "argv" | "raw-shell";
  executable: string;
  /** Secret-looking values redacted; for raw shell this is `["-c", <redacted command>]`-shaped. */
  argv: string[];
  cwd: string;
  /** Names only, never values. */
  envNamesGranted: string[];
  timeoutMs: number;
  maxOutputBytesPerStream: number;
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  stdoutBytes: number;
  stderrBytes: number;
  truncated: { stdout: boolean; stderr: boolean };
  killReason?: "timeout" | "cancelled";
  deniedCode?: ProcessExecutionErrorCode;
  context?: ProcessAuditContext;
}

export interface ProcessRunOptions {
  cwd: string;
  /**
   * When given, the realpath of `cwd` must be inside one of these roots
   * (paths or `file://` URIs). Callers acting for the model must pass the
   * workspace root(s); omitting it only validates that cwd exists, and is
   * reserved for fixed internal commands (git/ripgrep in NodeIde).
   */
  workspaceRoots?: string[];
  timeoutMs?: number;
  maxOutputBytesPerStream?: number;
  killGraceMs?: number;
  /** Explicitly declared variables (values never audited). */
  env?: Record<string, string>;
  /** Parent variable names explicitly granted to this run (audited by name). */
  envGrantNames?: string[];
  /** Stdin is closed unless this is provided. */
  stdin?: string;
  signal?: AbortSignal;
  /**
   * Workspace-local executables (`./script.sh`, `node_modules/.bin/*`)
   * require the same approval as a write+execute; set only with that grant
   * or for a fixed bundled binary the model did not choose.
   */
  allowWorkspaceExecutable?: boolean;
  context?: ProcessAuditContext;
  onAudit?: (event: ProcessAuditEvent) => void;
}

export interface ArgvCommandOptions extends ProcessRunOptions {
  executable: string;
  args?: string[];
}

export interface RawShellCommandOptions extends ProcessRunOptions {
  command: string;
  permission?: RawShellPermission;
}

export interface ProcessRunResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  truncated: { stdout: boolean; stderr: boolean };
  durationMs: number;
  killReason?: "timeout" | "cancelled";
}

const SECRET_NAME =
  /(token|secret|password|passwd|api[-_]?key|authorization|credential|private[-_]?key)/i;

/** Redact secret-looking argv values for audit/display. */
export function redactArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  let redactNext = false;
  for (const arg of argv) {
    if (redactNext) {
      out.push("[redacted]");
      redactNext = false;
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0 && SECRET_NAME.test(arg.slice(0, eq))) {
      out.push(`${arg.slice(0, eq)}=[redacted]`);
      continue;
    }
    out.push(arg);
    if (arg.startsWith("-") && SECRET_NAME.test(arg)) {
      redactNext = true;
    }
  }
  return out;
}

/** Drop empty/relative PATH entries so bare names cannot resolve via cwd. */
export function sanitizePath(value: string | undefined): string {
  if (!value) {
    return "";
  }
  return value
    .split(path.delimiter)
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry))
    .join(path.delimiter);
}

export function buildChildEnv(options: {
  env?: Record<string, string>;
  envGrantNames?: string[];
  parentEnv?: NodeJS.ProcessEnv;
}): { env: Record<string, string>; envNamesGranted: string[] } {
  const parent = options.parentEnv ?? process.env;
  const env: Record<string, string> = {};
  for (const name of DEFAULT_ENV_ALLOWLIST) {
    const value = parent[name];
    if (value !== undefined) {
      env[name] = name === "PATH" ? sanitizePath(value) : value;
    }
  }
  const granted: string[] = [];
  for (const name of options.envGrantNames ?? []) {
    if (parent[name] !== undefined) {
      env[name] = parent[name] as string;
      granted.push(name);
    }
  }
  for (const [name, value] of Object.entries(options.env ?? {})) {
    env[name] = name === "PATH" ? sanitizePath(value) : value;
    granted.push(name);
  }
  return { env, envNamesGranted: [...new Set(granted)].sort() };
}

function toFsPath(p: string): string {
  return p.startsWith("file:") ? fileURLToPath(p) : p;
}

function realpathOrNull(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

function isInside(child: string, root: string): boolean {
  return child === root || child.startsWith(root + path.sep);
}

function resolveCwd(options: ProcessRunOptions): string {
  const cwdReal = realpathOrNull(toFsPath(options.cwd));
  if (!cwdReal || !statSync(cwdReal).isDirectory()) {
    throw new ProcessExecutionError(
      "CWD_INVALID",
      `Working directory does not exist or is not a directory: ${options.cwd}`,
    );
  }
  if (options.workspaceRoots && options.workspaceRoots.length > 0) {
    const roots = options.workspaceRoots
      .map((root) => realpathOrNull(toFsPath(root)))
      .filter((root): root is string => root !== null);
    if (!roots.some((root) => isInside(cwdReal, root))) {
      throw new ProcessExecutionError(
        "CWD_OUTSIDE_WORKSPACE",
        `Working directory is outside the workspace: ${options.cwd}`,
      );
    }
  }
  return cwdReal;
}

function assertExecutableAllowed(
  executable: string,
  cwdReal: string,
  options: ProcessRunOptions,
): void {
  if (
    !executable ||
    executable.includes("\0") ||
    (options as ArgvCommandOptions).args?.some((arg) => arg.includes("\0"))
  ) {
    throw new ProcessExecutionError(
      "INVALID_COMMAND",
      "Executable and arguments must be non-empty strings without NUL bytes.",
    );
  }
  if (!executable.includes("/") && !executable.includes(path.sep)) {
    return; // Bare name: resolved via the sanitized PATH only.
  }
  if (options.allowWorkspaceExecutable) {
    return;
  }
  const resolved = realpathOrNull(path.resolve(cwdReal, executable));
  if (!resolved) {
    return; // Spawn will surface ENOENT; nothing workspace-local to protect.
  }
  const roots = [
    cwdReal,
    ...(options.workspaceRoots ?? [])
      .map((root) => realpathOrNull(toFsPath(root)))
      .filter((root): root is string => root !== null),
  ];
  if (roots.some((root) => isInside(resolved, root))) {
    throw new ProcessExecutionError(
      "WORKSPACE_EXECUTABLE_NOT_PERMITTED",
      `Workspace-local executable requires explicit write+execute approval: ${executable}`,
    );
  }
}

function clampBound(
  value: number | undefined,
  fallback: number,
  ceiling: number,
  label: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isFinite(value) || value <= 0) {
    throw new ProcessExecutionError(
      "INVALID_COMMAND",
      `${label} must be a positive number; unbounded runs are not permitted.`,
    );
  }
  return Math.min(Math.floor(value), ceiling);
}

/**
 * Kill a whole process tree (ADR-02): process group on POSIX (child
 * must be spawned detached), `taskkill /T` on Windows. Shared by agent
 * process execution and the engine lifecycle manager (PR-2.2), which
 * spawns the engine detached for exactly this. Never signals our own
 * process group.
 */
export function killProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
): void {
  if (child.pid === undefined || child.pid === process.pid) {
    return;
  }
  if (process.platform === "win32") {
    // Best effort; real Windows tree-kill is NOT RUN in PR-1.2 tests.
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        shell: false,
        stdio: "ignore",
      });
    } catch {
      child.kill(signal);
    }
    return;
  }
  try {
    // Negative pid: the whole process group (child spawned detached).
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  }
}

/** Audit argv: redacted; a raw-shell command is never recorded verbatim. */
function auditArgv(prepared: PreparedRun): string[] {
  if (prepared.mode === "raw-shell") {
    const command = prepared.args[prepared.args.length - 1] ?? "";
    return ["-c", `[raw shell command redacted, ${command.length} chars]`];
  }
  return redactArgv(prepared.args);
}

interface PreparedRun {
  executable: string;
  args: string[];
  mode: "argv" | "raw-shell";
}

async function runPrepared(
  prepared: PreparedRun,
  options: ProcessRunOptions,
): Promise<ProcessRunResult> {
  const startedAt = Date.now();
  const timeoutMs = clampBound(
    options.timeoutMs,
    PROCESS_EXECUTION_LIMITS.defaultTimeoutMs,
    PROCESS_EXECUTION_LIMITS.maxTimeoutMs,
    "timeoutMs",
  );
  const maxOutputBytes = clampBound(
    options.maxOutputBytesPerStream,
    PROCESS_EXECUTION_LIMITS.defaultMaxOutputBytesPerStream,
    PROCESS_EXECUTION_LIMITS.maxOutputBytesPerStream,
    "maxOutputBytesPerStream",
  );
  const killGraceMs = clampBound(
    options.killGraceMs,
    PROCESS_EXECUTION_LIMITS.defaultKillGraceMs,
    30_000,
    "killGraceMs",
  );
  const { env, envNamesGranted } = buildChildEnv(options);

  let cwdReal: string;
  try {
    cwdReal = resolveCwd(options);
    assertExecutableAllowed(prepared.executable, cwdReal, {
      ...options,
      // assertExecutableAllowed reads args off the options shape.
      ...({ args: prepared.args } as ArgvCommandOptions),
    });
  } catch (error) {
    if (error instanceof ProcessExecutionError) {
      options.onAudit?.({
        timestamp: new Date(startedAt).toISOString(),
        mode: prepared.mode,
        executable: prepared.executable,
        argv: auditArgv(prepared),
        cwd: options.cwd,
        envNamesGranted,
        timeoutMs,
        maxOutputBytesPerStream: maxOutputBytes,
        exitCode: null,
        signal: null,
        durationMs: Date.now() - startedAt,
        stdoutBytes: 0,
        stderrBytes: 0,
        truncated: { stdout: false, stderr: false },
        deniedCode: error.code,
        context: options.context,
      });
    }
    throw error;
  }

  const audit = (result: ProcessRunResult): void => {
    options.onAudit?.({
      timestamp: new Date(startedAt).toISOString(),
      mode: prepared.mode,
      executable: prepared.executable,
      argv: auditArgv(prepared),
      cwd: cwdReal,
      envNamesGranted,
      timeoutMs,
      maxOutputBytesPerStream: maxOutputBytes,
      exitCode: result.exitCode,
      signal: result.signal,
      durationMs: result.durationMs,
      stdoutBytes: result.stdoutBytes,
      stderrBytes: result.stderrBytes,
      truncated: result.truncated,
      killReason: result.killReason,
      context: options.context,
    });
  };

  if (options.signal?.aborted) {
    const result: ProcessRunResult = {
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: "",
      stdoutBytes: 0,
      stderrBytes: 0,
      truncated: { stdout: false, stderr: false },
      durationMs: Date.now() - startedAt,
      killReason: "cancelled",
    };
    audit(result);
    return result;
  }

  return new Promise<ProcessRunResult>((resolve, reject) => {
    const child = spawn(prepared.executable, prepared.args, {
      cwd: cwdReal,
      env,
      shell: false,
      detached: process.platform !== "win32",
      stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const streams = {
      stdout: { chunks: [] as Buffer[], kept: 0, total: 0 },
      stderr: { chunks: [] as Buffer[], kept: 0, total: 0 },
    };
    const collect =
      (stream: (typeof streams)["stdout"]) =>
      (chunk: Buffer): void => {
        stream.total += chunk.length;
        if (stream.kept < maxOutputBytes) {
          const slice = chunk.subarray(0, maxOutputBytes - stream.kept);
          stream.chunks.push(slice);
          stream.kept += slice.length;
        }
        // Excess is drained and discarded: memory stays bounded.
      };
    child.stdout?.on("data", collect(streams.stdout));
    child.stderr?.on("data", collect(streams.stderr));
    if (options.stdin !== undefined) {
      child.stdin?.end(options.stdin);
    }

    let killReason: "timeout" | "cancelled" | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    const terminate = (reason: "timeout" | "cancelled"): void => {
      if (killReason) {
        return;
      }
      killReason = reason;
      killProcessTree(child, "SIGTERM");
      graceTimer = setTimeout(
        () => killProcessTree(child, "SIGKILL"),
        killGraceMs,
      );
      graceTimer.unref?.();
    };
    const timeoutTimer = setTimeout(() => terminate("timeout"), timeoutMs);
    timeoutTimer.unref?.();
    const onAbort = (): void => terminate("cancelled");
    options.signal?.addEventListener("abort", onAbort, { once: true });

    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      if (graceTimer) {
        clearTimeout(graceTimer);
      }
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const decode = (stream: (typeof streams)["stdout"]): string => {
      const text = Buffer.concat(stream.chunks).toString("utf8");
      return stream.total > maxOutputBytes
        ? `${text}\n[output truncated at ${maxOutputBytes} bytes]`
        : text;
    };

    child.on("error", (error) => {
      finish(() => {
        const result: ProcessRunResult = {
          exitCode: null,
          signal: null,
          stdout: decode(streams.stdout),
          stderr: decode(streams.stderr),
          stdoutBytes: streams.stdout.total,
          stderrBytes: streams.stderr.total,
          truncated: {
            stdout: streams.stdout.total > maxOutputBytes,
            stderr: streams.stderr.total > maxOutputBytes,
          },
          durationMs: Date.now() - startedAt,
          killReason,
        };
        audit(result);
        reject(
          new ProcessExecutionError(
            "SPAWN_FAILED",
            `Failed to spawn ${prepared.executable}: ${error.message}`,
          ),
        );
      });
    });

    child.on("close", (exitCode, signal) => {
      finish(() => {
        const result: ProcessRunResult = {
          exitCode,
          signal,
          stdout: decode(streams.stdout),
          stderr: decode(streams.stderr),
          stdoutBytes: streams.stdout.total,
          stderrBytes: streams.stderr.total,
          truncated: {
            stdout: streams.stdout.total > maxOutputBytes,
            stderr: streams.stderr.total > maxOutputBytes,
          },
          durationMs: Date.now() - startedAt,
          killReason,
        };
        audit(result);
        resolve(result);
      });
    });
  });
}

/** Run `{ executable, args }` with `shell: false`. The default, only auto-approvable form. */
export function executeArgv(
  options: ArgvCommandOptions,
): Promise<ProcessRunResult> {
  return runPrepared(
    {
      executable: options.executable,
      args: options.args ?? [],
      mode: "argv",
    },
    options,
  );
}

/**
 * Run a verbatim shell command. Separate permission class: denied unless
 * `permission` is an explicit per-run user grant. Remembered rules and
 * autonomous mode can never satisfy this (checked at runtime, not only
 * by the type). The user-facing terminal tool keeps its own classified
 * path; this exists for callers that obtain that explicit grant.
 */
export function executeRawShell(
  options: RawShellCommandOptions,
): Promise<ProcessRunResult> {
  const permission = options.permission as
    { kind?: string; grantedBy?: string } | undefined;
  if (
    !options.command ||
    permission?.kind !== "raw-shell" ||
    permission?.grantedBy !== "user-explicit"
  ) {
    const error = new ProcessExecutionError(
      "RAW_SHELL_NOT_PERMITTED",
      "Raw shell requires an explicit per-run user grant for this exact " +
        "command; it is never auto-approved. Use argv execution or the " +
        "permission-classified terminal tool instead.",
    );
    options.onAudit?.({
      timestamp: new Date().toISOString(),
      mode: "raw-shell",
      executable: process.platform === "win32" ? "cmd.exe" : "/bin/sh",
      argv: [
        "-c",
        `[raw shell command redacted, ${(options.command ?? "").length} chars]`,
      ],
      cwd: options.cwd,
      envNamesGranted: [],
      timeoutMs: options.timeoutMs ?? PROCESS_EXECUTION_LIMITS.defaultTimeoutMs,
      maxOutputBytesPerStream:
        options.maxOutputBytesPerStream ??
        PROCESS_EXECUTION_LIMITS.defaultMaxOutputBytesPerStream,
      exitCode: null,
      signal: null,
      durationMs: 0,
      stdoutBytes: 0,
      stderrBytes: 0,
      truncated: { stdout: false, stderr: false },
      deniedCode: error.code,
      context: options.context,
    });
    return Promise.reject(error);
  }
  const prepared: PreparedRun =
    process.platform === "win32"
      ? {
          executable: "cmd.exe",
          args: ["/d", "/s", "/c", options.command],
          mode: "raw-shell",
        }
      : {
          executable: "/bin/sh",
          args: ["-c", options.command],
          mode: "raw-shell",
        };
  // The shell binary itself is fixed, not workspace-chosen.
  return runPrepared(prepared, { ...options, allowWorkspaceExecutable: true });
}
