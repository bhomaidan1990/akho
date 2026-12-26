import type { ManagedMcpServer, Tool } from "@continuedev/shared";
import { screen, within } from "@testing-library/dom";
import { act } from "@testing-library/react";
import { serializeTool } from "@continuedev/shared/tools";
import {
  callMcpToolTool,
  editFileTool,
  readFileTool,
  runTerminalCommandTool,
} from "@continuedev/shared/tools/definitions";
import { getToolNameFromMCPServer } from "@continuedev/shared/tools/mcpToolName";
import { describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../../context/MockIdeMessenger";
import { updateConfig } from "../../../redux/slices/configSlice";
import { toggleToolGroupSetting } from "../../../redux/slices/uiSlice";
import { setupStore } from "../../../redux/store";
import { renderWithProviders } from "../../../util/test/render";
import { McpSection } from "./McpSection";
import { ToolsSection } from "./ToolsSection";
import { WebSearchSection } from "./WebSearchSection";

const sayName = getToolNameFromMCPServer("echo", "say");
const sayTool = {
  type: "function",
  displayTitle: "say",
  originalFunctionName: "say",
  function: {
    name: sayName,
    description: "Say something back",
    parameters: { type: "object", properties: {} },
  },
  readonly: false,
  group: "echo",
  uri: "mcp://ws-echo/say",
} as Tool;

async function seedTools(store: ReturnType<typeof setupStore>) {
  await act(async () => {
    store.dispatch(
      updateConfig({
        ...store.getState().config.config,
        tools: [
          serializeTool(readFileTool),
          serializeTool(editFileTool),
          serializeTool(runTerminalCommandTool),
          serializeTool(callMcpToolTool),
          sayTool,
        ],
      }),
    );
  });
}

async function renderSeeded(
  ui: React.ReactElement,
  mockIdeMessenger = new MockIdeMessenger(),
) {
  const store = setupStore({ ideMessenger: mockIdeMessenger });
  const rendered = await renderWithProviders(ui, { mockIdeMessenger, store });
  await seedTools(store);
  return { ...rendered, store };
}

const echo: ManagedMcpServer = {
  id: "ws-echo",
  name: "echo",
  origin: "workspace-mcp-json",
  sourceFile: "file:///ws/.mcp.json",
  fingerprint: "reviewed-echo",
  status: "untrusted",
  trust: "untrusted",
  enabled: false,
  editable: true,
  transport: "stdio",
  command: "node",
  args: ["echo.mjs"],
  tools: [],
  prompts: [],
  resources: [],
  errors: [],
  infos: [],
  isProtectedResource: false,
};

describe("Tools settings", () => {
  it("lists only built-in tools, grouped by what they do", async () => {
    await renderSeeded(<ToolsSection />);
    const reads = screen.getByRole("region", { name: /Read and search/ });
    const changes = screen.getByRole("region", { name: /Make changes/ });
    expect(within(reads).getByText("Read File")).toBeInTheDocument();
    expect(within(changes).getByText("Edit File")).toBeInTheDocument();
    expect(screen.queryByText("Call MCP Tool")).not.toBeInTheDocument();
    expect(screen.queryByText("say")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /MCP server/ }),
    ).not.toBeInTheDocument();
  });

  it("filters tools and changes a policy with one click", async () => {
    const { user, store } = await renderSeeded(<ToolsSection />);
    await user.type(screen.getByLabelText("Filter tools"), "edit");
    expect(screen.queryByText("Read File")).not.toBeInTheDocument();
    const policy = screen.getByTestId(
      `tool-policy-item-${editFileTool.function.name}`,
    );
    await user.click(within(policy).getByRole("radio", { name: "Auto" }));
    expect(store.getState().ui.toolSettings[editFileTool.function.name]).toBe(
      "allowedWithoutPermission",
    );
    expect(within(policy).getByRole("radio", { name: "Auto" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("sets a whole group with one switch and shows Mixed once a tool differs", async () => {
    const { user, store } = await renderSeeded(<ToolsSection />);
    expect(
      screen.queryByRole("switch", { name: /built-in tools/i }),
    ).not.toBeInTheDocument();
    const changes = screen.getByTestId("tool-group-policy-change");
    const shell = screen.getByTestId(
      `tool-policy-item-${runTerminalCommandTool.function.name}`,
    );
    expect(
      within(shell)
        .getAllByRole("radio")
        .map((radio) => radio.textContent),
    ).toEqual(["Auto", "Ask", "Off"]);

    await user.click(within(changes).getByRole("radio", { name: "Off" }));
    const settings = () => store.getState().ui.toolSettings;
    expect(settings()[editFileTool.function.name]).toBe("disabled");
    expect(settings()[runTerminalCommandTool.function.name]).toBe("disabled");
    expect(settings()[readFileTool.function.name]).not.toBe("disabled");
    expect(within(changes).getByRole("radio", { name: "Off" })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    await user.click(within(shell).getByRole("radio", { name: "Ask" }));
    expect(settings()[runTerminalCommandTool.function.name]).toBe(
      "allowedWithPermission",
    );
    for (const radio of within(changes).getAllByRole("radio")) {
      expect(radio).toHaveAttribute("aria-checked", "false");
    }
    expect(
      within(screen.getByRole("region", { name: /Make changes/ })).getByText(
        "Mixed",
      ),
    ).toBeInTheDocument();
  });

  it("offers to turn built-in tools back on when they were turned off", async () => {
    const { user, store } = await renderSeeded(<ToolsSection />);
    await act(async () => {
      store.dispatch(toggleToolGroupSetting("Built-In"));
    });
    expect(
      within(screen.getByTestId("tool-group-policy-read")).getByRole("radio", {
        name: "Auto",
      }),
    ).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Turn on" }));
    expect(store.getState().ui.toolGroupSettings["Built-In"]).toBe("include");
    expect(
      screen.queryByRole("button", { name: "Turn on" }),
    ).not.toBeInTheDocument();
  });

  it("keeps web search off the Tools page", async () => {
    await renderSeeded(<ToolsSection />);
    expect(
      screen.queryByRole("radiogroup", { name: "Search engine" }),
    ).not.toBeInTheDocument();
  });
});

describe("Web search settings", () => {
  it("shows generic engines, order, Connect panel and reader modes", async () => {
    const { user, store, ideMessenger } = await renderWithProviders(
      <WebSearchSection />,
    );
    const post = vi.spyOn(ideMessenger, "post");
    const engines = screen.getByRole("radiogroup", { name: "Search engine" });
    expect(engines).toHaveAccessibleDescription(
      /automatically tries the next engine/,
    );
    expect(within(engines).getByRole("radio", { name: "Exa" })).toBeChecked();
    for (const label of ["DDGS", "DuckDuckGo only", "Crawl4AI"]) {
      expect(
        within(engines).getByRole("radio", { name: label }),
      ).toBeInTheDocument();
    }
    const order = screen.getByRole("region", { name: "Engine order" });
    expect(within(order).getByText("01")).toBeInTheDocument();
    expect(within(order).getByText("04")).toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "Connect Exa" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Exa API key (optional)")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Retry/ }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Connect/ }));
    const disconnect = await screen.findByRole("button", {
      name: /Disconnect/,
    });
    expect(disconnect.className).toContain("border-warning");
    expect(disconnect.className).toContain("text-warning");
    expect(disconnect.className).not.toContain("text-error");
    for (const label of ["Automatic", "Free only", "Crawl4AI only"]) {
      expect(
        screen.getByRole("radio", { name: new RegExp(label) }),
      ).toBeInTheDocument();
    }
    await user.click(within(engines).getByRole("radio", { name: "Crawl4AI" }));
    expect(store.getState().config.config.experimental?.webSearchPreset).toBe(
      "crawl4ai",
    );
    expect(post).toHaveBeenLastCalledWith(
      "config/updateSharedConfig",
      expect.objectContaining({ webSearchPreset: "crawl4ai" }),
    );
    expect(
      screen.getByRole("region", { name: "Connect Crawl4AI" }),
    ).toBeInTheDocument();
  });
});

describe("MCP Servers settings", () => {
  it("sets MCP tool approval on the MCP page, next to its server", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responses["mcp/listServers"] = [
      {
        ...echo,
        status: "connected",
        trust: "trusted",
        enabled: true,
        tools: [
          {
            name: "say",
            description: "Say something back",
            inputSchema: { type: "object" },
          },
        ],
      },
    ];
    const { user, store } = await renderSeeded(
      <McpSection />,
      mockIdeMessenger,
    );
    const access = screen.getByRole("region", { name: "Agent access" });
    expect(within(access).getByText("Call MCP Tool")).toBeInTheDocument();
    await user.click(
      await screen.findByRole("button", { name: "Expand echo details" }),
    );
    const policy = screen.getByTestId(`tool-policy-item-${sayName}`);
    await user.click(within(policy).getByRole("radio", { name: "Off" }));
    expect(store.getState().ui.toolSettings[sayName]).toBe("disabled");
    expect(screen.queryByText(/Tools tab/)).not.toBeInTheDocument();
  });

  it("opens an unsaved workspace draft, validates it, and leaves starting to explicit trust", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responses["mcp/listServers"] = [];
    const add = vi.fn(async () => [echo]);
    const trust = vi.fn(async () => []);
    const createBlock = vi.fn();
    mockIdeMessenger.responseHandlers["mcp/addServers"] = add;
    mockIdeMessenger.responseHandlers["mcp/setServerTrust"] = trust;
    mockIdeMessenger.responseHandlers["config/addLocalWorkspaceBlock"] =
      createBlock;
    const { user } = await renderWithProviders(<McpSection />, {
      mockIdeMessenger,
    });
    await user.click(screen.getByRole("button", { name: "Add server" }));
    expect(createBlock).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Save to")).toHaveValue("workspace");
    await user.type(screen.getByLabelText("Name"), "echo");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(screen.getByRole("alert")).toHaveFocus();
    expect(screen.getByLabelText("Name")).toHaveValue("echo");
    expect(add).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText("Command"), "node");
    await user.type(screen.getByLabelText(/Arguments/), "echo.mjs");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(add).toHaveBeenCalledWith({
      scope: "workspace",
      servers: [
        expect.objectContaining({
          name: "echo",
          command: "node",
          args: ["echo.mjs"],
        }),
      ],
    });
    expect(trust).not.toHaveBeenCalled();
    await user.click(
      screen.getByRole("button", { name: "Trust and start echo" }),
    );
    expect(trust).toHaveBeenCalledWith({
      id: echo.id,
      trusted: true,
      sourceFile: echo.sourceFile,
      fingerprint: echo.fingerprint,
    });
  });

  it("offers edit and confirmed removal for a legacy draft without offering to start it", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responses["mcp/listServers"] = [
      {
        ...echo,
        command: "npx",
        args: ["-y", "<your-mcp-server>"],
        status: "not-connected",
      },
    ];
    const remove = vi.fn(async () => []);
    mockIdeMessenger.responseHandlers["mcp/removeServer"] = remove;
    const { user } = await renderWithProviders(<McpSection />, {
      mockIdeMessenger,
    });
    expect(
      screen.queryByRole("button", { name: /^(trust|start|enable)\b/i }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/placeholder/);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(remove).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Confirm remove" }));
    expect(remove).toHaveBeenCalledWith({ id: echo.id });
  });

  it("distinguishes a manager failure from a server failure and retries both", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    const connected = {
      ...echo,
      status: "connected" as const,
      trust: "trusted" as const,
      enabled: true,
    };
    const retry = vi.fn();
    mockIdeMessenger.responseHandlers["mcp/listServers"] = async (request) => {
      if (retry.mock.calls.length) return [connected];
      if (request?.reload)
        return [
          { ...connected, status: "error", errors: ["Server process exited."] },
        ];
      throw new Error("private-value");
    };
    mockIdeMessenger.responseHandlers["mcp/reloadServer"] = retry;
    const { user } = await renderWithProviders(<McpSection />, {
      mockIdeMessenger,
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      /Could not load MCP servers/,
    );
    expect(
      screen.queryByText(/private-value|Loading MCP/),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Refresh/ }));
    expect(screen.getByText(/Server process exited/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledWith({ id: echo.id });
    expect(screen.getByText("Connected")).toBeInTheDocument();
    expect(screen.queryByText(/Server process exited/)).not.toBeInTheDocument();
  });
});
