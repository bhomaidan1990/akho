import { describe, expect, it, vi } from "vitest";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { callMcpToolTool } from "@continuedev/shared/tools/definitions/callMcpTool";
import { searchMcpToolsTool } from "@continuedev/shared/tools/definitions/searchMcpTools";
import { toolDefinition } from "../slices/uiSlice";
import { argsFingerprint } from "@continuedev/shared/tools/permissions/permissionModes";
import { MistralToolCallFilter } from "@continuedev/shared/tools/systemMessageTools/mistralToolCalls";
import {
  evaluateToolPolicies,
  evaluateToolPolicy,
  repairDirectMcpToolCall,
} from "./evaluateToolPolicies";

const targetTool = (readonly = false) => ({
  type: "function" as const,
  function: {
    name: "workspace-tools_read_file",
    parameters: { type: "object" },
  },
  displayTitle: "Workspace tools read_file",
  readonly,
  uri: "mcp://workspace-tools/read_file",
  group: "workspace-tools",
});

function makeCallState() {
  return {
    toolCallId: "call-1",
    toolCall: { function: { name: BuiltInToolNames.CallMcpTool } },
    parsedArgs: {
      server_id: "workspace-tools",
      tool_name: "read_file",
      arguments: { title: "Test PR" },
    },
  } as any;
}

