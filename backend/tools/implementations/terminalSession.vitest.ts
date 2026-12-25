import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { terminalSessionTool } from "../definitions/terminalSession";
import { terminalSessionImpl, terminalSessionManager } from "./terminalSession";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-session-impl-"));
fs.mkdirSync(path.join(dir, "sub"));

function extras(remoteName = "local", sessionId = "chat-430"): any {
  return {
    ide: {
      getIdeInfo: async () => ({ remoteName }),
      getWorkspaceDirs: async () => [`file://${dir}`],
      runCommand: vi.fn(async () => {}),
    },
    toolCallId: "test-430",
    sessionId,
  };
}

afterAll(() => {
  terminalSessionManager.closeAllSessions();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("terminalSessionImpl", () => {
  it("runs, persists cwd, polls, and closes through the tool surface", async () => {
    const first = await terminalSessionImpl(
      { action: "run", command: "cd sub && export VIA430=yes" },
      extras(),
    );
    const sessionId = /session_id: (\S+)/.exec(first[0].content)?.[1];
    expect(sessionId).toBeTruthy();
    expect(first[0].content).toContain(`cwd: ${path.join(dir, "sub")}`);

    const second = await terminalSessionImpl(
      {
        action: "run",
        session_id: sessionId,
        command: "pwd; echo via=$VIA430",
      },
      extras(),
    );
    expect(second[0].content).toContain(path.join(dir, "sub"));
    expect(second[0].content).toContain("via=yes");

    const poll = await terminalSessionImpl(
      { action: "poll", session_id: sessionId, offset: 0 },
      extras(),
    );
    expect(poll[0].content).toContain("status: completed");

    const closed = await terminalSessionImpl(
      { action: "close", session_id: sessionId },
      extras(),
    );
    expect(closed[0].content).toContain("status: closed");
  });

  it("refuses remote workspaces and never runs locally or via runCommand", async () => {
    const remoteExtras = extras("ssh-remote");
    await expect(
      terminalSessionImpl({ action: "run", command: "pwd" }, remoteExtras),
    ).rejects.toThrow(/refused for remote workspaces/);
    expect(remoteExtras.ide.runCommand).not.toHaveBeenCalled();
  });

  it("rejects unknown actions and missing session_id", async () => {
    await expect(
      terminalSessionImpl({ action: "bogus" }, extras()),
    ).rejects.toThrow(/action to be one of/);
    await expect(
      terminalSessionImpl({ action: "bogus" }, extras()),
    ).rejects.toThrow(/Nothing was executed/);
    await expect(
      terminalSessionImpl({ action: "poll" }, extras()),
    ).rejects.toThrow(/requires session_id/);
  });

  it("recovers case, synonyms, missing action and camelCase sessionId", async () => {
    const first = await terminalSessionImpl(
      { action: " Execute ", command: "echo recovered" },
      extras("local", "chat-recover"),
    );
    expect(first[0].content).toContain("recovered");
    const sessionId = /session_id: (\S+)/.exec(first[0].content)?.[1];
    const poll = await terminalSessionImpl(
      { sessionId, offset: 0 },
      extras("local", "chat-recover"),
    );
    expect(poll[0].content).toContain("status: completed");
    const inferred = await terminalSessionImpl(
      { cmd: "echo inferred" },
      extras("local", "chat-recover"),
    );
    expect(inferred[0].content).toContain("inferred");
    await terminalSessionImpl(
      { action: "close", session_id: sessionId },
      extras("local", "chat-recover"),
    );
  });
});

describe("terminalSessionTool.evaluateToolCallPolicy", () => {
  const evaluate = terminalSessionTool.evaluateToolCallPolicy!;

  it("evaluates every run command with terminal security", () => {
    expect(
      evaluate("allowedWithoutPermission", {
        action: "run",
        command: "rm -rf /",
      }),
    ).toBe("disabled");
    expect(
      evaluate("allowedWithPermission", {
        action: "run",
        command: "curl http://example.com",
      }),
    ).toBe("allowedWithPermission");
  });

  it("poll is permission-free, disabled stays disabled", () => {
    expect(evaluate("allowedWithPermission", { action: "poll" })).toBe(
      "allowedWithoutPermission",
    );
    expect(evaluate("disabled", { action: "poll" })).toBe("disabled");
    expect(evaluate("disabled", { action: "interrupt" })).toBe("disabled");
  });

  it("policy uses the normalized action, so synonyms cannot bypass security", () => {
    expect(
      evaluate("allowedWithoutPermission", {
        action: "execute",
        command: "rm -rf /",
      }),
    ).toBe("disabled");
    expect(evaluate("allowedWithoutPermission", { command: "rm -rf /" })).toBe(
      "disabled",
    );
    expect(evaluate("allowedWithPermission", { action: "status" })).toBe(
      "allowedWithoutPermission",
    );
  });
});
