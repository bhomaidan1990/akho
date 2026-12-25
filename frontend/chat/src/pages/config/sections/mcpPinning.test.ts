import type { MCPTool } from "@continuedev/shared";
import { describe, expect, it } from "vitest";
import { toolDefinition } from "../../../redux/slices/uiSlice";
import { mcpToolPinningState } from "./mcpPinning";

const tool: MCPTool = {
  name: "echo",
  description: "Echo text",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
};

describe("mcpToolPinningState", () => {
  it("defaults to ask-first", () => {
    const result = mcpToolPinningState(
      "echo-server",
      "echo-server",
      tool,
      {},
      {},
    );
    expect(result.functionName).toBe("echo_server_echo");
    expect(result.state).toBe("ask-first");
  });

  it("shows pinned auto-approval when the definition matches", () => {
    const approved = {
      echo_server_echo: toolDefinition({
        function: {
          name: "echo_server_echo",
          description: tool.description,
          parameters: tool.inputSchema,
        },
      } as any),
    };
    const result = mcpToolPinningState(
      "echo-server",
      "echo-server",
      tool,
      { echo_server_echo: "allowedWithoutPermission" },
      approved,
    );
    expect(result.state).toBe("auto-approved-pinned");
  });

  it("shows stale auto-approval when the server changed the tool", () => {
    const result = mcpToolPinningState(
      "echo-server",
      "echo-server",
      tool,
      { echo_server_echo: "allowedWithoutPermission" },
      { echo_server_echo: "old-definition" },
    );
    expect(result.state).toBe("auto-approved-stale");
  });

  it("shows disabled tools", () => {
    const result = mcpToolPinningState(
      "echo-server",
      "echo-server",
      tool,
      { echo_server_echo: "disabled" },
      {},
    );
    expect(result.state).toBe("disabled");
  });
});

describe("planToolPolicyRename", () => {
  it("moves policy and pinned definition keys to the new server name", async () => {
    const { planToolPolicyRename } = await import("./mcpPinning");
    const plan = planToolPolicyRename(
      "echo-server",
      "renamed",
      ["echo", "other"],
      { echo_server_echo: "allowedWithoutPermission" },
      { echo_server_echo: "pinned-definition" },
    );
    expect(plan.moves).toEqual([
      { from: "echo_server_echo", to: "renamed_echo" },
    ]);
    expect(plan.collisions).toEqual([]);
  });

  it("refuses to overwrite an existing key under the new name", async () => {
    const { planToolPolicyRename } = await import("./mcpPinning");
    const plan = planToolPolicyRename(
      "echo-server",
      "renamed",
      ["echo"],
      {
        echo_server_echo: "allowedWithoutPermission",
        renamed_echo: "disabled",
      },
      {},
    );
    expect(plan.moves).toEqual([]);
    expect(plan.collisions).toEqual(["renamed_echo"]);
  });

  it("is a no-op when the derived tool name does not change", async () => {
    const { planToolPolicyRename } = await import("./mcpPinning");
    // Tool already starts with the new prefix, so its key is stable.
    const plan = planToolPolicyRename(
      "echo",
      "echo-server",
      ["echo_server_echo"],
      { echo_server_echo: "allowedWithoutPermission" },
      {},
    );
    expect(plan.moves).toEqual([]);
    expect(plan.collisions).toEqual([]);
  });
});

describe("Always Allow recovery pinning", () => {
  it("changes when recovery metadata hash or modalities change", () => {
    const base: any = {
      function: { name: "draw_create", description: "Create", parameters: {} },
      uri: "mcp://draw/create",
      mcpSessionRecovery: { initTool: "start_session", initArguments: {} },
      mcpSessionRecoveryHash: "hash-one",
    };
    expect(toolDefinition(base)).not.toContain(
      "hash-one".slice(0, 0) + "secret",
    );
    expect(
      toolDefinition({ ...base, mcpSessionRecoveryHash: "hash-two" }),
    ).not.toBe(toolDefinition(base));
    expect(
      toolDefinition({ ...base, mcpMeta: { modalities: ["text"] } }),
    ).not.toBe(toolDefinition(base));
  });
});
