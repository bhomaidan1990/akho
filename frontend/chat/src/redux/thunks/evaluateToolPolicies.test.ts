import { Tool, ToolCallState } from "@continuedev/shared";
import { serializeTool } from "@continuedev/shared/tools";
import {
  callMcpToolTool,
  grepSearchTool,
  runTerminalCommandTool,
} from "@continuedev/shared/tools/definitions";
import { describe, expect, it } from "vitest";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { evaluateToolPolicy, PermissionSettings } from "./evaluateToolPolicies";

const grepTool = serializeTool(grepSearchTool) as Tool;
const terminalTool = serializeTool(runTerminalCommandTool) as Tool;
const callMcpTool = serializeTool(callMcpToolTool) as Tool;
const mcpReadTool = {
  type: "function",
  function: { name: "graph_query" },
  displayTitle: "Graph query",
  readonly: true,
  uri: "mcp://graph/query",
  group: "Graph",
} as Tool;
const mcpWriteTool = {
  ...mcpReadTool,
  function: { name: "graph_write" },
  displayTitle: "Graph write",
  readonly: false,
  uri: "mcp://graph/write",
} as Tool;

function toolCall(
  name: string,
  args: Record<string, unknown> = {},
): ToolCallState {
  return {
    toolCallId: "tc-1",
    toolCall: {
      id: "tc-1",
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
    status: "generated",
    parsedArgs: args,
  } as ToolCallState;
}

const smart: PermissionSettings = {
  mode: "smart",
  rules: [],
  autonomousOptedIn: false,
  sessionId: "session-1",
};

function auditFailingMessenger(): MockIdeMessenger {
  const messenger = new MockIdeMessenger();
  messenger.responseHandlers["audit/append"] = async () => {
    throw new Error("audit log corrupt");
  };
  return messenger;
}

describe("evaluateToolPolicy durable audit gate (slice 3D)", () => {
  it("smart read auto-approves only after audit append succeeds", async () => {
    const messenger = new MockIdeMessenger();
    const result = await evaluateToolPolicy(
      messenger,
      [grepTool],
      toolCall(grepTool.function.name, { query: "x" }),
      {},
      [grepTool],
      {},
      "agent",
      {},
      smart,
    );
    expect(result.policy).toBe("allowedWithoutPermission");
    expect(result.auditEntry?.outcome).toBe("auto-approved");
    expect(result.auditEntry?.reason).toBe("smart-read-auto");
  });

  it("audit failure downgrades auto-approval to ask-first", async () => {
    const result = await evaluateToolPolicy(
      auditFailingMessenger(),
      [grepTool],
      toolCall(grepTool.function.name, { query: "x" }),
      {},
      [grepTool],
      {},
      "agent",
      {},
      smart,
    );
    expect(result.policy).toBe("allowedWithPermission");
    expect(result.auditEntry?.reason).toBe("audit-unavailable");
    expect(result.auditEntry?.outcome).toBe("ask");
  });

  it("audit failure hard-denies Autonomous auto-approval, never asks", async () => {
    const result = await evaluateToolPolicy(
      auditFailingMessenger(),
      [terminalTool],
      toolCall(terminalTool.function.name, { command: "make test" }),
      {},
      [terminalTool],
      {},
      "agent",
      {},
      { mode: "autonomous", rules: [], autonomousOptedIn: true },
    );
    expect(result.policy).toBe("disabled");
    expect(result.toolCallState.awaitingApproval).toBe(false);
    expect(result.auditEntry?.reason).toBe("audit-unavailable");
    expect(result.auditEntry?.outcome).toBe("denied");
  });

  it("dynamic ask does not prompt under Autonomous opt-in", async () => {
    const messenger = new MockIdeMessenger();
    messenger.responseHandlers["tools/evaluatePolicy"] = async () => ({
      policy: "allowedWithPermission",
    });
    const result = await evaluateToolPolicy(
      messenger,
      [terminalTool],
      toolCall(terminalTool.function.name, { command: "npm run build" }),
      {},
      [terminalTool],
      {},
      "agent",
      {},
      { mode: "autonomous", rules: [], autonomousOptedIn: true },
    );
    expect(result.policy).toBe("allowedWithoutPermission");
    expect(result.toolCallState.awaitingApproval).toBe(false);
    expect(result.auditEntry?.reason).toBe("autonomous-auto");
  });

  it("remembered deny is audited and stays denied even if audit fails", async () => {
    const permissions: PermissionSettings = {
      mode: "autonomous",
      autonomousOptedIn: true,
      rules: [
        {
          id: "r1",
          toolName: terminalTool.function.name,
          decision: "deny",
          createdAt: 0,
        },
      ],
    };
    for (const messenger of [new MockIdeMessenger(), auditFailingMessenger()]) {
      const result = await evaluateToolPolicy(
        messenger,
        [terminalTool],
        toolCall(terminalTool.function.name, { command: "rm -rf x" }),
        {},
        [terminalTool],
        {},
        "agent",
        {},
        permissions,
      );
      expect(result.policy).toBe("disabled");
      expect(result.auditEntry?.outcome).toBe("denied");
      expect(result.auditEntry?.reason).toBe("remembered-deny");
    }
  });

  it("chat-mode shell deny and unknown-tool deny are audited", async () => {
    const chat = await evaluateToolPolicy(
      new MockIdeMessenger(),
      [terminalTool],
      toolCall(terminalTool.function.name, { command: "ls" }),
      {},
      [terminalTool],
      {},
      "chat",
      {},
      smart,
    );
    expect(chat.policy).toBe("disabled");
    expect(chat.auditEntry?.reason).toBe("chat-mode-deny");
    expect(chat.auditEntry?.outcome).toBe("denied");

    const unknown = await evaluateToolPolicy(
      new MockIdeMessenger(),
      [grepTool],
      toolCall("no_such_tool"),
      {},
      [grepTool],
      {},
      "agent",
      {},
      smart,
    );
    expect(unknown.policy).toBe("disabled");
    expect(unknown.auditEntry?.reason).toBe("unknown-tool-deny");
  });

  it("missing permission settings fail closed to Manual ask", async () => {
    const result = await evaluateToolPolicy(
      new MockIdeMessenger(),
      [grepTool],
      toolCall(grepTool.function.name, { query: "x" }),
      { [grepTool.function.name]: "allowedWithoutPermission" },
      [grepTool],
      {},
      "agent",
      {},
      undefined,
    );
    expect(result.policy).toBe("allowedWithPermission");
    expect(result.auditEntry?.mode).toBe("manual");
    expect(result.auditEntry?.outcome).toBe("ask");
  });

  it("ask decisions are audited too, not just auto-approvals", async () => {
    const result = await evaluateToolPolicy(
      new MockIdeMessenger(),
      [terminalTool],
      toolCall(terminalTool.function.name, { command: "ls" }),
      {},
      [terminalTool],
      {},
      "agent",
      {},
      smart,
    );
    expect(result.policy).toBe("allowedWithPermission");
    expect(result.auditEntry?.outcome).toBe("ask");
    expect(result.auditEntry?.reason).toBe("smart-ask");
  });

  it("a stored disabled policy turns off Shell like any other tool", async () => {
    const shell = await evaluateToolPolicy(
      new MockIdeMessenger(),
      [terminalTool],
      toolCall(terminalTool.function.name, { command: "ls" }),
      { [terminalTool.function.name]: "disabled" },
      [terminalTool],
      {},
      "plan",
      {},
      smart,
    );
    expect(shell.policy).toBe("disabled");

    const grep = await evaluateToolPolicy(
      new MockIdeMessenger(),
      [grepTool],
      toolCall(grepTool.function.name, { query: "x" }),
      { [grepTool.function.name]: "disabled" },
      [grepTool],
      {},
      "plan",
      {},
      smart,
    );
    expect(grep.policy).toBe("disabled");
  });

  it("Plan mode allows trusted MCP write targets with approval, denies untrusted and disabled", async () => {
    const all = [callMcpTool, mcpReadTool, mcpWriteTool];
    const read = await evaluateToolPolicy(
      new MockIdeMessenger(),
      all,
      toolCall("call_mcp_tool", {
        server_id: "graph",
        tool_name: "query",
        arguments: { q: "x" },
      }),
      {},
      all,
      {},
      "plan",
      {},
      smart,
    );
    expect(read.policy).not.toBe("disabled");

    const write = await evaluateToolPolicy(
      new MockIdeMessenger(),
      all,
      toolCall("call_mcp_tool", {
        server_id: "graph",
        tool_name: "write",
        arguments: {},
      }),
      {},
      all,
      {},
      "plan",
      {},
      smart,
    );
    // Trusted, enabled, connected by config presence: write target
    // runs in Plan mode, still asking per call.
    expect(write.policy).toBe("allowedWithPermission");

    const status = (overrides: Record<string, unknown>) =>
      ({
        id: "graph",
        name: "graph",
        status: "connected",
        trust: "trusted",
        enabled: true,
        tools: [],
        ...overrides,
      }) as any;
    for (const [overrides, cause] of [
      [{ trust: "untrusted" }, "untrusted server"],
      [{ enabled: false }, "disabled server"],
      [{ status: "disabled" }, "disabled server"],
      [{ status: "error" }, "not connected"],
    ] as const) {
      const denied = await evaluateToolPolicy(
        new MockIdeMessenger(),
        all,
        toolCall("call_mcp_tool", {
          server_id: "graph",
          tool_name: "write",
          arguments: {},
        }),
        {},
        all,
        {},
        "plan",
        {},
        { ...smart, mcpServerStatuses: [status(overrides)] },
      );
      expect(denied.policy).toBe("disabled");
      expect(denied.auditEntry?.reason).toBe("plan-mode-deny");
      expect(denied.displayValue).toContain(cause);
    }

    const unknown = await evaluateToolPolicy(
      new MockIdeMessenger(),
      all,
      toolCall("call_mcp_tool", {
        server_id: "graph",
        tool_name: "nope",
        arguments: {},
      }),
      {},
      all,
      {},
      "plan",
      {},
      smart,
    );
    expect(unknown.policy).toBe("disabled");
    expect(unknown.displayValue).toContain("unknown MCP target");

    const chat = await evaluateToolPolicy(
      new MockIdeMessenger(),
      all,
      toolCall("call_mcp_tool", {
        server_id: "graph",
        tool_name: "query",
        arguments: { q: "x" },
      }),
      {},
      all,
      {},
      "chat",
      {},
      smart,
    );
    expect(chat.policy).toBe("disabled");
    expect(chat.auditEntry?.reason).toBe("chat-mode-deny");
  });
});
