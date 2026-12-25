import { ApplyState, ChatMessage, Session } from "@continuedev/shared";
import { serializeTool } from "@continuedev/shared/tools";
import {
  editFileTool,
  runTerminalCommandTool,
} from "@continuedev/shared/tools/definitions";
import { NEW_SESSION_TITLE } from "@continuedev/shared/util/constants";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { MockIdeMessenger } from "../context/MockIdeMessenger";
import { createMockStore, getEmptyRootState } from "../util/test/mockStore";
import { getRunStatus, pinToSession } from "./sessionScope";
import { RootState } from "./store";
import { updateConfig } from "./slices/configSlice";
import { newSession, setPlan, updateSessionTitle } from "./slices/sessionSlice";
import { addPermissionRule, setToolPolicy } from "./slices/uiSlice";
import { callToolById } from "./thunks/callToolById";
import { cancelStream } from "./thunks/cancelStream";
import { handleApplyStateUpdate } from "./thunks/handleApplyStateUpdate";
import { streamResponseThunk } from "./thunks/streamResponse";

const chat = (sessionId: string): Session => ({
  sessionId,
  title: sessionId,
  workspaceDirectory: "",
  history: [],
  mode: "agent",
});

function setup() {
  const state = getEmptyRootState();
  state.session.id = "a";
  state.session.title = "a";
  state.session.mode = "agent";
  state.config.config.selectedModelByRole.chat = {
    title: "Model",
    model: "claude-3-5-sonnet",
    provider: "anthropic",
    underlyingProviderName: "anthropic",
  };
  state.config.config.tools = [serializeTool(runTerminalCommandTool)];
  const messenger = new MockIdeMessenger();
  messenger.responseHandlers["llm/compileChat"] = async ({ messages }) => ({
    compiledChatMessages: messages,
    didPrune: false,
    contextPercentage: 0,
  });
  const saved = new Map<string, Session>();
  messenger.responseHandlers["history/save"] = async (session) => {
    saved.set(session.sessionId, structuredClone(session));
  };
  const streams: {
    signal?: AbortSignal;
    reply: (messages: ChatMessage[]) => void;
  }[] = [];
  messenger.llmStreamChat = async function* (_message, signal) {
    const messages = await new Promise<ChatMessage[]>((reply) =>
      streams.push({ signal, reply }),
    );
    for (const message of messages) yield [message];
    return undefined;
  };
  const store = createMockStore(state, messenger);
  const get = () => store.getState() as RootState;
  const dispatch = store.dispatch as any;
  const session = (id: string) =>
    get().session.id === id ? get().session : get().backgroundSessions[id];
  return {
    dispatch,
    get,
    messenger,
    saved,
    session,
    streams,
    text: (id: string) => session(id).history.at(-1)?.message.content,
    send: async (text: string) => {
      const count = streams.length;
      const run = dispatch(
        streamResponseThunk({
          editorState: {
            type: "doc",
            content: [{ type: "paragraph", content: [{ type: "text", text }] }],
          },
          modifiers: { useCodebase: false, noContext: true },
        }),
      );
      await vi.waitFor(() => expect(streams).toHaveLength(count + 1));
      return run;
    },
  };
}

const say = (content: string): ChatMessage => ({ role: "assistant", content });
const terminalCall: ChatMessage = {
  role: "assistant",
  content: "",
  toolCalls: [
    {
      id: "call",
      type: "function",
      function: {
        name: "run_terminal_command",
        arguments: JSON.stringify({ command: "npm run deploy" }),
      },
    },
  ],
};