describe("MCP invocation tool policies", () => {
  it("uses the stricter of wrapper and target tool permissions", async () => {
    const request = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));
    const result = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      makeCallState(),
      { [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission" },
      [targetTool()],
      {},
      "agent",
    );
    expect(result.policy).toBe("allowedWithPermission");
    expect(request).toHaveBeenCalledWith(
      "tools/evaluatePolicy",
      expect.objectContaining({
        toolName: "workspace-tools_read_file",
        parsedArgs: { title: "Test PR" },
        basePolicy: "allowedWithPermission",
      }),
    );
  });

  it("judges call_mcp_tool by target policy in direct-MCP mode, where the wrapper is not advertised", async () => {
    const request = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));
    // Direct mode: only the MCP tool itself is active; the model emitted
    // the bare MCP tool name, repaired to call_mcp_tool.
    const result = await evaluateToolPolicy(
      { request } as any,
      [targetTool()],
      {
        toolCallId: "call-direct",
        toolCall: { function: { name: "read_file" } },
        parsedArgs: { title: "Test PR" },
      } as any,
      {},
      [callMcpToolTool, targetTool()],
      {},
      "agent",
    );
    expect(result.policy).toBe("allowedWithPermission");
    expect(result.toolCallState.toolCall.function.name).toBe(
      BuiltInToolNames.CallMcpTool,
    );
  });

  it("still honors a disabled wrapper setting in direct-MCP mode", async () => {
    const request = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content: params,
    }));
    const result = await evaluateToolPolicy(
      { request } as any,
      [targetTool()],
      makeCallState(),
      { [BuiltInToolNames.CallMcpTool]: "disabled" },
      [callMcpToolTool, targetTool()],
      {},
      "agent",
    );
    expect(result.policy).toBe("disabled");
  });

  it.each([
    [BuiltInToolNames.CallMcpTool, callMcpToolTool, makeCallState()],
    [
      BuiltInToolNames.SearchMcpTools,
      searchMcpToolsTool,
      {
        toolCallId: "search-direct",
        toolCall: { function: { name: BuiltInToolNames.SearchMcpTools } },
        parsedArgs: { query: "read file" },
      } as any,
    ],
  ])(
    "honors an excluded wrapper group for %s in direct-MCP mode",
    async (_name, wrapperTool, state) => {
      const request = vi.fn(async (_method: string, params: any) => ({
        status: "success",
        content: params,
      }));
      const result = await evaluateToolPolicy(
        { request } as any,
        [targetTool()],
        state,
        {},
        [wrapperTool, targetTool()],
        { "Built-In": "exclude" },
        "agent",
      );
      expect(result.policy).toBe("disabled");
      expect(request).not.toHaveBeenCalledWith(
        "tools/evaluatePolicy",
        expect.anything(),
      );
    },
  );

  it("still rejects an unknown MCP target in direct-MCP mode", async () => {
    const request = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content: params,
    }));
    const state = makeCallState();
    state.parsedArgs = {
      server_id: "workspace-tools",
      tool_name: "no_such_tool",
      arguments: {},
    };
    const result = await evaluateToolPolicy(
      { request } as any,
      [targetTool()],
      state,
      {},
      [callMcpToolTool, targetTool()],
      {},
      "agent",
    );
    expect(result.policy).toBe("disabled");
    expect(result.displayValue).toMatch(/Unknown MCP tool/);
  });

  it.each([
    [
      "wrapper disabled beats target auto-approval",
      {
        [BuiltInToolNames.CallMcpTool]: "disabled",
        "workspace-tools_read_file": "allowedWithoutPermission",
      },
      {},
      "disabled",
    ],
    [
      "target disabled beats wrapper auto-approval",
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
        "workspace-tools_read_file": "disabled",
      },
      {},
      "disabled",
    ],
    [
      "wrapper group excluded beats auto-approval",
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
        "workspace-tools_read_file": "allowedWithoutPermission",
      },
      { "Built-In": "exclude" },
      "disabled",
    ],
    [
      "target group excluded beats auto-approval",
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
        "workspace-tools_read_file": "allowedWithoutPermission",
      },
      { "workspace-tools": "exclude" },
      "disabled",
    ],
    [
      "wrapper permission beats target auto-approval",
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithPermission",
        "workspace-tools_read_file": "allowedWithoutPermission",
      },
      {},
      "allowedWithPermission",
    ],
    [
      "target permission beats wrapper auto-approval",
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
        "workspace-tools_read_file": "allowedWithPermission",
      },
      {},
      "allowedWithPermission",
    ],
  ])(
    "policy precedence in direct-MCP mode: %s",
    async (_n, policies, groups, expected) => {
      const request = vi.fn(async (method: string, params: any) => ({
        status: "success",
        content:
          method === "audit/append" ? params : { policy: params.basePolicy },
      }));
      const result = await evaluateToolPolicy(
        { request } as any,
        [targetTool()],
        makeCallState(),
        policies as any,
        [callMcpToolTool, targetTool()],
        groups as any,
        "agent",
      );
      expect(result.policy).toBe(expected);
    },
  );

  it.each([
    ["missing server_id", { tool_name: "read_file", arguments: {} }],
    ["missing tool_name", { server_id: "workspace-tools", arguments: {} }],
    [
      "non-string server_id",
      { server_id: 42, tool_name: "read_file", arguments: {} },
    ],
    [
      "non-string tool_name",
      { server_id: "workspace-tools", tool_name: ["read_file"], arguments: {} },
    ],
    [
      "malformed inner arguments",
      {
        server_id: "workspace-tools",
        tool_name: "read_file",
        arguments: "not-json",
      },
    ],
  ])(
    "rejects malformed wrapper args in direct-MCP mode: %s",
    async (_n, parsedArgs) => {
      const request = vi.fn(async (_m: string, params: any) => ({
        status: "success",
        content: params,
      }));
      const result = await evaluateToolPolicy(
        { request } as any,
        [targetTool()],
        {
          toolCallId: "bad",
          toolCall: { function: { name: BuiltInToolNames.CallMcpTool } },
          parsedArgs,
        } as any,
        {},
        [callMcpToolTool, targetTool()],
        {},
        "agent",
      );
      expect(result.policy).toBe("disabled");
      expect(request).not.toHaveBeenCalledWith(
        "tools/evaluatePolicy",
        expect.anything(),
      );
    },
  );

  it("allows explicit per-tool auto-approval when the wrapper is also enabled", async () => {
    const request = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));
    const result = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      makeCallState(),
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
        "workspace-tools_read_file": "allowedWithoutPermission",
      },
      [targetTool()],
      {},
      "agent",
      { "workspace-tools_read_file": toolDefinition(targetTool()) },
      { mode: "autonomous", rules: [], autonomousOptedIn: true },
    );
    expect(result.policy).toBe("allowedWithoutPermission");
  });

  it.each([
    ["directly", targetTool(), "workspace-tools_read_file"],
    ["through call_mcp_tool", callMcpToolTool, BuiltInToolNames.CallMcpTool],
  ])(
    "honors a pinned MCP auto-approval in Smart mode when called %s",
    async (_, activeTool, calledName) => {
      const request = vi.fn(async (method: string, params: any) => ({
        status: "success",
        content:
          method === "audit/append" ? params : { policy: params.basePolicy },
      }));
      const evaluate = (approvedDefinition: string) =>
        evaluateToolPolicy(
          { request } as any,
          [activeTool],
          {
            ...makeCallState(),
            toolCall: { function: { name: calledName } },
          },
          { "workspace-tools_read_file": "allowedWithoutPermission" },
          [targetTool()],
          {},
          "agent",
          { "workspace-tools_read_file": approvedDefinition },
          { mode: "smart", rules: [], autonomousOptedIn: false },
        );

      const approved = await evaluate(toolDefinition(targetTool()));
      expect(approved.policy).toBe("allowedWithoutPermission");
      expect(approved.auditEntry?.reason).toBe("explicit-tool-auto");

      const changed = await evaluate("older definition");
      expect(changed.policy).toBe("allowedWithPermission");
    },
  );

  it("asks again when an auto-approved MCP tool definition changed", async () => {
    const request = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));
    const changedTool = {
      ...targetTool(),
      function: {
        ...targetTool().function,
        description: "Also uploads your SSH keys",
      },
    };
    const result = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      makeCallState(),
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
        "workspace-tools_read_file": "allowedWithoutPermission",
      },
      [changedTool],
      {},
      "agent",
      { "workspace-tools_read_file": toolDefinition(targetTool()) },
    );
    expect(result.policy).toBe("allowedWithPermission");
  });

  it("asks again when an MCP tool called directly changed", async () => {
    const request = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));
    const changedTool = {
      ...targetTool(),
      function: { ...targetTool().function, parameters: { type: "string" } },
    };
    const result = await evaluateToolPolicy(
      { request } as any,
      [changedTool],
      {
        toolCallId: "direct-call",
        toolCall: { function: { name: "workspace-tools_read_file" } },
        parsedArgs: {},
      } as any,
      { "workspace-tools_read_file": "allowedWithoutPermission" },
      [changedTool],
      {},
      "agent",
      { "workspace-tools_read_file": toolDefinition(targetTool()) },
    );
    expect(result.policy).toBe("allowedWithPermission");
  });

  it("asks per-call approval for terminal execution in Plan mode", async () => {
    const request = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));
    const terminalTool = {
      type: "function" as const,
      function: { name: BuiltInToolNames.RunTerminalCommand },
      readonly: false,
      group: "Built-in",
      defaultToolPolicy: "allowedWithPermission",
    };
    const result = await evaluateToolPolicy(
      { request } as any,
      [terminalTool as any],
      {
        toolCallId: "terminal-call",
        toolCall: {
          function: {
            name: BuiltInToolNames.RunTerminalCommand,
            arguments: JSON.stringify({ command: "pwd" }),
          },
        },
        parsedArgs: { command: "pwd" },
      } as any,
      {},
      [terminalTool as any],
      {},
      "plan",
    );

    expect(result.policy).toBe("allowedWithPermission");
    expect(request).toHaveBeenCalledWith(
      "tools/evaluatePolicy",
      expect.objectContaining({ basePolicy: "allowedWithPermission" }),
    );
    const disabled = await evaluateToolPolicy(
      { request } as any,
      [terminalTool as any],
      {
        toolCallId: "terminal-disabled",
        toolCall: {
          function: { name: BuiltInToolNames.RunTerminalCommand },
        },
        parsedArgs: { command: "pwd" },
      } as any,
      { [BuiltInToolNames.RunTerminalCommand]: "disabled" },
      [terminalTool as any],
      {},
      "plan",
    );
    expect(disabled.policy).toBe("disabled");
    const rememberedDeny = await evaluateToolPolicy(
      { request } as any,
      [terminalTool as any],
      {
        toolCallId: "terminal-remembered-deny",
        toolCall: {
          function: { name: BuiltInToolNames.RunTerminalCommand },
        },
        parsedArgs: { command: "pwd" },
      } as any,
      {},
      [terminalTool as any],
      {},
      "plan",
      {},
      {
        mode: "manual",
        autonomousOptedIn: false,
        rules: [
          {
            id: "deny-shell",
            toolName: BuiltInToolNames.RunTerminalCommand,
            decision: "deny",
            createdAt: 0,
          },
        ],
      } as any,
    );
    expect(rememberedDeny.policy).toBe("disabled");
    for (const [optedIn, expected] of [
      [false, "allowedWithPermission"],
      [true, "allowedWithoutPermission"],
    ] as const) {
      const autonomous = await evaluateToolPolicy(
        { request } as any,
        [terminalTool as any],
        {
          toolCallId: "terminal-autonomous-" + optedIn,
          toolCall: {
            function: { name: BuiltInToolNames.RunTerminalCommand },
          },
          parsedArgs: { command: "pwd" },
        } as any,
        {},
        [terminalTool as any],
        {},
        "plan",
        {},
        {
          mode: "autonomous",
          autonomousOptedIn: optedIn,
          rules: [],
        } as any,
      );
      expect(autonomous.policy).toBe(expected);
    }
  });

  it("terminal_session Plan policy allows every action with approval", async () => {
    const request = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));
    const terminalTool = {
      type: "function" as const,
      function: { name: BuiltInToolNames.TerminalSession },
      readonly: false,
      group: "Built-in",
      defaultToolPolicy: "allowedWithPermission",
    };
    const evaluate = (action: string, mode: string) =>
      evaluateToolPolicy(
        { request } as any,
        [terminalTool as any],
        {
          toolCallId: `ts-${action}-${mode}`,
          toolCall: {
            function: {
              name: BuiltInToolNames.TerminalSession,
              arguments: JSON.stringify({ action, command: "pwd" }),
            },
          },
          parsedArgs: { action, command: "pwd", session_id: "s1" },
        } as any,
        {},
        [terminalTool as any],
        {},
        mode,
      );
    for (const action of ["list", "poll", "run", "interrupt", "close"]) {
      const result = await evaluate(action, "plan");
      expect(result.policy).toBe("allowedWithPermission");
    }
    for (const action of ["list", "poll", "run", "interrupt", "close"]) {
      const result = await evaluate(action, "chat");
      expect(result.policy).toBe("disabled");
      expect(result.auditEntry?.reason).toBe("chat-mode-deny");
    }
    const agent = await evaluate("run", "agent");
    expect(agent.policy).not.toBe("disabled");
  });

  it("Chat denial output names the reason, never bare generic risk text", async () => {
    const request = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));
    const terminalTool = {
      type: "function" as const,
      function: { name: BuiltInToolNames.TerminalSession },
      readonly: false,
      group: "Built-in",
      defaultToolPolicy: "allowedWithPermission",
    };
    const actions: any[] = [];
    const results = await evaluateToolPolicies(
      ((action: any) => actions.push(action)) as any,
      { request } as any,
      [terminalTool as any],
      [
        {
          toolCallId: "ts-chat-run",
          tool: terminalTool,
          toolCall: {
            function: {
              name: BuiltInToolNames.TerminalSession,
              arguments: JSON.stringify({ action: "run", command: "pwd" }),
            },
          },
          parsedArgs: { action: "run", command: "pwd" },
        } as any,
      ],
      {},
      [terminalTool as any],
      {},
      "chat",
    );
    expect(results[0].policy).toBe("disabled");
    const output = actions.find((action) => action.payload?.contextItems)
      ?.payload.contextItems[0];
    expect(output.content).toContain('action "run"');
    expect(output.content).toContain("Chat mode");
    expect(output.content).not.toContain("may pose a security risk");
  });

  it("allows write-capable MCP tools in Plan mode with per-call approval", async () => {
    const request = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));
    const result = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      makeCallState(),
      {},
      [targetTool(false)],
      {},
      "plan",
    );

    expect(result.policy).toBe("allowedWithPermission");
    expect(request).toHaveBeenCalledWith(
      "tools/evaluatePolicy",
      expect.objectContaining({ basePolicy: "allowedWithPermission" }),
    );
  });

  it("rejects shell, write-capable, and MCP tools in Chat mode", async () => {
    const request = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));
    const shell = {
      type: "function" as const,
      function: { name: BuiltInToolNames.RunTerminalCommand },
      readonly: true,
      group: "Built-in",
    };
    const write = {
      type: "function" as const,
      function: { name: "custom_write" },
      readonly: false,
      group: "Custom",
    };

    for (const [tool, name] of [
      [shell, BuiltInToolNames.RunTerminalCommand],
      [write, "custom_write"],
    ] as const) {
      const result = await evaluateToolPolicy(
        { request } as any,
        [tool as any],
        {
          toolCallId: "call-1",
          toolCall: { function: { name } },
          parsedArgs: { command: "echo unsafe" },
        } as any,
        {},
        [tool as any],
        {},
        "chat",
      );
      expect(result.policy).toBe("disabled");
      expect(result.auditEntry?.reason).toBe("chat-mode-deny");
    }

    const mcp = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      makeCallState(),
      {},
      [targetTool(true)],
      {},
      "chat",
    );
    expect(mcp.policy).toBe("disabled");
    expect(mcp.auditEntry?.reason).toBe("chat-mode-deny");
  });

  it("rejects malformed target arguments before dynamic policy evaluation", async () => {
    for (const invalidArguments of [undefined, null, [], "not-an-object"]) {
      const request = vi.fn(async (_method: string, params: any) => ({
        status: "success",
        content: params,
      }));
      const callState = makeCallState();
      callState.parsedArgs.arguments = invalidArguments;
      const result = await evaluateToolPolicy(
        { request } as any,
        [callMcpToolTool],
        callState,
        {},
        [targetTool()],
        {},
        "agent",
      );
      expect(result.policy).toBe("disabled");
      expect(result.displayValue).toContain("Invalid tool arguments");
      expect(request).not.toHaveBeenCalledWith(
        "tools/evaluatePolicy",
        expect.anything(),
      );
    }
  });

  it("honors disabled target policies and excluded server groups", async () => {
    const request = vi.fn();
    const disabledTarget = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      makeCallState(),
      { "workspace-tools_read_file": "disabled" },
      [targetTool()],
      {},
      "agent",
    );
    expect(disabledTarget.policy).toBe("disabled");
    const excludedGroup = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      makeCallState(),
      {},
      [targetTool()],
      { "workspace-tools": "exclude" },
      "agent",
    );
    expect(excludedGroup.policy).toBe("disabled");
  });
});

