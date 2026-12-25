import { describe, expect, it, vi } from "vitest";
import {
  PtySessionManager,
  type PtyFactory,
  type PtyProcess,
} from "./ptySessionManager";

class FakePty implements PtyProcess {
  readonly pid = 1234;
  cols = 100;
  rows = 30;
  writes: string[] = [];
  resizes: Array<[number, number]> = [];
  kills = 0;
  private dataListeners = new Set<(data: string) => void>();
  private exitListeners = new Set<
    (event: { exitCode: number; signal?: number }) => void
  >();

  onData(listener: (data: string) => void) {
    this.dataListeners.add(listener);
    return { dispose: () => this.dataListeners.delete(listener) };
  }

  onExit(listener: (event: { exitCode: number; signal?: number }) => void) {
    this.exitListeners.add(listener);
    return { dispose: () => this.exitListeners.delete(listener) };
  }

  write(data: string) {
    this.writes.push(data);
  }

  resize(cols: number, rows: number) {
    this.resizes.push([cols, rows]);
  }

  kill() {
    this.kills += 1;
    this.exit(0);
  }

  emitData(data: string) {
    for (const listener of this.dataListeners) listener(data);
  }

  exit(exitCode: number, signal?: number) {
    for (const listener of this.exitListeners) {
      listener({ exitCode, signal });
    }
  }
}

const scope = { workspaceKey: "/workspace", chatScope: "chat-1" };

function createManager(
  options: {
    now?: () => number;
    idleTtlMs?: number;
    maxSessions?: number;
    maxOutputChars?: number;
    maxReadChars?: number;
    platform?: NodeJS.Platform;
    shell?: string;
  } = {},
) {
  const pty = new FakePty();
  const spawn = vi.fn<PtyFactory>(() => pty);
  const manager = new PtySessionManager({
    ptyFactory: spawn,
    platform: "linux",
    shell: "/bin/zsh",
    baseEnv: {
      PATH: "/usr/bin",
      SHELL: "/bin/zsh",
      PUBLIC_VALUE: "visible",
      SECRET_VALUE: "not-for-pty",
      CUSTOM_SECRET: "not-for-pty",
      OPENAI_API_KEY: "not-for-pty",
      GITHUB_TOKEN: "not-for-pty",
      AWS_SECRET_ACCESS_KEY: "not-for-pty",
      SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
      GIT_ASKPASS: "/tmp/git-askpass",
      SSH_ASKPASS: "/tmp/ssh-askpass",
      SUDO_ASKPASS: "/tmp/sudo-askpass",
      ssh_askpass: "/tmp/lowercase-ssh-askpass",
      CONTINUE_SECRET_ENV_NAMES: "SECRET_VALUE,CUSTOM_SECRET",
    },
    ...options,
  });
  return { manager, pty, spawn };
}

