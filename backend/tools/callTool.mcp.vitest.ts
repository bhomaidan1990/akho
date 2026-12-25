import { afterEach, describe, expect, it, vi } from "vitest";
import { MCPManagerSingleton } from "../context/mcp/MCPManagerSingleton";
import { callMcpToolTool } from "@continuedev/shared/tools/definitions/callMcpTool";
import { lsTool } from "@continuedev/shared/tools/definitions/ls";
import { callTool, encodeMCPToolUri } from "./callTool";
import {
  fieldNamesFromValidationMessage,
  recordMcpToolFailure,
} from "../diagnostics/mcpFailureLedger";
import { mcpValidationLoopGuard } from "../context/mcp/mcpValidationLoopGuard";

// Observe ledger writes and field scans without touching disk. The
// real field extraction and canonicalization still run.
vi.mock("../diagnostics/mcpFailureLedger", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../diagnostics/mcpFailureLedger")>();
  return {
    ...actual,
    recordMcpToolFailure: vi.fn(() => null),
    fieldNamesFromValidationMessage: vi.fn(
      actual.fieldNamesFromValidationMessage,
    ),
  };
});

describe("call_mcp_tool", () => {
  afterEach(() => vi.restoreAllMocks());

  it("resolves the selected server tool and forwards its arguments through the existing MCP call path", async () => {
    const callToolMock = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "MCP result" }],
      isError: false,
    });
    const connection = {
      status: "connected",
      options: { timeout: 12000 },
      tools: [{ name: "list_items" }],
      // Adapter contract (mcpAdapter.ts); schema validation and the
      // configured timeout are asserted at the SDK boundary in
      // mcpAdapter.vitest.ts.
      callTool: callToolMock,
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);

    const targetTool = {
      type: "function" as const,
      function: {
        name: "inventory_list_items",
        description: "List items",
        parameters: {
          type: "object",
          properties: { limit: { type: "number" } },
        },
      },
      displayTitle: "Inventory list_items",
      readonly: true,
      uri: encodeMCPToolUri("inventory", "list_items"),
      group: "Inventory",
    };
    const result = await callTool(
      callMcpToolTool,
      {
        id: "call-1",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "inventory",
            tool_name: "list_items",
            arguments: { limit: 5 },
          }),
        },
      } as any,
      { tool: callMcpToolTool, config: { tools: [targetTool] } } as any,
    );

    expect(result.errorMessage).toBeUndefined();
    expect(result.contextItems[0].content).toBe("MCP result");
    // Third argument carries the caller abort signal through the
    // adapter (coherence 9); undefined when the caller has none.
    expect(callToolMock).toHaveBeenCalledWith(
      "list_items",
      { limit: 5 },
      { signal: undefined },
    );
  });

  it("activates a trusted enabled disconnected server once, then executes", async () => {
    const callToolMock = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "activated result" }],
      isError: false,
    });
    const connection: any = {
      status: "not-connected",
      options: { id: "inventory", name: "Inventory", timeout: 12000 },
      errors: [],
      tools: [],
      callTool: callToolMock,
    };
    const manager = MCPManagerSingleton.getInstance();
    vi.spyOn(manager, "getConnection").mockReturnValue(connection);
    const refresh = vi
      .spyOn(manager, "refreshConnection")
      .mockImplementation(async () => {
        connection.status = "connected";
        connection.tools = [
          {
            name: "list_items",
            description: "List items",
            inputSchema: { type: "object", properties: {} },
          },
        ];
      });
    const result = await callTool(
      callMcpToolTool,
      {
        id: "call-activate",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "inventory",
            tool_name: "list_items",
            arguments: {},
          }),
        },
      } as any,
      { tool: callMcpToolTool, config: { tools: [] } } as any,
    );
    expect(result.errorMessage).toBeUndefined();
    expect(result.contextItems[0].content).toBe("activated result");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(callToolMock).toHaveBeenCalledWith(
      "list_items",
      {},
      {
        signal: undefined,
      },
    );
  });

  it("never activates a disabled server silently", async () => {
    const connection: any = {
      status: "disabled",
      options: { id: "inventory", name: "Inventory" },
      errors: [],
      tools: [{ name: "list_items" }],
      callTool: vi.fn(),
    };
    const manager = MCPManagerSingleton.getInstance();
    vi.spyOn(manager, "getConnection").mockReturnValue(connection);
    const refresh = vi.spyOn(manager, "refreshConnection");
    const result = await callTool(
      callMcpToolTool,
      {
        id: "call-disabled",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "inventory",
            tool_name: "list_items",
            arguments: {},
          }),
        },
      } as any,
      { tool: callMcpToolTool, config: { tools: [] } } as any,
    );
    expect(result.errorMessage).toContain("is disabled");
    expect(result.errorMessage).toContain("never be enabled silently");
    expect(refresh).not.toHaveBeenCalled();
    expect(connection.callTool).not.toHaveBeenCalled();
  });

  it("makes one reconnection attempt for a connection error, then reports it", async () => {
    const connection: any = {
      status: "error",
      options: { id: "inventory", name: "Inventory" },
      errors: ["Failed to connect. Check the URL and retry."],
      tools: [],
      callTool: vi.fn(),
    };
    const manager = MCPManagerSingleton.getInstance();
    vi.spyOn(manager, "getConnection").mockReturnValue(connection);
    const refresh = vi
      .spyOn(manager, "refreshConnection")
      .mockResolvedValue(undefined as any);
    const result = await callTool(
      callMcpToolTool,
      {
        id: "call-reconnect-fails",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "inventory",
            tool_name: "list_items",
            arguments: {},
          }),
        },
      } as any,
      { tool: callMcpToolTool, config: { tools: [] } } as any,
    );
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(result.errorMessage).toContain("could not be activated");
    expect(result.errorMessage).toContain("connection-error");
    expect(connection.callTool).not.toHaveBeenCalled();
  });

  it("states a preset is not configured instead of installing it", async () => {
    const manager = MCPManagerSingleton.getInstance();
    vi.spyOn(manager, "getConnection").mockReturnValue(undefined);
    const result = await callTool(
      callMcpToolTool,
      {
        id: "call-preset",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "blender-lab",
            tool_name: "create_object",
            arguments: {},
          }),
        },
      } as any,
      { tool: callMcpToolTool, config: { tools: [] } } as any,
    );
    expect(result.errorMessage).toContain("is not configured");
    expect(result.errorMessage).toContain("Do not install it automatically");
  });

  it("rejects non-object arguments instead of silently invoking the tool with an empty object", async () => {
    const result = await callTool(
      callMcpToolTool,
      {
        id: "call-invalid-args",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "inventory",
            tool_name: "list_items",
            arguments: [],
          }),
        },
      } as any,
      { tool: callMcpToolTool, config: { tools: [] } } as any,
    );

    expect(result.errorMessage).toContain(
      "call_mcp_tool requires arguments to be a JSON object",
    );
  });

  it("rejects direct MCP non-object arguments before coercion", async () => {
    const callToolMock = vi.fn();
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue({
      status: "connected",
      options: {},
      tools: [{ name: "list_items", inputSchema: { type: "object" } }],
      callTool: callToolMock,
    } as any);
    const directTool = {
      type: "function" as const,
      function: {
        name: "inventory_list_items",
        parameters: { type: "object", properties: {} },
      },
      displayTitle: "Inventory list_items",
      readonly: true,
      uri: encodeMCPToolUri("inventory", "list_items"),
      group: "Inventory",
    };
    const result = await callTool(
      directTool as any,
      {
        id: "call-direct-array",
        type: "function",
        function: { name: "inventory_list_items", arguments: "[1,2]" },
      } as any,
      { tool: directTool, config: { tools: [directTool] } } as any,
    );
    expect(result.errorMessage).toContain("must be a JSON object");
    expect(callToolMock).not.toHaveBeenCalled();
  });

  it("reports missing server_id before non-object wrapper arguments", async () => {
    const result = await callTool(
      callMcpToolTool,
      {
        id: "call-missing-server",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({ tool_name: "list_items", arguments: [] }),
        },
      } as any,
      { tool: callMcpToolTool, config: { tools: [] } } as any,
    );
    expect(result.errorMessage).toContain("server_id is required");
  });

  it("fails closed when the requested server tool is no longer configured", async () => {
    const result = await callTool(
      callMcpToolTool,
      {
        id: "call-2",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "inventory",
            tool_name: "deleted_tool",
            arguments: {},
          }),
        },
      } as any,
      { tool: callMcpToolTool, config: { tools: [] } } as any,
    );
    expect(result.errorMessage).toContain("Unknown MCP server");
    expect(result.errorMessage).toContain("server_id");
  });

  it("returns needed fields when required MCP arguments are missing", async () => {
    const connection = {
      status: "connected",
      options: { timeout: 12000 },
      tools: [
        {
          name: "inspect_artifact",
          inputSchema: {
            type: "object",
            required: ["path"],
            properties: { path: { type: "string" } },
          },
        },
      ],
      callTool: vi.fn(),
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);
    const targetTool = {
      type: "function" as const,
      function: { name: "rea_inspect", description: "Inspect", parameters: {} },
      displayTitle: "REA inspect",
      readonly: true,
      uri: encodeMCPToolUri("rea", "inspect_artifact"),
      group: "REA",
    };
    const result = await callTool(
      callMcpToolTool,
      {
        id: "call-3",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "rea",
            tool_name: "inspect_artifact",
            arguments: {},
          }),
        },
      } as any,
      { tool: callMcpToolTool, config: { tools: [targetTool] } } as any,
    );
    expect(result.errorMessage).toContain("missing required: path");
    expect(result.errorMessage).toContain('"path":"string"');
    expect(connection.callTool).not.toHaveBeenCalled();
  });

  it("preserves structuredContent and adds classification guidance on isError results", async () => {
    const connection = {
      status: "connected",
      options: { timeout: 12000 },
      tools: [
        { name: "create_item" },
        { name: "list_items", annotations: { readOnlyHint: true } },
      ],
      callTool: vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "quota exceeded for this workspace" }],
        isError: true,
        structuredContent: {
          code: "quota_exceeded",
          apiKey: "sk-secretvalue123456",
        },
      }),
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);
    const targetTool = {
      type: "function" as const,
      function: {
        name: "inventory_create",
        description: "Create",
        parameters: {},
      },
      displayTitle: "Inventory create_item",
      uri: encodeMCPToolUri("inventory", "create_item"),
      group: "Inventory",
    };
    const result = await callTool(
      targetTool as any,
      {
        id: "call-error",
        type: "function",
        function: { name: "inventory_create", arguments: "{}" },
      } as any,
      { tool: targetTool, config: { tools: [targetTool] } } as any,
    );
    expect(result.errorMessage).toContain("quota exceeded for this workspace");
    expect(result.errorMessage).toContain("MCP failure classification:");
    expect(result.errorMessage).toContain("Structured error content:");
    expect(result.errorMessage).toContain("quota_exceeded");
    expect(result.errorMessage).not.toContain("sk-secretvalue");
  });

  it("adds side-effect-unknown guidance when an MCP call times out", async () => {
    const timeout = Object.assign(
      new Error('MCP tool "create_item" timed out after 20s'),
      { code: -32001 },
    );
    const connection = {
      status: "connected",
      options: { timeout: 20000 },
      tools: [
        { name: "create_item" },
        { name: "list_items", annotations: { readOnlyHint: true } },
      ],
      callTool: vi.fn().mockRejectedValue(timeout),
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);
    const targetTool = {
      type: "function" as const,
      function: {
        name: "inventory_create",
        description: "Create",
        parameters: {},
      },
      displayTitle: "Inventory create_item",
      uri: encodeMCPToolUri("inventory", "create_item"),
      group: "Inventory",
    };
    const result = await callTool(
      targetTool as any,
      {
        id: "call-timeout",
        type: "function",
        function: { name: "inventory_create", arguments: "{}" },
      } as any,
      {
        tool: targetTool,
        sessionId: "s-timeout",
        config: { tools: [targetTool] },
      } as any,
    );
    expect(result.errorMessage).toContain("SIDE_EFFECT_UNKNOWN");
    expect(result.errorMessage).toContain(
      "Do not retry blindly, state may already be changed, verify with a read-only tool first.",
    );
    expect(result.errorMessage).toContain("list_items");
    expect(result.mcpError).toEqual({
      code: "SIDE_EFFECT_UNKNOWN",
      serverId: "inventory",
      toolName: "create_item",
      retrySafe: false,
      sideEffectUnknown: true,
    });
  });

  it("blocks an identical retry after an ambiguous failure until a read-only call succeeds", async () => {
    const timeout = Object.assign(
      new Error('MCP tool "create_item" timed out after 20s'),
      { code: -32001 },
    );
    const createMock = vi
      .fn()
      .mockRejectedValueOnce(timeout)
      .mockResolvedValue({
        content: [{ type: "text", text: "created" }],
        isError: false,
      });
    const connection = {
      status: "connected",
      options: { timeout: 20000 },
      tools: [
        { name: "create_item" },
        { name: "list_items", annotations: { readOnlyHint: true } },
      ],
      callTool: vi.fn(async (name: string) =>
        name === "create_item"
          ? createMock()
          : { content: [{ type: "text", text: "[]" }], isError: false },
      ),
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);
    const createTool = {
      type: "function" as const,
      function: {
        name: "inventory_create",
        description: "Create",
        parameters: {},
      },
      displayTitle: "Inventory create_item",
      uri: encodeMCPToolUri("inventory", "create_item"),
      group: "Inventory",
    };
    const listTool = {
      ...createTool,
      function: { name: "inventory_list", description: "List", parameters: {} },
      displayTitle: "Inventory list_items",
      uri: encodeMCPToolUri("inventory", "list_items"),
    };
    const extras = (tool: any) =>
      ({
        tool,
        sessionId: "guard-session-1",
        config: { tools: [createTool, listTool] },
      }) as any;
    const call = (tool: any, name: string) =>
      callTool(
        tool,
        {
          id: `call-${name}`,
          type: "function",
          function: { name, arguments: JSON.stringify({ name: "a" }) },
        } as any,
        extras(tool),
      );

    const first = await call(createTool, "inventory_create");
    expect(first.errorMessage).toContain("SIDE_EFFECT_UNKNOWN");
    expect(createMock).toHaveBeenCalledTimes(1);

    const blocked = await call(createTool, "inventory_create");
    expect(blocked.errorMessage).toContain("Blocked duplicate MCP call");
    expect(createMock).toHaveBeenCalledTimes(1);

    const read = await call(listTool, "inventory_list");
    expect(read.errorMessage).toBeUndefined();

    const retry = await call(createTool, "inventory_create");
    expect(retry.errorMessage).toBeUndefined();
    expect(retry.contextItems[0].content).toBe("created");
    expect(createMock).toHaveBeenCalledTimes(2);
  });
});