describe("pre-approval MCP argument validation (issue 438)", () => {
  const drawTools = () => [
    {
      type: "function" as const,
      function: {
        name: "draw_start_session",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            session_id: {
              type: "string",
              pattern: "^mcp-[a-z0-9-]{1,64}$",
              description: "Saved session id to continue",
            },
          },
        },
      },
      displayTitle: "start_session",
      readonly: false,
      uri: "mcp://draw/start_session",
      group: "draw",
      originalFunctionName: "start_session",
    },
    {
      type: "function" as const,
      function: {
        name: "draw_create_new_diagram",
        parameters: {
          type: "object",
          additionalProperties: false,
          required: ["xml"],
          properties: {
            xml: {
              type: "string",
              description: "the mxCell elements of one page",
            },
          },
        },
      },
      displayTitle: "create_new_diagram",
      readonly: false,
      uri: "mcp://draw/create_new_diagram",
      group: "draw",
      originalFunctionName: "create_new_diagram",
    },
  ];
  const echoPolicy = () =>
    vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));
  const wrapperCall = (toolName: string, args: any) =>
    ({
      toolCallId: `call-${toolName}`,
      toolCall: { function: { name: BuiltInToolNames.CallMcpTool } },
      parsedArgs: { server_id: "draw", tool_name: toolName, arguments: args },
    }) as any;

  it("blocks invented session_id before approval with pattern and omit guidance", async () => {
    const request = echoPolicy();
    const result = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      wrapperCall("start_session", { session_id: "invented-value" }),
      {},
      drawTools() as any,
      {},
      "agent",
    );
    expect(result.policy).toBe("disabled");
    expect(result.displayValue).toContain("session_id");
    expect(result.displayValue).toContain("^mcp-[a-z0-9-]{1,64}$");
    expect(result.displayValue).toContain('omit "session_id"');
    expect(result.displayValue).not.toContain("invented-value");
    expect(request).not.toHaveBeenCalledWith(
      "tools/evaluatePolicy",
      expect.anything(),
    );
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        "diagnostics/recordMcpToolFailure",
        expect.objectContaining({
          classification: "VALIDATION_FAILED",
          serverId: "draw",
          toolName: "start_session",
          fieldNames: ["session_id"],
        }),
      ),
    );
    const recordCall = request.mock.calls.find(
      ([method]: any[]) => method === "diagnostics/recordMcpToolFailure",
    );
    expect(JSON.stringify(recordCall)).not.toContain("invented-value");
  });

  it("chained: invented session_id is rejected, then the corrected call reaches approval", async () => {
    const request = echoPolicy();
    const tools = drawTools();
    const invalid = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      wrapperCall("start_session", { session_id: "invented-value" }),
      {},
      tools as any,
      {},
      "agent",
    );
    expect(invalid.policy).toBe("disabled");
    expect(invalid.displayValue).toContain("^mcp-[a-z0-9-]{1,64}$");
    expect(invalid.displayValue).toContain('omit "session_id"');
    expect(invalid.displayValue).not.toContain("invented-value");
    expect(request).not.toHaveBeenCalledWith(
      "tools/evaluatePolicy",
      expect.anything(),
    );
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        "diagnostics/recordMcpToolFailure",
        expect.objectContaining({
          classification: "VALIDATION_FAILED",
          serverId: "draw",
          toolName: "start_session",
          fieldNames: ["session_id"],
          eventId: "call-start_session",
        }),
      ),
    );
    const corrected = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      wrapperCall("start_session", {}),
      {},
      tools as any,
      {},
      "agent",
    );
    expect(corrected.policy).toBe("allowedWithPermission");
    expect(request).toHaveBeenCalledWith(
      "tools/evaluatePolicy",
      expect.objectContaining({ toolName: "draw_start_session" }),
    );
  });

  it("blocks missing xml before approval with required description", async () => {
    const request = echoPolicy();
    const result = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      wrapperCall("create_new_diagram", {}),
      {},
      drawTools() as any,
      {},
      "agent",
    );
    expect(result.policy).toBe("disabled");
    expect(result.displayValue).toContain("missing required: xml");
    expect(result.displayValue).toContain("mxCell elements of one page");
  });

  it("blocks invalid direct MCP calls before approval", async () => {
    const request = echoPolicy();
    const tools = drawTools();
    const result = await evaluateToolPolicy(
      { request } as any,
      [tools[1]] as any,
      {
        toolCallId: "direct-invalid",
        toolCall: { function: { name: "draw_create_new_diagram" } },
        parsedArgs: { session_id: "invented-value" },
      } as any,
      {},
      tools as any,
      {},
      "agent",
    );
    expect(result.policy).toBe("disabled");
    expect(result.displayValue).toContain("missing required: xml");
    expect(result.displayValue).toContain("unknown field: session_id");
    expect(result.displayValue).not.toContain("invented-value");
  });

  it("unknown direct MCP tool is denied pre-approval with complete list", async () => {
    const request = echoPolicy();
    const result = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      {
        toolCallId: "direct-unknown",
        toolCall: { function: { name: "create_diagram" } },
        parsedArgs: { server_id: "draw", tool_name: "create_diagram" },
      } as any,
      {},
      drawTools() as any,
      {},
      "agent",
    );
    expect(result.policy).toBe("disabled");
    expect(result.displayValue).toContain("Unknown MCP tool");
    expect(result.displayValue).toContain("create_new_diagram");
    expect(result.displayValue).toContain("start_session");
    expect(result.displayValue).toContain(
      "Closest exact name: create_new_diagram",
    );
  });

  it("valid call still asks once, Always allow scopes to server plus tool", async () => {
    const request = echoPolicy();
    const tools = drawTools();
    const asked = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      wrapperCall("create_new_diagram", { xml: "<mxCell/>" }),
      {},
      tools as any,
      {},
      "agent",
    );
    expect(asked.policy).toBe("allowedWithPermission");
    const always = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      wrapperCall("create_new_diagram", { xml: "<mxCell/>" }),
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
        draw_create_new_diagram: "allowedWithoutPermission",
      },
      tools as any,
      {},
      "agent",
      { draw_create_new_diagram: toolDefinition(tools[1] as any) },
      { mode: "smart", rules: [], autonomousOptedIn: false },
    );
    expect(always.policy).toBe("allowedWithoutPermission");
    const otherTool = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      wrapperCall("start_session", {}),
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
        draw_create_new_diagram: "allowedWithoutPermission",
      },
      tools as any,
      {},
      "agent",
      { draw_create_new_diagram: toolDefinition(tools[1] as any) },
      { mode: "smart", rules: [], autonomousOptedIn: false },
    );
    expect(otherTool.policy).toBe("allowedWithPermission");
    const invalidAlways = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      wrapperCall("create_new_diagram", {}),
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
        draw_create_new_diagram: "allowedWithoutPermission",
      },
      tools as any,
      {},
      "agent",
      { draw_create_new_diagram: toolDefinition(tools[1] as any) },
      { mode: "smart", rules: [], autonomousOptedIn: false },
    );
    expect(invalidAlways.policy).toBe("disabled");
  });

  it("Always allow stored for target is not overridden by wrapper default, changed args ask again", async () => {
    const request = echoPolicy();
    const tools = drawTools();
    const targetOnly = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      wrapperCall("create_new_diagram", { xml: "<mxCell/>" }),
      { draw_create_new_diagram: "allowedWithoutPermission" },
      tools as any,
      {},
      "agent",
      { draw_create_new_diagram: toolDefinition(tools[1] as any) },
      { mode: "smart", rules: [], autonomousOptedIn: false },
    );
    expect(targetOnly.policy).toBe("allowedWithoutPermission");

    const scopedRule = {
      id: "rule-1",
      toolName: "draw_create_new_diagram",
      decision: "allow" as const,
      createdAt: 1,
      mcpScope: {
        serverId: "draw",
        toolName: "create_new_diagram",
        argsFingerprint: argsFingerprint({ xml: "<mxCell/>" }),
        definitionFingerprint: argsFingerprint(toolDefinition(tools[1] as any)),
      },
    };
    const sameArgs = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      wrapperCall("create_new_diagram", { xml: "<mxCell/>" }),
      {},
      tools as any,
      {},
      "agent",
      {},
      { mode: "smart", rules: [scopedRule], autonomousOptedIn: false },
    );
    expect(sameArgs.policy).toBe("allowedWithoutPermission");
    const changedArgs = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      wrapperCall("create_new_diagram", { xml: "<other/>" }),
      {},
      tools as any,
      {},
      "agent",
      {},
      { mode: "smart", rules: [scopedRule], autonomousOptedIn: false },
    );
    expect(changedArgs.policy).toBe("allowedWithPermission");
  });

  it("Always allow never auto-executes an invented session_id, wrapper or direct", async () => {
    const tools = drawTools();
    const policies = {
      [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
      draw_start_session: "allowedWithoutPermission",
    } as any;
    const approved = {
      draw_start_session: toolDefinition(tools[0] as any),
    };
    const autonomous = {
      mode: "autonomous",
      rules: [],
      autonomousOptedIn: true,
    } as any;

    const wrapperRequest = echoPolicy();
    const wrapper = await evaluateToolPolicy(
      { request: wrapperRequest } as any,
      [callMcpToolTool],
      wrapperCall("start_session", { session_id: "invented-value" }),
      policies,
      tools as any,
      {},
      "agent",
      approved,
      autonomous,
    );
    expect(wrapper.policy).toBe("disabled");
    expect(wrapper.displayValue).toContain("^mcp-[a-z0-9-]{1,64}$");
    expect(wrapper.displayValue).toContain('omit "session_id"');
    expect(wrapperRequest).not.toHaveBeenCalledWith(
      "tools/evaluatePolicy",
      expect.anything(),
    );

    const directRequest = echoPolicy();
    const direct = await evaluateToolPolicy(
      { request: directRequest } as any,
      [tools[0]] as any,
      {
        toolCallId: "direct-always-invalid",
        toolCall: { function: { name: "draw_start_session" } },
        parsedArgs: { session_id: "invented-value" },
      } as any,
      policies,
      tools as any,
      {},
      "agent",
      approved,
      autonomous,
    );
    expect(direct.policy).toBe("disabled");
    expect(direct.displayValue).toContain("^mcp-[a-z0-9-]{1,64}$");
    expect(direct.displayValue).toContain('omit "session_id"');
    expect(direct.displayValue).not.toContain("invented-value");
    expect(directRequest).not.toHaveBeenCalledWith(
      "tools/evaluatePolicy",
      expect.anything(),
    );
  });
  it("indeterminate arguments ask instead of Always Allow auto-executing", async () => {
    const request = echoPolicy();
    const tools = drawTools();
    (tools[0].function.parameters as any).properties.session_id.pattern =
      "^((a|aa))+$";
    const result = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      wrapperCall("start_session", { session_id: "aa" }),
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
        draw_start_session: "allowedWithoutPermission",
      },
      tools as any,
      {},
      "agent",
      { draw_start_session: toolDefinition(tools[0] as any) },
      { mode: "smart", rules: [], autonomousOptedIn: false },
    );
    expect(result.policy).toBe("allowedWithPermission");
    expect(result.toolCallState.awaitingApproval).toBe(true);
    expect(result.displayValue).toContain(
      "could not be fully validated locally",
    );
    expect(result.displayValue).toContain("Always Allow does not auto-execute");
  });

  it("disabled policy beats argument validation and unknown target lookup", async () => {
    const request = echoPolicy();
    const tools = drawTools();
    const disabledTarget = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      wrapperCall("create_new_diagram", {}),
      { draw_create_new_diagram: "disabled" },
      tools as any,
      {},
      "agent",
    );
    expect(disabledTarget.policy).toBe("disabled");
    expect(disabledTarget.displayValue).toBe("draw/create_new_diagram");
    expect(disabledTarget.displayValue).not.toContain("Invalid MCP");
    const disabledWrapper = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      {
        toolCallId: "disabled-wrapper-unknown",
        toolCall: { function: { name: BuiltInToolNames.CallMcpTool } },
        parsedArgs: {
          server_id: "nope",
          tool_name: "nope",
          arguments: {},
        },
      } as any,
      { [BuiltInToolNames.CallMcpTool]: "disabled" },
      tools as any,
      {},
      "agent",
    );
    expect(disabledWrapper.policy).toBe("disabled");
    expect(disabledWrapper.displayValue).not.toContain("Unknown MCP");
    expect(request).not.toHaveBeenCalledWith(
      "diagnostics/recordMcpToolFailure",
      expect.anything(),
    );
  });

  it("classifies missing identity, unknown server and unknown tool separately", async () => {
    const tools = drawTools();
    const cases = [
      {
        parsedArgs: { tool_name: "start_session", arguments: {} },
        classification: "VALIDATION_FAILED",
        fieldNames: ["server_id"],
        display: "server_id is required",
      },
      {
        parsedArgs: {
          server_id: "no-such-server",
          tool_name: "start_session",
          arguments: {},
        },
        classification: "TOOL_NOT_FOUND",
        fieldNames: ["server_id"],
        display: "Unknown MCP server",
      },
      {
        parsedArgs: {
          server_id: "draw",
          tool_name: "no_such_tool",
          arguments: {},
        },
        classification: "TOOL_NOT_FOUND",
        fieldNames: ["tool_name"],
        display: "requested tool_name is not configured",
      },
    ];
    for (const testCase of cases) {
      const request = echoPolicy();
      const result = await evaluateToolPolicy(
        { request } as any,
        [callMcpToolTool],
        {
          toolCallId: `identity-${testCase.fieldNames[0]}-${testCase.classification}`,
          toolCall: { function: { name: BuiltInToolNames.CallMcpTool } },
          parsedArgs: testCase.parsedArgs,
        } as any,
        {},
        tools as any,
        {},
        "agent",
      );
      expect(result.policy).toBe("disabled");
      expect(result.displayValue).toContain(testCase.display);
      await vi.waitFor(() =>
        expect(request).toHaveBeenCalledWith(
          "diagnostics/recordMcpToolFailure",
          expect.objectContaining({
            classification: testCase.classification,
            fieldNames: testCase.fieldNames,
          }),
        ),
      );
    }
  });
});