describe("PtySessionManager", () => {
  it("starts a login shell with a scrubbed environment and retains bounded output", () => {
    const { manager, pty, spawn } = createManager({ maxOutputChars: 5 });
    const started = manager.start({
      scope,
      cwd: "/workspace",
      cols: 120,
      rows: 40,
    });
    expect(spawn).toHaveBeenCalledWith(
      "/bin/zsh",
      ["-l"],
      expect.objectContaining({
        cwd: "/workspace",
        cols: 120,
        rows: 40,
        name: "xterm-256color",
        env: expect.objectContaining({
          PATH: "/usr/bin",
          PUBLIC_VALUE: "visible",
          TERM: "xterm-256color",
        }),
      }),
    );
    const options = spawn.mock.calls[0]?.[2];
    expect(options?.env.SECRET_VALUE).toBeUndefined();
    expect(options?.env.CUSTOM_SECRET).toBeUndefined();
    expect(options?.env.OPENAI_API_KEY).toBeUndefined();
    expect(options?.env.GITHUB_TOKEN).toBeUndefined();
    expect(options?.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(options?.env.CONTINUE_SECRET_ENV_NAMES).toBeUndefined();
    expect(options?.env.SSH_AUTH_SOCK).toBe("/tmp/ssh-agent.sock");
    expect(options?.env.GIT_ASKPASS).toBeUndefined();
    expect(options?.env.SSH_ASKPASS).toBeUndefined();
    expect(options?.env.SUDO_ASKPASS).toBeUndefined();
    expect(options?.env.ssh_askpass).toBeUndefined();

    pty.emitData("hello world");
    const result = manager.read({
      scope,
      sessionId: started.sessionId,
      offset: 0,
    });
    expect(result.output).toBe("world");
    expect(result.truncated).toBe(true);
    expect(result.nextOffset).toBe(11);
  });

  it("keeps sessions isolated by workspace and chat", () => {
    const { manager } = createManager();
    const started = manager.start({ scope, cwd: "/workspace" });
    expect(() =>
      manager.read({
        scope: { workspaceKey: "/workspace", chatScope: "another-chat" },
        sessionId: started.sessionId,
      }),
    ).toThrow(/different workspace or chat/);
  });

  it("writes input, resizes and interrupts without killing the shell", () => {
    const { manager, pty } = createManager();
    const started = manager.start({ scope, cwd: "/workspace" });

    manager.write({
      scope,
      sessionId: started.sessionId,
      input: "print(2 + 2)\n",
    });
    manager.resize({
      scope,
      sessionId: started.sessionId,
      cols: 120,
      rows: 40,
    });
    manager.interrupt({ scope, sessionId: started.sessionId });

    expect(pty.writes).toEqual(["print(2 + 2)\n", "\u0003"]);
    expect(pty.resizes).toEqual([[120, 40]]);
    expect(pty.kills).toBe(0);
  });

  it("blocks known credential prompts and credential-shaped input", () => {
    const { manager, pty } = createManager();
    const started = manager.start({ scope, cwd: "/workspace" });
    pty.emitData("[sudo] password for user:\nWaiting for authentication...\n");
    expect(() =>
      manager.write({
        scope,
        sessionId: started.sessionId,
        input: "not-a-real-password\n",
      }),
    ).toThrow(/Do not answer credential prompts/);
    expect(() =>
      manager.write({
        scope,
        sessionId: started.sessionId,
        input: "API_KEY=not-a-real-key\n",
      }),
    ).toThrow(/looks like a credential/);
    expect(() =>
      manager.write({
        scope,
        sessionId: started.sessionId,
        input: "OPENAI_API_KEY=not-a-real-key\n",
      }),
    ).toThrow(/looks like a credential/);
    expect(pty.writes).toEqual([]);
    manager.interrupt({ scope, sessionId: started.sessionId });
    manager.write({
      scope,
      sessionId: started.sessionId,
      input: "echo after-interrupt\n",
    });
    expect(pty.writes).toEqual(["\u0003", "echo after-interrupt\n"]);
  });

  it("reports the top-level shell exit without inferring command completion", () => {
    const { manager, pty } = createManager();
    const started = manager.start({ scope, cwd: "/workspace" });
    pty.exit(7, 9);
    const result = manager.read({ scope, sessionId: started.sessionId });
    expect(result.status).toBe("exited");
    expect(result.exitCode).toBe(7);
    expect(result.signal).toBe(9);
    expect(() =>
      manager.write({
        scope,
        sessionId: started.sessionId,
        input: "echo ignored\n",
      }),
    ).toThrow(/shell has exited/);
  });

  it("enforces dimension limits, idle expiry and explicit close", () => {
    let now = 0;
    const { manager, pty } = createManager({
      now: () => now,
      idleTtlMs: 100,
    });
    const started = manager.start({ scope, cwd: "/workspace" });
    expect(() =>
      manager.resize({
        scope,
        sessionId: started.sessionId,
        cols: 1,
        rows: 30,
      }),
    ).toThrow(/columns must be an integer/);

    now = 101;
    expect(() => manager.read({ scope, sessionId: started.sessionId })).toThrow(
      /not found/,
    );
    expect(pty.kills).toBe(1);

    const next = manager.start({ scope, cwd: "/workspace" });
    manager.close({ scope, sessionId: next.sessionId });
    expect(pty.kills).toBe(2);
    expect(manager.sessionCount).toBe(0);
  });

  it("rejects a workspace command blocked by the shared terminal policy", () => {
    const { manager, pty } = createManager();
    const started = manager.start({ scope, cwd: "/workspace" });
    expect(() =>
      manager.write({
        scope,
        sessionId: started.sessionId,
        input: "sudo apt-get update\n",
      }),
    ).toThrow(/terminal command security policy/);
    expect(pty.writes).toEqual([]);
  });

  it("expires idle PTY processes without another tool call", () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const { manager, pty } = createManager({
        now: () => now,
        idleTtlMs: 1_000,
      });
      manager.start({ scope, cwd: "/workspace" });
      now = 1_001;

      vi.advanceTimersByTime(1_000);

      expect(pty.kills).toBe(1);
      expect(manager.sessionCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not evict live sessions when the session cap is reached", () => {
    const { manager } = createManager({ maxSessions: 1 });
    manager.start({ scope, cwd: "/workspace" });
    expect(() => manager.start({ scope, cwd: "/workspace" })).toThrow(
      /session limit reached/,
    );
  });

  it("does not let line-editing control characters hide a blocked command", () => {
    const { manager, pty } = createManager();
    const started = manager.start({ scope, cwd: "/workspace" });
    expect(() =>
      manager.write({
        scope,
        sessionId: started.sessionId,
        input: "echo safe\u0015sudo apt-get update\n",
      }),
    ).toThrow(/terminal command security policy/);
    expect(pty.writes).toEqual([]);
    expect(() =>
      manager.write({
        scope,
        sessionId: started.sessionId,
        input: "echo harmless\u001b[A\n",
      }),
    ).toThrow(/unsupported control characters or escape sequences/);
  });

  it("treats terminal output as activity for idle expiry", () => {
    let now = 0;
    const { manager, pty } = createManager({ now: () => now, idleTtlMs: 100 });
    const started = manager.start({ scope, cwd: "/workspace" });
    now = 90;
    pty.emitData("still working");
    now = 150;
    const result = manager.read({ scope, sessionId: started.sessionId });
    expect(result.output).toContain("still working");
    expect(pty.kills).toBe(0);
  });

  it("reclaims exited sessions before enforcing the session cap", () => {
    const { manager, pty } = createManager({ maxSessions: 1 });
    manager.start({ scope, cwd: "/workspace" });
    pty.exit(0);
    const next = manager.start({ scope, cwd: "/workspace" });
    expect(next.status).toBe("running");
    expect(manager.sessionCount).toBe(1);
  });

  it("uses PowerShell by default on Windows and handles cmd.exe Enter", () => {
    const powershell = new FakePty();
    const powershellSpawn = vi.fn<PtyFactory>(() => powershell);
    const powershellManager = new PtySessionManager({
      ptyFactory: powershellSpawn,
      platform: "win32",
      baseEnv: { Path: "C:\\Windows\\System32" },
    });
    const powershellSession = powershellManager.start({
      scope,
      cwd: "C:\\workspace",
    });
    expect(powershellSpawn).toHaveBeenCalledWith(
      "powershell.exe",
      ["-NoLogo", "-NoExit"],
      expect.objectContaining({ cwd: "C:\\workspace" }),
    );
    powershellManager.close({
      scope,
      sessionId: powershellSession.sessionId,
    });

    const commandPrompt = new FakePty();
    const commandPromptSpawn = vi.fn<PtyFactory>(() => commandPrompt);
    const commandPromptManager = new PtySessionManager({
      ptyFactory: commandPromptSpawn,
      platform: "win32",
      shell: "cmd.exe",
      baseEnv: { Path: "C:\\Windows\\System32" },
    });
    const commandPromptSession = commandPromptManager.start({
      scope,
      cwd: "C:\\workspace",
    });
    commandPromptManager.write({
      scope,
      sessionId: commandPromptSession.sessionId,
      input: "echo windows\n",
    });
    expect(commandPrompt.writes).toEqual(["echo windows\r"]);
    commandPromptManager.close({
      scope,
      sessionId: commandPromptSession.sessionId,
    });
  });

  it("does not pass PowerShell flags to other Windows shells", () => {
    const { manager, spawn } = createManager({
      platform: "win32",
      shell: "C:\\Program Files\\Git\\bin\\bash.exe",
    });
    manager.start({ scope, cwd: "C:\\workspace" });
    expect(spawn.mock.calls[0]?.[1]).toEqual([]);
  });
});
