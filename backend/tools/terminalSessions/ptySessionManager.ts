import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { basename } from "node:path";
import { evaluateTerminalCommandSecurity } from "../terminalSecurity";
import { stripAnsiEscapes } from "../implementations/runTerminalCommand";

const nativeRequire = createRequire(import.meta.url);

export interface PtyDisposable {
  dispose(): void;
}

export interface PtyProcess {
  readonly pid: number;
  readonly cols: number;
  readonly rows: number;
  onData(listener: (data: string) => void): PtyDisposable;
  onExit(
    listener: (event: { exitCode: number; signal?: number }) => void,
  ): PtyDisposable;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

export interface PtySpawnOptions {
  name: string;
  cols: number;
  rows: number;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export type PtyFactory = (
  file: string,
  args: string[],
  options: PtySpawnOptions,
) => PtyProcess;

export interface PtySessionScope {
  workspaceKey: string;
  chatScope: string;
}

export interface PtySessionManagerOptions {
  ptyFactory?: PtyFactory;
  platform?: NodeJS.Platform;
  shell?: string;
  baseEnv?: NodeJS.ProcessEnv;
  now?: () => number;
  idleTtlMs?: number;
  maxSessions?: number;
  maxOutputChars?: number;
  maxReadChars?: number;
}

export interface PtySessionResult {
  sessionId: string;
  status: "running" | "exited";
  shell: string;
  cwd: string;
  pid: number;
  cols: number;
  rows: number;
  exitCode: number | null;
  signal: number | null;
  output: string;
  nextOffset: number;
  truncated: boolean;
  hasMore: boolean;
}

interface PtySession {
  id: string;
  scope: PtySessionScope;
  pty: PtyProcess;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  output: string;
  bufferStartOffset: number;
  pendingInput: string;
  credentialPromptDetected: boolean;
  credentialScanStart: number;
  status: "running" | "exited";
  exitCode: number | null;
  signal: number | null;
  lastActivityAt: number;
  dataDisposable?: PtyDisposable;
  exitDisposable?: PtyDisposable;
}

const DEFAULT_IDLE_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_SESSIONS = 4;
const DEFAULT_MAX_OUTPUT_CHARS = 100_000;
const DEFAULT_MAX_READ_CHARS = 12_000;
const MAX_INPUT_CHARS = 4_096;
const MAX_PENDING_INPUT_CHARS = 16_384;
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 30;

const AUTH_PROMPT_PATTERN =
  /(?:\bsudo\b.*\bpassword\b|\b(?:password|passphrase|passcode|pin|verification code|security code|one[- ]time (?:code|password)|authentication code|otp)\b)[^:\r\n]{0,120}[:?]\s*$/i;
const CREDENTIAL_INPUT_PATTERN =
  /(?:\b[A-Z0-9_]*(?:API[_-]?KEY|ACCESS[_-]?KEY|ACCESS[_-]?TOKEN|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE[_-]?KEY|CREDENTIALS?|AUTHORIZATION)[A-Z0-9_]*\b\s*[:=]\s*\S+|\bbearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;
// Allow the line-editing controls modelled below, plus tab/newline. Reject
// escape sequences and other controls because their effect on the command
// line cannot be validated safely.
const UNSUPPORTED_CONTROL_CHARACTER_PATTERN =
  /[\u0000-\u0002\u0004-\u0007\u000B-\u000C\u000E-\u0014\u0016\u0018-\u001F]/;
const SECRET_ENV_NAME_PATTERN =
  /(?:^|_)(?:API[_-]?KEY|ACCESS[_-]?KEY|ACCESS[_-]?TOKEN|AUTH|BEARER[_-]?TOKEN|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE[_-]?KEY|CREDENTIALS?|CLIENT[_-]?SECRET|COOKIE|SIGNING[_-]?KEY)(?:_|$)/i;
const SAFE_AUTH_ENV_NAMES = new Set(["SSH_AUTH_SOCK"]);

/**
 * Interactive PTY sessions. This module is deliberately separate from the
 * structured terminal session manager: a PTY combines output streams and
 * has no command-level exit-code contract.
 */
export class PtySessionManager {
  private readonly sessions = new Map<string, PtySession>();
  private ptyFactory?: PtyFactory;
  private readonly platform: NodeJS.Platform;
  private readonly shellOverride?: string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly idleTtlMs: number;
  private readonly maxSessions: number;
  private readonly maxOutputChars: number;
  private readonly maxReadChars: number;
  private cleanupTimer?: NodeJS.Timeout;

  constructor(options: PtySessionManagerOptions = {}) {
    this.ptyFactory = options.ptyFactory;
    this.platform = options.platform ?? process.platform;
    this.shellOverride = options.shell;
    this.baseEnv = options.baseEnv ?? process.env;
    this.now = options.now ?? Date.now;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    this.maxReadChars = options.maxReadChars ?? DEFAULT_MAX_READ_CHARS;
  }

  private loadPtyFactory(): PtyFactory {
    if (this.ptyFactory) {
      return this.ptyFactory;
    }
    try {
      const loaded = nativeRequire("node-pty") as { spawn?: PtyFactory };
      if (typeof loaded.spawn !== "function") {
        throw new Error("node-pty does not export spawn()");
      }
      this.ptyFactory = loaded.spawn;
      return loaded.spawn;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        "Interactive terminal is unavailable because the node-pty native module could not be loaded: " +
          detail +
          ". Reinstall Continue Desktop so node-pty is rebuilt for Electron. " +
          "Use terminal_session or run_terminal_command as a fallback.",
      );
    }
  }

  private resolveShell(): { file: string; args: string[] } {
    const file =
      this.shellOverride ??
      this.baseEnv.CONTINUE_INTERACTIVE_SHELL ??
      (this.platform === "win32"
        ? "powershell.exe"
        : this.baseEnv.SHELL || "/bin/bash");
    if (this.platform === "win32") {
      const name = basename(file).toLowerCase();
      const isPowerShell =
        name === "powershell.exe" || name === "pwsh.exe" || name === "pwsh";
      return {
        file,
        args: isPowerShell ? ["-NoLogo", "-NoExit"] : [],
      };
    }
    // bash, zsh and fish all support a login-shell flag. No command string is
    // interpolated, so the selected executable and arguments stay separate.
    return { file, args: ["-l"] };
  }

  private spawnEnvironment(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...this.baseEnv };
    const explicitlySecretNames = new Set(
      (this.baseEnv.CONTINUE_SECRET_ENV_NAMES ?? "")
        .split(",")
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean),
    );
    for (const name of Object.keys(env)) {
      if (
        explicitlySecretNames.has(name.toLowerCase()) ||
        (SECRET_ENV_NAME_PATTERN.test(name) &&
          !SAFE_AUTH_ENV_NAMES.has(name.toUpperCase()))
      ) {
        delete env[name];
      }
    }
    delete env.CONTINUE_SECRET_ENV_NAMES;
    const askpassNames = new Set([
      "GIT_ASKPASS",
      "SSH_ASKPASS",
      "SSH_ASKPASS_REQUIRE",
      "SUDO_ASKPASS",
    ]);
    for (const name of Object.keys(env)) {
      if (askpassNames.has(name.toUpperCase())) {
        delete env[name];
      }
    }
    env.TERM = "xterm-256color";
    env.COLORTERM = "truecolor";
    env.FORCE_COLOR = "1";
    return env;
  }

