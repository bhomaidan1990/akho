import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  McpApprovalArguments,
  mcpApprovalArguments,
} from "./McpApprovalArguments";

const target = {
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
} as any;

const wrapperState = (status = "generated") =>
  ({
    toolCallId: "c1",
    status,
    awaitingApproval: status === "generated",
    toolCall: {
      id: "c1",
      function: { name: "call_mcp_tool", arguments: "{}" },
    },
    parsedArgs: {
      server_id: "draw",
      tool_name: "create_new_diagram",
      arguments: { xml: "<mxCell/>" },
    },
  }) as any;

describe("McpApprovalArguments (issue 438)", () => {
  it("shows the exact wrapper arguments that will execute", () => {
    render(
      <McpApprovalArguments
        toolCallState={wrapperState()}
        availableTools={[target]}
      />,
    );
    const block = screen.getByTestId("mcp-approval-arguments");
    expect(block.textContent).toContain("Approval needed");
    expect(block.textContent).toContain("server_id: draw");
    expect(block.querySelector("details")?.hasAttribute("open")).toBe(false);
    expect(block.textContent).toContain('"server_id": "draw"');
    expect(block.textContent).toContain('"tool_name": "create_new_diagram"');
    expect(block.textContent).toContain('"<mxCell/>"');
  });

  it("shows direct MCP arguments with backend coercion applied", () => {
    const state = {
      toolCallId: "c2",
      status: "generated",
      awaitingApproval: true,
      toolCall: {
        id: "c2",
        function: { name: "draw_create_new_diagram", arguments: "{}" },
      },
      parsedArgs: { xml: { mxCell: true } },
      tool: target,
    } as any;
    expect(mcpApprovalArguments(state, [target])).toEqual({
      xml: '{"mxCell":true}',
    });
  });

  it("renders nothing once the call is no longer pending approval", () => {
    const { container } = render(
      <McpApprovalArguments
        toolCallState={wrapperState("done")}
        availableTools={[target]}
      />,
    );
    expect(container.textContent).toBe("");
  });

  it("renders nothing for non-MCP tools", () => {
    const state = {
      toolCallId: "c3",
      status: "generated",
      awaitingApproval: true,
      toolCall: { id: "c3", function: { name: "read_file", arguments: "{}" } },
      parsedArgs: { filepath: "a.ts" },
    } as any;
    expect(mcpApprovalArguments(state, [target])).toBeUndefined();
  });

  it("renders nothing for a generated call not yet awaiting approval", () => {
    const state = wrapperState();
    state.awaitingApproval = false;
    expect(mcpApprovalArguments(state, [target])).toBeUndefined();
    const { container } = render(
      <McpApprovalArguments toolCallState={state} availableTools={[target]} />,
    );
    expect(container.textContent).toBe("");
  });

  it("redacts secrets, omits wrapper extra fields and parses stringified arguments", () => {
    const state = wrapperState();
    state.parsedArgs = {
      server_id: "draw",
      tool_name: "create_new_diagram",
      api_key: "sk-1234567890abcdef",
      arguments: JSON.stringify({
        xml: "<mxCell/>",
        token: "secret-token-value",
        note: "Bearer abcdefghijklmnop",
      }),
    };
    const args = mcpApprovalArguments(state, [target]);
    expect(args).toEqual({
      server_id: "draw",
      tool_name: "create_new_diagram",
      arguments: {
        xml: "<mxCell/>",
        token: "[redacted]",
        note: "Bearer [redacted]",
      },
    });
    expect(JSON.stringify(args)).not.toContain("sk-1234567890abcdef");
    expect(JSON.stringify(args)).not.toContain("secret-token-value");
  });

  it("caps long values and selects the exact direct tool among same names", () => {
    const other = {
      ...target,
      uri: "mcp://other/create_new_diagram",
      group: "other",
      function: {
        name: "draw_create_new_diagram",
        parameters: {
          type: "object",
          properties: { xml: { type: "number" } },
        },
      },
    } as any;
    const state = {
      toolCallId: "c4",
      status: "generated",
      awaitingApproval: true,
      toolCall: {
        id: "c4",
        function: { name: "draw_create_new_diagram", arguments: "{}" },
      },
      parsedArgs: { xml: { mxCell: "x".repeat(5000) } },
      tool: target,
    } as any;
    const args = mcpApprovalArguments(state, [other, target]);
    expect(JSON.stringify(args).length).toBeLessThan(3000);
    expect(JSON.stringify(args)).toContain("truncated");
    const ambiguous = { ...state, tool: undefined };
    expect(mcpApprovalArguments(ambiguous, [other, target])).toBeUndefined();
  });
});

describe("session recovery disclosure (issue 440)", () => {
  it("discloses one re-init and one retry on the approval card", () => {
    const withMetadata = {
      ...target,
      originalFunctionName: "create_new_diagram",
      mcpSessionRecovery: {
        initTool: "start_session",
        initArguments: { tenant: "••••••••" },
        sessionBoundTools: ["create_new_diagram"],
      },
    } as any;
    const initTool = {
      ...target,
      function: {
        name: "draw_start_session",
        parameters: {
          type: "object",
          required: ["tenant"],
          properties: { tenant: { type: "string" } },
        },
      },
      uri: "mcp://draw/start_session",
      originalFunctionName: "start_session",
      mcpSessionRecovery: withMetadata.mcpSessionRecovery,
    } as any;
    const state = {
      ...wrapperState(),
      mcpSessionRecoveryApproved: true,
      mcpSessionRecoveryApprovalBinding: "a".repeat(64),
    };
    const { rerender } = render(
      <McpApprovalArguments
        toolCallState={state}
        availableTools={[withMetadata, initTool]}
      />,
    );
    const disclosure = screen.getByTestId("mcp-session-recovery-disclosure");
    expect(disclosure.textContent).toContain("start_session");
    expect(disclosure.textContent).toContain("one retry");
    expect(disclosure.textContent).toContain("tenant");
    expect(disclosure.textContent).not.toContain("••••");
    expect(disclosure.textContent).toContain("may be lost");
    rerender(
      <McpApprovalArguments
        toolCallState={{ ...state, mcpSessionRecoveryApproved: false }}
        availableTools={[withMetadata, initTool]}
      />,
    );
    expect(screen.queryByTestId("mcp-session-recovery-disclosure")).toBeNull();
    rerender(
      <McpApprovalArguments
        toolCallState={state}
        availableTools={[withMetadata]}
      />,
    );
    expect(screen.queryByTestId("mcp-session-recovery-disclosure")).toBeNull();
  });
});
