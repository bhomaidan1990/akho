import { ChatMessage } from "@continuedev/shared";
import { serializeTool } from "@continuedev/shared/tools";
import {
  runTerminalCommandTool,
  updatePlanTool,
} from "@continuedev/shared/tools/definitions";
import { expect, it } from "vitest";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { createMockStore, getEmptyRootState } from "../../util/test/mockStore";
import { newSession } from "../slices/sessionSlice";
import { RootState } from "../store";
import {
  PLAN_INSTRUCTION,
  startPlanImplementation,
} from "./startPlanImplementation";
import { streamResponseThunk } from "./streamResponse";

const REQUEST = "Rename the port setting";

function setup({
  autoCompact = true,
  full = (request: number) => request === 3,
  onRequest,
}: {
  autoCompact?: boolean;
  full?: (request: number) => boolean;
  onRequest?: (request: number, store: any) => void;
} = {}) {
  const state = getEmptyRootState();
  state.config.config.selectedModelByRole.chat = {
    title: "Model",
    model: "claude-3-5-sonnet",
    provider: "anthropic",
    underlyingProviderName: "anthropic",
  };
  state.config.config.experimental = { autoCompactEnabled: autoCompact };
  state.config.config.tools = [runTerminalCommandTool, updatePlanTool].map(
    serializeTool,
  );
  state.ui.permissionRules = ["step one", "step two"].map((argPattern) => ({
    id: argPattern,
    toolName: "run_terminal_command",
    decision: "allow",
    argPattern,
    createdAt: 1,
  }));
  const task = (id: string) => ({
    id,
    title: `Task ${id}`,
    description: "Do it",
    files: [],
    status: "pending" as const,
  });
  state.session = {
    ...state.session,
    id: "planning",
    mode: "plan",
    history: [
      {
        message: { id: "1", role: "user", content: REQUEST },
        contextItems: [],
        mode: "plan",
      },
    ],
    plan: {
      id: "plan",
      title: "Plan",
      objective: "O",
      summary: "S",
      tasks: [task("a"), task("b")],
      risks: [],
      testStrategy: [],
      status: "draft",
      createdAt: 1,
      updatedAt: 1,
    },
  };
  const messenger = new MockIdeMessenger();
  const requests: ChatMessage[][] = [];
  messenger.responseHandlers["llm/compileChat"] = async ({ messages }) => {
    requests.push(messages);
    onRequest?.(requests.length, store);
    return {
      compiledChatMessages: messages,
      didPrune: false,
      contextPercentage: full(requests.length) ? 0.9 : 0.1,
    };
  };
  messenger.responseHandlers["tools/call"] = async ({ toolCall }) => ({
    contextItems: [
      {
        name: "Terminal",
        description: "",
        content: `OUTPUT OF ${JSON.parse(toolCall.function.arguments).command}`,
        exitCode: 0,
      },
    ],
  });
  const script = [
    ["run_terminal_command", { command: "step one" }],
    ["update_plan", { task_updates: [{ task_id: "a", status: "completed" }] }],
    ["run_terminal_command", { command: "step two" }],
    undefined,
    ["run_terminal_command", { command: "step two" }],
    ["update_plan", { task_updates: [{ task_id: "b", status: "completed" }] }],
    undefined,
    ["update_plan", { plan_status: "completed" }],
    undefined,
  ] as const;
  messenger.llmStreamChat = async function* () {
    const turn = requests.length;
    const next = script[turn - 1];
    yield [{ role: "assistant", content: next ? `REPLY ${turn}` : "DONE" }];
    if (!next) return undefined;
    yield [
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: `call-${turn}`,
            type: "function",
            function: { name: next[0], arguments: JSON.stringify(next[1]) },
          },
        ],
      },
    ];
    return undefined;
  };
  const store = createMockStore(state, messenger);
  const get = () => store.getState() as RootState;
  return {
    requests,
    session: () => get().session,
    get,
    send: (text: string) =>
      store.dispatch(
        streamResponseThunk({
          editorState: {
            type: "doc",
            content: [{ type: "paragraph", content: [{ type: "text", text }] }],
          },
          modifiers: { useCodebase: false, noContext: true },
        }) as any,
      ),
    start: () => store.dispatch(startPlanImplementation()).unwrap(),
  };
}

const conversation = (messages: ChatMessage[]) =>
  messages.filter((message) => message.role !== "system");

it("continues a long run from the plan instead of the full history", async () => {
  const { requests, session, start } = setup();
  await start();

  expect(requests).toHaveLength(9); // tasks plus validation
  const [message, ...rest] = conversation(requests[3]);
  expect(rest).toEqual([]);
  expect(message.role).toBe("user");
  const sent = JSON.stringify(message.content);
  expect(sent).toContain(REQUEST);
  expect(sent).toContain("Task: Task a");
  expect(sent).toContain("- step one (exit code 0)");
  expect(sent).toContain("- step two (exit code 0)");
  expect(sent).toContain("OUTPUT OF step two");
  expect(sent).not.toContain("OUTPUT OF step one");
  expect(sent).not.toContain("REPLY");
  expect(sent).not.toContain("Later message");

  const { history, isStreaming } = session();
  // One continuous chat: prior replies stay visible as display-only
  // history, but the validation model request never receives them.
  expect(JSON.stringify(history)).toContain(
    "Fresh context for final plan validation",
  );
  const reply1 = history.find((item) => item.message.content === "REPLY 1");
  expect(reply1?.displayOnly).toBe(true);
  expect(JSON.stringify(conversation(requests.at(-1)!))).not.toContain(
    "REPLY 1",
  );
  expect(history.at(-1)?.message.content).toBe("DONE");
  expect(isStreaming).toBe(false);
});

it("can restart more than once without nesting the earlier restart", async () => {
  const { requests, start } = setup({ full: (request) => request >= 2 });
  await start();
  const restarted = requests
    .map((request) => JSON.stringify(conversation(request)))
    .filter((text) => text.includes("no longer fit in the context"));
  expect(restarted.length).toBeGreaterThan(0);
  for (const text of restarted) {
    expect(text.split(REQUEST)).toHaveLength(2);
    expect(text.split("no longer fit in the context")).toHaveLength(2);
    expect(text).not.toContain("Later message");
  }
});

it("keeps what the user added during the implementation", async () => {
  const { requests, send, start } = setup({ full: () => false });
  await start();
  await send("Keep the old name working");
  expect(requests).toHaveLength(10);
  const messages = conversation(requests[9]);
  expect(JSON.stringify(messages)).toContain("Keep the old name working");
});

it.each([
  ["auto-compact is off", { autoCompact: false }],
  ["the context has room", { full: () => false }],
])("keeps the whole history while %s", async (_reason, options) => {
  const { requests, session, start } = setup(options);
  await start();
  expect(JSON.stringify(requests[3])).toContain("OUTPUT OF step one");
  expect(session().history.some((item) => item.conversationSummary)).toBe(
    false,
  );
});

it("restarts a hidden run in its own chat", async () => {
  const { get, requests, session, start } = setup({
    onRequest: (request, store) => {
      if (request === 3) store.dispatch(newSession());
    },
  });
  await start();
  await expect.poll(() => requests.length).toBe(4);
  expect(conversation(requests[3])).toHaveLength(1);
  expect(session().history).toEqual([]);
  const [hidden] = Object.values(get().backgroundSessions);
  await expect
    .poll(() =>
      JSON.stringify(Object.values(get().backgroundSessions)[0]?.history),
    )
    .toContain("DONE");
  expect(hidden).toBeDefined();
});