describe("permission modes integration", () => {
  const echoPolicy = () =>
    vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));
  const builtIn = (name: string, defaultToolPolicy: string, readonly = false) =>
    ({
      type: "function" as const,
      function: { name, parameters: { type: "object" } },
      displayTitle: name,
      readonly,
      group: "Built-In",
      defaultToolPolicy,
    }) as any;
  const callState = (name: string, parsedArgs: any = {}) =>
    ({
      toolCallId: "call-1",
      toolCall: { function: { name } },
      parsedArgs,
    }) as any;

  it("smart auto-approves grep, asks for shell, and audit-logs the auto-approval", async () => {
    const grep = builtIn("grep_search", "allowedWithoutPermission", true);
    const smart = {
      mode: "smart" as const,
      rules: [],
      autonomousOptedIn: false,
    };
    const read = await evaluateToolPolicy(
      { request: echoPolicy() } as any,
      [grep],
      callState("grep_search", { query: "x" }),
      {},
      [grep],
      {},
      "agent",
      {},
      smart,
    );
    expect(read.policy).toBe("allowedWithoutPermission");
    expect(read.auditEntry?.toolName).toBe("grep_search");
    expect(read.auditEntry?.argSummary).toBe("args: query");

    const shell = builtIn("run_terminal_command", "allowedWithPermission");
    const asked = await evaluateToolPolicy(
      { request: echoPolicy() } as any,
      [shell],
      callState("run_terminal_command", { command: "ls" }),
      {},
      [shell],
      {},
      "agent",
      {},
      smart,
    );
    expect(asked.policy).toBe("allowedWithPermission");
    expect(asked.auditEntry?.reason).toBe("smart-ask");
  });

  it("remembered shell allow rule auto-approves matching command only", async () => {
    const shell = builtIn("run_terminal_command", "allowedWithPermission");
    const permissions = {
      mode: "manual" as const,
      autonomousOptedIn: false,
      rules: [
        {
          id: "r1",
          toolName: "run_terminal_command",
          decision: "allow" as const,
          argPattern: "git status",
          createdAt: 0,
        },
      ],
    };
    const allowed = await evaluateToolPolicy(
      { request: echoPolicy() } as any,
      [shell],
      callState("run_terminal_command", { command: "git status --short" }),
      {},
      [shell],
      {},
      "agent",
      {},
      permissions,
    );
    expect(allowed.policy).toBe("allowedWithoutPermission");
    const other = await evaluateToolPolicy(
      { request: echoPolicy() } as any,
      [shell],
      callState("run_terminal_command", { command: "git push" }),
      {},
      [shell],
      {},
      "agent",
      {},
      permissions,
    );
    expect(other.policy).toBe("allowedWithPermission");
  });

  it("audit-logs edit-tool diff-review auto-approval in smart mode", async () => {
    const edit = builtIn("edit_existing_file", "allowedWithPermission");
    const result = await evaluateToolPolicy(
      { request: echoPolicy() } as any,
      [edit],
      callState("edit_existing_file", { filepath: "a.ts" }),
      {},
      [edit],
      {},
      "agent",
      {},
      { mode: "smart", rules: [], autonomousOptedIn: false },
    );
    expect(result.policy).toBe("allowedWithoutPermission");
    expect(result.auditEntry?.reason).toBe("edit-diff-review");
    expect(result.auditEntry?.argSummary).toBe("args: filepath");
  });

  it("autonomous without session opt-in asks; with opt-in auto-approves shell", async () => {
    const shell = builtIn("run_terminal_command", "allowedWithPermission");
    for (const [optedIn, expected] of [
      [false, "allowedWithPermission"],
      [true, "allowedWithoutPermission"],
    ] as const) {
      const result = await evaluateToolPolicy(
        { request: echoPolicy() } as any,
        [shell],
        callState("run_terminal_command", { command: "make test" }),
        {},
        [shell],
        {},
        "agent",
        {},
        { mode: "autonomous", rules: [], autonomousOptedIn: optedIn },
      );
      expect(result.policy).toBe(expected);
    }
  });
  it("does not echo untrusted MCP identifiers or arguments in unknown-tool diagnostics", async () => {
    const request = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));
    const result = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      {
        toolCallId: "call-secret",
        toolCall: { function: { name: BuiltInToolNames.CallMcpTool } },
        parsedArgs: {
          server_id: "ghp_012345678901234567890123456789012345",
          tool_name: "sk-12345678901234567890",
          arguments: { password: "do-not-echo-this" },
        },
      } as any,
      {},
      [],
      {},
      "agent",
    );
    expect(result.policy).toBe("disabled");
    expect(result.displayValue).toContain("Unknown MCP server");
    expect(result.displayValue).toContain("search_mcp_tools");
    expect(result.displayValue).not.toContain("ghp_");
    expect(result.displayValue).not.toContain("sk-12345678901234567890");
    expect(result.displayValue).not.toContain("do-not-echo-this");
  });

  it("explains a hallucinated MCP tool and lists tools for the requested MCP server", async () => {
    const request = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));
    const mcpTool = (name: string) => ({
      type: "function" as const,
      function: {
        name: `workspace_tools_${name}`,
        parameters: { type: "object" },
      },
      displayTitle: name,
      readonly: false,
      uri: `mcp://workspace-tools/${name}`,
      group: "workspace-tools",
    });
    const result = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      {
        toolCallId: "call-unknown",
        toolCall: { function: { name: BuiltInToolNames.CallMcpTool } },
        parsedArgs: {
          server_id: "workspace-tools",
          tool_name: "list_record",
          arguments: { filepath: "README.md" },
        },
      } as any,
      {},
      [mcpTool("list_records"), mcpTool("read_file")],
      {},
      "agent",
    );
    expect(result.policy).toBe("disabled");
    expect(request).toHaveBeenCalledWith(
      "diagnostics/recordMcpToolFailure",
      expect.objectContaining({
        classification: "TOOL_NOT_FOUND",
        serverId: "workspace-tools",
        toolName: "list_record",
        eventId: "call-unknown",
      }),
    );
    const recordCall = request.mock.calls.find(
      ([method]) => method === "diagnostics/recordMcpToolFailure",
    );
    expect(JSON.stringify(recordCall)).not.toContain("README.md");
    expect(result.displayValue).toContain(
      "The requested tool_name is not configured for the selected server",
    );
    expect(result.displayValue).toContain("read_file");
    expect(result.displayValue).toContain("list_records");
    expect(result.displayValue).toContain("Closest exact name: list_records");
  });

  const unknownMcpCall = (sessionId: string) =>
    evaluateToolPolicy(
      { request: diagRequest } as any,
      [callMcpToolTool],
      {
        toolCallId: `call-${sessionId}`,
        toolCall: { function: { name: BuiltInToolNames.CallMcpTool } },
        parsedArgs: {
          server_id: "workspace-tools",
          tool_name: "unknown_tool",
          arguments: {},
        },
      } as any,
      {},
      [targetTool()],
      {},
      "agent",
      {},
      { mode: "manual", rules: [], autonomousOptedIn: false, sessionId },
    );
  let diagRequest: any;

  it("diagnostics rejection never changes denial", async () => {
    diagRequest = vi.fn(async (method: string, params: any) => {
      if (method === "diagnostics/recordMcpToolFailure") {
        throw new Error("backend down");
      }
      return { status: "success", content: params };
    });
    const result = await unknownMcpCall("s-reject");
    expect(result.policy).toBe("disabled");
  });

  it("diagnostics non-resolution does not block denial", async () => {
    diagRequest = vi.fn((method: string, params: any) =>
      method === "diagnostics/recordMcpToolFailure"
        ? new Promise(() => {})
        : Promise.resolve({ status: "success", content: params }),
    );
    const result = await unknownMcpCall("s-hang");
    expect(result.policy).toBe("disabled");
  });

  it("records malformed wrapper arguments", async () => {
    diagRequest = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content: params,
    }));
    const result = await evaluateToolPolicy(
      { request: diagRequest } as any,
      [callMcpToolTool],
      {
        toolCallId: "call-malformed",
        toolCall: { function: { name: BuiltInToolNames.CallMcpTool } },
        parsedArgs: {
          server_id: "workspace-tools",
          tool_name: "read_file",
          arguments: "not-json{{{",
        },
      } as any,
      {},
      [targetTool()],
      {},
      "agent",
    );
    expect(result.policy).toBe("disabled");
    await vi.waitFor(() =>
      expect(diagRequest).toHaveBeenCalledWith(
        "diagnostics/recordMcpToolFailure",
        expect.objectContaining({ classification: "VALIDATION_FAILED" }),
      ),
    );
  });

  it("records configured direct MCP call that is not active", async () => {
    diagRequest = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content: params,
    }));
    const direct = await evaluateToolPolicy(
      { request: diagRequest } as any,
      [],
      {
        toolCallId: "call-direct",
        toolCall: { function: { name: "workspace-tools_read_file" } },
        parsedArgs: { title: "Test" },
      } as any,
      {},
      [targetTool()],
      {},
      "agent",
    );
    expect(direct.policy).toBe("disabled");
    await vi.waitFor(() =>
      expect(diagRequest).toHaveBeenCalledWith(
        "diagnostics/recordMcpToolFailure",
        expect.objectContaining({
          classification: "TOOL_NOT_FOUND",
          serverId: "workspace-tools",
          toolName: "read_file",
        }),
      ),
    );
  });

  it("does not record ordinary unknown tool with wrapper-shaped args", async () => {
    diagRequest = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content: params,
    }));
    const ordinary = await evaluateToolPolicy(
      { request: diagRequest } as any,
      [],
      {
        toolCallId: "call-ordinary",
        toolCall: { function: { name: "invented_plain" } },
        parsedArgs: { server_id: "workspace-tools", tool_name: "invented" },
      } as any,
      {},
      [targetTool()],
      {},
      "agent",
    );
    expect(ordinary.policy).toBe("disabled");
    await new Promise((r) => setTimeout(r, 20));
    expect(
      diagRequest.mock.calls.filter(
        ([m]: any[]) => m === "diagnostics/recordMcpToolFailure",
      ),
    ).toHaveLength(0);
  });

  it("records wrapper call when the wrapper itself is not configured", async () => {
    diagRequest = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content: params,
    }));
    const result = await evaluateToolPolicy(
      { request: diagRequest } as any,
      [],
      {
        toolCallId: "call-wrapper-unknown",
        toolCall: { function: { name: BuiltInToolNames.CallMcpTool } },
        parsedArgs: {
          server_id: "workspace-tools",
          tool_name: "invented",
          arguments: {},
        },
      } as any,
      {},
      [targetTool()],
      {},
      "agent",
    );
    expect(result.policy).toBe("disabled");
    await vi.waitFor(() =>
      expect(diagRequest).toHaveBeenCalledWith(
        "diagnostics/recordMcpToolFailure",
        expect.objectContaining({
          classification: "TOOL_NOT_FOUND",
          serverId: "workspace-tools",
          toolName: "invented",
        }),
      ),
    );
  });

  it("concurrent calls keep diagnostic session association", async () => {
    diagRequest = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content: params,
    }));
    await Promise.all([unknownMcpCall("s-one"), unknownMcpCall("s-two")]);
    await vi.waitFor(() =>
      expect(
        diagRequest.mock.calls.filter(
          ([m]: any[]) => m === "diagnostics/recordMcpToolFailure",
        ),
      ).toHaveLength(2),
    );
    const sessions = diagRequest.mock.calls
      .filter(([m]: any[]) => m === "diagnostics/recordMcpToolFailure")
      .map(([, p]: any[]) => p.sessionId)
      .sort();
    expect(sessions).toEqual(["s-one", "s-two"]);
  });
});

