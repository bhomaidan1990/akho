import { ContextItem, PlanTask } from "@continuedev/shared";
import { serializeTool } from "@continuedev/shared/tools";
import {
  lsTool,
  runTerminalCommandTool,
  updatePlanTool,
} from "@continuedev/shared/tools/definitions";
import { describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { createMockStore, getEmptyRootState } from "../../util/test/mockStore";
import { setPlan } from "../slices/sessionSlice";
import { RootState } from "../store";
import { callToolById } from "./callToolById";
import { cancelStream } from "./cancelStream";
import { cancelToolCallThunk } from "./cancelToolCall";
import { streamResponseThunk } from "./streamResponse";

const CHECK = "npm test";
const BASELINE = "a".repeat(40);
const LATER = "b".repeat(40);
const complete = (...ids: string[]) => ({
  name: "update_plan",
  args: {
    task_updates: ids.map((task_id) => ({ task_id, status: "completed" })),
  },
});
const terminal = (exitCode?: number | null): ContextItem => ({
  name: "Terminal",
  description: "",
  content: "CHECK OUTPUT",
  status: "Command completed",
  exitCode,
});

function setup({
  turns,
  exitCodes = [],
  approve = true,
  attempts,
}: {
  turns: (turn: number) => { name: string; args: unknown }[];
  exitCodes?: (number | null | undefined)[];
  approve?: boolean;
  attempts?: number;
}) {
  const state = getEmptyRootState();
  const task = (id: string, check?: PlanTask["check"]): PlanTask => ({
    id,
    title: `Task ${id}`,
    description: "Do it",
    files: [],
    status: "pending",
    check,
  });
  const check = { command: CHECK, exitCode: 0 };
  state.session.mode = "agent";
  state.session.plan = {
    id: "plan",
    title: "Plan",
    objective: "O",
    summary: "S",
    tasks: [task("a", check), task("b", check), task("free")],
    risks: [],
    testStrategy: [],
    status: "approved",
    createdAt: 1,
    updatedAt: 1,
    checkBaseline: BASELINE,
  };
  state.config.config.selectedModelByRole.chat = {
    title: "Model",
    model: "claude-3-5-sonnet",
    provider: "anthropic",
    underlyingProviderName: "anthropic",
  };
  state.config.config.ui = { planCheckAttempts: attempts };
  state.config.config.tools = [
    runTerminalCommandTool,
    updatePlanTool,
    lsTool,
  ].map(serializeTool);
  if (approve) {
    state.ui.permissionRules = [
      {
        id: "rule",
        toolName: "run_terminal_command",
        decision: "allow",
        argPattern: CHECK,
        createdAt: 1,
      },
    ];
  }
  const messenger = new MockIdeMessenger();
  const commands: string[] = [];
  messenger.responseHandlers["llm/compileChat"] = async ({ messages }) => ({
    compiledChatMessages: messages,
    didPrune: false,
    contextPercentage: 0,
  });
  messenger.responseHandlers["tools/call"] = async ({ toolCall }) => {
    if (toolCall.function.name !== "run_terminal_command") {
      return { contextItems: [{ ...terminal(), name: "ls" }] };
    }
    commands.push(JSON.parse(toolCall.function.arguments).command);
    return {
      contextItems: [terminal(exitCodes[commands.length - 1])],
    };
  };
  let turn = 0;
  messenger.llmStreamChat = async function* () {
    const calls = turn < 20 ? turns(turn++) : [];
    yield [{ role: "assistant", content: "All tests pass. DONE" }];
    if (calls.length === 0) return undefined;
    yield [
      {
        role: "assistant",
        content: "",
        toolCalls: calls.map(({ name, args }, index) => ({
          id: `call-${turn}-${index}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        })),
      },
    ];
    return undefined;
  };
  const store = createMockStore(state, messenger);
  const get = () => store.getState() as RootState;
  return {
    commands,
    dispatch: store.dispatch as any,
    messenger,
    run: () =>
      store.dispatch(
        streamResponseThunk({
          editorState: {
            type: "doc",
            content: [
              { type: "paragraph", content: [{ type: "text", text: "Go" }] },
            ],
          },
          modifiers: { useCodebase: false, noContext: true },
        }) as any,
      ),
    session: () => get().session,
    task: (id: string) =>
      get().session.plan!.tasks.find((task) => task.id === id)!,
    calls: () =>
      get().session.history.flatMap((item) => item.toolCallStates ?? []),
    turns: () => turn,
  };
}

describe("plan checks", () => {
  it.each([
    [undefined, 3],
    [1, 1],
  ])(
    "blocks the task and stops a model that keeps claiming success (setting %s)",
    async (attempts, expected) => {
      const test = setup({
        turns: () => [complete("a")],
        exitCodes: Array(20).fill(1),
        attempts,
      });
      await test.run();
      expect(test.commands).toEqual(Array(expected).fill(CHECK));
      expect(test.turns()).toBe(expected);
      expect(test.task("a")).toMatchObject({
        status: "blocked",
        checkResult: { passed: false, failedAttempts: expected },
      });
      expect(test.session().isStreaming).toBe(false);
      expect(test.calls().at(-1)?.status).toBe("errored");

      await test.run();
      expect(test.commands).toHaveLength(expected);
      expect(test.turns()).toBe(expected + 1);
      expect(test.task("a").status).toBe("blocked");
    },
  );

  it("returns the output of a failed check and completes the task when it passes", async () => {
    const test = setup({
      turns: (turn) => (turn < 2 ? [complete("a")] : []),
      exitCodes: [1, 0],
    });
    await test.run();
    const [failed, passed] = test.calls();
    expect(failed.output?.[0].content).toContain("CHECK OUTPUT");
    expect(failed.output?.[1].content).toContain("Attempts left: 2");
    expect(passed.output?.[1].content).toContain("is completed");
    expect(test.task("a")).toMatchObject({
      status: "completed",
      checkResult: { passed: true },
    });
  });

  it.each([
    ["pass", 0, 1, "in_progress"],
    ["failure", 1, 0, "completed"],
  ])(
    "repeats a check once when files changed while it ran, dropping its %s",
    async (_name, first, second, status) => {
      const test = setup({
        turns: (turn) => (turn === 0 ? [complete("a")] : []),
        exitCodes: [first, second],
      });
      let snapshots = 0;
      test.messenger.responseHandlers["plan/snapshot"] = async () => ({
        snapshot: String(snapshots++),
        diff: "",
        state: "same",
      });
      await test.run();
      expect(test.commands).toEqual([CHECK, CHECK]);
      expect(test.task("a").status).toBe(status);
    },
  );

  it("pauses after the running tool when the plan was changed meanwhile", async () => {
    const test = setup({
      turns: () => [{ name: "ls", args: { dirPath: "." } }],
    });
    test.messenger.responseHandlers["tools/call"] = async () => {
      const { plan } = test.session();
      test.dispatch(
        setPlan({ ...plan!, planningSessionId: "planning", status: "draft" }),
      );
      return { contextItems: [terminal()] };
    };
    await test.run();
    expect(test.turns()).toBe(1);
    expect(test.calls()[0].status).toBe("done");
    expect(test.session().isStreaming).toBe(false);
    expect(test.session().userNotice?.message).toContain("Approve the changes");
  });

  it("does not let the model approve a changed plan by updating it", async () => {
    const test = setup({ turns: () => [complete("free")] });
    test.dispatch(
      setPlan({
        ...test.session().plan!,
        planningSessionId: "planning",
        status: "draft",
      }),
    );
    await test.run();
    expect(test.turns()).toBe(1);
    expect(test.task("free").status).toBe("pending");
    expect(test.session().plan!.status).toBe("draft");
  });

  it("records the workspace only after steps that can change it", async () => {
    const test = setup({
      turns: (turn) =>
        [[{ name: "ls", args: { dirPath: "." } }], [complete("a")]][turn] ?? [],
      exitCodes: [0],
    });
    const request = vi.spyOn(test.messenger, "request");
    await test.run();
    const recorded = request.mock.calls.filter(
      ([type, data]) =>
        type === "plan/snapshot" && (data as any).commands.length === 0,
    );
    expect(recorded).toHaveLength(1);
    expect(test.session().workspaceState).toBe("same");
  });

  it("does not start a check that was stopped before it ran", async () => {
    const test = setup({ turns: () => [complete("a")] });
    let finish!: () => void;
    test.messenger.responseHandlers["plan/snapshot"] = () =>
      new Promise((resolve) => {
        finish = () => resolve({ snapshot: LATER, diff: "", state: "same" });
      });
    const running = test.run();
    await vi.waitFor(() => expect(finish).toBeDefined());
    await test.dispatch(cancelStream());
    finish();
    await running;
    expect(test.commands).toEqual([]);
    expect(test.task("a").status).toBe("pending");
  });

  it("waits for the user when a passing check was changed, and stops a model that insists", async () => {
    const test = setup({ turns: () => [complete("a")], exitCodes: [0] });
    const snapshot = vi.fn(async () => ({
      snapshot: LATER,
      diff: "-expect(total).toBe(3)",
      state: "same",
    }));
    test.messenger.responseHandlers["plan/snapshot"] = snapshot;
    await test.run();
    expect(snapshot).toHaveBeenCalledWith({
      commands: [CHECK],
      since: BASELINE,
    });
    expect(test.commands).toEqual([CHECK]);
    expect(test.turns()).toBeLessThan(5);
    expect(test.session().isStreaming).toBe(false);
    expect(test.task("a")).toMatchObject({
      status: "in_progress",
      checkResult: {
        passed: true,
        review: { diff: "-expect(total).toBe(3)", snapshot: LATER },
      },
    });
    expect(test.calls()[0].output?.[1].content).toContain("not completed");
  });

  it("waits for the user when changes to the check cannot be compared", async () => {
    const test = setup({
      turns: (turn) => (turn === 0 ? [complete("a")] : []),
      exitCodes: [0],
    });
    const request = test.messenger.request.bind(test.messenger);
    vi.spyOn(test.messenger, "request").mockImplementation(
      async (type, data) =>
        type === "plan/snapshot"
          ? { status: "error", error: "not a git repository", done: true }
          : request(type, data as never),
    );
    await test.run();
    expect(test.task("a")).toMatchObject({
      status: "in_progress",
      checkResult: { passed: true, review: { diff: "" } },
    });
  });

  it.each([null, undefined])(
    "does not accept a check with exit code %s",
    async (exitCode) => {
      const test = setup({
        turns: (turn) => (turn === 0 ? [complete("a")] : []),
        exitCodes: [exitCode],
      });
      await test.run();
      expect(test.task("a").status).toBe("in_progress");
    },
  );

  it("asks before running a check and leaves the task open when denied", async () => {
    const test = setup({
      turns: (turn) => (turn === 0 ? [complete("a")] : []),
      approve: false,
    });
    await test.run();
    const [call] = test.calls();
    expect(call.status).toBe("generated");
    expect(call.processedArgs?.command).toBe(CHECK);
    expect(test.commands).toEqual([]);
    await test.dispatch(cancelToolCallThunk({ toolCallId: call.toolCallId }));
    expect(test.commands).toEqual([]);
    expect(test.task("a").status).toBe("pending");
  });

  it("runs the check after the user approves it", async () => {
    const test = setup({
      turns: (turn) => (turn === 0 ? [complete("a")] : []),
      exitCodes: [0],
      approve: false,
    });
    await test.run();
    const [{ toolCallId }] = test.calls();
    await test.dispatch(callToolById({ toolCallId }));
    expect(test.commands).toEqual([CHECK]);
    expect(test.task("a").status).toBe("completed");
  });

  it("refuses two checks at once and a check next to another call", async () => {
    const test = setup({
      turns: (turn) =>
        [
          [complete("a", "b")],
          [{ name: "ls", args: { dirPath: "." } }, complete("a")],
        ][turn] ?? [],
      exitCodes: [0, 0],
    });
    await test.run();
    expect(test.commands).toEqual([]);
    expect(test.task("a").status).toBe("pending");
    expect(test.task("b").status).toBe("pending");
  });

  it("completes a task without a check and reports it as not verified", async () => {
    const test = setup({
      turns: (turn) => (turn === 0 ? [complete("free")] : []),
    });
    await test.run();
    expect(test.task("free").status).toBe("completed");
    expect(test.calls()[0].output?.[0].content).toContain("not verified");
  });

  it("kills a running check on Stop and ignores its late result", async () => {
    const test = setup({ turns: () => [complete("a")] });
    let finish!: () => void;
    test.messenger.responseHandlers["tools/call"] = () =>
      new Promise((resolve) => {
        finish = () => resolve({ contextItems: [terminal(0)] });
      });
    const kill = vi.fn(async () => undefined);
    test.messenger.responseHandlers["process/killTerminalProcess"] = kill;
    const running = test.run();
    await vi.waitFor(() => expect(test.calls()[0]?.status).toBe("calling"));
    await vi.waitFor(() => expect(finish).toBeDefined());
    await test.dispatch(cancelStream());
    finish();
    await running;
    expect(kill).toHaveBeenCalledTimes(1);
    expect(test.task("a").status).toBe("pending");
    expect(test.turns()).toBe(1);
  });
});