describe("runs pinned to their session", () => {
  it("keeps two streams apart while the user switches chats", async () => {
    const test = setup();
    void test.send("First").catch(() => undefined);
    await vi.waitFor(() => expect(test.streams).toHaveLength(1));
    test.dispatch(newSession(chat("b")));
    void test.send("Second").catch(() => undefined);
    await vi.waitFor(() => expect(test.streams).toHaveLength(2));
    expect(test.streams[0].signal?.aborted).toBe(false);

    test.streams[0].reply([say("Answer A")]);
    await vi.waitFor(() => expect(test.text("a")).toBe("Answer A"));
    expect(test.text("b")).not.toBe("Answer A");
    await vi.waitFor(() => expect(test.saved.get("a")).toBeDefined());
    expect(test.session("a").isStreaming).toBe(false);
    expect(test.session("b").isStreaming).toBe(true);

    test.dispatch(newSession(chat("a")));
    expect(test.get().session.id).toBe("a");
    expect(test.text("a")).toBe("Answer A");
    test.streams[1].reply([say("Answer B")]);
    await vi.waitFor(() =>
      expect(test.saved.get("b")?.history.at(-1)?.message.content).toBe(
        "Answer B",
      ),
    );
    expect(test.text("a")).toBe("Answer A");
    expect(test.saved.get("a")?.history.at(-1)?.message.content).toBe(
      "Answer A",
    );
  });

  it("stops only the session it was asked to stop", async () => {
    const test = setup();
    void test.send("First").catch(() => undefined);
    await vi.waitFor(() => expect(test.streams).toHaveLength(1));
    test.dispatch(newSession(chat("b")));
    void test.send("Second").catch(() => undefined);
    await vi.waitFor(() => expect(test.streams).toHaveLength(2));

    await test.dispatch(pinToSession(cancelStream() as any, "a"));
    expect(test.streams[0].signal?.aborted).toBe(true);
    expect(test.streams[1].signal?.aborted).toBe(false);
    expect(test.session("a").isStreaming).toBe(false);
    expect(test.session("b").isStreaming).toBe(true);
  });

  it("lets a hidden approval wait and answers it in its own session", async () => {
    const test = setup();
    const call = vi.fn(async () => ({ contextItems: [] }));
    test.messenger.responseHandlers["tools/call"] = call;
    void test.send("First").catch(() => undefined);
    await vi.waitFor(() => expect(test.streams).toHaveLength(1));
    test.dispatch(newSession(chat("b")));
    test.streams[0].reply([terminalCall]);
    const status = () =>
      test
        .session("a")
        .history.flatMap((item) => item.toolCallStates ?? [])
        .at(0)?.status;
    await vi.waitFor(() => expect(status()).toBe("generated"));
    await vi.waitFor(() => expect(test.session("a").isStreaming).toBe(false));
    expect(call).not.toHaveBeenCalled();
    expect(test.session("b").history).toEqual([]);

    test.dispatch(newSession(chat("a")));
    const answered = test.dispatch(callToolById({ toolCallId: "call" }));
    test.dispatch(newSession(chat("b")));
    await vi.waitFor(() => expect(test.streams).toHaveLength(2));
    test.streams[1].reply([say("Deployed")]);
    await answered;
    expect(call).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "a" }),
    );
    expect(status()).toBe("done");
    expect(test.text("a")).toBe("Deployed");
    expect(test.session("b").history).toEqual([]);
  });

  it("keeps the model a run started with, also for its tools and title", async () => {
    const test = setup();
    const { config } = test.get().config;
    const local = {
      title: "Same name",
      model: "qwen",
      provider: "ollama",
      underlyingProviderName: "ollama",
    };
    const remote = {
      ...local,
      origin: "ssh" as const,
      originName: "gpu-box",
      apiBase: "http://127.0.0.1:40123",
    };
    const select = (chat: typeof local) =>
      test.dispatch(
        updateConfig({
          ...config,
          modelsByRole: { ...config.modelsByRole, chat: [local, remote] },
          selectedModelByRole: { ...config.selectedModelByRole, chat },
        }),
      );
    select(remote);
    test.dispatch(updateSessionTitle(NEW_SESSION_TITLE));
    test.dispatch(
      addPermissionRule({
        id: "rule",
        toolName: "run_terminal_command",
        decision: "allow",
        argPattern: "npm run deploy",
        createdAt: 1,
      }),
    );
    const request = vi.spyOn(test.messenger, "request");
    const stream = vi.spyOn(test.messenger, "llmStreamChat");
    const keys = (type: string) =>
      request.mock.calls
        .filter(([sent]) => sent === type)
        .map(([, data]) => (data as { modelKey?: string }).modelKey);

    void test.send("First").catch(() => undefined);
    await vi.waitFor(() => expect(test.streams).toHaveLength(1));
    test.dispatch(newSession(chat("b")));
    select(local);
    test.streams[0].reply([say("Deploying"), terminalCall]);
    await vi.waitFor(() => expect(test.streams).toHaveLength(2));
    void test.send("Second").catch(() => undefined);
    await vi.waitFor(() => expect(test.streams).toHaveLength(3));

    const ssh = "ssh:gpu-box:qwen";
    expect(keys("tools/call")).toEqual([ssh]);
    expect(keys("llm/compileChat")).toEqual([ssh, ssh, "Same name"]);
    expect(stream.mock.calls.map(([data]) => data.modelKey)).toEqual([
      ssh,
      ssh,
      "Same name",
    ]);
    test.streams[1].reply([say("Done")]);
    await vi.waitFor(() =>
      expect(keys("chatDescriber/describe")).toEqual([ssh]),
    );
  });

  it("stops instead of switching when the model of a run is removed", async () => {
    const test = setup();
    void test.send("First").catch(() => undefined);
    await vi.waitFor(() => expect(test.streams).toHaveLength(1));
    const { config } = test.get().config;
    const other = { ...config.selectedModelByRole.chat!, title: "Other" };
    test.dispatch(
      updateConfig({
        ...config,
        modelsByRole: { ...config.modelsByRole, chat: [other] },
        selectedModelByRole: { ...config.selectedModelByRole, chat: other },
      }),
    );
    test.streams[0].reply([terminalCall]);
    await vi.waitFor(() => expect(test.session("a").isStreaming).toBe(false));
    await test.dispatch(callToolById({ toolCallId: "call" }));
    expect(test.streams).toHaveLength(1);
    expect(
      test
        .session("a")
        .userNotices?.some((notice) =>
          notice.message.includes("no longer configured"),
        ),
    ).toBe(true);
  });

  it("drops results of a session that is no longer open", () => {
    const test = setup();
    const before = test.get().session;
    test.dispatch({
      type: "session/updateSessionTitle",
      payload: "Late",
      meta: { backgroundSessionId: "gone" },
    });
    expect(test.get().session).toBe(before);
  });
});