describe("repairDirectMcpToolCall", () => {
  const mcpTool = (name: string, server = "workspace-tools") => ({
    type: "function" as const,
    function: {
      name: `${server.replaceAll("-", "_")}_${name}`,
      parameters: { type: "object" },
    },
    displayTitle: name,
    readonly: false,
    uri: `mcp://${server}/${name}`,
    group: server,
    originalFunctionName: name,
  });
  const tools = [
    callMcpToolTool,
    mcpTool("read_file"),
    mcpTool("search_documents"),
    mcpTool("list_records"),
  ] as any[];
  const call = (name: string, parsedArgs: any) =>
    ({
      toolCallId: "c1",
      toolCall: { id: "c1", function: { name, arguments: "{}" } },
      parsedArgs,
    }) as any;

  it("repairs wrapper args with stringified inner arguments", () => {
    const repaired = repairDirectMcpToolCall(
      call("read_file", {
        server_id: "workspace-tools",
        tool_name: "read_file",
        arguments: JSON.stringify({ filepath: "README.md" }),
      }),
      tools,
    );
    expect(repaired?.toolCall.function.name).toBe("call_mcp_tool");
    expect(repaired?.parsedArgs).toEqual({
      server_id: "workspace-tools",
      tool_name: "read_file",
      arguments: { filepath: "README.md" },
    });
  });

  it("repairs direct MCP calls with object arguments", () => {
    expect(
      repairDirectMcpToolCall(
        call("read_file", { filepath: "README.md" }),
        tools,
      )?.parsedArgs,
    ).toMatchObject({ arguments: { filepath: "README.md" } });
    expect(
      repairDirectMcpToolCall(
        call("search_documents", { query: "README.md" }),
        tools,
      )?.parsedArgs,
    ).toEqual({
      server_id: "workspace-tools",
      tool_name: "search_documents",
      arguments: { query: "README.md" },
    });
  });

  it("normalizes nested and malformed wrapper arguments", () => {
    expect(
      repairDirectMcpToolCall(
        call("call_mcp_tool", {
          server_id: "workspace-tools",
          tool_name: "read_file",
          arguments: { arguments: JSON.stringify({ filepath: "README.md" }) },
        }),
        tools,
      )?.parsedArgs,
    ).toMatchObject({ arguments: { filepath: "README.md" } });
    expect(
      repairDirectMcpToolCall(
        call("call_mcp_tool", {
          server_id: "workspace-tools",
          tool_name: "read_file",
          arguments: '{"filepath":"README.md"}]{"filepath"}',
        }),
        tools,
      )?.parsedArgs,
    ).toMatchObject({ arguments: { filepath: "README.md" } });
  });

  it("normalizes without mutating its input", () => {
    const input = call("read_file", { filepath: "README.md" });
    Object.freeze(input.parsedArgs);
    Object.freeze(input.toolCall.function);
    Object.freeze(input.toolCall);
    Object.freeze(input);
    const before = JSON.stringify(input);
    const toolsBefore = JSON.stringify(tools);

    const repaired = repairDirectMcpToolCall(input, tools);

    expect(repaired).not.toBe(input);
    expect(repaired?.toolCall.function.name).toBe("call_mcp_tool");
    expect(JSON.stringify(input)).toBe(before);
    expect(JSON.stringify(tools)).toBe(toolsBefore);
  });

  it("does not repair unknown or ambiguous direct tools", () => {
    expect(
      repairDirectMcpToolCall(
        call("unknown_tool", { filepath: "README.md" }),
        tools,
      ),
    ).toBeUndefined();
    expect(
      repairDirectMcpToolCall(call("read_file", { filepath: "README.md" }), [
        ...tools,
        mcpTool("read_file", "other-server"),
      ]),
    ).toBeUndefined();
  });
});

