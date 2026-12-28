import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMockStore,
  getEmptyRootState,
} from "../../util/test/mockStore";
import { evaluateToolPolicies } from "./evaluateToolPolicies";
import { executeAutoApprovedToolCalls } from "./executeAutoApprovedToolCalls";
import { resumeAutonomousPendingToolCalls } from "./resumeAutonomousPendingToolCalls";
import { BUILT_IN_GROUP_NAME } from "@continuedev/shared/tools/builtIn";

vi.mock("./evaluateToolPolicies", () => ({
  evaluateToolPolicies: vi.fn(),
}));
vi.mock("./executeAutoApprovedToolCalls", () => ({
  executeAutoApprovedToolCalls: vi.fn(),
}));
vi.mock("../selectors/selectActiveTools", () => ({
  selectActiveTools: (state: any) => state.config.config.tools,
}));
vi.mock("../util/mcpModelCapability", () => ({
  mcpModelCapabilityForModels: () => ({
    chatSeesImages: false,
    hasImageDescriber: false,
  }),
  modelKindForModel: () => "unknown",
}));

function pendingCall(id: string, name: string, tool: any) {
  const toolCall = {
    id,
    type: "function",
    function: { name, arguments: "{}" },
  };
  return {
    toolCallId: id,
    toolCall,
    status: "generated" as const,
    parsedArgs: {},
    tool,
  };
}

function setup() {
  const state = getEmptyRootState();
  state.session.id = "session-a";
  state.session.isStreaming = false;
  state.session.mode = "agent";
  state.ui.permissionMode = "autonomous";
  state.ui.autonomousOptInSessionId = "session-a";
  state.config.config.selectedModelByRole.chat = {
    title: "Test model",
    model: "qwen2.5",
    provider: "ollama",
    underlyingProviderName: "ollama",
  } as any;

  const readTool = {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object" },
    },
    group: BUILT_IN_GROUP_NAME,
    readonly: true,
    defaultToolPolicy: "allowedWithoutPermission",
  };
  const writeTool = {
    type: "function",
    function: {
      name: "run_terminal_command",
      description: "Run a command",
      parameters: { type: "object" },
    },
    group: BUILT_IN_GROUP_NAME,
    readonly: false,
    defaultToolPolicy: "allowedWithPermission",
  };
  state.config.config.tools = [readTool, writeTool] as any;

  const read = pendingCall("read-1", "read_file", readTool);
  const write = pendingCall("write-1", "run_terminal_command", writeTool);
  const trailingRead = pendingCall("read-2", "read_file", readTool);
  state.session.history = [
    {
      message: { id: "user-1", role: "user", content: "Inspect and act" },
      contextItems: [],
    },
    {
      message: {
        id: "assistant-1",
        role: "assistant",
        content: "",
        toolCalls: [read.toolCall, write.toolCall, trailingRead.toolCall],
      },
      contextItems: [],
      toolCallStates: [read, write, trailingRead],
    },
  ] as any;

  const store = createMockStore(state);
  return { store, read, write, trailingRead };
}

describe("resumeAutonomousPendingToolCalls", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(executeAutoApprovedToolCalls).mockResolvedValue(undefined);
  });

  it("re-evaluates pending calls and preserves the approval barrier and call order", async () => {
    const { store, read, write, trailingRead } = setup();
    vi.mocked(evaluateToolPolicies).mockResolvedValue([
      { toolCallState: read, policy: "allowedWithoutPermission" },
      { toolCallState: write, policy: "allowedWithPermission" },
      { toolCallState: trailingRead, policy: "allowedWithoutPermission" },
    ] as any);

    await store.dispatch(resumeAutonomousPendingToolCalls() as any);

    expect(evaluateToolPolicies).toHaveBeenCalledTimes(1);
    expect(executeAutoApprovedToolCalls).toHaveBeenCalledTimes(1);
    const [calls] = vi.mocked(executeAutoApprovedToolCalls).mock.calls[0];
    expect(calls.map((item: any) => item.toolCallState.toolCallId)).toEqual([
      "read-1",
    ]);
  });

  it("does not resume when the session opt-in has been revoked", async () => {
    const { store } = setup();
    store.dispatch({ type: "ui/setPermissionMode", payload: "smart" });

    await store.dispatch(resumeAutonomousPendingToolCalls() as any);

    expect(evaluateToolPolicies).not.toHaveBeenCalled();
    expect(executeAutoApprovedToolCalls).not.toHaveBeenCalled();
  });
});
