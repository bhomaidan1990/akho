import { afterEach, describe, expect, it, vi } from "vitest";

import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { callMcpToolTool } from "@continuedev/shared/tools/definitions/callMcpTool";
import { expandToolOutputTool } from "@continuedev/shared/tools/definitions/expandToolOutput";
import { modifyAnyConfigWithSharedConfig } from "@continuedev/shared/config/sharedConfig";
import { resolveToolOutputCompressionSettings } from "../compression/settings";
import { MCPManagerSingleton } from "../context/mcp/MCPManagerSingleton";
import { callTool, encodeMCPToolUri } from "./callTool";
import { getConfigDependentToolDefinitions } from "./index";

const rows = Array.from({ length: 300 }, (_, i) => ({
  id: i,
  sku: `SKU-${i}`,
  status: i === 137 ? "error: out of stock" : "ok",
}));
const payload = JSON.stringify(rows, null, 2);

const targetTool = {
  type: "function" as const,
  function: {
    name: "inventory_list_items",
    description: "List items",
    parameters: { type: "object", properties: {} },
  },
  displayTitle: "Inventory list_items",
  readonly: true,
  uri: encodeMCPToolUri("inventory", "list_items"),
  group: "Inventory",
};

function extrasFor(toolOutputCompression: object | undefined) {
  return {
    config: { tools: [targetTool], experimental: { toolOutputCompression } },
  } as any;
}

async function callInventory(
  toolOutputCompression: object | undefined,
  resultText: string = payload,
) {
  vi.spyOn(MCPManagerSingleton.getInstance(), "getConnection").mockReturnValue({
    status: "connected",
    options: { timeout: 12000 },
    tools: [{ name: "list_items" }],
    callTool: vi.fn().mockResolvedValue({
      content: [{ type: "text", text: resultText }],
      isError: false,
    }),
  } as any);
  return callTool(
    callMcpToolTool,
    {
      id: "call-1",
      type: "function",
      function: {
        name: BuiltInToolNames.CallMcpTool,
        arguments: JSON.stringify({
          server_id: "inventory",
          tool_name: "list_items",
          arguments: {},
        }),
      },
    } as any,
    { tool: callMcpToolTool, ...extrasFor(toolOutputCompression) },
  );
}

function expand(
  args: Record<string, unknown>,
  toolOutputCompression: object = { enabled: true },
) {
  return callTool(
    expandToolOutputTool,
    {
      id: "call-2",
      type: "function",
      function: {
        name: BuiltInToolNames.ExpandToolOutput,
        arguments: JSON.stringify(args),
      },
    } as any,
    { tool: expandToolOutputTool, ...extrasFor(toolOutputCompression) },
  );
}