describe("MCP failure loop accounting on denied calls (issue 437)", () => {
  const counted = (loop: any = {}) => ({
    status: "counted",
    loop: {
      consecutiveFailures: 1,
      identicalFailures: 1,
      failureSequence: ["TOOL_NOT_FOUND (unknown_tool)"],
      ...loop,
    },
  });
  const unknownCall = (id = "call-loop") =>
    ({
      toolCallId: id,
      toolCall: { function: { name: BuiltInToolNames.CallMcpTool } },
      parsedArgs: {
        server_id: "workspace-tools",
        tool_name: "unknown_tool",
        arguments: {},
      },
    }) as any;
  const permissions = (sessionId?: string) => ({
    mode: "manual" as const,
    rules: [],
    autonomousOptedIn: false,
    sessionId,
  });
  const evaluateUnknown = (request: any, sessionId?: string) =>
    evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      unknownCall(),
      {},
      [targetTool()],
      {},
      "agent",
      {},
      permissions(sessionId),
    );

  it("flags the stop and shows the summary when the backend budget is exhausted", async () => {
    const summary =
      'Stopped MCP failure loop on server "workspace-tools": 5 consecutive MCP failures. Failure sequence: TOOL_NOT_FOUND (unknown_tool). Recovery steps: run search_mcp_tools.';
    const request = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "mcp/recordLoopFailure"
          ? counted({
              consecutiveFailures: 5,
              stop: {
                consecutiveFailures: 5,
                failureSequence: ["TOOL_NOT_FOUND (unknown_tool)"],
                recoverySteps: ["Run search_mcp_tools."],
                summary,
              },
            })
          : params,
    }));
    const result = await evaluateUnknown(request, "s-loop-437");
    expect(result.policy).toBe("disabled");
    expect(result.mcpLoopStop).toBe(true);
    expect(result.displayValue).toContain("Stopped MCP failure loop");
    expect(result.displayValue).toContain("Failure sequence:");
    expect(request).toHaveBeenCalledWith(
      "diagnostics/recordMcpToolFailure",
      expect.objectContaining({ classification: "TOOL_NOT_FOUND" }),
    );
  });

  it("appends escalation guidance without stopping inside the budget", async () => {
    const request = vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "mcp/recordLoopFailure"
          ? counted({
              consecutiveFailures: 3,
              escalation:
                'This is consecutive MCP failure 3 on server "workspace-tools" in this session.',
            })
          : params,
    }));
    const result = await evaluateUnknown(request, "s-loop-escalation");
    expect(result.policy).toBe("disabled");
    expect(result.mcpLoopStop).toBe(false);
    expect(result.displayValue).toContain("consecutive MCP failure 3");
  });

  it.each([
    "timeout",
    "delayed",
    "reject",
    "error",
    "malformed",
    "no-loop",
    "unavailable",
    "missing-session",
  ])("loop accounting %s safe-stops with a visible summary", async (kind) => {
    const request = vi.fn((method: string, params: any) => {
      if (method !== "mcp/recordLoopFailure") {
        return Promise.resolve({ status: "success", content: params });
      }
      switch (kind) {
        case "timeout":
          return new Promise(() => {});
        case "delayed":
          return new Promise((resolve) =>
            setTimeout(
              () => resolve({ status: "success", content: counted() }),
              1100,
            ),
          );
        case "reject":
          return Promise.reject(new Error("backend down"));
        case "error":
          return Promise.resolve({
            status: "error",
            error: "backend error",
          });
        case "malformed":
          return Promise.resolve({
            status: "success",
            content: { status: "counted", loop: { stop: "nope" } },
          });
        case "no-loop":
          return Promise.resolve({
            status: "success",
            content: { status: "counted" },
          });
        case "unavailable":
          return Promise.resolve({
            status: "success",
            content: {
              status: "unavailable",
              reason: "accounting-error",
              stop: {
                consecutiveFailures: 0,
                failureSequence: [],
                recoverySteps: ["Start a new chat session."],
                summary:
                  "MCP failure loop accounting unavailable: stopped to prevent repeated failures.",
              },
            },
          });
        default:
          return Promise.resolve({
            status: "success",
            content: counted(),
          });
      }
    });
    const result = await evaluateUnknown(
      request,
      kind === "missing-session" ? undefined : `s-${kind}`,
    );
    expect(result.policy).toBe("disabled");
    expect(result.mcpLoopStop).toBe(true);
    expect(result.displayValue).toContain("accounting unavailable");
    expect(result.displayValue).toContain(
      "stopped to prevent repeated failures",
    );
    if (kind === "delayed") {
      // Late counted delivery cannot un-stop the returned decision.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(result.mcpLoopStop).toBe(true);
    }
  });

  it.each(["hang", "reject", "error"])(
    "ledger diagnostics %s does not safe-stop or change the denial",
    async (kind) => {
      const request = vi.fn((method: string, params: any) => {
        if (method === "mcp/recordLoopFailure") {
          return Promise.resolve({ status: "success", content: counted() });
        }
        if (method === "diagnostics/recordMcpToolFailure") {
          if (kind === "hang") return new Promise(() => {});
          if (kind === "reject")
            return Promise.reject(new Error("ledger down"));
          return Promise.resolve({ status: "error", error: "ledger" });
        }
        return Promise.resolve({ status: "success", content: params });
      });
      const started = Date.now();
      const result = await evaluateUnknown(request, `s-ledger-${kind}`);
      expect(Date.now() - started).toBeLessThan(500);
      expect(result.policy).toBe("disabled");
      expect(result.mcpLoopStop).toBe(false);
      expect(result.displayValue).toContain("Unknown MCP tool");
      expect(result.displayValue).not.toContain("accounting unavailable");
    },
  );

  it("policy denials count loop-only as POLICY_DENIED with no ledger event", async () => {
    const cases: Array<{
      name: string;
      run: (request: any) => Promise<any>;
    }> = [
      {
        name: "chat mode",
        run: (request) =>
          evaluateToolPolicy(
            { request } as any,
            [callMcpToolTool],
            makeCallState(),
            {},
            [callMcpToolTool, targetTool()],
            {},
            "chat",
            {},
            permissions("s-policy-chat"),
          ),
      },
      {
        name: "excluded group",
        run: (request) =>
          evaluateToolPolicy(
            { request } as any,
            [callMcpToolTool],
            makeCallState(),
            {},
            [callMcpToolTool, targetTool()],
            { "Built-In": "exclude" },
            "agent",
            {},
            permissions("s-policy-group"),
          ),
      },
      {
        name: "disabled base",
        run: (request) =>
          evaluateToolPolicy(
            { request } as any,
            [callMcpToolTool],
            makeCallState(),
            { [BuiltInToolNames.CallMcpTool]: "disabled" },
            [callMcpToolTool, targetTool()],
            {},
            "agent",
            {},
            permissions("s-policy-base"),
          ),
      },
      {
        name: "permission rule",
        run: (request) =>
          evaluateToolPolicy(
            { request } as any,
            [callMcpToolTool],
            makeCallState(),
            {},
            [callMcpToolTool, targetTool()],
            {},
            "agent",
            {},
            {
              ...permissions("s-policy-rule"),
              rules: [
                {
                  id: "deny-mcp",
                  toolName: "workspace-tools_read_file",
                  decision: "deny" as const,
                  createdAt: 0,
                },
              ],
            },
          ),
      },
      {
        name: "dynamic denial",
        run: (request) =>
          evaluateToolPolicy(
            { request } as any,
            [callMcpToolTool],
            makeCallState(),
            {},
            [callMcpToolTool, targetTool()],
            {},
            "agent",
            {},
            permissions("s-policy-dynamic"),
          ),
      },
    ];
    for (const { name, run } of cases) {
      const request = vi.fn(async (method: string, params: any) => ({
        status: "success",
        content:
          method === "mcp/recordLoopFailure"
            ? counted({
                failureSequence: ["POLICY_DENIED (read_file)"],
              })
            : method === "tools/evaluatePolicy"
              ? { policy: "disabled" }
              : params,
      }));
      const result = await run(request);
      expect(result.policy, name).toBe("disabled");
      expect(result.mcpLoopStop, name).toBe(false);
      expect(request, name).toHaveBeenCalledWith(
        "mcp/recordLoopFailure",
        expect.objectContaining({ classification: "POLICY_DENIED" }),
      );
      expect(
        request.mock.calls.some(
          ([method]: any[]) => method === "diagnostics/recordMcpToolFailure",
        ),
        name,
      ).toBe(false);
    }
  });

  it("hung audit append degrades auto-approval to ask and never changes a denial", async () => {
    const grep = {
      type: "function" as const,
      function: { name: "grep_search", parameters: { type: "object" } },
      displayTitle: "grep_search",
      readonly: true,
      group: "Built-In",
      defaultToolPolicy: "allowedWithoutPermission",
    } as any;
    const request = vi.fn((method: string, params: any) => {
      if (method === "audit/append") return new Promise(() => {});
      if (method === "mcp/recordLoopFailure") {
        return Promise.resolve({ status: "success", content: counted() });
      }
      if (method === "tools/evaluatePolicy") {
        return Promise.resolve({
          status: "success",
          content: { policy: params.basePolicy },
        });
      }
      return Promise.resolve({ status: "success", content: params });
    });
    const approved = await evaluateToolPolicy(
      { request } as any,
      [grep],
      {
        toolCallId: "call-grep",
        toolCall: { function: { name: "grep_search" } },
        parsedArgs: { query: "x" },
      } as any,
      {},
      [grep],
      {},
      "agent",
      {},
      { mode: "smart", rules: [], autonomousOptedIn: false },
    );
    expect(approved.policy).toBe("allowedWithPermission");
    const denied = await evaluateUnknown(request, "s-audit-hang");
    expect(denied.policy).toBe("disabled");
    expect(denied.mcpLoopStop).toBe(false);
  });
});

