import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import {
  runTerminalCommandTool,
  searchWebTool,
  takeScreenshotTool,
} from "@continuedev/shared/tools/definitions";
import { Provider } from "react-redux";
import { MemoryRouter, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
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
  experimental,
  webStatus,
  history,
}: {
  mode?: string;
  reasoning?: boolean;
  images?: boolean;
  isInEdit?: boolean;
  servers?: ReturnType<typeof server>[];
  experimental?: Record<string, unknown>;
  webStatus?: Record<string, unknown>;
  history?: unknown[];
} = {}) {
  const empty = getEmptyRootState();
  const { mockIdeMessenger, ...store } = createMockStore({
    config: {
      ...empty.config,
      config: {
        ...empty.config.config,
        tools: [searchWebTool, takeScreenshotTool, runTerminalCommandTool],
        experimental: experimental as any,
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
    session: {
      ...empty.session,
      mode: mode as any,
      isInEdit,
      history: (history ?? empty.session.history) as any,
    },
  });
  if (webStatus) {
    mockIdeMessenger.responses["webSearch/getStatus"] = webStatus as any;
  }
  render(
    <MemoryRouter initialEntries={["/"]}>
      <Provider store={store}>
        <IdeMessengerContext.Provider value={mockIdeMessenger}>
          <ToolRail />
          <LocationProbe />
        </IdeMessengerContext.Provider>
      </Provider>
    </MemoryRouter>,
  );
  return { ...store, mockIdeMessenger };
}

const button = (testId: string) => screen.getByTestId(testId);

function LocationProbe() {
  const location = useLocation();
  return (
    <span data-testid="location-probe">
      {location.pathname}
      {location.search}
    </span>
  );
}

function engineStatus(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    state: "ready",
    message: "",
    connected: true,
    ...overrides,
  };
}

function webStatusFor(
  primary: Record<string, unknown>,
  effectiveOrder: string[],
) {
  return {
    engines: [
      primary,
      engineStatus("exa", { connected: false }),
      engineStatus("ddgs", { state: "needs-setup", connected: false }),
      engineStatus("ddgs-duckduckgo", {
        state: "needs-setup",
        connected: false,
      }),
      engineStatus("crawl4ai", { state: "needs-setup", connected: false }),
    ].filter(
      (engine, index, all) =>
        all.findIndex((e) => e.id === engine.id) === index,
    ),
    effectiveOrder,
  };
}

describe("ToolRail", () => {
  it("shows only Think and Web: Screen, Shell and MCP servers are not toggles", async () => {
    setup();
    await screen.findByTestId("tool-rail-web-credit");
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

  it("toggles model reasoning with the Think button", async () => {
    const store = setup();
    await screen.findByTestId("tool-rail-web-credit");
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

  it("turns Web off and back on to its default policy", async () => {
    const store = setup();
    await screen.findByTestId("tool-rail-web-credit");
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

  it("shows Think and Web in Chat mode, where Search Web is readonly", async () => {
    setup({ mode: "chat" });
    await screen.findByTestId("tool-rail-web-credit");
    expect(button("tool-rail-thinking")).toBeInTheDocument();
    expect(
      button(`tool-rail-${BuiltInToolNames.SearchWeb}`),
    ).toBeInTheDocument();
  });

  it("offers the same toggles in Plan mode", async () => {
    setup({ mode: "plan" });
    await screen.findByTestId("tool-rail-web-credit");
    expect(button("tool-rail-search_web")).toBeInTheDocument();
    expect(screen.queryByTestId("tool-rail-run_terminal_command")).toBeNull();
  });

  it("explains why Think is unavailable instead of hiding it", async () => {
    const store = setup({ reasoning: false });
    await screen.findByTestId("tool-rail-web-credit");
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
    setup({ mode: "chat", reasoning: false, isInEdit: true });
    expect(screen.queryByTestId("tool-rail")).toBeNull();
  });

  it("shows primary engine name and credits beside Web", async () => {
    setup({
      experimental: {
        webSearchPreset: "crawl4ai",
        webSearchOrder: ["crawl4ai", "exa", "ddgs", "ddgs-duckduckgo"],
        webSearchConnectedEngines: ["crawl4ai"],
      },
      webStatus: webStatusFor(
        engineStatus("crawl4ai", { hasKey: true, creditsLeft: 1093.6 }),
        ["crawl4ai", "exa", "ddgs", "ddgs-duckduckgo"],
      ),
    });
    expect(button("tool-rail-web-engine-name")).toHaveTextContent("Crawl4AI");
    expect(await screen.findByTestId("tool-rail-web-credit")).toHaveTextContent(
      "1,093.6 credits",
    );
    expect(button("tool-rail-web-engine-dot").className).toContain(
      "bg-[#42c47c]",
    );
    // Narrow width: credit hides first, engine name truncates.
    expect(button("tool-rail-web-credit").className).toContain("hidden");
    expect(button("tool-rail-web-credit").className).toContain("md:inline");
    expect(button("tool-rail-web-engine-name").className).toContain("truncate");
  });

  it.each([
    ["exa", "Exa", "Keyless"],
    ["ddgs", "DDGS", "Free"],
    ["ddgs-duckduckgo", "DuckDuckGo only", "Free"],
  ])("shows %s chip label without credits", async (id, name, label) => {
    setup({
      experimental: {
        webSearchPreset: id,
        webSearchOrder: [id],
        webSearchConnectedEngines: [id],
      },
      webStatus: webStatusFor(engineStatus(id), [id]),
    });
    expect(button("tool-rail-web-engine-name")).toHaveTextContent(name);
    expect(await screen.findByTestId("tool-rail-web-credit")).toHaveTextContent(
      label,
    );
  });

  it("hides unknown paid credit instead of showing zero", async () => {
    setup({
      experimental: {
        webSearchPreset: "crawl4ai",
        webSearchOrder: ["crawl4ai"],
        webSearchConnectedEngines: ["crawl4ai"],
      },
      webStatus: webStatusFor(engineStatus("crawl4ai", { hasKey: true }), [
        "crawl4ai",
      ]),
    });
    expect(button("tool-rail-web-engine-name")).toHaveTextContent("Crawl4AI");
    // Let the status request settle, then credit stays hidden.
    await screen.findByTestId("tool-rail-web-engine");
    expect(screen.queryByTestId("tool-rail-web-credit")).toBeNull();
    expect(button("web-engine-chip")).not.toHaveTextContent("0 credits");
  });

  it("warns amber on low credit", async () => {
    setup({
      experimental: {
        webSearchPreset: "crawl4ai",
        webSearchOrder: ["crawl4ai"],
        webSearchConnectedEngines: ["crawl4ai"],
      },
      webStatus: webStatusFor(
        engineStatus("crawl4ai", { hasKey: true, creditsLeft: 42.5 }),
        ["crawl4ai"],
      ),
    });
    const credit = await screen.findByTestId("tool-rail-web-credit");
    expect(credit).toHaveTextContent("42.5 credits");
    expect(credit.className).toContain("text-[#e8b34b]");
    expect(button("tool-rail-web-engine-dot").className).toContain(
      "bg-[#e8b34b]",
    );
  });

  it("keeps engine name visible and muted when Web is off", async () => {
    setup({
      experimental: {
        webSearchPreset: "crawl4ai",
        webSearchOrder: ["crawl4ai"],
        webSearchConnectedEngines: ["crawl4ai"],
      },
      webStatus: webStatusFor(
        engineStatus("crawl4ai", { hasKey: true, creditsLeft: 1093.6 }),
        ["crawl4ai"],
      ),
    });
    await screen.findByTestId("tool-rail-web-credit");
    fireEvent.click(button("tool-rail-search_web"));
    expect(button("tool-rail-search_web")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(button("tool-rail-web-engine-name")).toHaveTextContent("Crawl4AI");
    expect(button("web-engine-chip").className).toContain("text-description");
    expect(button("tool-rail-web-engine").className).toContain("opacity-70");
  });

  it("names the fallback engine that actually answered", async () => {
    setup({
      experimental: {
        webSearchPreset: "crawl4ai",
        webSearchOrder: ["crawl4ai", "exa"],
        webSearchConnectedEngines: ["crawl4ai", "exa"],
      },
      webStatus: webStatusFor(
        engineStatus("crawl4ai", { hasKey: true, creditsLeft: 1093.6 }),
        ["crawl4ai", "exa"],
      ),
      history: [
        {
          message: { role: "assistant", content: "" },
          contextItems: [],
          toolCallStates: [
            {
              toolCallId: "call-1",
              status: "done",
              toolCall: { function: { name: "search_web" } },
              output: [
                {
                  name: "Web search warning",
                  description: "",
                  content:
                    "Web search fallback: Crawl4AI insufficient. Results below are from Exa.",
                },
                {
                  name: "Result",
                  description: "https://example.com",
                  content: "Source: Exa (MCP web_search_exa)\nTitle",
                },
              ],
            },
          ],
        },
      ],
    });
    expect(button("tool-rail-web-engine-name")).toHaveTextContent("Exa");
    expect(await screen.findByTestId("tool-rail-web-credit")).toHaveTextContent(
      "Keyless",
    );
  });

  it("separates click zones: Web toggles, engine opens the in-place picker", async () => {
    const store = setup({
      experimental: {
        webSearchPreset: "crawl4ai",
        webSearchOrder: ["crawl4ai", "exa", "ddgs", "ddgs-duckduckgo"],
        webSearchConnectedEngines: ["crawl4ai", "exa"],
      },
      webStatus: webStatusFor(
        engineStatus("crawl4ai", { hasKey: true, creditsLeft: 1093.6 }),
        ["crawl4ai", "exa", "ddgs", "ddgs-duckduckgo"],
      ),
    });
    await screen.findByTestId("tool-rail-web-credit");
    const post = vi.spyOn(store.mockIdeMessenger, "post");
    fireEvent.click(button("tool-rail-web-engine"));
    const picker = screen.getByTestId("web-engine-picker");
    expect(picker).toBeTruthy();
    expect(button("location-probe")).toHaveTextContent(/^\/$/);
    expect(
      (store.getState() as RootState).ui.toolSettings.search_web,
    ).toBeUndefined();
    // User order, primary marker, status and credit or label per engine.
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.getAttribute("data-testid"))).toEqual([
      "web-engine-option-crawl4ai",
      "web-engine-option-exa",
      "web-engine-option-ddgs",
      "web-engine-option-ddgs-duckduckgo",
    ]);
    expect(button("web-engine-option-crawl4ai")).toHaveTextContent("Primary");
    expect(button("web-engine-option-crawl4ai")).toHaveTextContent(
      "1,093.6 credits",
    );
    expect(button("web-engine-option-exa")).toHaveTextContent("Keyless");
    expect(button("web-engine-option-ddgs")).toHaveTextContent("Free");
    // Selecting a connected engine makes it primary in place, persists
    // through the shared config post Settings uses, keeps fallback order.
    fireEvent.click(button("web-engine-option-exa"));
    expect(screen.queryByTestId("web-engine-picker")).toBeNull();
    expect(button("location-probe")).toHaveTextContent(/^\/$/);
    expect(button("tool-rail-web-engine-name")).toHaveTextContent("Exa");
    const experimental = (store.getState() as RootState).config.config
      .experimental;
    expect(experimental?.webSearchPreset).toBe("exa");
    expect(experimental?.webSearchOrder).toEqual([
      "exa",
      "crawl4ai",
      "ddgs",
      "ddgs-duckduckgo",
    ]);
    expect(post).toHaveBeenCalledWith("config/updateSharedConfig", {
      webSearchPreset: "exa",
      webSearchOrder: ["exa", "crawl4ai", "ddgs", "ddgs-duckduckgo"],
    });
    // Web toggle zone still toggles only and never opens the picker.
    fireEvent.click(button("tool-rail-search_web"));
    expect(screen.queryByTestId("web-engine-picker")).toBeNull();
    expect(
      (store.getState() as RootState).ui.toolSettings.search_web,
    ).toBeDefined();
  });

  it("closes the picker on Escape and on outside click", async () => {
    setup({
      experimental: {
        webSearchPreset: "exa",
        webSearchOrder: ["exa", "crawl4ai"],
        webSearchConnectedEngines: ["exa"],
      },
      webStatus: webStatusFor(engineStatus("exa"), ["exa", "crawl4ai"]),
    });
    await screen.findByTestId("tool-rail-web-credit");
    fireEvent.click(button("tool-rail-web-engine"));
    expect(screen.getByTestId("web-engine-picker")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("web-engine-picker")).toBeNull();
    fireEvent.click(button("tool-rail-web-engine"));
    expect(screen.getByTestId("web-engine-picker")).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId("web-engine-picker")).toBeNull();
    expect(button("location-probe")).toHaveTextContent(/^\/$/);
  });

  it("shows Select engine in amber when nothing is connected", async () => {
    setup({
      experimental: {
        webSearchPreset: "crawl4ai",
        webSearchOrder: ["crawl4ai", "exa"],
        webSearchConnectedEngines: [],
      },
      webStatus: {
        engines: [
          engineStatus("crawl4ai", {
            state: "needs-setup",
            connected: false,
            hasKey: false,
          }),
          engineStatus("exa", { state: "needs-setup", connected: false }),
        ],
        effectiveOrder: ["crawl4ai", "exa"],
      },
    });
    const name = await screen.findByTestId("tool-rail-web-engine-name");
    expect(name).toHaveTextContent("Select engine");
    expect(name.className).toContain("text-[#e8b34b]");
    expect(screen.queryByTestId("tool-rail-web-credit")).toBeNull();
    // In-place list, no Settings forward. Selecting a disconnected
    // engine connects first, then makes it primary (Settings semantics).
    fireEvent.click(button("tool-rail-web-engine"));
    expect(screen.getByTestId("web-engine-picker")).toBeTruthy();
    expect(button("location-probe")).toHaveTextContent(/^\/$/);
    expect(button("web-engine-option-exa")).toHaveTextContent(
      "Needs setup or quota",
    );
    fireEvent.click(button("web-engine-option-exa"));
    await waitFor(() =>
      expect(screen.queryByTestId("web-engine-picker")).toBeNull(),
    );
    expect(button("tool-rail-web-engine-name")).toHaveTextContent("Exa");
    expect(button("location-probe")).toHaveTextContent(/^\/$/);
  });
});