describe("MCP retry discipline (#432)", () => {
  afterEach(() => vi.restoreAllMocks());

  const listTool = {
    type: "function" as const,
    function: {
      name: "inventory_list",
      description: "List",
      parameters: { type: "object", properties: {} },
    },
    displayTitle: "Inventory list_items",
    readonly: true,
    uri: encodeMCPToolUri("inventory", "list_items"),
    group: "Inventory",
  };

  function mockConnection(callToolMock: any) {
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue({
      status: "connected",
      options: { timeout: 12000 },
      tools: [{ name: "list_items", annotations: { readOnlyHint: true } }],
      callTool: callToolMock,
    } as any);
  }

  function callList(extras: Record<string, unknown> = {}) {
    return callTool(
      listTool as any,
      {
        id: "call-retry",
        type: "function",
        function: { name: "inventory_list", arguments: "{}" },
      } as any,
      {
        tool: listTool,
        config: { tools: [listTool] },
        ...extras,
      } as any,
    );
  }

  const rateLimited = (retryAfterMs: number) =>
    Object.assign(new Error("rate limited"), { status: 429, retryAfterMs });

  it("retries a transient rate-limit failure once with identical arguments, then succeeds", async () => {
    const callToolMock = vi
      .fn()
      .mockRejectedValueOnce(rateLimited(1))
      .mockResolvedValue({
        content: [{ type: "text", text: "items after retry" }],
        isError: false,
      });
    mockConnection(callToolMock);

    const result = await callList();

    expect(result.errorMessage).toBeUndefined();
    expect(result.contextItems[0].content).toBe("items after retry");
    expect(callToolMock).toHaveBeenCalledTimes(2);
    // Third argument carries the caller abort signal (merged path).
    expect(callToolMock).toHaveBeenNthCalledWith(
      1,
      "list_items",
      {},
      {
        signal: undefined,
      },
    );
    expect(callToolMock).toHaveBeenNthCalledWith(
      2,
      "list_items",
      {},
      {
        signal: undefined,
      },
    );
  });

  it("retries an isError transient failure once through call_mcp_tool", async () => {
    const callToolMock = vi
      .fn()
      .mockResolvedValueOnce({
        content: [{ type: "text", text: "rate limited, retry in 1ms" }],
        isError: true,
      })
      .mockResolvedValue({
        content: [{ type: "text", text: "wrapped retry result" }],
        isError: false,
      });
    mockConnection(callToolMock);

    const result = await callTool(
      callMcpToolTool,
      {
        id: "call-retry-wrapped",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "inventory",
            tool_name: "list_items",
            arguments: {},
          }),
        },
      } as any,
      { tool: callMcpToolTool, config: { tools: [listTool] } } as any,
    );

    expect(result.errorMessage).toBeUndefined();
    expect(result.contextItems[0].content).toBe("wrapped retry result");
    expect(callToolMock).toHaveBeenCalledTimes(2);
  });

  it("stops after one retry and counts the final failure once in the loop guard", async () => {
    const callToolMock = vi.fn().mockRejectedValue(rateLimited(1));
    mockConnection(callToolMock);

    const result = await callList({ sessionId: "retry-session-1" });

    expect(callToolMock).toHaveBeenCalledTimes(2);
    expect(result.errorMessage).toContain("RATE_LIMITED");
    expect(result.errorMessage).not.toContain("second identical failure");
    expect(result.mcpError).toMatchObject({
      code: "RATE_LIMITED",
      retrySafe: true,
      sideEffectUnknown: false,
    });
  });

  it.each([
    [
      "permission",
      Object.assign(new Error("permission denied"), { status: 403 }),
      "PERMISSION_DENIED",
    ],
    [
      "validation",
      Object.assign(new Error("invalid arguments"), { status: 400 }),
      "VALIDATION_FAILED",
    ],
  ])("never retries a %s failure unchanged", async (_label, failure, code) => {
    const callToolMock = vi.fn().mockRejectedValue(failure);
    mockConnection(callToolMock);

    const result = await callList();

    expect(callToolMock).toHaveBeenCalledTimes(1);
    expect(result.errorMessage).toContain(code);
  });

  it("never retries a side-effect-unknown failure", async () => {
    const createTool = {
      ...listTool,
      function: {
        name: "inventory_create",
        description: "Create",
        parameters: { type: "object", properties: {} },
      },
      displayTitle: "Inventory create_item",
      readonly: false,
      uri: encodeMCPToolUri("inventory", "create_item"),
    };
    const callToolMock = vi.fn().mockRejectedValue(
      Object.assign(new Error('MCP tool "create_item" timed out'), {
        code: -32001,
      }),
    );
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue({
      status: "connected",
      options: { timeout: 12000 },
      tools: [
        { name: "create_item" },
        { name: "list_items", annotations: { readOnlyHint: true } },
      ],
      callTool: callToolMock,
    } as any);

    const result = await callTool(
      createTool as any,
      {
        id: "call-retry-unknown",
        type: "function",
        function: { name: "inventory_create", arguments: "{}" },
      } as any,
      { tool: createTool, config: { tools: [createTool] } } as any,
    );

    expect(callToolMock).toHaveBeenCalledTimes(1);
    expect(result.errorMessage).toContain("SIDE_EFFECT_UNKNOWN");
  });

  it("does not auto-retry a side-effecting tool without an abort signal, even when rate limited", async () => {
    const createTool = {
      ...listTool,
      function: {
        name: "inventory_create",
        description: "Create",
        parameters: { type: "object", properties: {} },
      },
      displayTitle: "Inventory create_item",
      readonly: false,
      uri: encodeMCPToolUri("inventory", "create_item"),
    };
    const callToolMock = vi.fn().mockRejectedValue(rateLimited(1));
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue({
      status: "connected",
      options: { timeout: 12000 },
      tools: [{ name: "create_item" }],
      callTool: callToolMock,
    } as any);

    const result = await callTool(
      createTool as any,
      {
        id: "call-retry-write",
        type: "function",
        function: { name: "inventory_create", arguments: "{}" },
      } as any,
      { tool: createTool, config: { tools: [createTool] } } as any,
    );

    expect(callToolMock).toHaveBeenCalledTimes(1);
    expect(result.errorMessage).toContain("RATE_LIMITED");
  });

  const createToolForRetry = {
    ...listTool,
    function: {
      name: "inventory_create",
      description: "Create",
      parameters: { type: "object", properties: {} },
    },
    displayTitle: "Inventory create_item",
    readonly: false,
    uri: encodeMCPToolUri("inventory", "create_item"),
  };

  function callCreate(callToolMock: any, extras: Record<string, unknown> = {}) {
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue({
      status: "connected",
      options: { timeout: 12000 },
      tools: [{ name: "create_item" }],
      callTool: callToolMock,
    } as any);
    return callTool(
      createToolForRetry as any,
      {
        id: "call-retry-write-signal",
        type: "function",
        function: { name: "inventory_create", arguments: "{}" },
      } as any,
      {
        tool: createToolForRetry,
        config: { tools: [createToolForRetry] },
        ...extras,
      } as any,
    );
  }

  it("retries a side-effecting tool once when proven not executed and an abort signal is plumbed", async () => {
    const controller = new AbortController();
    const callToolMock = vi
      .fn()
      .mockRejectedValueOnce(rateLimited(1))
      .mockResolvedValue({
        content: [{ type: "text", text: "created after retry" }],
        isError: false,
      });

    const result = await callCreate(callToolMock, {
      abortSignal: controller.signal,
    });

    expect(result.errorMessage).toBeUndefined();
    expect(result.contextItems[0].content).toBe("created after retry");
    expect(callToolMock).toHaveBeenCalledTimes(2);
    expect(callToolMock).toHaveBeenNthCalledWith(
      1,
      "create_item",
      {},
      {
        signal: controller.signal,
      },
    );
    expect(callToolMock).toHaveBeenNthCalledWith(
      2,
      "create_item",
      {},
      {
        signal: controller.signal,
      },
    );
  });

  it("retries a side-effecting tool once after connection refused, which proves it did not execute", async () => {
    const controller = new AbortController();
    const callToolMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1"))
      .mockResolvedValue({
        content: [{ type: "text", text: "created after reconnect" }],
        isError: false,
      });

    const result = await callCreate(callToolMock, {
      abortSignal: controller.signal,
    });

    expect(result.errorMessage).toBeUndefined();
    expect(result.contextItems[0].content).toBe("created after reconnect");
    expect(callToolMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      "upstream 503",
      Object.assign(new Error("upstream unavailable"), { status: 503 }),
      "SIDE_EFFECT_UNKNOWN",
    ],
    [
      "timeout",
      Object.assign(new Error('MCP tool "create_item" timed out'), {
        code: -32001,
      }),
      "SIDE_EFFECT_UNKNOWN",
    ],
    [
      "connection closed",
      new Error("connection closed"),
      "SIDE_EFFECT_UNKNOWN",
    ],
  ])(
    "never retries a side-effecting %s failure, even with an abort signal",
    async (_label, failure, code) => {
      const controller = new AbortController();
      const callToolMock = vi.fn().mockRejectedValue(failure);

      const result = await callCreate(callToolMock, {
        abortSignal: controller.signal,
      });

      expect(callToolMock).toHaveBeenCalledTimes(1);
      expect(result.errorMessage).toContain(code);
      expect(result.mcpError).toMatchObject({
        retrySafe: false,
        sideEffectUnknown: true,
      });
    },
  );

  it("does not execute the side-effecting retry when Stop aborts during the wait", async () => {
    const controller = new AbortController();
    const callToolMock = vi.fn().mockImplementation(async () => {
      setTimeout(() => controller.abort(), 10);
      throw rateLimited(1000);
    });

    const result = await callCreate(callToolMock, {
      abortSignal: controller.signal,
    });

    expect(callToolMock).toHaveBeenCalledTimes(1);
    // Stop during the retry wait surfaces as cancellation, not as the
    // original rate-limit error, and the retry never executes.
    expect(result.errorMessage).toContain("cancelled");
    expect(result.errorMessage).toContain("aborted before it completed");
  });

  it("does not wait out a long Retry-After inside the turn", async () => {
    const callToolMock = vi.fn().mockRejectedValue(rateLimited(60_000));
    mockConnection(callToolMock);

    const started = Date.now();
    const result = await callList();

    expect(callToolMock).toHaveBeenCalledTimes(1);
    expect(result.errorMessage).toContain("RATE_LIMITED");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("does not retry after the caller aborted", async () => {
    const callToolMock = vi.fn().mockRejectedValue(rateLimited(1));
    mockConnection(callToolMock);
    const controller = new AbortController();
    controller.abort();

    const result = await callList({ abortSignal: controller.signal });

    // Merged cancellation path: an already-aborted caller never
    // reaches the server, so there is nothing to retry and the
    // cancellation is not counted as a tool failure.
    expect(callToolMock).toHaveBeenCalledTimes(0);
    expect(result.errorMessage).toContain("cancelled");
    expect(result.mcpError).toBeUndefined();
  });
});