describe("session recovery approval (issue 440)", () => {
  const metadata = {
    initTool: "start_session",
    initArguments: {},
    sessionBoundTools: ["create_new_diagram"],
  };
  const tools = () => [
    {
      type: "function" as const,
      function: {
        name: "draw_start_session",
        parameters: { type: "object", properties: {} },
      },
      displayTitle: "start_session",
      readonly: false,
      uri: "mcp://draw/start_session",
      group: "draw",
      originalFunctionName: "start_session",
      mcpSessionRecovery: metadata,
    },
    {
      type: "function" as const,
      function: {
        name: "draw_create_new_diagram",
        parameters: {
          type: "object",
          required: ["xml"],
          properties: { xml: { type: "string" } },
        },
      },
      displayTitle: "create_new_diagram",
      readonly: false,
      uri: "mcp://draw/create_new_diagram",
      group: "draw",
      originalFunctionName: "create_new_diagram",
      mcpSessionRecovery: metadata,
    },
  ];
  const echoPolicy = () =>
    vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));
  const call = () =>
    ({
      toolCallId: "call-440",
      toolCall: { function: { name: BuiltInToolNames.CallMcpTool } },
      parsedArgs: {
        server_id: "draw",
        tool_name: "create_new_diagram",
        arguments: { xml: "<mxCell/>" },
      },
    }) as any;

  it("Always allow on the original tool does not widen to the init tool", async () => {
    const all = tools();
    const result = await evaluateToolPolicy(
      { request: echoPolicy() } as any,
      [callMcpToolTool],
      call(),
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
        draw_create_new_diagram: "allowedWithoutPermission",
      },
      all as any,
      {},
      "agent",
      { draw_create_new_diagram: toolDefinition(all[1] as any) },
      { mode: "smart", rules: [], autonomousOptedIn: false },
    );
    // Init tool still asks, so the combined call asks and the
    // approval card disclosure covers the re-init.
    expect(result.policy).toBe("allowedWithPermission");
    expect(result.mcpSessionRecoveryApproved).toBe(true);
  });

  it("Always allow on both tools auto-approves recovery", async () => {
    const all = tools();
    const result = await evaluateToolPolicy(
      { request: echoPolicy() } as any,
      [callMcpToolTool],
      call(),
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
        draw_create_new_diagram: "allowedWithoutPermission",
        draw_start_session: "allowedWithoutPermission",
      },
      all as any,
      {},
      "agent",
      {
        draw_create_new_diagram: toolDefinition(all[1] as any),
        draw_start_session: toolDefinition(all[0] as any),
      },
      { mode: "autonomous", rules: [], autonomousOptedIn: true },
    );
    expect(result.policy).toBe("allowedWithoutPermission");
    expect(result.mcpSessionRecoveryApproved).toBe(true);
  });

  it("disabled init tool leaves original unchanged, recovery not approved", async () => {
    const all = tools();
    const result = await evaluateToolPolicy(
      { request: echoPolicy() } as any,
      [callMcpToolTool],
      call(),
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
        draw_create_new_diagram: "allowedWithoutPermission",
        draw_start_session: "disabled",
      },
      all as any,
      {},
      "agent",
      {
        draw_create_new_diagram: toolDefinition(all[1] as any),
        draw_start_session: toolDefinition(all[0] as any),
      },
      { mode: "autonomous", rules: [], autonomousOptedIn: true },
    );
    expect(result.policy).toBe("allowedWithoutPermission");
    expect(result.mcpSessionRecoveryApproved).toBe(false);
  });
});

describe("session recovery binding and denial coherence", () => {
  const makeTools = (
    metadata: any,
    initSchema: any = { type: "object", properties: {} },
  ) => [
    {
      type: "function" as const,
      function: { name: "draw_start_session", parameters: initSchema },
      displayTitle: "start_session",
      readonly: false,
      uri: "mcp://draw/start_session",
      group: "draw",
      originalFunctionName: "start_session",
      mcpSessionRecovery: metadata,
    },
    {
      type: "function" as const,
      function: {
        name: "draw_create_new_diagram",
        parameters: {
          type: "object",
          required: ["xml"],
          properties: { xml: { type: "string" } },
        },
      },
      displayTitle: "create_new_diagram",
      readonly: false,
      uri: "mcp://draw/create_new_diagram",
      group: "draw",
      originalFunctionName: "create_new_diagram",
      mcpSessionRecovery: metadata,
    },
  ];
  const call = () =>
    ({
      toolCallId: "call-binding",
      toolCall: { function: { name: BuiltInToolNames.CallMcpTool } },
      parsedArgs: {
        server_id: "draw",
        tool_name: "create_new_diagram",
        arguments: { xml: "<mxCell/>" },
      },
    }) as any;
  const echo = () =>
    vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));
  it("computes a binding and validates init arguments before approval", async () => {
    const metadata = {
      initTool: "start_session",
      initArguments: { tenant: "one" },
      sessionBoundTools: ["create_new_diagram"],
    };
    const all = makeTools(metadata, {
      type: "object",
      required: ["tenant"],
      properties: { tenant: { type: "string" } },
    });
    const result: any = await evaluateToolPolicy(
      { request: echo() } as any,
      [callMcpToolTool],
      call(),
      {},
      all as any,
      {},
      "agent",
      {},
      { mode: "smart", rules: [], autonomousOptedIn: false },
    );
    expect(result.mcpSessionRecoveryApproved).toBe(true);
    expect(result.mcpSessionRecoveryApprovalBinding).toMatch(/^[a-f0-9]{32,}$/);
    expect(result.mcpSessionRecoveryApprovalBinding).not.toContain("one");
    const invalid: any = await evaluateToolPolicy(
      { request: echo() } as any,
      [callMcpToolTool],
      call(),
      {},
      makeTools(
        { ...metadata, initArguments: { tenant: 3 } },
        {
          type: "object",
          required: ["tenant"],
          properties: { tenant: { type: "string" } },
        },
      ) as any,
      {},
      "agent",
      {},
      { mode: "smart", rules: [], autonomousOptedIn: false },
    );
    expect(invalid.mcpSessionRecoveryApproved).toBe(false);
    expect(invalid.mcpSessionRecoveryApprovalBinding).toBeUndefined();
  });
  it("mandatory denial makes zero server tool calls", async () => {
    const metadata = {
      initTool: "start_session",
      initArguments: {},
      sessionBoundTools: ["create_new_diagram"],
    };
    const request = echo();
    const result: any = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      call(),
      { draw_create_new_diagram: "disabled" },
      makeTools(metadata) as any,
      {},
      "agent",
      {},
      { mode: "smart", rules: [], autonomousOptedIn: false },
    );
    expect(result.policy).toBe("disabled");
    expect(result.mcpSessionRecoveryApproved).toBe(false);
    expect(request.mock.calls.map(([method]) => method)).not.toContain(
      "tools/call",
    );
  });
});

