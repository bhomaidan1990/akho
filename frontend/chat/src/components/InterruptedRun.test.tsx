import {
  ChatHistoryItem,
  PlanTask,
  Session,
  ToolCallState,
  ToolStatus,
} from "@continuedev/shared";
import type { ToolOperation } from "@continuedev/shared/tools/operations";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../context/MockIdeMessenger";
import { newSession, updateApplyState } from "../redux/slices/sessionSlice";
import { updateConfig } from "../redux/slices/configSlice";
import { RootState } from "../redux/store";
import {
  autosaveCurrentSession,
  refreshSessionMetadata,
} from "../redux/thunks/session";
import { approveChangedPlan } from "../redux/thunks/startPlanImplementation";
import { renderWithProviders } from "../util/test/render";
import { BackgroundRuns } from "./BackgroundRuns";
import { InterruptedRun } from "./InterruptedRun";

const tool = (
  id: string,
  name = "run_terminal_command",
  status: ToolStatus = "calling",
): ToolCallState => ({
  toolCallId: id,
  toolCall: {
    id,
    type: "function",
    function: { name, arguments: JSON.stringify({ command: `do ${id}` }) },
  },
  status,
  parsedArgs: { command: `do ${id}` },
});
const calls = (...toolCallStates: ToolCallState[]): ChatHistoryItem => ({
  message: {
    role: "assistant",
    content: "",
    toolCalls: toolCallStates.map((call) => call.toolCall),
  },
  contextItems: [],
  toolCallStates,
});
const asked: ChatHistoryItem = {
  message: { role: "user", content: "Deploy" },
  contextItems: [],
};
const partial: ChatHistoryItem = {
  message: { role: "assistant", content: "Half an ans" },
  contextItems: [],
};
const started = (
  toolCallId: string,
  fields: Partial<ToolOperation> = {},
): ToolOperation => ({
  toolCallId,
  toolName: "run_terminal_command",
  effect: "side-effecting",
  startedAt: 1,
  ...fields,
});
const output = (content: string) => [{ name: "", description: "", content }];

async function setup(
  history: ChatHistoryItem[],
  journal: ToolOperation[] = [],
  shown = true,
  fields: Partial<Session> = {},
) {
  const messenger = new MockIdeMessenger();
  const ran: string[] = [];
  const saved: Session[] = [];
  let replies = 0;
  const session: Session = {
    sessionId: "a",
    title: "Chat a",
    workspaceDirectory: "",
    history,
    mode: "agent",
    running: true,
    ...fields,
  };
  messenger.responses["tools/journal"] = journal;
  messenger.responseHandlers["history/load"] = async ({ id }) =>
    id === "a"
      ? session
      : { sessionId: id, title: "", workspaceDirectory: "", history: [] };
  messenger.responses["history/list"] = [
    { ...session, dateCreated: "1" },
    {
      sessionId: "finished",
      title: "Chat finished",
      dateCreated: "1",
      workspaceDirectory: "",
    },
  ];
  messenger.responseHandlers["llm/compileChat"] = async ({ messages }) => ({
    compiledChatMessages: messages,
    didPrune: false,
    contextPercentage: 0,
  });
  messenger.responseHandlers["tools/call"] = async ({ toolCall }) => {
    ran.push(toolCall.id);
    return { contextItems: output("ran again") };
  };
  messenger.responseHandlers["history/save"] = async (session) => {
    saved.push(session);
  };
  messenger.llmStreamChat = async function* () {
    replies++;
    yield [{ role: "assistant", content: "All done" }];
    return undefined;
  };
  const { store } = await renderWithProviders(
    <>
      <BackgroundRuns />
      <InterruptedRun />
    </>,
    { mockIdeMessenger: messenger },
  );
  const get = () => (store.getState() as RootState).session;
  act(() => {
    const { config } = (store.getState() as RootState).config;
    const chat = {
      title: "Model",
      model: "claude-3-5-sonnet",
      provider: "anthropic",
      underlyingProviderName: "anthropic",
    };
    store.dispatch(
      updateConfig({
        ...config,
        modelsByRole: { ...config.modelsByRole, chat: [chat] },
        selectedModelByRole: { ...config.selectedModelByRole, chat },
      }),
    );
    if (shown) store.dispatch(newSession(session));
  });
  await act(async () => {
    await store.dispatch(refreshSessionMetadata({}) as any);
  });
  const click = (name: string) =>
    act(async () => {
      fireEvent.click(screen.getByRole("button", { name }));
    });
  const call = (id: string) =>
    get()
      .history.flatMap((item) => item.toolCallStates ?? [])
      .find((state) => state.toolCallId === id)!;
  return {
    call,
    click,
    get,
    messenger,
    ran,
    saved,
    store,
    replies: () => replies,
  };
}