describe("MCP image results", () => {
  afterEach(() => vi.restoreAllMocks());

  const viewportTool = {
    type: "function" as const,
    function: { name: "blender_look", parameters: { type: "object" } },
    displayTitle: "blender look",
    readonly: true,
    uri: encodeMCPToolUri("blender", "look"),
    group: "blender",
  };

  async function look(chat: object, describer?: object) {
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue({
      status: "connected",
      tools: [{ name: "look" }],
      callTool: vi.fn().mockResolvedValue({
        content: [{ type: "image", mimeType: "image/png", data: "iVBORw0K" }],
        isError: false,
      }),
    } as any);
    return callTool(
      viewportTool,
      {
        id: "look-1",
        type: "function",
        function: { name: "blender_look", arguments: "{}" },
      } as any,
      {
        tool: viewportTool,
        config: {
          tools: [viewportTool],
          selectedModelByRole: { chat },
          modelsByRole: { chat: describer ? [chat, describer] : [chat] },
          experimental: describer
            ? { modelRoles: { imageDescription: "Vision" } }
            : {},
        },
      } as any,
    );
  }

  const textModel = {
    providerName: "ollama",
    model: "mistral-5-nano",
    title: "Text",
    capabilities: { uploadImage: false },
  };

  it("passes an MCP image to a chat model that can see it", async () => {
    const result = await look({
      ...textModel,
      title: "Sees",
      capabilities: { uploadImage: true },
    });
    expect(result.errorMessage).toBeUndefined();
    expect(result.contextItems[0].imageUrl).toBe(
      "data:image/png;base64,iVBORw0K",
    );
  });

  it("blocks a declared image-output MCP tool before execution for a text-only model without a describer (issue 446)", async () => {
    const serverCall = vi.fn().mockResolvedValue({
      content: [{ type: "image", mimeType: "image/png", data: "iVBORw0K" }],
      isError: false,
    });
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue({
      status: "connected",
      tools: [
        {
          name: "look",
          inputSchema: { type: "object" },
          _meta: {
            "continue/modalities": { input: ["text"], output: ["image"] },
          },
        },
      ],
      options: { command: "some-server", args: [] },
      callTool: serverCall,
    } as any);
    const result = await callTool(
      viewportTool,
      {
        id: "look-gated",
        type: "function",
        function: { name: "blender_look", arguments: "{}" },
      } as any,
      {
        tool: viewportTool,
        config: {
          tools: [viewportTool],
          selectedModelByRole: { chat: textModel },
          modelsByRole: { chat: [textModel] },
          experimental: {},
        },
      } as any,
    );
    expect(serverCall).not.toHaveBeenCalled();
    expect(result.errorMessage).toContain("MCP tool unavailable");
    expect(result.errorMessage).toContain("cannot see images");
    expect(result.errorMessage).toContain("text-output tool");
  });

  it("blocks the same image-output tool through call_mcp_tool (issue 446)", async () => {
    const serverCall = vi.fn();
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue({
      status: "connected",
      tools: [
        {
          name: "look",
          inputSchema: { type: "object" },
          _meta: {
            "continue/modalities": { input: ["text"], output: ["image"] },
          },
        },
      ],
      options: { command: "some-server", args: [] },
      callTool: serverCall,
    } as any);
    const result = await callTool(
      callMcpToolTool,
      {
        id: "look-wrapper-gated",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "blender",
            tool_name: "look",
            arguments: {},
          }),
        },
      } as any,
      {
        tool: callMcpToolTool,
        config: {
          tools: [viewportTool],
          selectedModelByRole: { chat: textModel },
          modelsByRole: { chat: [textModel] },
          experimental: {},
        },
      } as any,
    );
    expect(serverCall).not.toHaveBeenCalled();
    expect(result.errorMessage).toContain("MCP tool unavailable");
  });

  it("still runs a text-output MCP tool for a text-only model (issue 446)", async () => {
    const serverCall = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "snapshot text" }],
      isError: false,
    });
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue({
      status: "connected",
      tools: [
        {
          name: "look",
          inputSchema: { type: "object" },
          _meta: {
            "continue/modalities": { input: ["text"], output: ["text"] },
          },
        },
      ],
      options: { command: "some-server", args: [] },
      callTool: serverCall,
    } as any);
    const result = await callTool(
      viewportTool,
      {
        id: "look-text",
        type: "function",
        function: { name: "blender_look", arguments: "{}" },
      } as any,
      {
        tool: viewportTool,
        config: {
          tools: [viewportTool],
          selectedModelByRole: { chat: textModel },
          modelsByRole: { chat: [textModel] },
          experimental: {},
        },
      } as any,
    );
    expect(serverCall).toHaveBeenCalledTimes(1);
    expect(result.errorMessage).toBeUndefined();
    expect(result.contextItems[0].content).toBe("snapshot text");
  });

  // Mandatory capability matrix (issue 446): direct and wrapper calls
  // share one backend decision. Vision and a vision describer allow,
  // missing config and a non-vision describer block, the text
  // neighbour runs, and preset screenshot tools block both ways.
  const visionModel = {
    ...textModel,
    title: "Vision",
    capabilities: { uploadImage: true },
  };
  const configFor = (chat: any, describer?: any) => ({
    tools: [viewportTool],
    selectedModelByRole: { chat },
    modelsByRole: { chat: describer ? [chat, describer] : [chat] },
    experimental: describer
      ? { modelRoles: { imageDescription: describer.title } }
      : {},
  });
  async function declaredCall(options: {
    wrapper?: boolean;
    config: any;
    liveOutput?: string[];
    snapshotOutput?: string[];
    content?: any[];
    describerChat?: any;
  }) {
    const serverCall = vi.fn().mockResolvedValue({
      content: options.content ?? [
        { type: "image", mimeType: "image/png", data: "iVBORw0K" },
      ],
      isError: false,
    });
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue({
      status: "connected",
      tools: [
        {
          name: "look",
          inputSchema: { type: "object" },
          _meta: {
            "continue/modalities": {
              input: ["text"],
              output: options.liveOutput ?? ["image"],
            },
          },
        },
      ],
      options: { command: "some-server", args: [] },
      callTool: serverCall,
    } as any);
    const target = options.snapshotOutput
      ? {
          ...viewportTool,
          mcpModalities: {
            input: ["text"],
            output: options.snapshotOutput,
            source: "meta",
          },
        }
      : viewportTool;
    const config = { ...options.config, tools: [target] };
    const result = options.wrapper
      ? await callTool(
          callMcpToolTool,
          {
            id: "matrix-wrapper",
            type: "function",
            function: {
              name: "call_mcp_tool",
              arguments: JSON.stringify({
                server_id: "blender",
                tool_name: "look",
                arguments: {},
              }),
            },
          } as any,
          { tool: callMcpToolTool, config } as any,
        )
      : await callTool(
          target as any,
          {
            id: "matrix-direct",
            type: "function",
            function: { name: "blender_look", arguments: "{}" },
          } as any,
          { tool: target, config } as any,
        );
    return { result, serverCall };
  }

  it("capability matrix: vision and describer allow direct and wrapper", async () => {
    for (const wrapper of [false, true]) {
      const vision = await declaredCall({
        wrapper,
        config: configFor(visionModel),
      });
      expect(vision.serverCall).toHaveBeenCalledTimes(1);
      expect(vision.result.errorMessage).toBeUndefined();
      const describer = {
        ...visionModel,
        chat: vi.fn(async () => ({
          role: "assistant",
          content: "A cone.",
        })),
      };
      const described = await declaredCall({
        wrapper,
        config: configFor(textModel, describer),
      });
      expect(described.serverCall).toHaveBeenCalledTimes(1);
      expect(described.result.errorMessage).toBeUndefined();
      expect(described.result.contextItems[0].content).toContain("A cone.");
    }
  });

  it("capability matrix: missing config and non-vision describer block, no crash", async () => {
    for (const wrapper of [false, true]) {
      const missing = await declaredCall({
        wrapper,
        config: { tools: [viewportTool] },
      });
      expect(missing.serverCall).not.toHaveBeenCalled();
      expect(missing.result.errorMessage).toContain("MCP tool unavailable");
      const noModels = await declaredCall({
        wrapper,
        config: {
          tools: [viewportTool],
          selectedModelByRole: { chat: textModel },
          experimental: { modelRoles: { imageDescription: "Vision" } },
        },
      });
      expect(noModels.serverCall).not.toHaveBeenCalled();
      const nonVisionDescriber = await declaredCall({
        wrapper,
        config: configFor(textModel, { ...textModel, title: "Vision" }),
      });
      expect(nonVisionDescriber.serverCall).not.toHaveBeenCalled();
      expect(nonVisionDescriber.result.errorMessage).toContain(
        "cannot see images",
      );
    }
  });

  it("capability matrix: model change and describer removal or addition flip the gate", async () => {
    const describer = {
      ...visionModel,
      chat: vi.fn(async () => ({ role: "assistant", content: "A cone." })),
    };
    const withDescriber = await declaredCall({
      config: configFor(textModel, describer),
    });
    expect(withDescriber.serverCall).toHaveBeenCalledTimes(1);
    const removed = await declaredCall({ config: configFor(textModel) });
    expect(removed.serverCall).not.toHaveBeenCalled();
    const added = await declaredCall({
      config: configFor(textModel, describer),
    });
    expect(added.serverCall).toHaveBeenCalledTimes(1);
    const visionChat = await declaredCall({
      config: configFor(visionModel),
    });
    expect(visionChat.serverCall).toHaveBeenCalledTimes(1);
    const textChat = await declaredCall({ config: configFor(textModel) });
    expect(textChat.serverCall).not.toHaveBeenCalled();
  });

  it("stale snapshot modalities lose to the live connection tool", async () => {
    const staleText = await declaredCall({
      config: configFor(textModel),
      liveOutput: ["image"],
      snapshotOutput: ["text"],
    });
    expect(staleText.serverCall).not.toHaveBeenCalled();
    expect(staleText.result.errorMessage).toContain("MCP tool unavailable");
    const staleImage = await declaredCall({
      config: configFor(textModel),
      liveOutput: ["text"],
      snapshotOutput: ["image"],
      content: [{ type: "text", text: "now text" }],
    });
    expect(staleImage.serverCall).toHaveBeenCalledTimes(1);
    expect(staleImage.result.contextItems[0].content).toBe("now text");
  });

  it("preset screenshot tools block direct and wrapper, text neighbour runs", async () => {
    const shotTool = {
      type: "function" as const,
      function: {
        name: "browser_take_screenshot",
        parameters: { type: "object" },
      },
      displayTitle: "Browser take_screenshot",
      readonly: true,
      uri: encodeMCPToolUri("browser", "take_screenshot"),
      group: "Browser",
      originalFunctionName: "take_screenshot",
    };
    const snapTool = {
      ...shotTool,
      function: {
        name: "browser_take_snapshot",
        parameters: { type: "object" },
      },
      displayTitle: "Browser take_snapshot",
      uri: encodeMCPToolUri("browser", "take_snapshot"),
      originalFunctionName: "take_snapshot",
    };
    for (const wrapper of [false, true]) {
      const serverCall = vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "snapshot text" }],
        isError: false,
      });
      vi.spyOn(
        MCPManagerSingleton.getInstance(),
        "getConnection",
      ).mockReturnValue({
        status: "connected",
        tools: [
          { name: "take_screenshot", inputSchema: { type: "object" } },
          { name: "take_snapshot", inputSchema: { type: "object" } },
        ],
        options: {
          command: "npx",
          args: ["-y", "chrome-devtools-mcp@1.17.0"],
        },
        callTool: serverCall,
      } as any);
      const config = {
        tools: [shotTool, snapTool],
        selectedModelByRole: { chat: textModel },
        modelsByRole: { chat: [textModel] },
        experimental: {},
      };
      const shot = wrapper
        ? await callTool(
            callMcpToolTool,
            {
              id: "shot-wrapper",
              type: "function",
              function: {
                name: "call_mcp_tool",
                arguments: JSON.stringify({
                  server_id: "browser",
                  tool_name: "take_screenshot",
                  arguments: {},
                }),
              },
            } as any,
            { tool: callMcpToolTool, config } as any,
          )
        : await callTool(
            shotTool as any,
            {
              id: "shot-direct",
              type: "function",
              function: { name: "browser_take_screenshot", arguments: "{}" },
            } as any,
            { tool: shotTool, config } as any,
          );
      expect(shot.errorMessage).toContain("MCP tool unavailable");
      expect(serverCall).not.toHaveBeenCalled();
      const snap = await callTool(
        snapTool as any,
        {
          id: "snap-direct",
          type: "function",
          function: { name: "browser_take_snapshot", arguments: "{}" },
        } as any,
        { tool: snapTool, config } as any,
      );
      expect(snap.errorMessage).toBeUndefined();
      expect(snap.contextItems[0].content).toBe("snapshot text");
      expect(serverCall).toHaveBeenCalledTimes(1);
    }
  });

  it("describer failure after execution preserves text with a notice, no retry error", async () => {
    const describer = {
      ...visionModel,
      chat: vi.fn(async () => {
        throw new Error("describer unavailable");
      }),
    };
    const { result, serverCall } = await declaredCall({
      config: configFor(textModel, describer),
      content: [
        { type: "text", text: "diagram saved" },
        { type: "image", mimeType: "image/png", data: "iVBORw0K" },
      ],
    });
    expect(serverCall).toHaveBeenCalledTimes(1);
    expect(result.errorMessage).toBeUndefined();
    const joined = result.contextItems.map((item) => item.content).join("\n");
    expect(joined).toContain("diagram saved");
    expect(joined).toContain("could not be described");
    expect(joined).toContain("Do not retry");
    expect(result.contextItems.some((item) => item.imageUrl)).toBe(false);
  });

  it("describes an MCP image with the image description model for a text-only chat model", async () => {
    const chat = vi.fn(async () => ({
      role: "assistant",
      content: "A cone on a sphere.",
    }));
    const result = await look(textModel, {
      providerName: "ollama",
      model: "lfm3-vl",
      title: "Vision",
      capabilities: { uploadImage: true },
      chat,
    });
    expect(result.errorMessage).toBeUndefined();
    expect(result.contextItems[0].imageUrl).toBeUndefined();
    expect(result.contextItems[0].content).toBe(
      "Tool output image: you cannot see images, so the image model Vision looked at it. What it shows:\nA cone on a sphere.",
    );
    expect(chat).toHaveBeenCalledTimes(1);
  });
});

