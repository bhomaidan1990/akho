import * as fs from "fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContextItem, Session, ToolCall, ToolStatus } from "..";
import { getToolJournalFolderPath, getToolJournalPath } from "./paths";
import {
  deleteToolJournal,
  readInterruptedOperations,
  readToolJournal,
  recordOperation,
  settleToolJournal,
  summarizeToolFailures,
} from "./toolJournal";

const call = (id: string, name = "run_terminal_command"): ToolCall => ({
  id,
  type: "function",
  function: { name, arguments: "{}" },
});
const item = { name: "Terminal", description: "", content: "OUTPUT" };
const ok = async (): Promise<{
  contextItems: ContextItem[];
  errorMessage?: string;
}> => ({ contextItems: [item] });
const shell = { effect: "side-effecting" as const };
const session = (states: Record<string, ToolStatus>): Session => ({
  sessionId: "s",
  title: "",
  workspaceDirectory: "",
  history: [
    {
      message: { role: "assistant", content: "" },
      contextItems: [],
      toolCallStates: Object.entries(states).map(([toolCallId, status]) => ({
        toolCallId,
        status,
        toolCall: call(toolCallId),
        parsedArgs: {},
      })),
    },
  ],
});

afterEach(() => deleteToolJournal());

describe("tool journal", () => {
  it("records a call before it runs and its result after it", async () => {
    await recordOperation("s", call("1"), { ...shell, taskId: "t" }, () => {
      expect(readToolJournal("s")).toEqual([
        {
          toolCallId: "1",
          toolName: "run_terminal_command",
          effect: "side-effecting",
          taskId: "t",
          startedAt: expect.any(Number),
        },
      ]);
      return ok();
    });
    expect(readToolJournal("s")[0]).toMatchObject({
      endedAt: expect.any(Number),
      contextItems: [item],
    });
  });

  it("does not run a side-effecting tool that cannot be recorded", async () => {
    fs.writeFileSync(getToolJournalFolderPath(), "");
    const run = vi.fn(ok);
    const denied = await recordOperation("s", call("1"), shell, run);
    expect(run).not.toHaveBeenCalled();
    expect(denied.errorMessage).toContain("was not run");
    const read = await recordOperation(
      "s",
      call("2", "ls"),
      { effect: "read-only" },
      run,
    );
    expect(read.contextItems).toEqual([item]);
  });

  it("keeps the result of a tool whose end cannot be recorded", async () => {
    const result = await recordOperation("s", call("1"), shell, async () => {
      fs.rmSync(getToolJournalPath("s"));
      fs.mkdirSync(getToolJournalPath("s"));
      return ok();
    });
    expect(result.contextItems).toEqual([item]);
  });

  it("starts over when the same call runs again", async () => {
    await recordOperation("s", call("1"), shell, ok);
    await recordOperation("s", call("1"), shell, async () => {
      expect(readToolJournal("s")[0].endedAt).toBeUndefined();
      return ok();
    });
  });

  it("waits for a call that is still running after a reload", async () => {
    let finish = () => {};
    const run = recordOperation("s", call("1"), shell, async () => {
      await new Promise<void>((resolve) => (finish = resolve));
      return ok();
    });
    const read = readInterruptedOperations("s");
    finish();
    await run;
    expect((await read)[0].contextItems).toEqual([item]);
  });

  it("ignores a line cut off by a crash and keeps later ones", async () => {
    await recordOperation("s", call("1"), shell, ok);
    fs.appendFileSync(getToolJournalPath("s"), '\n{"toolCallId":"2","sta');
    await recordOperation("s", call("3"), shell, ok);
    expect(readToolJournal("s")).toMatchObject([
      { toolCallId: "1", effect: "side-effecting" },
      { toolCallId: "3", effect: "side-effecting" },
    ]);
  });

  it("drops only the calls whose outcome is in the saved chat", async () => {
    for (const id of ["1", "2", "3"]) {
      await recordOperation("s", call(id), shell, ok);
    }
    settleToolJournal(session({ "1": "done", "2": "calling" }));
    expect(readToolJournal("s").map((o) => o.toolCallId)).toEqual(["2", "3"]);
    expect(readToolJournal("s")[0].contextItems).toEqual([item]);
    settleToolJournal(session({ "2": "errored", "3": "canceled" }));
    expect(fs.existsSync(getToolJournalPath("s"))).toBe(false);
  });

  it("refuses a session id that leaves the journal folder", () => {
    expect(() => readToolJournal("../sessions/s")).toThrow();
  });

  it("records the MCP error classification code without arguments or secrets", async () => {
    await recordOperation(
      "s",
      call("1", "inventory_create"),
      shell,
      async () => ({
        contextItems: [],
        errorMessage: "timed out",
        mcpError: {
          code: "SIDE_EFFECT_UNKNOWN",
          serverId: "inventory",
          toolName: "create_item",
          retrySafe: false,
          sideEffectUnknown: true,
        },
      }),
    );
    const [operation] = readToolJournal("s");
    expect(operation.mcpError).toEqual({
      code: "SIDE_EFFECT_UNKNOWN",
      serverId: "inventory",
      toolName: "create_item",
      retrySafe: false,
      sideEffectUnknown: true,
    });
    const raw = fs.readFileSync(getToolJournalPath("s"), "utf8");
    expect(raw).not.toContain("sk-");
  });

  it("summarizes MCP failures and tolerates old entries without a code", async () => {
    await recordOperation("s", call("1"), shell, ok);
    const summary = summarizeToolFailures([
      ...readToolJournal("s"),
      {
        toolCallId: "2",
        toolName: "inventory_create",
        effect: "side-effecting",
        startedAt: 1,
        errorMessage: "timed out",
        mcpError: {
          code: "SIDE_EFFECT_UNKNOWN",
          serverId: "inventory",
          toolName: "create_item",
          retrySafe: false,
          sideEffectUnknown: true,
        },
      },
      {
        toolCallId: "3",
        toolName: "github_search",
        effect: "side-effecting",
        startedAt: 2,
        errorMessage: "rate limit",
        mcpError: {
          code: "RATE_LIMITED",
          serverId: "github",
          toolName: "search",
          retrySafe: true,
          sideEffectUnknown: false,
        },
      },
    ]);
    expect(summary).toEqual({
      total: 3,
      failures: 2,
      byCode: { SIDE_EFFECT_UNKNOWN: 1, RATE_LIMITED: 1 },
      byServer: { inventory: 1, github: 1 },
      byTool: { "inventory/create_item": 1, "github/search": 1 },
      retrySafe: 1,
      retryUnsafe: 1,
      sideEffectUnknown: 1,
    });
  });
});