  private ensureCleanupTimer(): void {
    if (this.cleanupTimer) {
      return;
    }
    const intervalMs = Math.min(
      60_000,
      Math.max(1_000, Math.floor(this.idleTtlMs / 2)),
    );
    this.cleanupTimer = setInterval(() => this.sweepExpired(), intervalMs);
    this.cleanupTimer.unref?.();
  }

  private clearCleanupTimerWhenIdle(): void {
    if (this.sessions.size > 0 || !this.cleanupTimer) {
      return;
    }
    clearInterval(this.cleanupTimer);
    this.cleanupTimer = undefined;
  }

  private sweepExpired(): void {
    const now = this.now();
    for (const session of [...this.sessions.values()]) {
      if (now - session.lastActivityAt > this.idleTtlMs) {
        this.destroySession(session);
      }
    }
  }

  private destroySession(session: PtySession): void {
    this.sessions.delete(session.id);
    if (session.status === "running") {
      try {
        session.pty.kill();
      } catch {
        // Closing a PTY is best effort during expiry and engine shutdown.
      }
    }
    session.dataDisposable?.dispose();
    session.exitDisposable?.dispose();
    this.clearCleanupTimerWhenIdle();
  }

  private getSession(sessionId: string, scope: PtySessionScope): PtySession {
    this.sweepExpired();
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(
        "Interactive terminal session not found. It may have expired or been closed; start a new session.",
      );
    }
    if (
      session.scope.workspaceKey !== scope.workspaceKey ||
      session.scope.chatScope !== scope.chatScope
    ) {
      throw new Error(
        "Interactive terminal session belongs to a different workspace or chat and cannot be used here.",
      );
    }
    return session;
  }

  private appendOutput(session: PtySession, data: string): void {
    if (!data) return;
    session.lastActivityAt = this.now();
    session.output += data;
    if (session.output.length > this.maxOutputChars) {
      const drop = session.output.length - this.maxOutputChars;
      session.output = session.output.slice(drop);
      session.bufferStartOffset += drop;
    }

    const scanFrom = Math.max(
      0,
      session.credentialScanStart - session.bufferStartOffset,
    );
    const recentLines = stripAnsiEscapes(session.output.slice(scanFrom))
      .slice(-2000)
      .split(/\r\n|\n|\r/)
      .slice(-10);
    if (recentLines.some((line) => AUTH_PROMPT_PATTERN.test(line.trimEnd()))) {
      session.credentialPromptDetected = true;
    }
  }

  private snapshot(
    session: PtySession,
    fields: Partial<
      Pick<PtySessionResult, "output" | "nextOffset" | "truncated" | "hasMore">
    > = {},
  ): PtySessionResult {
    return {
      sessionId: session.id,
      status: session.status,
      shell: session.shell,
      cwd: session.cwd,
      pid: session.pty.pid,
      cols: session.cols,
      rows: session.rows,
      exitCode: session.exitCode,
      signal: session.signal,
      output: fields.output ?? "",
      nextOffset:
        fields.nextOffset ?? session.bufferStartOffset + session.output.length,
      truncated: fields.truncated ?? false,
      hasMore: fields.hasMore ?? false,
    };
  }

  start(params: {
    scope: PtySessionScope;
    cwd: string;
    cols?: number;
    rows?: number;
  }): PtySessionResult {
    this.sweepExpired();
    if (this.sessions.size >= this.maxSessions) {
      for (const session of [...this.sessions.values()]) {
        if (session.status === "exited") {
          this.destroySession(session);
        }
      }
    }
    if (this.sessions.size >= this.maxSessions) {
      throw new Error(
        "Interactive terminal session limit reached. Close an existing session before starting another.",
      );
    }
    if (!params.cwd) {
      throw new Error(
        "A local workspace directory is required to start a PTY.",
      );
    }
    const cols = params.cols ?? DEFAULT_COLS;
    const rows = params.rows ?? DEFAULT_ROWS;
    this.validateDimensions(cols, rows);
    const { file, args } = this.resolveShell();
    const pty = this.loadPtyFactory()(file, args, {
      name: "xterm-256color",
      cols,
      rows,
      cwd: params.cwd,
      env: this.spawnEnvironment(),
    });
    const session: PtySession = {
      id: randomUUID(),
      scope: params.scope,
      pty,
      shell: file,
      cwd: params.cwd,
      cols,
      rows,
      output: "",
      bufferStartOffset: 0,
      pendingInput: "",
      credentialPromptDetected: false,
      credentialScanStart: 0,
      status: "running",
      exitCode: null,
      signal: null,
      lastActivityAt: this.now(),
    };
    this.sessions.set(session.id, session);
    this.ensureCleanupTimer();
    session.dataDisposable = pty.onData((data) => {
      this.appendOutput(session, data);
    });
    session.exitDisposable = pty.onExit(({ exitCode, signal }) => {
      session.status = "exited";
      session.exitCode = Number.isFinite(exitCode) ? exitCode : null;
      session.signal =
        typeof signal === "number" && Number.isFinite(signal) ? signal : null;
      session.lastActivityAt = this.now();
    });
    return this.snapshot(session);
  }

  read(params: {
    scope: PtySessionScope;
    sessionId: string;
    offset?: number;
  }): PtySessionResult {
    const session = this.getSession(params.sessionId, params.scope);
    session.lastActivityAt = this.now();
    const end = session.bufferStartOffset + session.output.length;
    const requested = params.offset ?? session.bufferStartOffset;
    if (!Number.isFinite(requested) || requested < 0) {
      throw new Error("Terminal output offset must be a non-negative number.");
    }
    const truncated = requested < session.bufferStartOffset;
    const from = Math.min(
      end,
      Math.max(session.bufferStartOffset, Math.floor(requested)),
    );
    const to = Math.min(end, from + this.maxReadChars);
    const output = session.output.slice(
      from - session.bufferStartOffset,
      to - session.bufferStartOffset,
    );
    return this.snapshot(session, {
      output,
      nextOffset: to,
      truncated,
      hasMore: to < end,
    });
  }

  write(params: {
    scope: PtySessionScope;
    sessionId: string;
    input: string;
  }): PtySessionResult {
    const session = this.getSession(params.sessionId, params.scope);
    if (session.status !== "running") {
      throw new Error("The interactive shell has exited. Start a new session.");
    }
    const { input } = params;
    if (!input.length) {
      throw new Error("Terminal input must not be empty.");
    }
    if (input.length > MAX_INPUT_CHARS) {
      throw new Error(
        "Terminal input is too long. Send at most 4096 characters per action.",
      );
    }
    if (UNSUPPORTED_CONTROL_CHARACTER_PATTERN.test(input)) {
      throw new Error(
        "Terminal input contains unsupported control characters or escape sequences. Use plain text, line breaks, supported line-editing keys, or the interrupt action for Ctrl+C.",
      );
    }
    if (CREDENTIAL_INPUT_PATTERN.test(input)) {
      throw new Error(
        "Interactive input that looks like a credential is blocked. Do not send passwords, tokens, passphrases, or keys through this tool.",
      );
    }
    if (session.credentialPromptDetected) {
      throw new Error(
        "Interactive input is blocked because the terminal appears to be asking for a password or authentication code. Do not answer credential prompts. Interrupt or close this session instead.",
      );
    }

    const candidate = this.effectivePendingInput(session.pendingInput, input);
    if (
      candidate.trim() &&
      evaluateTerminalCommandSecurity("allowedWithPermission", candidate) ===
        "disabled"
    ) {
      throw new Error(
        "This input contains a command blocked by terminal command security policy and was not sent to the PTY.",
      );
    }
    if (candidate.length > MAX_PENDING_INPUT_CHARS) {
      throw new Error(
        "The pending terminal input line is too long. Submit or clear it before continuing.",
      );
    }
    const terminalInput =
      this.platform === "win32" ? input.replace(/\r?\n/g, "\r") : input;
    session.pty.write(terminalInput);
    const lastBreak = Math.max(
      candidate.lastIndexOf("\n"),
      candidate.lastIndexOf("\r"),
    );
    session.pendingInput =
      lastBreak === -1 ? candidate : candidate.slice(lastBreak + 1);
    session.lastActivityAt = this.now();
    return this.snapshot(session);
  }

  resize(params: {
    scope: PtySessionScope;
    sessionId: string;
    cols: number;
    rows: number;
  }): PtySessionResult {
    const session = this.getSession(params.sessionId, params.scope);
    this.validateDimensions(params.cols, params.rows);
    if (session.status !== "running") {
      throw new Error(
        "The interactive shell has exited and cannot be resized.",
      );
    }
    session.pty.resize(params.cols, params.rows);
    session.cols = params.cols;
    session.rows = params.rows;
    session.lastActivityAt = this.now();
    return this.snapshot(session);
  }

  interrupt(params: {
    scope: PtySessionScope;
    sessionId: string;
  }): PtySessionResult {
    const session = this.getSession(params.sessionId, params.scope);
    if (session.status === "running") {
      session.pty.write("\u0003");
      session.pendingInput = "";
      session.credentialPromptDetected = false;
      session.credentialScanStart =
        session.bufferStartOffset + session.output.length;
    }
    session.lastActivityAt = this.now();
    return this.snapshot(session);
  }

  close(params: { scope: PtySessionScope; sessionId: string }): void {
    const session = this.getSession(params.sessionId, params.scope);
    this.destroySession(session);
  }

  /**
   * Apply common line-editing control characters to the tracked pending
   * line so the security evaluator sees the command the shell will run.
   * Ctrl+C and Ctrl+U discard the line, backspace deletes one character,
   * and Ctrl+W deletes the trailing word. Escape sequences and unsupported
   * control input are rejected by write() before reaching this method.
   */
  private effectivePendingInput(pending: string, input: string): string {
    let line = pending;
    for (const char of input) {
      if (char === "\u0003" || char === "\u0015") {
        line = "";
      } else if (char === "\u007f" || char === "\b") {
        line = line.slice(0, -1);
      } else if (char === "\u0017") {
        line = line.replace(/\s*\S+\s*$/, "");
      } else {
        line += char;
      }
    }
    return line;
  }

  private validateDimensions(cols: number, rows: number): void {
    if (!Number.isInteger(cols) || cols < 20 || cols > 400) {
      throw new Error(
        "Terminal columns must be an integer between 20 and 400.",
      );
    }
    if (!Number.isInteger(rows) || rows < 5 || rows > 200) {
      throw new Error("Terminal rows must be an integer between 5 and 200.");
    }
  }

  closeSessionsForScope(scope: Partial<PtySessionScope>): string[] {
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

  closeAllSessions(): string[] {
    return this.closeSessionsForScope({});
  }

  get sessionCount(): number {
    this.sweepExpired();
    return this.sessions.size;
  }
}