describe("malformed tool arguments", () => {
  afterEach(() => vi.restoreAllMocks());

  const call = (name: string, args: string) =>
    ({
      id: "call-1",
      type: "function",
      function: { name, arguments: args },
    }) as any;

  it("does not list the workspace for a truncated ls call", async () => {
    const listDir = vi.fn().mockResolvedValue([]);
    const extras = {
      config: { tools: [] },
      ide: {
        getWorkspaceDirs: async () => ["file:///workspace"],
        fileExists: async () => true,
        listDir,
      },
    } as any;

    const result = await callTool(
      lsTool,
      call("ls", '{"dirPath": "src/secret'),
      extras,
    );

    expect(result.errorMessage).toMatch(/ls.*not valid JSON/);
    expect(result.errorMessage).not.toContain("secret");
    expect(result.contextItems).toEqual([]);
    expect(listDir).not.toHaveBeenCalled();

    await callTool(lsTool, call("ls", ""), extras);
    expect(listDir).toHaveBeenCalled();
  });

  it("never sends a truncated call to an MCP server", async () => {
    const callToolMock = vi.fn().mockResolvedValue({ content: [] });
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue({
      status: "connected",
      options: {},
      tools: [{ name: "list_items" }],
      callTool: callToolMock,
    } as any);
    const tool = {
      ...lsTool,
      function: { ...lsTool.function, name: "inventory_list_items" },
      uri: encodeMCPToolUri("inventory", "list_items"),
    };

    const result = await callTool(
      tool,
      call("inventory_list_items", '{"limit": '),
      { tool, config: { tools: [tool] } } as any,
    );

    expect(result.errorMessage).toMatch(/not valid JSON/);
    expect(callToolMock).not.toHaveBeenCalled();
  });
});

