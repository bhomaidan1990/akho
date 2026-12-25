import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { terminalSessionTool } from "../definitions/terminalSession";
import { terminalSessionImpl, terminalSessionManager } from "./terminalSession";
import { callTool } from "../callTool";
import { terminalSessionTool as sharedTerminalSessionTool } from "@continuedev/shared/tools/definitions/terminalSession";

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

  it("lists zero sessions without creating one", async () => {
    const before = terminalSessionManager.sessionCount;
    const listed = await terminalSessionImpl(
      { action: "list" },
      extras("local", "chat-list-empty"),
    );
    expect(listed[0].content).toContain("sessions: 0");
    expect(listed[0].content).toContain("No active terminal sessions");
    expect(terminalSessionManager.sessionCount).toBe(before);
  });

  it("lists a session after run, scoped to the chat, without output", async () => {
    const first = await terminalSessionImpl(
      { action: "run", command: "echo list-secret-output" },
      extras("local", "chat-list"),
    );
    const sessionId = /session_id: (\S+)/.exec(first[0].content)?.[1];
    expect(sessionId).toBeTruthy();

    const before = terminalSessionManager.sessionCount;
    const listed = await terminalSessionImpl(
      { action: "list" },
      extras("local", "chat-list"),
    );
    expect(listed[0].content).toContain("sessions: 1");
    expect(listed[0].content).toContain(`session_id: ${sessionId}`);
    expect(listed[0].content).toContain("status: completed");
    expect(listed[0].content).toContain(`cwd: ${dir}`);
    expect(listed[0].content).toContain("echo list-secret-output");
    // Discovery must not dump captured output or create a session.
    expect(listed[0].content).not.toContain("output:");
    expect(terminalSessionManager.sessionCount).toBe(before);

    const otherChat = await terminalSessionImpl(
      { action: "list" },
      extras("local", "chat-list-other"),
    );
    expect(otherChat[0].content).toContain("sessions: 0");

    await terminalSessionImpl(
      { action: "close", session_id: sessionId },
      extras("local", "chat-list"),
    );
    const afterClose = await terminalSessionImpl(
      { action: "list" },
      extras("local", "chat-list"),
    );
    expect(afterClose[0].content).toContain("sessions: 0");
  });

  it("invalid action and run without command stay recoverable and mention list", async () => {
    await expect(
      terminalSessionImpl({ action: "bogus" }, extras()),
    ).rejects.toThrow(/"list"/);
    await expect(
      terminalSessionImpl({ action: "run" }, extras()),
    ).rejects.toThrow(/requires a command/);
    await expect(
      terminalSessionImpl({ action: "run" }, extras()),
    ).rejects.toThrow(/Nothing was executed/);
  });

  it("schema advertises list and required fields per action", () => {
    const params = terminalSessionTool.function.parameters as any;
    expect(params.properties.action.enum).toEqual([
      "run",
      "poll",
      "interrupt",
      "close",
      "list",
    ]);
    expect(params.properties.command.description).toContain(
      "Required for action=run",
    );
    expect(params.properties.session_id.description).toContain(
      "Required for poll, interrupt, and close",
    );
    expect(terminalSessionTool.function.description).toContain("- list:");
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

describe("terminal_session not-found recovery and loop breaker", () => {
  it("not-found error lists active ids or none, with list/run recovery", async () => {
    const empty = (await terminalSessionImpl(
      { action: "poll", session_id: "session_1" },
      extras("local", "chat-notfound-empty"),
    ).catch((e: Error) => e)) as Error;
    expect(empty.message).toContain("not found");
    expect(empty.message).toContain("No active terminal sessions");
    expect(empty.message).toContain('action "list"');
    expect(empty.message).toContain("without a session_id");
    expect(empty.message).toContain("Do not invent");

    const first = await terminalSessionImpl(
      { action: "run", command: "echo alive" },
      extras("local", "chat-notfound-active"),
    );
    const realId = /session_id: (\S+)/.exec(first[0].content)?.[1];
    const wrong = (await terminalSessionImpl(
      { action: "poll", session_id: "session_1" },
      extras("local", "chat-notfound-active"),
    ).catch((e: Error) => e)) as Error;
    expect(wrong.message).toContain(realId);
    await terminalSessionImpl(
      { action: "close", session_id: realId },
      extras("local", "chat-notfound-active"),
    );
  });

  it("empty session_id is validation with recovery guidance", async () => {
    const error = (await terminalSessionImpl(
      { action: "poll", session_id: "" },
      extras("local", "chat-empty-id"),
    ).catch((e: Error) => e)) as Error;
    expect(error.message).toContain("requires session_id");
    expect(error.message).toContain('{"action":"list"}');
    expect(error.message).toContain("Do not invent");
  });

  it("blocks third identical built-in failure before execution, corrected call and success reset", async () => {
    const pollSpy = vi.spyOn(terminalSessionManager, "poll");
    const sessionId = `chat-loop-${Date.now()}`;
    const toolExtras = {
      ...extras("local", sessionId),
      tool: sharedTerminalSessionTool,
      config: { tools: [sharedTerminalSessionTool] },
    } as any;
    const call = (args: any, id: string) =>
      callTool(
        sharedTerminalSessionTool as any,
        {
          id,
          type: "function",
          function: {
            name: "terminal_session",
            arguments: JSON.stringify(args),
          },
        } as any,
        toolExtras,
      );
    try {
      const bad = { action: "poll", session_id: "session_1" };
      const first = await call(bad, "loop-1");
      expect(first.errorMessage).toContain("not found");
      const second = await call(bad, "loop-2");
      expect(second.errorMessage).toContain("second identical");
      expect(pollSpy).toHaveBeenCalledTimes(2);
      const third = await call(bad, "loop-3");
      expect(third.errorMessage).toContain("Blocked repeated");
      expect(third.errorMessage).toContain("terminal_session");
      // Blocked before execution: manager not reached a third time.
      expect(pollSpy).toHaveBeenCalledTimes(2);
      const fourth = await call(bad, "loop-4");
      expect(fourth.errorMessage).toContain("Blocked repeated");
      expect(pollSpy).toHaveBeenCalledTimes(2);
      // Corrected call is allowed and its success resets the guard.
      const listed = await call({ action: "list" }, "loop-5");
      expect(listed.errorMessage).toBeUndefined();
      const again = await call(bad, "loop-6");
      expect(again.errorMessage).toContain("not found");
      expect(again.errorMessage).not.toContain("Blocked repeated");
      expect(pollSpy).toHaveBeenCalledTimes(3);
    } finally {
      pollSpy.mockRestore();
    }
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

  it("list is permission-free, disabled stays disabled", () => {
    expect(evaluate("allowedWithPermission", { action: "list" })).toBe(
      "allowedWithoutPermission",
    );
    expect(evaluate("disabled", { action: "list" })).toBe("disabled");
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