const passed = (id: string): PlanTask => ({
  id,
  title: `Task ${id}`,
  description: "",
  files: [],
  status: "completed",
  check: { command: `check ${id}`, exitCode: 0 },
  checkResult: { passed: true, failedAttempts: 0 },
});
const planned = (workspaceState?: string): Partial<Session> => ({
  workspaceState,
  plan: {
    id: "plan",
    title: "Plan",
    objective: "O",
    summary: "S",
    tasks: [
      passed("a"),
      passed("b"),
      { ...passed("manual"), checkResult: undefined },
      { ...passed("open"), status: "pending", checkResult: undefined },
    ],
    risks: [],
    testStrategy: [],
    status: "in_progress",
    createdAt: 1,
    updatedAt: 1,
    checkBaseline: "a".repeat(40),
  },
});

async function setupPlan(fields: Partial<Session>, exitCodes = {}) {
  const test = await setup([asked], [], true, fields);
  const codes: Record<string, number> = exitCodes;
  const commands: string[] = [];
  test.messenger.responseHandlers["tools/call"] = async ({ toolCall }) => {
    const { command } = JSON.parse(toolCall.function.arguments);
    commands.push(command);
    return {
      contextItems: [
        {
          name: "Terminal",
          description: "",
          content: "",
          exitCode: codes[command] ?? 0,
        },
      ],
    };
  };
  const statuses = () => test.get().plan!.tasks.map(({ status }) => status);
  return { ...test, commands, statuses };
}

describe("resuming a plan in a changed workspace", () => {
  it.each([
    ["is unchanged", "same"],
    ["was never recorded", undefined],
  ])("repeats no check when the workspace %s", async (_, state) => {
    const { click, commands, get, replies } = await setupPlan(planned(state));
    await click("Resume");
    await waitFor(() => expect(replies()).toBe(1));
    expect(commands).toEqual([]);
    expect(get().userNotice).toBeUndefined();
  });

  it("says so and repeats the checks that had passed", async () => {
    const { click, commands, get, replies, statuses } = await setupPlan(
      planned("before"),
    );
    await click("Resume");
    await waitFor(() => expect(replies()).toBe(1));
    expect(commands).toEqual(["check a", "check b"]);
    expect(statuses()).toEqual([
      "completed",
      "completed",
      "completed",
      "pending",
    ]);
    expect(get().userNotice?.message).toContain("still pass");
    expect(get().workspaceState).toBe("same");
  });

  it("reopens a task whose check fails now and tells the model", async () => {
    const { click, get, replies, statuses } = await setupPlan(
      planned("before"),
      { "check b": 1 },
    );
    await click("Resume");
    await waitFor(() => expect(replies()).toBe(1));
    expect(statuses()).toEqual([
      "completed",
      "pending",
      "completed",
      "pending",
    ]);
    expect(get().userNotice?.message).toContain(
      'No longer completed: "Task b".',
    );
    expect(get().history[0].contextItems[0].content).toContain('"Task b"');
  });

  it("asks for a review when the check itself was changed", async () => {
    const { click, get, messenger, replies } = await setupPlan(
      planned("before"),
    );
    messenger.responseHandlers["plan/snapshot"] = async ({ since }) => ({
      snapshot: "b".repeat(40),
      diff: since ? "-expect(1)" : "",
      state: "after",
    });
    await click("Resume");
    await waitFor(() => expect(replies()).toBe(1));
    expect(get().plan!.tasks[0]).toMatchObject({
      status: "in_progress",
      checkResult: { review: { diff: "-expect(1)" } },
    });
  });

  it("does not continue when it is stopped during a check", async () => {
    const { click, commands, get, messenger, replies, statuses } =
      await setupPlan(planned("before"));
    const post = vi.spyOn(messenger, "post");
    let finish = () => {};
    messenger.responseHandlers["tools/call"] = async ({ toolCall }) => {
      commands.push(toolCall.id);
      await new Promise<void>((resolve) => (finish = resolve));
      return { contextItems: [] };
    };
    await click("Resume");
    await waitFor(() => expect(commands).toHaveLength(1));
    await click("Stop");
    expect(post).toHaveBeenCalledWith("process/killTerminalProcess", {
      toolCallId: commands[0],
    });
    await act(async () => finish());
    expect(commands).toHaveLength(1);
    expect(replies()).toBe(0);
    expect(get().interrupted).toBeUndefined();
    expect(statuses()[0]).toBe("completed");
  });
});

describe("resuming a changed plan", () => {
  it("waits for approval and then runs unfinished tasks in fresh context", async () => {
    const fields = planned("same");
    fields.plan = {
      ...fields.plan!,
      planningSessionId: "planning",
      status: "draft",
    };
    const { click, get, replies, store } = await setupPlan(fields);
    await click("Resume");
    expect(get().userNotice?.message).toContain("Approve the changes");
    expect([replies(), get().interrupted]).toEqual([0, true]);

    await act(async () => {
      await store.dispatch(approveChangedPlan() as any);
    });
    // Task turn plus one bounded continuation: the mock model never
    // marks the task completed, so the runner retries once in-session.
    expect(replies()).toBe(2);
    expect(get().interrupted).not.toBe(true);
    expect(JSON.stringify(get().history)).toContain(
      "Fresh context for plan task 4 of 4",
    );
    expect(JSON.stringify(get().history)).not.toContain("- [x] Task a");
  });
});