describe("built-in tool failure guidance", () => {
  it("appends structured guidance to a thrown built-in failure", async () => {
    const tool = {
      type: "function" as const,
      function: {
        name: "no_such_builtin_tool",
        description: "Missing",
        parameters: {},
      },
      displayTitle: "Missing",
      group: "Test",
    };
    const result = await callTool(
      tool as any,
      {
        id: "call-builtin",
        type: "function",
        function: { name: "no_such_builtin_tool", arguments: "{}" },
      } as any,
      { tool, config: { tools: [tool] } } as any,
    );
    expect(result.errorMessage).toContain(
      'Tool "no_such_builtin_tool" not found',
    );
    expect(result.errorMessage).toContain(
      "Tool failure classification: RESOURCE_NOT_FOUND",
    );
    expect(result.mcpError).toBeUndefined();
  });

  it("breaks a repeated validation loop and resets after a corrected call", async () => {
    const callToolMock = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "session started" }],
      isError: false,
    });
    const connection = {
      status: "connected",
      options: { timeout: 12000 },
      tools: [
        {
          name: "start_session",
          inputSchema: {
            type: "object",
            properties: {
              session_id: { type: "string", maxLength: 8 },
            },
          },
        },
      ],
      callTool: callToolMock,
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);
    const targetTool = {
      type: "function" as const,
      function: { name: "draw_start", description: "Start", parameters: {} },
      displayTitle: "Draw start",
      uri: encodeMCPToolUri("draw", "start_session"),
      group: "Draw",
    };
    const extras = {
      tool: callMcpToolTool,
      sessionId: "loop-test-session",
      config: { tools: [targetTool] },
    } as any;
    const attempt = (args: Record<string, unknown>, id: string) =>
      callTool(
        callMcpToolTool,
        {
          id,
          type: "function",
          function: {
            name: "call_mcp_tool",
            arguments: JSON.stringify({
              server_id: "draw",
              tool_name: "start_session",
              arguments: args,
            }),
          },
        } as any,
        extras,
      );

    const first = await attempt({ session_id: "invented-value" }, "loop-1");
    expect(first.errorMessage).toContain(
      "session_id must be at most 8 characters",
    );
    const second = await attempt(
      { session_id: "another-too-long-value" },
      "loop-2",
    );
    expect(second.errorMessage).toContain("materially change");
    expect(callToolMock).not.toHaveBeenCalled();

    // A materially corrected call after the escalated guidance succeeds
    // and resets the counter for this server and tool.
    const corrected = await attempt({}, "loop-3");
    expect(corrected.errorMessage).toBeUndefined();
    expect(callToolMock).toHaveBeenCalledTimes(1);

    const afterReset = await attempt(
      { session_id: "invented-value" },
      "loop-4",
    );
    expect(afterReset.errorMessage).toContain(
      "session_id must be at most 8 characters",
    );
    expect(afterReset.errorMessage).not.toContain("materially change");
    const secondAgain = await attempt(
      { session_id: "another-too-long-value" },
      "loop-5",
    );
    expect(secondAgain.errorMessage).toContain("materially change");
    const third = await attempt(
      { session_id: "third-too-long-value" },
      "loop-6",
    );
    expect(third.errorMessage).toContain("Do not retry this tool again");
    // The blocked third failure never reached the MCP server.
    expect(callToolMock).toHaveBeenCalledTimes(1);
  });

  it("breaks a repeated no-active-session loop before the third server call", async () => {
    const callToolMock = vi.fn().mockResolvedValue({
      content: [
        {
          type: "text",
          text: "Error: No active session. Call start_session first. To continue an earlier diagram, pass its session_id.",
        },
      ],
      isError: true,
    });
    const connection = {
      status: "connected",
      // Recognized Draw.io preset invocation supplies declared
      // session metadata (issue 440); the server name alone does not.
      options: {
        timeout: 12000,
        command: "npx",
        args: ["-y", "@next-ai-drawio/mcp-server@0.4.15"],
      },
      tools: [
        {
          name: "create_new_diagram",
          inputSchema: {
            type: "object",
            required: ["xml"],
            properties: { xml: { type: "string" } },
          },
        },
      ],
      callTool: callToolMock,
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);
    const targetTool = {
      type: "function" as const,
      function: {
        name: "draw_create",
        description: "Create",
        parameters: {},
      },
      displayTitle: "Draw create",
      uri: encodeMCPToolUri("next-ai-draw-io", "create_new_diagram"),
      group: "Draw",
    };
    const extras = {
      tool: callMcpToolTool,
      sessionId: "state-loop-session",
      config: { tools: [targetTool] },
    } as any;
    const attempt = (id: string) =>
      callTool(
        callMcpToolTool,
        {
          id,
          type: "function",
          function: {
            name: "call_mcp_tool",
            arguments: JSON.stringify({
              server_id: "next-ai-draw-io",
              tool_name: "create_new_diagram",
              arguments: { xml: "<mxCell/>" },
            }),
          },
        } as any,
        extras,
      );

    const first = await attempt("state-1");
    expect(first.errorMessage).toContain(
      "start_session once with empty arguments",
    );
    expect(first.errorMessage).toContain(
      "Do not pass session_id to create_new_diagram",
    );
    const second = await attempt("state-2");
    expect(second.errorMessage).toContain("second");
    expect(callToolMock).toHaveBeenCalledTimes(2);
    const third = await attempt("state-3");
    expect(third.errorMessage).toContain("Do not retry this tool again");
    expect(callToolMock).toHaveBeenCalledTimes(2);
  });

  it("uses generic recovery guidance for unrelated MCP servers", async () => {
    const callToolMock = vi.fn().mockResolvedValue({
      content: [
        {
          type: "text",
          text: "Error: No active session. The session must be initialized.",
        },
      ],
      isError: true,
    });
    const connection = {
      status: "connected",
      options: { timeout: 12000 },
      tools: [{ name: "list_items", inputSchema: { type: "object" } }],
      callTool: callToolMock,
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);
    const targetTool = {
      type: "function" as const,
      function: {
        name: "inventory_list_items",
        description: "List items",
        parameters: {},
      },
      displayTitle: "List items",
      uri: encodeMCPToolUri("inventory", "list_items"),
      group: "Inventory",
    };
    const result = await callTool(
      callMcpToolTool,
      {
        id: "generic-session-state",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "inventory",
            tool_name: "list_items",
            arguments: {},
          }),
        },
      } as any,
      {
        tool: callMcpToolTool,
        sessionId: "generic-session-state",
        config: { tools: [targetTool] },
      } as any,
    );

    expect(result.errorMessage).toContain("discovered tools and documentation");
    expect(result.errorMessage).not.toContain(
      "Recovery sequence: call start_session",
    );
    expect(result.errorMessage).not.toContain("empty arguments {}");
    expect(callToolMock).toHaveBeenCalledTimes(1);
  });
});

