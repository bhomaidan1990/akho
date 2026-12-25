import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CapabilityDescriptor } from "../../capabilities/types";
import type { McpServerAdapter } from "../mcp/mcpAdapter";
import type { ContinueConfig, FetchFunction, IDE, Tool } from "../..";

const {
  mockDiscoverSkills,
  mockDiscoverTools,
  mockDiscoverMcpServers,
  mockGetAdapters,
} = vi.hoisted(() => ({
  mockDiscoverSkills: vi.fn(),
  mockDiscoverTools: vi.fn(),
  mockDiscoverMcpServers: vi.fn(),
  mockGetAdapters: vi.fn(),
}));

vi.mock("../../capabilities/discovery", () => ({
  discoverSkills: (...args: unknown[]) => mockDiscoverSkills(...args),
  discoverTools: (...args: unknown[]) => mockDiscoverTools(...args),
  discoverMcpServers: (...args: unknown[]) => mockDiscoverMcpServers(...args),
}));
vi.mock("../mcp/MCPManagerSingleton", () => ({
  MCPManagerSingleton: {
    getInstance: () => ({ getAdapters: () => mockGetAdapters() }),
  },
}));

import CapabilityContextProvider from "./CapabilityContextProvider";
import MCPContextProvider from "./MCPContextProvider";

const skill: CapabilityDescriptor = {
  id: "skill:workspace:review",
  kind: "skill",
  name: "review",
  description: "Review changes",
  provenance: { source: "workspace", location: ".continue/skills/review" },
  scope: { type: "workspace" },
  status: "enabled",
  validation: { state: "valid", diagnostics: [] },
};

const invalidSkill: CapabilityDescriptor = {
  ...skill,
  id: "skill:workspace:invalid",
  name: "invalid",
  validation: {
    state: "invalid",
    diagnostics: [
      {
        code: "skill.invalid",
        message: "Invalid frontmatter",
        severity: "error",
      },
    ],
  },
};

const disabledSkill: CapabilityDescriptor = {
  ...skill,
  id: "skill:workspace:disabled",
  name: "disabled",
  status: "disabled",
};

const discoveredBuiltinTool: CapabilityDescriptor = {
  id: "tool:builtin:read_file",
  kind: "tool",
  name: "read_file",
  description: "Read a file",
  provenance: { source: "builtin", origin: "Built-In" },
  scope: { type: "global" },
  status: "enabled",
  validation: { state: "valid", diagnostics: [] },
};

const connectedMcpServer: CapabilityDescriptor = {
  id: "mcp-server:mcp-server:stable-server-id",
  kind: "mcp-server",
  name: "stable-server-id",
  description: "MCP server (connected)",
  provenance: { source: "mcp-server", serverId: "stable-server-id" },
  scope: { type: "server", serverId: "stable-server-id" },
  status: "enabled",
  validation: { state: "valid", diagnostics: [] },
  metadata: { connectionStatus: "connected" },
};

const builtinTool: Tool = {
  type: "function",
  function: { name: "read_file", description: "Read a file" },
  displayTitle: "Read file",
  readonly: true,
  group: "Built-In",
  preprocessArgs: vi.fn(),
  evaluateToolCallPolicy: vi.fn(),
};

const customTool: Tool = {
  type: "function",
  function: { name: "custom_search", description: "Search a custom index" },
  displayTitle: "Custom search",
  readonly: true,
  group: "Custom",
  defaultToolPolicy: "disabled",
};

const mcpTool: Tool = {
  type: "function",
  function: { name: "mcp_server_list", description: "List remote records" },
  displayTitle: "Remote list",
  readonly: true,
  group: "Mutable server display name",
  originalFunctionName: "list",
  uri: "mcp://stable-server-id/list",
  preprocessArgs: vi.fn(),
  evaluateToolCallPolicy: vi.fn(),
};

