import { act, fireEvent, render, screen } from "@testing-library/react";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { Provider } from "react-redux";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IdeMessengerContext } from "../../../../context/IdeMessenger";
import { ChatHistoryItemWithMessageId } from "../../../../redux/slices/sessionSlice";
import { RootState } from "../../../../redux/store";
import { callToolById } from "../../../../redux/thunks/callToolById";
import { cancelToolCallThunk } from "../../../../redux/thunks/cancelToolCall";
import {
  createMockStore,
  getEmptyRootState,
} from "../../../../util/test/mockStore";
import { MainEditorProvider } from "../../TipTapEditor";
import {
  PendingToolCallToolbar,
  ToolCallApprovalButtons,
} from "./PendingToolCallToolbar";

vi.mock("../../../../redux/thunks/callToolById", () => ({
  callToolById: vi.fn((args) => ({ type: "test/callToolById", payload: args })),
}));
vi.mock("../../../../redux/thunks/cancelToolCall", () => ({
  cancelToolCallThunk: vi.fn((args) => ({
    type: "test/cancelToolCall",
    payload: args,
  })),
}));

function pendingCall(name: string, args: Record<string, unknown>) {
  const history: ChatHistoryItemWithMessageId[] = [
    { message: { id: "m1", role: "user", content: "go" }, contextItems: [] },
    {
      message: {
        id: "m2",
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "call-1",
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      },
      contextItems: [],
      toolCallStates: [
        {
          toolCallId: "call-1",
          toolCall: {
            id: "call-1",
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
          status: "generated",
          parsedArgs: args,
        },
      ],
    },
  ];
  return history;
}

function setup(
  name: string,
  args: Record<string, unknown> = {},
  configTools: any[] = [],
) {
  const empty = getEmptyRootState();
  const { mockIdeMessenger, ...store } = createMockStore({
    session: { ...empty.session, history: pendingCall(name, args) },
    config: {
      ...empty.config,
      config: { ...empty.config.config, tools: configTools },
    },
  } as any);
  render(
    <Provider store={store}>
      <IdeMessengerContext.Provider value={mockIdeMessenger}>
        <MainEditorProvider>
          <PendingToolCallToolbar />
        </MainEditorProvider>
      </IdeMessengerContext.Provider>
    </Provider>,
  );
  return () => store.getState() as RootState;
}

describe("PendingToolCallToolbar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("accepts with the main Accept button", () => {
    setup(BuiltInToolNames.TakeScreenshot);
    fireEvent.click(screen.getByTestId("accept-tool-call-button-call-1"));
    expect(callToolById).toHaveBeenCalledWith({ toolCallId: "call-1" });
  });

  it("rejects with the main Reject button", () => {
    setup(BuiltInToolNames.TakeScreenshot);
    fireEvent.click(screen.getByTestId("reject-tool-call-button-call-1"));
    expect(cancelToolCallThunk).toHaveBeenCalledWith({ toolCallId: "call-1" });
  });

  it("offers Always allow behind the Accept arrow", async () => {
    const state = setup(BuiltInToolNames.TakeScreenshot);
    await act(async () => {
      fireEvent.click(screen.getByTestId("accept-options-call-1"));
    });
    fireEvent.click(await screen.findByTestId("always-allow-call-1"));

    expect(callToolById).toHaveBeenCalledWith({ toolCallId: "call-1" });
    expect(state().ui.permissionRules).toEqual([
      expect.objectContaining({
        toolName: BuiltInToolNames.TakeScreenshot,
        decision: "allow",
        argPattern: undefined,
      }),
    ]);
  });

  it("offers Always deny behind the Reject arrow", async () => {
    const state = setup(BuiltInToolNames.TakeScreenshot);
    await act(async () => {
      fireEvent.click(screen.getByTestId("reject-options-call-1"));
    });
    fireEvent.click(await screen.findByTestId("always-deny-call-1"));

    expect(cancelToolCallThunk).toHaveBeenCalledWith({ toolCallId: "call-1" });
    expect(state().ui.permissionRules).toEqual([
      expect.objectContaining({ decision: "deny" }),
    ]);
  });

  it("scopes a shell allow rule to the exact command", async () => {
    const state = setup(BuiltInToolNames.RunTerminalCommand, {
      command: " npm test ",
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("accept-options-call-1"));
    });
    fireEvent.click(await screen.findByTestId("always-allow-call-1"));
    expect(state().ui.permissionRules[0].argPattern).toBe("npm test");
  });

  it("renders Deny / Allow once inline on desktop", () => {
    (window as { isDesktopShell?: boolean }).isDesktopShell = true;
    try {
      const empty = getEmptyRootState();
      const { mockIdeMessenger, ...store } = createMockStore({
        session: {
          ...empty.session,
          history: pendingCall(BuiltInToolNames.TakeScreenshot, {}),
        },
      });
      const toolCall = pendingCall(BuiltInToolNames.TakeScreenshot, {})[1]
        .toolCallStates![0];
      render(
        <Provider store={store}>
          <IdeMessengerContext.Provider value={mockIdeMessenger}>
            <MainEditorProvider>
              <ToolCallApprovalButtons toolCall={toolCall} />
            </MainEditorProvider>
          </IdeMessengerContext.Provider>
        </Provider>,
      );
      expect(screen.getByText("Deny")).toBeTruthy();
      expect(screen.getByText("Allow once")).toBeTruthy();
      fireEvent.click(screen.getByTestId("accept-tool-call-button-call-1"));
      expect(callToolById).toHaveBeenCalledWith({ toolCallId: "call-1" });
    } finally {
      delete (window as { isDesktopShell?: boolean }).isDesktopShell;
    }
  });

  it("offers Always allow scoped to the exact MCP server and tool", async () => {
    const targetTool = {
      type: "function",
      function: {
        name: "workspace_tools_read_file",
        description: "Read a workspace file",
        parameters: { type: "object" },
      },
      displayTitle: "Workspace read file",
      readonly: false,
      uri: "mcp://workspace-tools/read_file",
      group: "workspace-tools",
    };
    const state = setup(
      BuiltInToolNames.CallMcpTool,
      {
        server_id: "workspace-tools",
        tool_name: "read_file",
        arguments: { filepath: "README.md" },
      },
      [targetTool],
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("accept-options-call-1"));
    });
    const option = await screen.findByTestId("always-allow-call-1");
    expect(option.textContent).toContain(
      "Always allow workspace-tools/read_file with these arguments",
    );
    fireEvent.click(option);
    expect(callToolById).toHaveBeenCalledWith({ toolCallId: "call-1" });
    // No blanket tool policy: changed arguments must ask again.
    expect(state().ui.toolSettings.workspace_tools_read_file).toBeUndefined();
    expect(state().ui.permissionRules).toEqual([
      expect.objectContaining({
        toolName: "workspace_tools_read_file",
        decision: "allow",
        mcpScope: expect.objectContaining({
          serverId: "workspace-tools",
          toolName: "read_file",
          argsFingerprint: expect.any(String),
          definitionFingerprint: expect.any(String),
        }),
      }),
    ]);
    expect(JSON.stringify(state().ui.permissionRules)).not.toContain(
      "README.md",
    );
  });
});