describe("schema-aware MCP failure guidance (issue 439)", () => {
  afterEach(() => vi.restoreAllMocks());

  const drawTools = [
    {
      name: "start_session",
      inputSchema: {
        type: "object",
        properties: {
          session_id: {
            type: "string",
            pattern: "^mcp-[a-z0-9-]{1,64}$",
          },
        },
      },
    },
    {
      name: "create_new_diagram",
      inputSchema: {
        type: "object",
        required: ["xml"],
        properties: {
          xml: {
            type: "string",
            description: "the mxCell elements of one page",
          },
        },
      },
    },
    { name: "get_diagram", inputSchema: { type: "object" } },
  ];
  const target = (toolName: string) => ({
    type: "function" as const,
    function: { name: `draw_${toolName}`, description: "Draw", parameters: {} },
    displayTitle: toolName,
    uri: encodeMCPToolUri("draw", toolName),
    group: "Draw",
  });
  const call = (
    toolName: string,
    args: Record<string, unknown>,
    tools: any[],
  ) =>
    callTool(
      callMcpToolTool,
      {
        id: `call-${toolName}`,
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "draw",
            tool_name: toolName,
            arguments: args,
          }),
        },
      } as any,
      { tool: callMcpToolTool, config: { tools } } as any,
    );

  it("backend defense in depth rejects invented session_id before the server (issue 438)", async () => {
    const connection = {
      status: "connected",
      options: {},
      tools: drawTools,
      callTool: vi.fn().mockResolvedValue({
        content: [
          {
            type: "text",
            text: "validation failed: session_id does not match pattern",
          },
        ],
        isError: true,
      }),
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);
    const result = await call(
      "start_session",
      { session_id: "invented-value" },
      [target("start_session")],
    );
    expect(result.errorMessage).toContain("^mcp-[a-z0-9-]{1,64}$");
    expect(result.errorMessage).toContain('omit "session_id"');
    expect(result.errorMessage).toContain("instead of inventing");
    expect(result.errorMessage).not.toContain("invented-value");
    expect(connection.callTool).not.toHaveBeenCalled();
  });

  it("chained: invented session_id gets guidance, corrected call succeeds once", async () => {
    vi.mocked(recordMcpToolFailure).mockClear();
    const connection = {
      status: "connected",
      options: {},
      tools: drawTools,
      callTool: vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "session started" }],
        isError: false,
      }),
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);
    const invalid = await call(
      "start_session",
      { session_id: "invented-value" },
      [target("start_session")],
    );
    expect(invalid.errorMessage).toContain("^mcp-[a-z0-9-]{1,64}$");
    expect(invalid.errorMessage).toContain('omit "session_id"');
    expect(invalid.errorMessage).not.toContain("invented-value");
    expect(connection.callTool).not.toHaveBeenCalled();
    expect(recordMcpToolFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        classification: "VALIDATION_FAILED",
        serverId: "draw",
        toolName: "start_session",
        fieldNames: ["session_id"],
        eventId: "call-start_session",
      }),
    );
    const corrected = await call("start_session", {}, [
      target("start_session"),
    ]);
    expect(corrected.errorMessage).toBeUndefined();
    expect(corrected.contextItems[0].content).toBe("session started");
    expect(connection.callTool).toHaveBeenCalledTimes(1);
    expect(connection.callTool).toHaveBeenCalledWith(
      "start_session",
      {},
      { signal: undefined },
    );
  });

  it("root variant failure guidance and ledger name the variant fields", async () => {
    vi.mocked(recordMcpToolFailure).mockClear();
    const variantTools = [
      {
        name: "choose_thing",
        inputSchema: {
          type: "object",
          anyOf: [
            {
              type: "object",
              additionalProperties: false,
              required: ["alpha"],
              properties: {
                alpha: { type: "string", pattern: "^a-[0-9]+$" },
              },
            },
            {
              type: "object",
              additionalProperties: false,
              required: ["beta"],
              properties: { beta: { type: "string" } },
            },
          ],
        },
      },
    ];
    const connection = {
      status: "connected",
      options: {},
      tools: variantTools,
      callTool: vi.fn(),
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);
    const result = await call("choose_thing", {}, [target("choose_thing")]);
    expect(result.errorMessage).toContain(
      "arguments does not match any allowed schema variant",
    );
    expect(result.errorMessage).not.toContain("( does not");
    expect(result.errorMessage).toContain('"alpha"');
    expect(result.errorMessage).toContain('"beta"');
    expect(connection.callTool).not.toHaveBeenCalled();
    expect(recordMcpToolFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        classification: "VALIDATION_FAILED",
        serverId: "draw",
        toolName: "choose_thing",
        fieldNames: ["alpha", "beta"],
        eventId: "call-choose_thing",
      }),
    );
  });

  it("local missing xml guidance names field and description", async () => {
    const connection = {
      status: "connected",
      options: {},
      tools: drawTools,
      callTool: vi.fn(),
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);
    const result = await call("create_new_diagram", {}, [
      target("create_new_diagram"),
    ]);
    expect(result.errorMessage).toContain('required field "xml"');
    expect(result.errorMessage).toContain("mxCell elements of one page");
    expect(connection.callTool).not.toHaveBeenCalled();
  });

  it("declared session metadata names its init tool in guidance (issue 440)", async () => {
    const connection = {
      status: "connected",
      options: {
        sessionRecovery: {
          initTool: "start_session",
          initArguments: {},
          sessionBoundTools: ["create_new_diagram"],
        },
      },
      tools: drawTools,
      callTool: vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "Error: No active session" }],
        isError: true,
      }),
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);
    const result = await call("create_new_diagram", { xml: "<mxCell/>" }, [
      target("create_new_diagram"),
    ]);
    expect(result.errorMessage).toContain(
      "Call start_session once with empty arguments {}",
    );
    expect(result.errorMessage).toContain(
      "retry create_new_diagram once with all required arguments (xml)",
    );
    expect(result.errorMessage).toContain(
      "Do not pass session_id to create_new_diagram, its schema does not list it",
    );
  });

  it("unknown tool names closest exact configured tool and full list", async () => {
    vi.mocked(recordMcpToolFailure).mockClear();
    const result = await call("create_diagram", {}, [
      target("start_session"),
      target("create_new_diagram"),
      target("get_diagram"),
    ]);
    expect(result.errorMessage).toContain("Unknown MCP tool");
    expect(result.errorMessage).toContain(
      "Closest exact name: create_new_diagram",
    );
    expect(result.errorMessage).toContain(
      "create_new_diagram, get_diagram, start_session",
    );
    expect(recordMcpToolFailure).toHaveBeenCalledTimes(1);
    expect(recordMcpToolFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        classification: "TOOL_NOT_FOUND",
        serverId: "draw",
        eventId: "call-create_diagram",
      }),
    );
  });

  // Ledger and guidance coherence: one event per server failure, the
  // classification in the ledger matches the guidance, guidance names
  // both schema fields while the ledger stores canonical sorted field
  // names, and the validation message is scanned for fields once.
  const coherenceTools = [
    {
      name: "make_thing",
      inputSchema: {
        type: "object",
        required: ["alpha"],
        properties: {
          alpha: { type: "string" },
          beta_long: { type: "string", pattern: "^b-[0-9]+$" },
        },
      },
    },
  ];
  const serverMessage =
    "validation failed: beta_long does not match pattern; alpha is required";

  it.each(["isError", "thrown"])(
    "records one canonical validation event and scans fields once (%s)",
    async (mode) => {
      vi.mocked(recordMcpToolFailure).mockClear();
      vi.mocked(fieldNamesFromValidationMessage).mockClear();
      const connection = {
        status: "connected",
        options: {},
        tools: coherenceTools,
        callTool:
          mode === "isError"
            ? vi.fn().mockResolvedValue({
                content: [{ type: "text", text: serverMessage }],
                isError: true,
              })
            : vi.fn().mockRejectedValue(new Error(serverMessage)),
      };
      vi.spyOn(
        MCPManagerSingleton.getInstance(),
        "getConnection",
      ).mockReturnValue(connection as any);
      // Locally valid arguments, so pre-approval/backend validation
      // (issue 438) lets the call reach the server; the server then
      // reports its own validation failure naming both fields. An
      // invalid beta_long would now be rejected locally and never
      // produce this server-message coherence path.
      const result = await call(
        "make_thing",
        { alpha: "a", beta_long: "b-123" },
        [target("make_thing")],
      );
      expect(connection.callTool).toHaveBeenCalledTimes(1);
      expect(result.errorMessage).toContain('Field "beta_long"');
      expect(result.errorMessage).toContain('required field "alpha"');
      expect(fieldNamesFromValidationMessage).toHaveBeenCalledTimes(1);
      expect(recordMcpToolFailure).toHaveBeenCalledTimes(1);
      expect(recordMcpToolFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          classification: "VALIDATION_FAILED",
          serverId: "draw",
          toolName: "make_thing",
          fieldNames: ["alpha", "beta_long"],
          eventId: "call-make_thing",
        }),
      );
    },
  );

  it("diagnostics failure never changes the tool error", async () => {
    vi.mocked(recordMcpToolFailure).mockClear();
    vi.mocked(recordMcpToolFailure).mockImplementationOnce(() => {
      throw new Error("ledger unavailable");
    });
    const connection = {
      status: "connected",
      options: {},
      tools: drawTools,
      callTool: vi.fn().mockResolvedValue({
        content: [
          {
            type: "text",
            text: "validation failed: session_id does not match pattern",
          },
        ],
        isError: true,
      }),
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);
    const result = await call(
      "start_session",
      { session_id: "invented-value" },
      [target("start_session")],
    );
    expect(result.errorMessage).toContain("^mcp-[a-z0-9-]{1,64}$");
    expect(result.errorMessage).toContain('omit "session_id"');
  });
});

