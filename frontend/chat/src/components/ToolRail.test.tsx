import { fireEvent, render, screen } from "@testing-library/react";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import {
  runTerminalCommandTool,
  searchWebTool,
  takeScreenshotTool,
} from "@continuedev/shared/tools/definitions";
import { Provider } from "react-redux";
import { describe, expect, it } from "vitest";
import { IdeMessengerContext } from "../context/IdeMessenger";
import { RootState } from "../redux/store";
import { reasoningSettingKey } from "../redux/slices/uiSlice";
import { createMockStore, getEmptyRootState } from "../util/test/mockStore";
import { ToolRail } from "./ToolRail";

function server(name: string, status = "connected") {
  return {
    id: `id-${name}`,
    name,
    status,
    errors: [],
    infos: [],
    isProtectedResource: false,
    prompts: [],
    tools: [],
    resources: [],
    resourceTemplates: [],
  };
}

function setup({
  mode = "agent",
  reasoning = true,
  images = true,
  isInEdit = false,
  servers = [
    server("GitHub"),
    server("Atlassian", "error"),
    server("Slack"),
    server("Linear"),
  ],
}: {
  mode?: string;
  reasoning?: boolean;
  images?: boolean;
  isInEdit?: boolean;
  servers?: ReturnType<typeof server>[];
} = {}) {
  const empty = getEmptyRootState();
  const { mockIdeMessenger, ...store } = createMockStore({
    config: {
      ...empty.config,
      config: {
        ...empty.config.config,
        tools: [searchWebTool, takeScreenshotTool, runTerminalCommandTool],
        mcpServerStatuses: servers as any,
        selectedModelByRole: {
          ...empty.config.config.selectedModelByRole,
          chat: {
            title: "Local model",
            provider: "ollama",
            model: "qwen3",
            underlyingProviderName: "ollama",
            completionOptions: { reasoning },
            capabilities: { uploadImage: images },
          } as any,
        },
      },
    },
    session: { ...empty.session, mode: mode as any, isInEdit },
  });
  render(
    <Provider store={store}>
      <IdeMessengerContext.Provider value={mockIdeMessenger}>
        <ToolRail />
      </IdeMessengerContext.Provider>
    </Provider>,
  );
  return store;
}

const button = (testId: string) => screen.getByTestId(testId);

describe("ToolRail", () => {
  it("shows only Think and Web: Screen, Shell and MCP servers are not toggles", () => {
    setup();
    expect(button("tool-rail-thinking")).toBeInTheDocument();
    expect(
      button(`tool-rail-${BuiltInToolNames.SearchWeb}`),
    ).toBeInTheDocument();
    for (const id of [
      `tool-rail-${BuiltInToolNames.TakeScreenshot}`,
      `tool-rail-${BuiltInToolNames.RunTerminalCommand}`,
      "tool-rail-mcp-GitHub",
      "tool-rail-more",
    ]) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
  });

  it("toggles model reasoning with the Think button", () => {
    const store = setup();
    const think = button("tool-rail-thinking");
    const before = !!(store.getState() as RootState).session
      .hasReasoningEnabled;

    fireEvent.click(think);
    expect((store.getState() as RootState).session.hasReasoningEnabled).toBe(
      !before,
    );
    expect(
      Object.values((store.getState() as RootState).ui.reasoningSettings),
    ).toEqual([!before]);
    expect(think).toHaveAttribute("aria-pressed", String(!before));

    fireEvent.click(think);
    expect((store.getState() as RootState).session.hasReasoningEnabled).toBe(
      before,
    );
  });

  it("turns Web off and back on to its default policy", () => {
    const store = setup();
    const toolName = BuiltInToolNames.SearchWeb;
    const toggle = button(`tool-rail-${toolName}`);
    expect(toggle).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(toggle);
    expect((store.getState() as RootState).ui.toolSettings[toolName]).toBe(
      "disabled",
    );
    expect(toggle).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(toggle);
    expect((store.getState() as RootState).ui.toolSettings[toolName]).toBe(
      "allowedWithoutPermission",
    );
    expect(toggle).toHaveAttribute("aria-pressed", "true");
  });

  it("shows only Think in Chat mode, where tools are off", () => {
    setup({ mode: "chat" });
    expect(button("tool-rail-thinking")).toBeInTheDocument();
    expect(
      screen.queryByTestId(`tool-rail-${BuiltInToolNames.SearchWeb}`),
    ).toBeNull();
  });

  it("offers the same toggles in Plan mode", () => {
    setup({ mode: "plan" });
    expect(button("tool-rail-search_web")).toBeInTheDocument();
    expect(screen.queryByTestId("tool-rail-run_terminal_command")).toBeNull();
  });

  it("explains why Think is unavailable instead of hiding it", () => {
    const store = setup({ reasoning: false });
    const think = button("tool-rail-thinking");
    expect(think).toHaveAccessibleName("This model does not support reasoning");
    expect(think).toHaveAttribute("aria-disabled", "true");

    fireEvent.click(think);
    expect((store.getState() as RootState).ui.reasoningSettings).toEqual({});
  });

  it("keys reasoning settings by model identity, not only title", () => {
    const local = { title: "Qwen", provider: "ollama", model: "qwen3" };

    expect(reasoningSettingKey(local)).not.toBe(
      reasoningSettingKey({ ...local, apiBase: "http://gpu:11434" }),
    );
  });

  it("hides tool buttons while editing", () => {
    setup({ isInEdit: true });
    expect(
      screen.queryByTestId(`tool-rail-${BuiltInToolNames.SearchWeb}`),
    ).toBeNull();
  });

  it("renders nothing when there is nothing to toggle", () => {
    setup({ mode: "chat", reasoning: false });
    expect(screen.queryByTestId("tool-rail")).toBeNull();
  });
});