it("does not offer to remember an answer for install_skill", () => {
  setup(BuiltInToolNames.InstallSkill, { skillName: "demo" });
  expect(screen.getByTestId("accept-tool-call-button-call-1")).toBeVisible();
  expect(screen.queryByTestId("accept-options-call-1")).toBeNull();
});

describe("compact approval buttons", () => {
  it("Deny has no chevron menu, Allow keeps chevron, handlers fire", () => {
    const empty = getEmptyRootState();
    const history = pendingCall(BuiltInToolNames.DelegateWrite, {});
    const { mockIdeMessenger, ...store } = createMockStore({
      session: { ...empty.session, history },
    } as any);
    const toolCall = (history[1] as any).toolCallStates[0];
    render(
      <Provider store={store}>
        <IdeMessengerContext.Provider value={mockIdeMessenger}>
          <MainEditorProvider>
            <div data-testid="delegate-write-approval-card">
              <ToolCallApprovalButtons toolCall={toolCall} compact />
            </div>
          </MainEditorProvider>
        </IdeMessengerContext.Provider>
      </Provider>,
    );
    const card = screen.getByTestId("delegate-write-approval-card");
    expect(
      card.contains(screen.getByTestId("reject-tool-call-button-call-1")),
    ).toBe(true);
    expect(
      card.contains(screen.getByTestId("accept-tool-call-button-call-1")),
    ).toBe(true);
    expect(screen.queryByTestId("reject-options-call-1")).toBeNull();
    expect(screen.getByTestId("accept-options-call-1")).toBeTruthy();
    fireEvent.click(screen.getByTestId("accept-tool-call-button-call-1"));
    expect(callToolById).toHaveBeenCalledWith({ toolCallId: "call-1" });
  });
});