describe("MCP failure loop recovery (issue 437)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("stops alternating unknown-tool and no-session failures at the budget with an exact sequence", async () => {
    const callToolMock = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "Error: No active session." }],
      isError: true,
    });
    const connection = {
      status: "connected",
      options: { timeout: 12000 },
      tools: [
        { name: "start_session", inputSchema: { type: "object" } },
        {
          name: "create_new_diagram",
          inputSchema: {
            type: "object",
            required: ["xml"],
            properties: { xml: { type: "string" } },
          },
        },
      ],
      callTool: callToolMock,
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);
    const targetTool = {
      type: "function" as const,
      function: { name: "draw_create", description: "Create", parameters: {} },
      displayTitle: "Draw create",
      uri: encodeMCPToolUri("draw-loop-437", "create_new_diagram"),
      group: "Draw",
    };
    const extras = {
      tool: callMcpToolTool,
      sessionId: "loop-437-session",
      config: { tools: [targetTool] },
    } as any;
    const attempt = (toolName: string, args: object, id: string) =>
      callTool(
        callMcpToolTool,
        {
          id,
          type: "function",
          function: {
            name: "call_mcp_tool",
            arguments: JSON.stringify({
              server_id: "draw-loop-437",
              tool_name: toolName,
              arguments: args,
            }),
          },
        } as any,
        extras,
      );

    const results = [
      await attempt("invented_one", {}, "alt-1"),
      await attempt("create_new_diagram", { xml: "<a/>" }, "alt-2"),
      await attempt("invented_two", {}, "alt-3"),
      await attempt("create_new_diagram", { xml: "<b/>" }, "alt-4"),
      await attempt("invented_three", {}, "alt-5"),
    ];
    // Escalating guidance before the budget is exhausted.
    expect(results[2].errorMessage).toContain("consecutive MCP failure 3");
    const stopped = results[4];
    expect(stopped.mcpError?.loopStop?.consecutiveFailures).toBe(5);
    expect(stopped.mcpError?.loopStop?.failureSequence).toEqual([
      "TOOL_NOT_FOUND (invented_one)",
      "RESOURCE_NOT_FOUND (create_new_diagram)",
      "TOOL_NOT_FOUND (invented_two)",
      "RESOURCE_NOT_FOUND (create_new_diagram)",
      "TOOL_NOT_FOUND (invented_three)",
    ]);
    expect(stopped.errorMessage).toContain("Stopped MCP failure loop");
    expect(stopped.errorMessage).toContain("Recovery steps:");
    expect(stopped.errorMessage).not.toContain("<a/>");
    // Only the two known-tool attempts reached the MCP server.
    expect(callToolMock).toHaveBeenCalledTimes(2);

    // A further attempt is blocked before the server with the summary.
    const blocked = await attempt(
      "create_new_diagram",
      { xml: "<c/>" },
      "alt-6",
    );
    expect(blocked.mcpError?.loopStop?.failureSequence).toHaveLength(5);
    expect(callToolMock).toHaveBeenCalledTimes(2);
  });

  it("corrected recovery within budget succeeds and resets the count (issue 437)", async () => {
    let sessionActive = false;
    const callToolMock = vi.fn(async (toolName: string) => {
      if (toolName === "start_session") {
        sessionActive = true;
        return { content: [{ type: "text", text: "started" }], isError: false };
      }
      return sessionActive
        ? { content: [{ type: "text", text: "created" }], isError: false }
        : {
            content: [{ type: "text", text: "Error: No active session." }],
            isError: true,
          };
    });
    const connection = {
      status: "connected",
      options: { timeout: 12000 },
      tools: [
        { name: "start_session", inputSchema: { type: "object" } },
        {
          name: "create_new_diagram",
          inputSchema: {
            type: "object",
            required: ["xml"],
            properties: { xml: { type: "string" } },
          },
        },
      ],
      callTool: callToolMock,
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);
    const mkTool = (name: string) => ({
      type: "function" as const,
      function: { name: `draw_${name}`, description: name, parameters: {} },
      displayTitle: name,
      uri: encodeMCPToolUri("draw-recovery-437", name),
      group: "Draw",
    });
    const extras = {
      tool: callMcpToolTool,
      sessionId: "recovery-437-session",
      config: {
        tools: [mkTool("start_session"), mkTool("create_new_diagram")],
      },
    } as any;
    const attempt = (toolName: string, args: object, id: string) =>
      callTool(
        callMcpToolTool,
        {
          id,
          type: "function",
          function: {
            name: "call_mcp_tool",
            arguments: JSON.stringify({
              server_id: "draw-recovery-437",
              tool_name: toolName,
              arguments: args,
            }),
          },
        } as any,
        extras,
      );

    expect(
      (await attempt("create_new_diagram", { xml: "<a/>" }, "rec-1"))
        .errorMessage,
    ).toContain("No active session");
    expect(
      (await attempt("create_new_diagram", { xml: "<a/>" }, "rec-2"))
        .errorMessage,
    ).toContain("second identical");
    expect(
      (await attempt("start_session", {}, "rec-3")).errorMessage,
    ).toBeUndefined();
    const retried = await attempt(
      "create_new_diagram",
      { xml: "<a/>" },
      "rec-4",
    );
    expect(retried.errorMessage).toBeUndefined();
    expect(retried.contextItems[0].content).toBe("created");
    // Count reset: a new failure starts at one, with no escalation.
    sessionActive = false;
    const afterReset = await attempt(
      "create_new_diagram",
      { xml: "<b/>" },
      "rec-5",
    );
    expect(afterReset.errorMessage).toContain("No active session");
    expect(afterReset.errorMessage).not.toContain("second identical");
    expect(afterReset.mcpError?.loopStop).toBeUndefined();
  });
  it("outer-catch fallback counts the loop and stops repeated unparseable wrapper arguments", async () => {
    const extras = {
      tool: callMcpToolTool,
      sessionId: "outer-catch-session",
      config: { tools: [] },
    } as any;
    let result: any;
    for (let i = 1; i <= 3; i++) {
      result = await callTool(
        callMcpToolTool,
        {
          id: `outer-${i}`,
          type: "function",
          function: {
            name: "call_mcp_tool",
            arguments:
              '{"server_id":"outer-srv","tool_name":"outer_tool","arguments":',
          },
        } as any,
        extras,
      );
    }
    expect(result.mcpError?.loopStop?.summary).toContain(
      "Stopped MCP failure loop",
    );
    expect(result.errorMessage).toContain("Stopped MCP failure loop");
    expect(
      mcpValidationLoopGuard.consecutiveCount(
        "outer-catch-session",
        "outer-srv",
      ),
    ).toBe(3);
  });

  it("missing session safe-stops and cancellation never counts", async () => {
    const missing = await callTool(
      callMcpToolTool,
      {
        id: "missing-session-1",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "no-session-srv",
            tool_name: "invented",
            arguments: {},
          }),
        },
      } as any,
      { tool: callMcpToolTool, config: { tools: [] } } as any,
    );
    expect(missing.mcpError?.loopStop?.summary).toContain(
      "accounting unavailable",
    );
    const controller = new AbortController();
    controller.abort();
    const cancelled = await callTool(
      callMcpToolTool,
      {
        id: "cancelled-1",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "cancel-srv",
            tool_name: "invented",
            arguments: {},
          }),
        },
      } as any,
      {
        tool: callMcpToolTool,
        sessionId: "cancel-session",
        abortSignal: controller.signal,
        config: { tools: [] },
      } as any,
    );
    expect(cancelled.errorMessage).toContain("cancelled");
    expect(cancelled.mcpError).toBeUndefined();
    expect(
      mcpValidationLoopGuard.consecutiveCount("cancel-session", "cancel-srv"),
    ).toBe(0);
  });
});