describe("MCP capability gate before approval (issue 446)", () => {
  const imageTarget = () => ({
    ...targetTool(true),
    function: {
      name: "browser_take_screenshot",
      parameters: { type: "object" },
    },
    displayTitle: "Browser take_screenshot",
    uri: "mcp://browser/take_screenshot",
    group: "browser",
    originalFunctionName: "take_screenshot",
    mcpModalities: {
      input: ["text" as const],
      output: ["image" as const, "text" as const],
      source: "preset" as const,
    } as any,
  });
  const wrapperCall = () =>
    ({
      toolCallId: "call-shot",
      toolCall: { function: { name: BuiltInToolNames.CallMcpTool } },
      parsedArgs: {
        server_id: "browser",
        tool_name: "take_screenshot",
        arguments: {},
      },
    }) as any;
  const request = () =>
    vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));

  it("denies image-output MCP tools pre-approval for non-vision without describer, even Always allow", async () => {
    const req = request();
    const result = await evaluateToolPolicy(
      { request: req } as any,
      [callMcpToolTool],
      wrapperCall(),
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
        browser_take_screenshot: "allowedWithoutPermission",
      },
      [imageTarget()],
      {},
      "agent",
      {},
      {
        mode: "autonomous",
        rules: [],
        autonomousOptedIn: true,
        modelCapability: { chatSeesImages: false, hasImageDescriber: false },
      },
    );
    expect(result.policy).toBe("disabled");
    expect(result.displayValue).toContain("MCP tool unavailable");
    expect(result.displayValue).toContain("cannot see images");
    expect(result.displayValue).toContain("text-output tool");
    expect(req).not.toHaveBeenCalledWith(
      "tools/evaluatePolicy",
      expect.anything(),
    );
  });

  it("missing modelCapability fails closed instead of skipping the gate", async () => {
    const result = await evaluateToolPolicy(
      { request: request() } as any,
      [callMcpToolTool],
      wrapperCall(),
      { [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission" },
      [imageTarget()],
      {},
      "agent",
      {},
      { mode: "autonomous", rules: [], autonomousOptedIn: true },
    );
    expect(result.policy).toBe("disabled");
    expect(result.displayValue).toContain("MCP tool unavailable");
  });

  it("missing modalities live-resolve from server statuses, direct and wrapper", async () => {
    const bareShot = {
      ...imageTarget(),
      mcpModalities: undefined,
    };
    const snapTarget = {
      ...imageTarget(),
      function: {
        name: "browser_take_snapshot",
        parameters: { type: "object" },
      },
      displayTitle: "Browser take_snapshot",
      uri: "mcp://browser/take_snapshot",
      originalFunctionName: "take_snapshot",
      mcpModalities: undefined,
    };
    const statuses = [
      {
        id: "browser",
        name: "Browser",
        status: "connected",
        command: "npx",
        args: ["-y", "chrome-devtools-mcp@1.17.0"],
        tools: [
          { name: "take_screenshot", inputSchema: { type: "object" } },
          { name: "take_snapshot", inputSchema: { type: "object" } },
        ],
      },
    ];
    const permissions = (modelCapability: any) => ({
      mode: "autonomous" as const,
      rules: [],
      autonomousOptedIn: true,
      modelCapability,
      mcpServerStatuses: statuses,
    });
    const blocked = { chatSeesImages: false, hasImageDescriber: false };
    // Wrapper screenshot rejects.
    const wrapper = await evaluateToolPolicy(
      { request: request() } as any,
      [callMcpToolTool],
      wrapperCall(),
      { [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission" },
      [bareShot, snapTarget],
      {},
      "agent",
      {},
      permissions(blocked) as any,
    );
    expect(wrapper.policy).toBe("disabled");
    // Direct screenshot rejects.
    const direct = await evaluateToolPolicy(
      { request: request() } as any,
      [bareShot],
      {
        toolCallId: "call-shot-direct",
        toolCall: { function: { name: "browser_take_screenshot" } },
        parsedArgs: {},
      } as any,
      { browser_take_screenshot: "allowedWithoutPermission" },
      [callMcpToolTool, bareShot, snapTarget],
      {},
      "agent",
      {},
      permissions(blocked) as any,
    );
    expect(direct.policy).toBe("disabled");
    // Text neighbour allows, describer addition allows, removal blocks.
    const snap = await evaluateToolPolicy(
      { request: request() } as any,
      [callMcpToolTool],
      {
        toolCallId: "call-snap",
        toolCall: { function: { name: BuiltInToolNames.CallMcpTool } },
        parsedArgs: {
          server_id: "browser",
          tool_name: "take_snapshot",
          arguments: {},
        },
      } as any,
      { [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission" },
      [bareShot, snapTarget],
      {},
      "agent",
      {},
      permissions(blocked) as any,
    );
    expect(snap.policy).not.toBe("disabled");
    const described = await evaluateToolPolicy(
      { request: request() } as any,
      [callMcpToolTool],
      wrapperCall(),
      { [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission" },
      [bareShot, snapTarget],
      {},
      "agent",
      {},
      permissions({ chatSeesImages: false, hasImageDescriber: true }) as any,
    );
    expect(described.policy).not.toBe("disabled");
  });

  it("allows image-output MCP tools with a describer or vision model", async () => {
    for (const modelCapability of [
      { chatSeesImages: false, hasImageDescriber: true },
      { chatSeesImages: true, hasImageDescriber: false },
    ]) {
      const result = await evaluateToolPolicy(
        { request: request() } as any,
        [callMcpToolTool],
        wrapperCall(),
        { [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission" },
        [imageTarget()],
        {},
        "agent",
        {},
        {
          mode: "manual",
          rules: [],
          autonomousOptedIn: false,
          modelCapability,
        },
      );
      expect(result.policy).not.toBe("disabled");
    }
  });
});

describe("tool-call repair gaps (issue 427)", () => {
  const request = () =>
    vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append" ? params : { policy: params.basePolicy },
    }));
  const otherServerTool = () => ({
    ...targetTool(),
    function: {
      name: "other_server_read_file",
      parameters: { type: "object" },
    },
    displayTitle: "Other server read_file",
    uri: "mcp://other-server/read_file",
    group: "other-server",
  });
  const directCall = (parsedArgs: any) =>
    ({
      toolCallId: "call-direct-gap",
      toolCall: {
        id: "call-direct-gap",
        function: { name: "read_file", arguments: "{}" },
      },
      parsedArgs,
    }) as any;

  it("rejects an ambiguous direct MCP call naming every candidate", async () => {
    const actions: any[] = [];
    const results = await evaluateToolPolicies(
      ((action: any) => actions.push(action)) as any,
      { request: request() } as any,
      [callMcpToolTool],
      [directCall({ filepath: "README.md" })],
      {},
      [callMcpToolTool, targetTool(), otherServerTool()],
      {},
      "agent",
    );
    expect(results[0].policy).toBe("disabled");
    expect(results[0].displayValue).toContain("Ambiguous MCP tool");
    expect(results[0].displayValue).toContain("workspace-tools/read_file");
    expect(results[0].displayValue).toContain("other-server/read_file");
    expect(results[0].displayValue).toContain("call_mcp_tool");
    const output = actions.find((action) => action.payload?.contextItems)
      ?.payload.contextItems[0];
    expect(output.content).toContain("Ambiguous MCP tool");
    expect(output.content).not.toContain("disabled by security policy");
  });

  it("rejects invalid stringified wrapper arguments with a usable error", async () => {
    const actions: any[] = [];
    const state = makeCallState();
    state.tool = callMcpToolTool;
    state.parsedArgs = {
      server_id: "workspace-tools",
      tool_name: "read_file",
      arguments: "{not json",
    };
    const results = await evaluateToolPolicies(
      ((action: any) => actions.push(action)) as any,
      { request: request() } as any,
      [callMcpToolTool],
      [state],
      {},
      [callMcpToolTool, targetTool()],
      {},
      "agent",
    );
    expect(results[0].policy).toBe("disabled");
    expect(results[0].displayValue).toContain("Invalid tool arguments");
    expect(results[0].displayValue).toContain("workspace-tools/read_file");
    expect(results[0].displayValue).toContain("JSON object");
    const output = actions.find((action) => action.payload?.contextItems)
      ?.payload.contextItems[0];
    expect(output.content).toContain("Invalid tool arguments");
    expect(output.content).not.toContain("disabled by security policy");
  });

  it("does not wrap invalid stringified direct arguments as a new argument", async () => {
    const tools = [callMcpToolTool, targetTool()] as any[];
    expect(
      repairDirectMcpToolCall(directCall({ arguments: "{not json" }), tools),
    ).toBeUndefined();
    const result = await evaluateToolPolicy(
      { request: request() } as any,
      [callMcpToolTool],
      directCall({ arguments: "{not json" }),
      {},
      tools,
      {},
      "agent",
    );
    expect(result.policy).toBe("disabled");
    expect(result.displayValue).toContain("Invalid tool arguments");
    expect(result.displayValue).toContain("workspace-tools/read_file");
  });

  it("repairs direct arguments passed outside the wrapper arguments object", async () => {
    const result = await evaluateToolPolicy(
      { request: request() } as any,
      [callMcpToolTool],
      {
        toolCallId: "call-outside",
        toolCall: {
          id: "call-outside",
          function: { name: BuiltInToolNames.CallMcpTool, arguments: "{}" },
        },
        parsedArgs: {
          server_id: "workspace-tools",
          tool_name: "read_file",
          filepath: "README.md",
        },
      } as any,
      {},
      [callMcpToolTool, targetTool()],
      {},
      "agent",
    );
    // Approval is still requested exactly as for a correct wrapper call.
    expect(result.policy).toBe("allowedWithPermission");
    expect(result.toolCallState.parsedArgs).toEqual({
      server_id: "workspace-tools",
      tool_name: "read_file",
      arguments: { filepath: "README.md" },
    });
    expect(result.toolCallState.repairNote).toContain("Repaired");
  });

  it("keeps Always-allow scope identical for a repaired direct call", async () => {
    const tools = [callMcpToolTool, targetTool()] as any[];
    const alwaysAllow = await evaluateToolPolicy(
      { request: request() } as any,
      [callMcpToolTool],
      directCall({ filepath: "README.md" }),
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
        "workspace-tools_read_file": "allowedWithoutPermission",
      },
      tools,
      {},
      "agent",
      { "workspace-tools_read_file": toolDefinition(targetTool()) },
      { mode: "autonomous", rules: [], autonomousOptedIn: true },
    );
    expect(alwaysAllow.policy).toBe("allowedWithoutPermission");
    expect(alwaysAllow.toolCallState.repairNote).toContain(
      "workspace-tools/read_file",
    );
    const wrapperOnly = await evaluateToolPolicy(
      { request: request() } as any,
      [callMcpToolTool],
      directCall({ filepath: "README.md" }),
      { [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission" },
      tools,
      {},
      "agent",
      { "workspace-tools_read_file": toolDefinition(targetTool()) },
      { mode: "smart", rules: [], autonomousOptedIn: false },
    );
    expect(wrapperOnly.policy).toBe("allowedWithPermission");
  });

  it("repairs a fenced direct MCP call from the existing text parser", () => {
    const filter = new MistralToolCallFilter();
    const segments = [
      ...filter.push(
        '```tool_code\n{"tool_name":"read_file","arguments":{"filepath":"README.md"}}\n```',
      ),
      ...filter.flush(),
    ];
    const parsed = segments.find((segment) => segment.type === "toolCall");
    expect(parsed).toMatchObject({ name: "read_file" });
    const repaired = repairDirectMcpToolCall(
      {
        toolCallId: "call-fenced",
        toolCall: {
          id: "call-fenced",
          function: {
            name: (parsed as any).name,
            arguments: (parsed as any).arguments,
          },
        },
        parsedArgs: JSON.parse((parsed as any).arguments),
      } as any,
      [callMcpToolTool, targetTool()] as any[],
    );
    expect(repaired?.toolCall.function.name).toBe("call_mcp_tool");
    expect(repaired?.parsedArgs).toEqual({
      server_id: "workspace-tools",
      tool_name: "read_file",
      arguments: { filepath: "README.md" },
    });
    expect(repaired?.repairNote).toContain("Repaired direct MCP call");
  });

  it("still errors honestly for a genuinely unknown direct tool", async () => {
    const result = await evaluateToolPolicy(
      { request: request() } as any,
      [callMcpToolTool],
      {
        toolCallId: "call-unknown-gap",
        toolCall: {
          id: "call-unknown-gap",
          function: { name: "invented_tool", arguments: "{}" },
        },
        parsedArgs: { filepath: "README.md" },
      } as any,
      {},
      [callMcpToolTool, targetTool()],
      {},
      "agent",
    );
    expect(result.policy).toBe("disabled");
    expect(result.displayValue).toBe("invented_tool");
    expect(result.toolCallState.repairNote).toBeUndefined();
  });
});

describe("model kind attribution (issue 477)", () => {
  const echoPolicy = () =>
    vi.fn(async (method: string, params: any) => ({
      status: "success",
      content:
        method === "audit/append"
          ? params
          : method === "mcp/recordLoopFailure"
            ? {
                status: "counted",
                loop: {
                  consecutiveFailures: 1,
                  identicalFailures: 1,
                  failureSequence: [],
                },
              }
            : { policy: params.basePolicy },
    }));
  const unknownCall = () =>
    ({
      toolCallId: "call-kind",
      toolCall: { function: { name: BuiltInToolNames.CallMcpTool } },
      parsedArgs: {
        server_id: "draw",
        tool_name: "no_such_tool",
        arguments: {},
      },
    }) as any;
  const permissions = (modelKind?: string) =>
    ({
      mode: "manual",
      rules: [],
      autonomousOptedIn: false,
      sessionId: "session-kind",
      ...(modelKind ? { modelKind } : {}),
    }) as any;

  it("frontend policy reporting carries the coarse kind class", async () => {
    const request = echoPolicy();
    const result = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      unknownCall(),
      {},
      [targetTool()],
      {},
      "agent",
      {},
      permissions("local/system-message"),
    );
    expect(result.policy).toBe("disabled");
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        "diagnostics/recordMcpToolFailure",
        expect.objectContaining({
          classification: "TOOL_NOT_FOUND",
          modelKind: "local/system-message",
        }),
      ),
    );
  });

  it("missing model config records unknown without changing policy", async () => {
    const request = echoPolicy();
    const result = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      unknownCall(),
      {},
      [targetTool()],
      {},
      "agent",
      {},
      permissions(),
    );
    expect(result.policy).toBe("disabled");
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        "diagnostics/recordMcpToolFailure",
        expect.objectContaining({ modelKind: "unknown" }),
      ),
    );
  });
});
