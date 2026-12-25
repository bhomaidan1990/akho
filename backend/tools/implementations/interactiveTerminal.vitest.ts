import { beforeEach, describe, expect, it, vi } from "vitest";

const mockedManager = vi.hoisted(() => ({
  start: vi.fn(),
  write: vi.fn(),
  read: vi.fn(),
  resize: vi.fn(),
  interrupt: vi.fn(),
  close: vi.fn(),
  closeAllSessions: vi.fn(),
}));

vi.mock("../terminalSessions/ptySessionManager", () => ({
  PtySessionManager: class {
    start = mockedManager.start;
    write = mockedManager.write;
    read = mockedManager.read;
    resize = mockedManager.resize;
    interrupt = mockedManager.interrupt;
    close = mockedManager.close;
    closeAllSessions = mockedManager.closeAllSessions;
  },
}));

import { interactiveTerminalImpl } from "./interactiveTerminal";

const result = {
  sessionId: "pty-session-1",
  status: "running",
  shell: "/bin/bash",
  cwd: "/workspace",
  pid: 1234,
  cols: 100,
  rows: 30,
  exitCode: null,
  signal: null,
  output: "ready",
  nextOffset: 5,
  truncated: false,
  hasMore: false,
};

function makeExtras(
  remoteName = "",
  workspaceDirs: string[] = ["file:///workspace"],
) {
  return {
    sessionId: "chat-session-1",
    ide: {
      getIdeInfo: vi.fn(async () => ({ remoteName })),
      getWorkspaceDirs: vi.fn(async () => workspaceDirs),
    },
  } as any;
}

describe("interactiveTerminalImpl", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedManager.start.mockReturnValue(result);
    mockedManager.write.mockReturnValue(result);
    mockedManager.read.mockReturnValue(result);
    mockedManager.resize.mockReturnValue(result);
    mockedManager.interrupt.mockReturnValue(result);
  });

  it("starts a local PTY in the workspace with the requested size", async () => {
    const extras = makeExtras();
    const output = await interactiveTerminalImpl(
      { action: "start", cols: 120, rows: 40 },
      extras,
    );

    expect(mockedManager.start).toHaveBeenCalledWith({
      scope: {
        workspaceKey: "file:///workspace",
        chatScope: "chat-session-1",
      },
      cwd: "/workspace",
      cols: 120,
      rows: 40,
    });
    expect(output[0].content).toContain("session_id: pty-session-1");
    expect(output[0].content).toContain("status: running");
  });

  it("refuses a remote IDE before resolving workspace directories", async () => {
    const extras = makeExtras("ssh");

    await expect(
      interactiveTerminalImpl({ action: "start" }, extras),
    ).rejects.toThrow(/available only for local workspaces/);

    expect(extras.ide.getWorkspaceDirs).not.toHaveBeenCalled();
    expect(mockedManager.start).not.toHaveBeenCalled();
  });

  it("refuses remote workspace URIs even when the IDE reports local", async () => {
    const extras = makeExtras("", [
      "vscode-remote://ssh-remote+host/home/user/project",
    ]);

    await expect(
      interactiveTerminalImpl({ action: "start" }, extras),
    ).rejects.toThrow(/available only for local workspaces/);

    expect(mockedManager.start).not.toHaveBeenCalled();
  });

  it("routes writes to the scoped session", async () => {
    const extras = makeExtras();

    await interactiveTerminalImpl(
      {
        action: "write",
        session_id: "pty-session-1",
        input: "print(2 + 2)\n",
      },
      extras,
    );

    expect(mockedManager.write).toHaveBeenCalledWith({
      scope: {
        workspaceKey: "file:///workspace",
        chatScope: "chat-session-1",
      },
      sessionId: "pty-session-1",
      input: "print(2 + 2)\n",
    });
  });

  it("supports bounded reads using the returned output offset", async () => {
    const extras = makeExtras();

    await interactiveTerminalImpl(
      { action: "read", session_id: "pty-session-1", offset: 5 },
      extras,
    );

    expect(mockedManager.read).toHaveBeenCalledWith({
      scope: {
        workspaceKey: "file:///workspace",
        chatScope: "chat-session-1",
      },
      sessionId: "pty-session-1",
      offset: 5,
    });
  });

  it("routes resize and interrupt to the same scoped session", async () => {
    const extras = makeExtras();

    await interactiveTerminalImpl(
      {
        action: "resize",
        session_id: "pty-session-1",
        cols: 140,
        rows: 50,
      },
      extras,
    );
    await interactiveTerminalImpl(
      { action: "interrupt", session_id: "pty-session-1" },
      extras,
    );

    expect(mockedManager.resize).toHaveBeenCalledWith({
      scope: {
        workspaceKey: "file:///workspace",
        chatScope: "chat-session-1",
      },
      sessionId: "pty-session-1",
      cols: 140,
      rows: 50,
    });
    expect(mockedManager.interrupt).toHaveBeenCalledWith({
      scope: {
        workspaceKey: "file:///workspace",
        chatScope: "chat-session-1",
      },
      sessionId: "pty-session-1",
    });
  });

  it("closes the session and rejects malformed actions", async () => {
    const extras = makeExtras();

    const output = await interactiveTerminalImpl(
      { action: "close", session_id: "pty-session-1" },
      extras,
    );
    expect(mockedManager.close).toHaveBeenCalledWith({
      scope: {
        workspaceKey: "file:///workspace",
        chatScope: "chat-session-1",
      },
      sessionId: "pty-session-1",
    });
    expect(output[0].content).toContain("status: closed");

    await expect(
      interactiveTerminalImpl(
        { action: "start", session_id: "unexpected" },
        extras,
      ),
    ).rejects.toThrow(/must not include session_id/);
    await expect(
      interactiveTerminalImpl({ action: "unknown" }, extras),
    ).rejects.toThrow(/must be one of/);
  });
});