describe("CapabilityContextProvider", () => {
  beforeEach(() => {
    mockDiscoverSkills.mockReset();
    mockDiscoverTools.mockReset();
    mockDiscoverMcpServers.mockReset();
    mockDiscoverMcpServers.mockReturnValue([]);
    mockGetAdapters.mockReset();
    mockGetAdapters.mockReturnValue(new Map());

    mockDiscoverSkills.mockResolvedValue([skill]);
    mockDiscoverTools.mockResolvedValue([discoveredBuiltinTool]);
  });

  it("integrates P0.2 and MCP adapter metadata without reading resources or invoking tools", async () => {
    mockDiscoverMcpServers.mockReturnValue([connectedMcpServer]);
    let resources: McpServerAdapter["resources"][number][] = [
      {
        uri: "file://docs/private",
        name: "Documentation resource",
        description: "Remote documentation resource",
      },
    ];
    const resourceTemplates: McpServerAdapter["resourceTemplates"][number][] = [
      {
        uriTemplate: "file://docs/{path}",
        name: "Documentation template",
        description: "Remote documentation template",
      },
    ];
    const adapter = {
      status: "connected",
      get resources() {
        return resources;
      },
      get resourceTemplates() {
        return resourceTemplates;
      },
    } as unknown as McpServerAdapter;
    mockGetAdapters.mockReturnValue(new Map([["stable-server-id", adapter]]));
    const mcpProvider = new MCPContextProvider({
      mcpId: "stable-server-id",
      serverName: "MCP server resources",
      submenuItems: [
        {
          id: "file://docs/private",
          title: "Documentation resource",
          description: "Remote documentation resource",
        },
      ],
    });
    const getContextItems = vi.spyOn(mcpProvider, "getContextItems");
    const loadSubmenuItems = vi.spyOn(mcpProvider, "loadSubmenuItems");
    const config = {
      rules: [
        {
          name: "Nested instructions",
          source: "agentFile",
          rule: "Do not include rule bodies in discovery metadata.",
          sourceFile: "/workspace/src/AGENTS.md",
          scopeDirectory: "/workspace/src",
          scopeWorkspaceDirectory: "/workspace",
        },
      ],
      tools: [builtinTool, customTool, mcpTool],
      contextProviders: [
        {
          description: {
            title: "files",
            displayTitle: "Files",
            description: "File context",
            type: "normal",
          },
        },
        mcpProvider,
      ],
      experimental: {
        enableExperimentalTools: true,
      },
      selectedModelByRole: { chat: { model: "test-model" } },
    } as unknown as ContinueConfig;
    const ide = {
      isWorkspaceRemote: vi.fn().mockResolvedValue(false),
    } as unknown as IDE;
    const fetch = vi.fn() as unknown as FetchFunction;
    const provider = new CapabilityContextProvider({});

    const items = await provider.loadSubmenuItems({ config, ide, fetch });
    const byTitle = new Map(items.map((item) => [item.title, item]));

    expect(byTitle.has("skill: review")).toBe(true);
    expect([...byTitle.keys()].some((t) => t.startsWith("recipe:"))).toBe(
      false,
    );
    expect(byTitle.get("rule: Nested instructions")?.metadata).toMatchObject({
      kind: "rule",
      name: "Nested instructions",
    });
    expect(byTitle.has("tool: read_file")).toBe(true);
    expect(byTitle.get("tool: custom_search")?.metadata).toMatchObject({
      kind: "tool",
      name: "custom_search",
      group: "Custom",
      disabledByDefault: true,
    });
    expect(byTitle.get("tool: mcp_server_list")).toMatchObject({
      id: "tool:mcp-server:stable-server-id%2Flist",
      metadata: {
        kind: "tool",
        name: "mcp_server_list",
        group: "Mutable server display name",
        disabledByDefault: false,
      },
    });
    expect(byTitle.has("mcp-server: stable-server-id")).toBe(true);
    expect(byTitle.has("context-provider: files")).toBe(true);
    expect(byTitle.has("context-provider: mcp-stable-server-id")).toBe(true);
    expect(byTitle.has("context-provider: Documentation resource")).toBe(true);
    expect(byTitle.has("context-provider: Documentation template")).toBe(true);

    expect(items.map((item) => item.title)).toEqual(
      [...items.map((item) => item.title)].sort((a, b) => a.localeCompare(b)),
    );

    expect(mockDiscoverTools).toHaveBeenCalledWith({
      rules: config.rules,
      enableExperimentalTools: true,
      enableSkillCatalog: undefined,
      enableSubagentsPhaseA: false,
      enableSubagentsPhaseB: false,
      enableSubagentsPhaseC: false,
      isRemote: false,
      modelName: "test-model",
      ide,
    });
    expect(ide.isWorkspaceRemote).toHaveBeenCalledTimes(1);
    expect(mockDiscoverMcpServers).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(builtinTool.preprocessArgs).not.toHaveBeenCalled();
    expect(builtinTool.evaluateToolCallPolicy).not.toHaveBeenCalled();
    expect(mcpTool.preprocessArgs).not.toHaveBeenCalled();
    expect(mcpTool.evaluateToolCallPolicy).not.toHaveBeenCalled();
    expect(getContextItems).not.toHaveBeenCalled();
    expect(loadSubmenuItems).not.toHaveBeenCalled();

    const resource = items.find(
      (item) => item.title === "context-provider: Documentation resource",
    );
    expect(resource).toBeDefined();
    expect(decodeURIComponent(resource!.id)).not.toContain("file://");
    const contextItems = await provider.getContextItems(resource!.id, {
      config,
      ide,
      fetch,
      fullInput: "",
      embeddingsProvider: null,
      reranker: null,
      llm: { countTokens: (content: string) => Math.ceil(content.length / 4) },
      selectedCode: [],
      isInAgentMode: false,
    } as never);
    expect(contextItems).toHaveLength(1);
    expect(contextItems[0].content).toContain(
      "Identity: context-provider:mcp-server:resource",
    );
    expect(contextItems[0].content).toContain("Source: mcp-server");
    expect(contextItems[0].content).toContain("Scope: server");
    expect(contextItems[0].content).toContain(
      "Server identity: stable-server-id",
    );
    expect(contextItems[0].content).toContain(
      "Origin: mcp-stable-server-id:resource",
    );
    expect(contextItems[0].content).not.toContain("file://docs");
    expect(contextItems[0].uri).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    expect(getContextItems).not.toHaveBeenCalled();

    resources = [
      ...resources,
      {
        uri: "file://docs/updated",
        name: "Updated documentation",
        description: "Updated resource metadata",
      },
    ];
    const refreshedItems = await provider.loadSubmenuItems({
      config,
      ide,
      fetch,
    });
    expect(
      refreshedItems.some(
        (item) => item.title === "context-provider: Updated documentation",
      ),
    ).toBe(true);
    expect(loadSubmenuItems).not.toHaveBeenCalled();
  });
  it("excludes MCP tools, servers, providers, and resources when disconnected", async () => {
    mockDiscoverSkills.mockResolvedValue([]);
    mockDiscoverTools.mockResolvedValue([]);
    mockDiscoverMcpServers.mockReturnValue([
      {
        ...connectedMcpServer,
        validation: { state: "unknown", diagnostics: [] },
      },
      {
        ...connectedMcpServer,
        id: "mcp-server:mcp-server:disabled-server-id",
        name: "disabled-server-id",
        provenance: {
          source: "mcp-server",
          serverId: "disabled-server-id",
        },
        scope: { type: "server", serverId: "disabled-server-id" },
        status: "disabled",
      },
      {
        ...connectedMcpServer,
        id: "mcp-server:mcp-server:invalid-server-id",
        name: "invalid-server-id",
        provenance: {
          source: "mcp-server",
          serverId: "invalid-server-id",
        },
        scope: { type: "server", serverId: "invalid-server-id" },
        validation: {
          state: "invalid",
          diagnostics: [
            {
              code: "mcp.test.invalid",
              message: "Invalid server fixture",
              severity: "error",
            },
          ],
        },
      },
    ]);
    mockGetAdapters.mockReturnValue(
      new Map([
        [
          "stable-server-id",
          {
            status: "connected",
            resources: [
              {
                uri: "file://docs",
                name: "Documentation resource",
                description: "Remote documentation resource",
              },
            ],
            resourceTemplates: [],
          } as unknown as McpServerAdapter,
        ],
      ]),
    );
    const mcpProvider = new MCPContextProvider({
      mcpId: "stable-server-id",
      serverName: "MCP server resources",
      submenuItems: [
        {
          id: "file://docs",
          title: "Documentation resource",
          description: "Remote documentation resource",
        },
      ],
    });
    const getContextItems = vi.spyOn(mcpProvider, "getContextItems");
    const loadSubmenuItems = vi.spyOn(mcpProvider, "loadSubmenuItems");
    const config = {
      rules: [],
      tools: [mcpTool],
      contextProviders: [mcpProvider],
      experimental: {},
      selectedModelByRole: {},
    } as unknown as ContinueConfig;
    const provider = new CapabilityContextProvider({});
    const items = await provider.loadSubmenuItems({
      config,
      ide: {
        isWorkspaceRemote: vi.fn().mockResolvedValue(false),
      } as unknown as IDE,
      fetch: vi.fn() as unknown as FetchFunction,
    });

    expect(items).toHaveLength(0);
    expect(loadSubmenuItems).not.toHaveBeenCalled();
    expect(mcpProvider.getContextItems).not.toHaveBeenCalled();
    expect(mcpTool.preprocessArgs).not.toHaveBeenCalled();
    expect(mcpTool.evaluateToolCallPolicy).not.toHaveBeenCalled();
  });
  it("excludes disabled and invalid descriptors", async () => {
    mockDiscoverSkills.mockResolvedValue([skill, disabledSkill, invalidSkill]);
    mockDiscoverTools.mockResolvedValue([]);

    const provider = new CapabilityContextProvider({});
    const items = await provider.loadSubmenuItems({
      config: {
        rules: [],
        tools: [],
        contextProviders: [],
        experimental: {},
        selectedModelByRole: {},
      } as unknown as ContinueConfig,
      ide: {
        isWorkspaceRemote: vi.fn().mockResolvedValue(false),
      } as unknown as IDE,
      fetch: vi.fn() as unknown as FetchFunction,
    });

    expect(items.map((item) => item.title)).toEqual(["skill: review"]);
  });

  it("re-discovers on each request so file/config changes are not cached", async () => {
    mockDiscoverSkills.mockResolvedValueOnce([skill]).mockResolvedValueOnce([]);
    mockDiscoverTools.mockResolvedValue([]);

    const config = {
      rules: [],
      tools: [],
      contextProviders: [],
      experimental: {},
      selectedModelByRole: {},
    } as unknown as ContinueConfig;
    const provider = new CapabilityContextProvider({});
    const args = {
      config,
      ide: {
        isWorkspaceRemote: vi.fn().mockResolvedValue(false),
      } as unknown as IDE,
      fetch: vi.fn() as unknown as FetchFunction,
    };

    expect(await provider.loadSubmenuItems(args)).toHaveLength(1);
    expect(await provider.loadSubmenuItems(args)).toHaveLength(0);
    expect(mockDiscoverSkills).toHaveBeenCalledTimes(2);
    expect(mockDiscoverTools).toHaveBeenCalledTimes(2);
  });
});