describe("interrupted run", () => {
  afterEach(() => {
    localStorage.clear();
  });

  it("does nothing until the user chooses", async () => {
    const { get, ran, replies, store, saved } = await setup([
      asked,
      calls(tool("1")),
    ]);
    expect(screen.getByText(/was interrupted/)).toBeInTheDocument();
    await act(async () => {
      await store.dispatch(autosaveCurrentSession() as any);
    });
    expect(saved.at(-1)!.running).toBe(true);
    expect([ran, replies(), get().isStreaming]).toEqual([[], 0, false]);
  });

  it("hands over the recorded result instead of running the tool again", async () => {
    const { call, click, get, ran, replies, saved } = await setup(
      [asked, calls(tool("1"), tool("2"))],
      [
        started("1", { endedAt: 2, contextItems: output("first result") }),
        started("2", { endedAt: 2, contextItems: [], errorMessage: "boom" }),
      ],
    );
    await click("Resume");
    await waitFor(() => expect(replies()).toBe(1));
    expect(ran).toEqual([]);
    expect(call("1").status).toBe("done");
    expect(call("2").status).toBe("errored");
    const results = get().history.filter(
      ({ message }) => message.role === "tool",
    );
    expect(results.map(({ message }) => message.content)).toEqual([
      expect.stringContaining("first result"),
      expect.stringContaining("boom"),
    ]);
    await waitFor(() => expect(saved.at(-1)!.running).toBe(false));
    expect(screen.queryByText(/was interrupted/)).toBeNull();
  });

  it("runs calls that never started or only read, without asking", async () => {
    const { click, ran, replies } = await setup(
      [asked, calls(tool("1"), tool("2", "ls"))],
      [started("2", { toolName: "ls", effect: "read-only" })],
    );
    await click("Resume");
    await waitFor(() => expect(replies()).toBe(1));
    expect(ran).toEqual(["1", "2"]);
  });

  it("asks about every unknown outcome before anything runs", async () => {
    const { call, click, ran, replies } = await setup(
      [asked, calls(tool("1"), tool("2"), tool("3"))],
      [started("1"), started("2")],
    );
    await click("Resume");
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
    await click("Do not run again: do 1");
    expect([ran, replies()]).toEqual([[], 0]);
    await click("Run again: do 2");
    await waitFor(() => expect(replies()).toBe(1));
    expect(ran).toEqual(["2", "3"]);
    expect(call("1").status).toBe("errored");
    expect(call("1").output![0].content).toContain("may have run");
  });

  it("leaves an edit under review to the user and reports a lost one", async () => {
    const { call, click, replies, store } = await setup([
      asked,
      calls(tool("1", "multi_edit"), tool("2", "multi_edit")),
    ]);
    act(() => {
      store.dispatch(
        updateApplyState({
          streamId: "s",
          toolCallId: "1",
          status: "done",
          restored: true,
        }),
      );
    });
    await click("Resume");
    expect(call("1").status).toBe("calling");
    expect(call("2").status).toBe("errored");
    expect(call("2").output![0].content).toContain("Read the file");
    expect(replies()).toBe(0);
  });

  it("replaces a half-written answer", async () => {
    const { click, get } = await setup([asked, partial]);
    await click("Resume");
    await waitFor(() =>
      expect(get().history.map(({ message }) => message.content)).toEqual([
        "Deploy",
        "All done",
      ]),
    );
  });

  it("stays interrupted when the record cannot be read", async () => {
    const { click, get, messenger, ran } = await setup([
      asked,
      calls(tool("1")),
    ]);
    vi.spyOn(messenger, "request").mockResolvedValueOnce({
      status: "error",
      error: "disk",
      done: true,
    });
    await click("Resume");
    expect(get().userNotice?.details).toBe("disk");
    expect(get().interrupted).toBe(true);
    expect(ran).toEqual([]);
  });

  it("stops without running anything", async () => {
    const { call, click, get, ran, replies, saved } = await setup(
      [asked, calls(tool("1"))],
      [started("1")],
    );
    await click("Stop");
    await waitFor(() => expect(saved.at(-1)?.running).toBe(false));
    expect(call("1").status).toBe("canceled");
    expect(get().interrupted).toBeUndefined();
    expect([ran, replies()]).toEqual([[], 0]);
  });

  it("offers both choices for a run that was in the background", async () => {
    const { click, get, ran, replies } = await setup(
      [asked, calls(tool("1"))],
      [started("1", { endedAt: 2, contextItems: output("kept") })],
      false,
    );
    expect(screen.queryByText("Chat finished")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Stop Chat a" }),
    ).toBeInTheDocument();
    await click("Resume Chat a");
    await waitFor(() => expect(replies()).toBe(1));
    expect(get().id).toBe("a");
    expect(ran).toEqual([]);
  });
});