describe("tool output compression through callTool", () => {
  afterEach(() => vi.restoreAllMocks());

  it("leaves tool output untouched only when explicitly turned off", async () => {
    const result = await callInventory({ enabled: false });
    expect(result.contextItems[0].content).toBe(payload);
    expect(result.contextItems[0].modelContent).toBeUndefined();
  });

  it("budgets tool output by default with no compression config", async () => {
    const result = await callInventory(undefined);
    const item = result.contextItems[0];
    expect(item.content).toBe(payload);
    expect(item.modelContent).toBeDefined();
    expect(item.modelContent!.length).toBeLessThan(payload.length / 3);
    const ref = item.modelContent!.match(/ref "([0-9a-f]{12})"/)![1];
    const expanded = await expand(
      { ref, query: "out of stock" },
      undefined as any,
    );
    expect(expanded.errorMessage).toBeUndefined();
    expect(expanded.contextItems[0].content).toContain("out of stock");
  });

  it("pages one huge line through expand instead of returning it whole", async () => {
    const hugeLine = `HEAD-${"x".repeat(20_000)}-TAIL`;
    const result = await callInventory({ enabled: true }, hugeLine);
    const item = result.contextItems[0];
    expect(item.content).toBe(hugeLine);
    expect(item.modelContent).toBeDefined();
    expect(item.modelContent!.length).toBeLessThanOrEqual(12_000);
    const ref = item.modelContent!.match(/ref "([0-9a-f]{12})"/)![1];

    const first = await expand({ ref }, { enabled: true, targetChars: 300 });
    const firstText = first.contextItems[0].content;
    expect(firstText.length).toBeLessThan(1000);
    expect(firstText).toContain("HEAD-");
    expect(firstText).not.toContain("-TAIL");
    const nextChar = Number(firstText.match(/startChar (\d+)/)![1]);
    expect(nextChar).toBeGreaterThan(1);

    const second = await expand(
      { ref, startLine: 1, startChar: nextChar },
      { enabled: true, targetChars: 300 },
    );
    expect(second.contextItems[0].content.length).toBeLessThan(1000);
    expect(second.contextItems[0].content).toContain("xxxx");
    const laterChar = Number(
      second.contextItems[0].content.match(/startChar (\d+)/)![1],
    );
    expect(laterChar).toBeGreaterThan(nextChar);

    const invalid = await expand({ ref, startChar: hugeLine.length + 1 });
    expect(invalid.errorMessage).toContain("Invalid startChar");
  });

  it("gives the model a compressed view whose original expand_tool_output returns", async () => {
    const result = await callInventory({ enabled: true });
    const item = result.contextItems[0];
    expect(item.content).toBe(payload);
    expect(item.modelContent!.length).toBeLessThan(payload.length / 3);
    expect(item.modelContent).toContain("error: out of stock");
    const ref = item.modelContent!.match(/ref "([0-9a-f]{12})"/)![1];

    const filtered = await expand({ ref, query: "OUT OF STOCK" });
    expect(filtered.errorMessage).toBeUndefined();
    const lines = payload.split("\n");
    const expectedLine =
      lines.findIndex((line) => line.includes("out of stock")) + 1;
    expect(filtered.contextItems[0].content).toContain(
      `${expectedLine}:     "status": "error: out of stock"`,
    );
    expect(filtered.contextItems[0].content).toContain(
      `${lines.length} lines, 1 shown`,
    );

    const page = await expand(
      { ref, startLine: 1 },
      { enabled: true, targetChars: 300 },
    );
    const pageText = page.contextItems[0].content;
    expect(pageText).toContain("1: [");
    const next = Number(pageText.match(/startLine (\d+)/)![1]);
    const rest = await expand({ ref, startLine: next, endLine: next });
    expect(rest.contextItems[0].content).toContain(
      `${next}: ${lines[next - 1]}`,
    );
  });

  it("reports unknown refs and invalid ranges as tool errors", async () => {
    const missing = await expand({ ref: "000000000000" });
    expect(missing.errorMessage).toContain(
      'No stored original for ref "000000000000"',
    );

    const result = await callInventory({ enabled: true });
    const ref =
      result.contextItems[0].modelContent!.match(/ref "([0-9a-f]{12})"/)![1];
    const invalid = await expand({ ref, startLine: 5, endLine: 2 });
    expect(invalid.errorMessage).toContain("Invalid range 5-2");
  });

  it("offers expand_tool_output when enabled and not when turned off", async () => {
    const names = async (enableToolOutputCompression: boolean) =>
      (
        await getConfigDependentToolDefinitions({
          rules: [],
          enableExperimentalTools: false,
          isRemote: false,
          modelName: "",
          ide: {} as any,
          enableToolOutputCompression,
        })
      ).map((tool) => tool.function.name);
    expect(await names(true)).toContain(BuiltInToolNames.ExpandToolOutput);
    expect(await names(false)).not.toContain(BuiltInToolNames.ExpandToolOutput);
  });

  it("the Settings switch turns compression on without losing tuned values", () => {
    const config = {
      experimental: { toolOutputCompression: { minChars: 500 } },
    } as any;
    const on = modifyAnyConfigWithSharedConfig(config, {
      enableToolOutputCompression: true,
    });
    expect(resolveToolOutputCompressionSettings(on.experimental)).toMatchObject(
      { enabled: true, minChars: 500 },
    );
    const off = modifyAnyConfigWithSharedConfig(on, {
      enableToolOutputCompression: false,
    });
    expect(resolveToolOutputCompressionSettings(off.experimental).enabled).toBe(
      false,
    );
    expect(config.experimental.toolOutputCompression).toEqual({
      minChars: 500,
    });
  });
});