describe("model kind attribution (issue 477)", () => {
  afterEach(() => vi.restoreAllMocks());

  const targetTool = {
    type: "function" as const,
    function: {
      name: "draw_create_new_diagram",
      description: "Draw",
      parameters: { type: "object" },
    },
    displayTitle: "create_new_diagram",
    uri: encodeMCPToolUri("draw", "create_new_diagram"),
    group: "Draw",
  };
  const unknownToolCall = (selectedModel: any) =>
    callTool(
      callMcpToolTool,
      {
        id: "call-kind",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "draw",
            tool_name: "no_such_tool",
            arguments: {},
          }),
        },
      } as any,
      {
        tool: callMcpToolTool,
        sessionId: "session-kind",
        config: {
          tools: [targetTool],
          selectedModelByRole: { chat: selectedModel },
        },
      } as any,
    );

  it("backend callTool records local system-message kind, never the model name", async () => {
    vi.mocked(recordMcpToolFailure).mockClear();
    const result = await unknownToolCall({
      providerName: "ollama",
      model: "private-local-model:8b",
      apiBase: "http://localhost:11434",
      capabilities: { tools: false },
    });
    expect(result.errorMessage).toContain("Unknown MCP tool");
    expect(recordMcpToolFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        classification: "TOOL_NOT_FOUND",
        modelKind: "local/system-message",
      }),
    );
    expect(
      JSON.stringify(vi.mocked(recordMcpToolFailure).mock.calls),
    ).not.toContain("private-local-model");
  });

  it("backend callTool records cloud native-tool kind with same derivation", async () => {
    vi.mocked(recordMcpToolFailure).mockClear();
    await unknownToolCall({
      providerName: "anthropic",
      model: "private-cloud-model",
      capabilities: { tools: true },
    });
    expect(recordMcpToolFailure).toHaveBeenCalledWith(
      expect.objectContaining({ modelKind: "cloud/native-tool" }),
    );
    expect(
      JSON.stringify(vi.mocked(recordMcpToolFailure).mock.calls),
    ).not.toContain("private-cloud-model");
  });

  it("missing model config records unknown without changing the error", async () => {
    vi.mocked(recordMcpToolFailure).mockClear();
    const result = await unknownToolCall(undefined);
    expect(result.errorMessage).toContain("Unknown MCP tool");
    expect(recordMcpToolFailure).toHaveBeenCalledWith(
      expect.objectContaining({ modelKind: "unknown" }),
    );
  });
});