const edit = (id: string): ChatMessage => ({
  role: "assistant",
  content: "",
  toolCalls: [
    {
      id,
      type: "function",
      function: {
        name: "edit_existing_file",
        arguments: JSON.stringify({ filepath: "a.ts", changes: id }),
      },
    },
  ],
});

function setupEdits() {
  const test = setup();
  onTestFinished(async () => {
    for (const id of ["a", "b"]) {
      await test.dispatch(pinToSession(cancelStream() as any, id));
    }
  });
  const state = test.get();
  test.dispatch(
    updateConfig({
      ...state.config.config,
      ui: { localRequestLimit: 5, cloudRequestLimit: 5 },
      tools: [editFileTool, runTerminalCommandTool].map(serializeTool),
    }),
  );
  test.dispatch(
    setToolPolicy({
      toolName: "edit_existing_file",
      policy: "allowedWithoutPermission",
    }),
  );
  const applied: { sessionId?: string; streamId: string; text: string }[] = [];
  test.messenger.responseHandlers["applyToFile"] = async (payload) => {
    applied.push(payload as (typeof applied)[number]);
  };
  vi.spyOn(test.messenger.ide, "fileExists").mockResolvedValue(true);
  const post = vi.spyOn(test.messenger, "post");
  const start = async (id: string) => {
    if (test.get().session.id !== id) test.dispatch(newSession(chat(id)));
    test.dispatch(
      setPlan({
        id,
        title: id,
        objective: "",
        summary: "",
        tasks: [],
        risks: [],
        testStrategy: [],
        status: "approved",
        createdAt: 1,
        updatedAt: 1,
      }),
    );
    const next = test.streams.length;
    void test.send(id).catch(() => undefined);
    await vi.waitFor(() => expect(test.streams).toHaveLength(next + 1));
  };
  const update = (index: number, state: Partial<ApplyState>) =>
    test.dispatch(
      handleApplyStateUpdate({
        streamId: applied[index].streamId,
        sessionId: applied[index].sessionId,
        toolCallId: applied[index].text,
        filepath: "a.ts",
        status: "closed",
        ...state,
      }),
    );
  return { ...test, applied, post, start, update };
}

