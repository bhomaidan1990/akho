import childProcess, { type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { terminateProcessTree } from "../../util/processTree";
import { stripAnsiEscapes } from "../implementations/runTerminalCommand";
import { evaluateTerminalCommandSecurity } from "../terminalSecurity";

/**
 * Stateful structured terminal sessions (issue #430, Phase 3).
 *
 * Each command still spawns a fresh process with separate stdout/stderr
 * and a real exit code. The session persists cwd and environment deltas
 * between commands. A shell wrapper reports the pre-command and
 * post-command cwd/environment on dedicated file descriptors (fd 4 and
 * fd 3 on POSIX, a 0600 temp file on Windows PowerShell), never by
 * parsing terminal output. The diff between the two snapshots is what
 * the command itself changed (cd, export, venv activation), so login
 * profile effects are not mistaken for session state.
 *
 * Known gap, by design: aliases, shell functions, and other state that
 * only exists inside a live shell process do not persist. Commands that
 * call `exit` or `exec`, or run under `set -e` and fail, skip the
 * post-command capture and leave the previous session state in place.
 * Interactive input is not exposed. This is not a PTY (issue #431 is
 * gated separately) and a session shell can reach the whole home
 * directory: workspace file policy does not confine shell commands.
 */

export interface TerminalSessionScope {
  /** Stable key for the workspace (for example the workspace dirs). */
  workspaceKey: string;
  /** Chat or task scope inside the workspace. */
  chatScope: string;
}

export interface TerminalSessionManagerOptions {
  idleTtlMs?: number;
  maxSessions?: number;
  commandTimeoutMs?: number;
  killGraceMs?: number;
  maxOutputChars?: number;
  now?: () => number;
  platform?: NodeJS.Platform;
  shell?: string;
  baseEnv?: NodeJS.ProcessEnv;
}

export interface TerminalSessionRunResult {
  sessionId: string;
  status: "completed" | "failed" | "running" | "timed_out";
  exitCode: number | null;
  cwd: string;
  /** Names only. Values are never returned or logged. */
  envDeltaNames: string[];
  virtualEnv: string | null;
  output: string;
  /** Offset to pass to poll for output after this result. */
  nextOffset: number;
  pid: number | null;
}

export interface TerminalSessionListEntry {
  sessionId: string;
  status: "running" | "completed" | "failed" | "idle";
  exitCode: number | null;
  cwd: string;
  /** Last command run in the session, truncated. No output is included. */
  lastCommand: string | null;
  createdAt: number;
  lastActivityAt: number;
}

export interface TerminalSessionPollResult {
  sessionId: string;
  status: "running" | "completed" | "failed" | "idle";
  exitCode: number | null;
  cwd: string;
  envDeltaNames: string[];
  virtualEnv: string | null;
  output: string;
  nextOffset: number;
  /** True when the requested offset had already been truncated away. */
  truncated: boolean;
}

const DEFAULT_IDLE_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_SESSIONS = 8;
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const DEFAULT_KILL_GRACE_MS = 5_000;
const DEFAULT_MAX_OUTPUT_CHARS = 100_000;

// Environment names whose values must never be stored in a session.
// Names stripped from the spawn environment today (CONTINUE_SECRET_ENV_NAMES)
// stay stripped, and anything that looks like a credential is dropped
// from captured deltas instead of being persisted or logged.
const SECRET_NAME_PATTERN =
  /(API[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE[_-]?KEY|CREDENTIAL|AUTH)/i;

// Volatile names that change without user intent.
const IGNORED_ENV_NAMES = new Set([
  "_",
  "PWD",
  "OLDPWD",
  "SHLVL",
  "RANDOM",
  "SECONDS",
  "LINENO",
  "PPID",
  "CONTINUE_SECRET_ENV_NAMES",
]);

interface RunningCommand {
  child: ChildProcess;
  command: string;
  startedAt: number;
  exitCode: number | null;
  timedOut: boolean;
  interrupted: boolean;
  settled: boolean;
  done: Promise<void>;
}

interface TerminalSession {
  id: string;
  scope: TerminalSessionScope;
  cwd: string;
  /** name -> value, or null for an explicit unset. No secret values. */
  envDeltas: Map<string, string | null>;
  buffer: string;
  /** Absolute offset of buffer[0]; grows when old output is truncated. */
  bufferStartOffset: number;
  running: RunningCommand | null;
  lastCommand: string | null;
  lastExitCode: number | null;
  createdAt: number;
  lastActivityAt: number;
}

function parseEnvSnapshot(
  raw: string,
): { cwd: string; env: Map<string, string> } | null {
  if (!raw) {
    return null;
  }
  const fields = raw.split("\0");
  const cwd = fields[0];
  if (!cwd) {
    return null;
  }
  const env = new Map<string, string>();
  for (const field of fields.slice(1)) {
    const eq = field.indexOf("=");
    if (eq > 0) {
      env.set(field.slice(0, eq), field.slice(eq + 1));
    }
  }
  return { cwd, env };
}

/**
 * POSIX wrapper: snapshot cwd/env to fd 4 before the command and to
 * fd 3 after it, preserving the command exit code.
 */
export function buildPosixWrapper(command: string): string {
  return [
    `{ printf '%s\\0' "$PWD"; env -0; } >&4 2>/dev/null || true`,
    command,
    `__continue_session_status=$?`,
    `{ printf '%s\\0' "$PWD"; env -0; } >&3 2>/dev/null || true`,
    `exit $__continue_session_status`,
  ].join("\n");
}

/**
 * PowerShell wrapper: same snapshots, written to 0600 temp files
 * because extra stdio pipes are not portable on Windows. Execution on
 * Windows is NOT RUN for this slice; the wrapper shape is unit tested.
 */
export function buildPowerShellWrapper(
  command: string,
  preCapturePath: string,
  postCapturePath: string,
): string {
  const snapshot = (file: string) =>
    [
      `$__continue_lines = @((Get-Location).Path)`,
      `Get-ChildItem Env: | ForEach-Object { $__continue_lines += "$($_.Name)=$($_.Value)" }`,
      `[IO.File]::WriteAllText('${file.replace(/'/g, "''")}', ($__continue_lines -join [char]0))`,
    ].join("; ");
  return [
    snapshot(preCapturePath),
    command,
    `$__continue_session_status = $LASTEXITCODE`,
    snapshot(postCapturePath),
    `exit $__continue_session_status`,
  ].join("\n");
}

export class TerminalSessionManager {
  private sessions = new Map<string, TerminalSession>();
  private readonly idleTtlMs: number;
  private readonly maxSessions: number;
  private readonly commandTimeoutMs: number;
  private readonly killGraceMs: number;
  private readonly maxOutputChars: number;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly shell: string | undefined;
  private readonly baseEnv: NodeJS.ProcessEnv;

  constructor(options: TerminalSessionManagerOptions = {}) {
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.commandTimeoutMs =
      options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    this.now = options.now ?? Date.now;
    this.platform = options.platform ?? process.platform;
    this.shell = options.shell;
    this.baseEnv = options.baseEnv ?? process.env;
  }

  private secretNames(): Set<string> {
    return new Set(
      (this.baseEnv.CONTINUE_SECRET_ENV_NAMES ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean),
    );
  }

  private isSecretName(name: string): boolean {
    return this.secretNames().has(name) || SECRET_NAME_PATTERN.test(name);
  }

  /** Spawn environment: base env minus secrets, plus session deltas. */
  private spawnEnv(session: TerminalSession): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...this.baseEnv };
    for (const name of this.secretNames()) {
      delete env[name];
    }
    delete env.CONTINUE_SECRET_ENV_NAMES;
    for (const [name, value] of session.envDeltas) {
      if (value === null) {
        delete env[name];
      } else {
        env[name] = value;
      }
    }
    env.FORCE_COLOR = "1";
    env.COLORTERM = "truecolor";
    env.TERM = "xterm-256color";
    return env;
  }

  private sweepExpired(): void {
    const now = this.now();
    for (const session of [...this.sessions.values()]) {
      if (now - session.lastActivityAt > this.idleTtlMs) {
        this.destroySession(session);
      }
    }
  }

  private destroySession(session: TerminalSession): void {
    if (session.running) {
      this.terminate(session.running);
      session.running = null;
    }
    this.sessions.delete(session.id);
  }

  private getScopedSession(
    sessionId: string,
    scope: TerminalSessionScope,
  ): TerminalSession {
    this.sweepExpired();
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(
        `Terminal session ${sessionId} not found. It may have expired or been closed. Start a new session by running a command without a session_id.`,
      );
    }
    if (
      session.scope.workspaceKey !== scope.workspaceKey ||
      session.scope.chatScope !== scope.chatScope
    ) {
      throw new Error(
        `Terminal session ${sessionId} belongs to a different workspace or chat scope and cannot be used here.`,
      );
    }
    return session;
  }

  private createSession(
    scope: TerminalSessionScope,
    initialCwd: string,
  ): TerminalSession {
    this.sweepExpired();
    if (this.sessions.size >= this.maxSessions) {
      const idle = [...this.sessions.values()]
        .filter((session) => !session.running)
        .sort((a, b) => a.lastActivityAt - b.lastActivityAt)[0];
      if (!idle) {
        throw new Error(
          `Terminal session limit (${this.maxSessions}) reached and every session has a running command. Close a session before starting another.`,
        );
      }
      this.destroySession(idle);
    }
    const now = this.now();
    const session: TerminalSession = {
      id: randomUUID(),
      scope,
      cwd: initialCwd,
      envDeltas: new Map(),
      buffer: "",
      bufferStartOffset: 0,
      running: null,
      lastCommand: null,
      lastExitCode: null,
      createdAt: now,
      lastActivityAt: now,
    };
    this.sessions.set(session.id, session);
    return session;
  }

  private appendOutput(session: TerminalSession, text: string): void {
    if (!text) {
      return;
    }
    session.buffer += text;
    if (session.buffer.length > this.maxOutputChars) {
      const drop = session.buffer.length - this.maxOutputChars;
      session.buffer = session.buffer.slice(drop);
      session.bufferStartOffset += drop;
    }
  }

  private applyCapture(
    session: TerminalSession,
    preRaw: string,
    postRaw: string,
  ): void {
    const pre = parseEnvSnapshot(preRaw);
    const post = parseEnvSnapshot(postRaw);
    if (!pre || !post) {
      return;
    }
    session.cwd = post.cwd;
    for (const [name, value] of post.env) {
      if (IGNORED_ENV_NAMES.has(name) || this.isSecretName(name)) {
        continue;
      }
      if (pre.env.get(name) !== value) {
        session.envDeltas.set(name, value);
      }
    }
    for (const name of pre.env.keys()) {
      if (IGNORED_ENV_NAMES.has(name) || this.isSecretName(name)) {
        continue;
      }
      if (!post.env.has(name)) {
        session.envDeltas.set(name, null);
      }
    }
  }

  private terminate(running: RunningCommand): void {
    const { child } = running;
    if (running.settled) {
      return;
    }
    // POSIX commands run in their own process group (detached spawn),
    // so group signals also reach children spawned after termination
    // started. Killing only the shell would leave an orphan holding
    // the output pipes, and the close event would wait for it.
    const killGroup = (signal: NodeJS.Signals): boolean => {
      if (this.platform === "win32" || !child.pid) {
        return false;
      }
      try {
        process.kill(-child.pid, signal);
        return true;
      } catch {
        return false;
      }
    };
    if (!killGroup("SIGTERM")) {
      terminateProcessTree(child);
    }
    setTimeout(() => {
      if (!running.settled && !killGroup("SIGKILL")) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }
    }, this.killGraceMs).unref?.();
  }

  private describe(session: TerminalSession) {
    return {
      sessionId: session.id,
      cwd: session.cwd,
      envDeltaNames: [...session.envDeltas.keys()].sort(),
      virtualEnv: session.envDeltas.get("VIRTUAL_ENV") ?? null,
    };
  }

  async run(params: {
    scope: TerminalSessionScope;
    initialCwd: string;
    sessionId?: string;
    command: string;
    background?: boolean;
    timeoutMs?: number;
  }): Promise<TerminalSessionRunResult> {
    // Every command passes the same security evaluation as
    // run_terminal_command. Session state grants no standing approval.
    const policy = evaluateTerminalCommandSecurity(
      "allowedWithPermission",
      params.command,
    );
    if (policy === "disabled") {
      throw new Error(
        "This command is blocked by terminal command security policy and was not run. Session state was not changed.",
      );
    }

    const session = params.sessionId
      ? this.getScopedSession(params.sessionId, params.scope)
      : this.createSession(params.scope, params.initialCwd);

    if (session.running) {
      throw new Error(
        `Terminal session ${session.id} already has a running command (${JSON.stringify(session.running.command)}). Poll it, interrupt it, or use a different session. Overlapping commands in one session are rejected, not queued.`,
      );
    }
    session.lastActivityAt = this.now();
    session.lastCommand = params.command;
    const startOffset = session.bufferStartOffset + session.buffer.length;

    const isWindows = this.platform === "win32";
    let preCapturePath: string | undefined;
    let postCapturePath: string | undefined;
    let shell: string;
    let args: string[];
    if (isWindows) {
      const dir = fs.mkdtempSync(
        path.join(os.tmpdir(), "continue-terminal-session-"),
      );
      preCapturePath = path.join(dir, "pre");
      postCapturePath = path.join(dir, "post");
      shell = this.shell ?? "powershell.exe";
      args = [
        "-NoLogo",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        buildPowerShellWrapper(params.command, preCapturePath, postCapturePath),
      ];
    } else {
      shell = this.shell ?? this.baseEnv.SHELL ?? "/bin/bash";
      args = ["-l", "-c", buildPosixWrapper(params.command)];
    }

    const child = childProcess.spawn(shell, args, {
      cwd: session.cwd,
      env: this.spawnEnv(session),
      // Own process group on POSIX so interrupt and timeout can signal
      // the whole command tree, including late-spawned children.
      detached: !isWindows,
      stdio: isWindows
        ? ["ignore", "pipe", "pipe"]
        : ["ignore", "pipe", "pipe", "pipe", "pipe"],
    });

    let preRaw = "";
    let postRaw = "";
    const collect = (
      stream: NodeJS.ReadableStream | null | undefined,
      sink: (text: string) => void,
    ) => {
      stream?.on("data", (data: Buffer) => sink(data.toString()));
    };
    collect(child.stdout, (text) =>
      this.appendOutput(session, stripAnsiEscapes(text)),
    );
    collect(child.stderr, (text) =>
      this.appendOutput(session, stripAnsiEscapes(text)),
    );
    // fd 3 = post-command snapshot, fd 4 = pre-command snapshot.
    collect(child.stdio[3] as NodeJS.ReadableStream | null, (text) => {
      postRaw += text;
    });
    collect(child.stdio[4] as NodeJS.ReadableStream | null, (text) => {
      preRaw += text;
    });

    const running: RunningCommand = {
      child,
      command: params.command,
      startedAt: this.now(),
      exitCode: null,
      timedOut: false,
      interrupted: false,
      settled: false,
      done: Promise.resolve(),
    };
    session.running = running;

    const timeoutMs = params.timeoutMs ?? this.commandTimeoutMs;
    const timeoutId = params.background
      ? undefined
      : setTimeout(() => {
          if (!running.settled) {
            running.timedOut = true;
            this.appendOutput(
              session,
              `\n[Timeout: process killed after ${Math.round(timeoutMs / 1000)} seconds]\n`,
            );
            this.terminate(running);
          }
        }, timeoutMs);

    running.done = new Promise<void>((resolve) => {
      let settled = false;
      const finish = (code: number | null) => {
        if (settled) {
          return;
        }
        settled = true;
        running.settled = true;
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        running.exitCode = code;
        session.lastExitCode = code;
        session.lastActivityAt = this.now();
        if (isWindows && preCapturePath && postCapturePath) {
          try {
            preRaw = fs.readFileSync(preCapturePath, "utf8");
            postRaw = fs.readFileSync(postCapturePath, "utf8");
          } catch {
            // Capture is best effort; keep previous session state.
          }
          fs.rmSync(path.dirname(preCapturePath), {
            recursive: true,
            force: true,
          });
        }
        // Only a command that ran to its wrapper capture updates state.
        // An interrupted or timed out command may still have captured
        // if it finished first; applyCapture is a no-op without both
        // snapshots.
        this.applyCapture(session, preRaw, postRaw);
        if (session.running === running) {
          session.running = null;
        }
        resolve();
      };
      child.on("close", (code) => finish(code));
      child.on("error", (error) => {
        this.appendOutput(
          session,
          `\n[Failed to start process: ${error.message}]\n`,
        );
        finish(null);
      });
    });

    if (params.background) {
      return {
        ...this.describe(session),
        status: "running",
        exitCode: null,
        output: "",
        nextOffset: startOffset,
        pid: child.pid ?? null,
      };
    }

    await running.done;
    const endOffset = session.bufferStartOffset + session.buffer.length;
    const output = session.buffer.slice(
      Math.max(0, startOffset - session.bufferStartOffset),
    );
    return {
      ...this.describe(session),
      status: running.timedOut
        ? "timed_out"
        : running.exitCode === 0
          ? "completed"
          : "failed",
      exitCode: running.exitCode,
      output,
      nextOffset: endOffset,
      pid: child.pid ?? null,
    };
  }

  poll(params: {
    scope: TerminalSessionScope;
    sessionId: string;
    offset?: number;
  }): TerminalSessionPollResult {
    const session = this.getScopedSession(params.sessionId, params.scope);
    session.lastActivityAt = this.now();
    const requested = params.offset ?? session.bufferStartOffset;
    const truncated = requested < session.bufferStartOffset;
    const from = Math.max(requested, session.bufferStartOffset);
    const output = session.buffer.slice(from - session.bufferStartOffset);
    const status = session.running
      ? "running"
      : session.lastExitCode === null
        ? "idle"
        : session.lastExitCode === 0
          ? "completed"
          : "failed";
    return {
      ...this.describe(session),
      status,
      exitCode: session.running ? null : session.lastExitCode,
      output,
      nextOffset: session.bufferStartOffset + session.buffer.length,
      truncated,
    };
  }

  async interrupt(params: {
    scope: TerminalSessionScope;
    sessionId: string;
  }): Promise<TerminalSessionPollResult> {
    const session = this.getScopedSession(params.sessionId, params.scope);
    session.lastActivityAt = this.now();
    if (session.running) {
      session.running.interrupted = true;
      this.terminate(session.running);
      await session.running.done;
    }
    return this.poll({ scope: params.scope, sessionId: params.sessionId });
  }

  /**
   * Read-only discovery for one workspace and chat scope. Bounded by
   * maxSessions, never creates a session, and returns no captured
   * output or environment values.
   */
  listSessions(scope: TerminalSessionScope): TerminalSessionListEntry[] {
    this.sweepExpired();
    return [...this.sessions.values()]
      .filter(
        (session) =>
          session.scope.workspaceKey === scope.workspaceKey &&
          session.scope.chatScope === scope.chatScope,
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, this.maxSessions)
      .map((session) => ({
        sessionId: session.id,
        status: session.running
          ? "running"
          : session.lastExitCode === null
            ? "idle"
            : session.lastExitCode === 0
              ? "completed"
              : "failed",
        exitCode: session.running ? null : session.lastExitCode,
        cwd: session.cwd,
        lastCommand: session.lastCommand
          ? session.lastCommand.slice(0, 120)
          : null,
        createdAt: session.createdAt,
        lastActivityAt: session.lastActivityAt,
      }));
  }

  close(params: { scope: TerminalSessionScope; sessionId: string }): void {
    const session = this.getScopedSession(params.sessionId, params.scope);
    this.destroySession(session);
  }

  /** Cleanup for workspace switch or chat close. Returns closed ids. */
  closeSessionsForScope(scope: Partial<TerminalSessionScope>): string[] {
    const closed: string[] = [];
    for (const session of [...this.sessions.values()]) {
      if (
        (scope.workspaceKey === undefined ||
          session.scope.workspaceKey === scope.workspaceKey) &&
        (scope.chatScope === undefined ||
          session.scope.chatScope === scope.chatScope)
      ) {
        closed.push(session.id);
        this.destroySession(session);
      }
    }
    return closed;
  }

  /** App-exit cleanup: kill every running session process tree. */
  closeAllSessions(): string[] {
    return this.closeSessionsForScope({});
  }

  get sessionCount(): number {
    this.sweepExpired();
    return this.sessions.size;
  }
}