describe("edits of runs that are not on screen", () => {
  beforeEach(() => {
    vi.stubGlobal("isDesktopShell", true);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("settles an edit in the chat that made it and continues that run", async () => {
    const test = setupEdits();
    await test.start("a");
    test.dispatch(newSession(chat("b")));
    test.streams[0].reply([edit("edit-a")]);
    await vi.waitFor(() => expect(test.applied).toHaveLength(1));
    expect(test.applied[0].sessionId).toBe("a");

    await test.update(0, { status: "done", txId: "tx" });
    expect(test.post).toHaveBeenCalledWith(
      "acceptDiff",
      expect.objectContaining({ txId: "tx" }),
    );
    expect(getRunStatus(test.session("a"))).toBe("review");
    await test.update(0, { txId: "tx", txOutcome: "applied" });
    await vi.waitFor(() => expect(test.streams).toHaveLength(2));
    await vi.waitFor(() =>
      expect(test.saved.get("a")?.history.map((h) => h.message.role)).toContain(
        "tool",
      ),
    );
    test.streams[1].reply([say("Edited")]);
    await vi.waitFor(() => expect(test.text("a")).toBe("Edited"));
    expect(test.session("b").history).toEqual([]);
  });

  it("lets one planned run edit at a time and reports a conflict to the run", async () => {
    const test = setupEdits();
    await test.start("a");
    await test.start("b");
    test.dispatch(newSession(chat("c")));
    test.streams[0].reply([edit("edit-a")]);
    await vi.waitFor(() => expect(test.applied).toHaveLength(1));
    test.streams[1].reply([edit("edit-b")]);
    await vi.waitFor(() =>
      expect(test.session("b").queuedFor).toBe("other run's edits"),
    );
    expect(getRunStatus(test.session("b"))).toBe("waiting");

    await test.update(0, { txOutcome: "conflict" });
    await vi.waitFor(() => expect(test.streams).toHaveLength(3));
    expect(
      JSON.stringify(test.session("a").history.at(-2)?.toolCallStates),
    ).toContain("Read the file again");
    expect(test.applied).toHaveLength(1);

    test.streams[2].reply([say("Done")]);
    await vi.waitFor(() => expect(test.applied).toHaveLength(2));
    expect(test.applied[1].sessionId).toBe("b");
    expect(test.session("b").queuedFor).toBeUndefined();
  });

  it("does not hold back the chat on screen", async () => {
    const test = setupEdits();
    await test.start("a");
    await test.start("b");
    test.streams[0].reply([edit("edit-a")]);
    await vi.waitFor(() => expect(test.applied).toHaveLength(1));
    test.streams[1].reply([edit("edit-b")]);
    await vi.waitFor(() => expect(test.applied).toHaveLength(2));
  });

  it("does not edit after a waiting run is stopped", async () => {
    const test = setupEdits();
    await test.start("a");
    await test.start("b");
    test.dispatch(newSession(chat("c")));
    test.streams[0].reply([edit("edit-a")]);
    await vi.waitFor(() => expect(test.applied).toHaveLength(1));
    test.streams[1].reply([edit("edit-b")]);
    await vi.waitFor(() => expect(test.session("b").queuedFor).toBeDefined());
    await test.dispatch(pinToSession(cancelStream() as any, "b"));
    await test.dispatch(pinToSession(cancelStream() as any, "a"));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(test.applied).toHaveLength(1);
    expect(test.session("b").queuedFor).toBeUndefined();
  });

  it("keeps the open reviews of a finished chat while another one is shown", async () => {
    const test = setupEdits();
    await test.start("a");
    test.dispatch(newSession(chat("b")));
    const review = {
      sessionId: "b",
      streamId: "review",
      filepath: "b.ts",
      status: "done" as const,
    };
    await test.dispatch(handleApplyStateUpdate(review));
    test.dispatch(newSession(chat("a")));
    expect(test.get().session.codeBlockApplyStates.states).toEqual([]);
    test.dispatch(newSession(chat("b")));
    expect(test.get().session.codeBlockApplyStates.states).toEqual([review]);
  });
});
