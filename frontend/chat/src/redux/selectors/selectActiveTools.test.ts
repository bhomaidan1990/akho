import { describe, expect, it } from "vitest";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { callMcpToolTool } from "@continuedev/shared/tools/definitions/callMcpTool";
import { createPlanTool } from "@continuedev/shared/tools/definitions/createPlan";
import { updatePlanTool } from "@continuedev/shared/tools/definitions/updatePlan";
import { searchMcpToolsTool } from "@continuedev/shared/tools/definitions/searchMcpTools";
import { readImageTool } from "@continuedev/shared/tools/definitions/readImage";
import { takeScreenshotTool } from "@continuedev/shared/tools/definitions/takeScreenshot";

import { directMcpToolsBudget, selectActiveTools } from "./selectActiveTools";

const terminalTool = {
  type: "function" as const,
  function: { name: BuiltInToolNames.RunTerminalCommand },
  displayTitle: "Run Terminal Command",
  readonly: true,
  group: "Built-in",
};

const mcpTool = {
  type: "function" as const,
  function: { name: "github_create_pull_request" },
  displayTitle: "GitHub create_pull_request",
  readonly: false,
  uri: "mcp://github/create_pull_request",
  group: "GitHub",
};

const mcpReadTool = {
  type: "function" as const,
  function: { name: "graph_query" },
  displayTitle: "Graph query",
  readonly: true,
  uri: "mcp://graph/query",
  group: "Graph",
};

const customWriteTool = {
  type: "function" as const,
  function: { name: "custom_write" },
  displayTitle: "Custom Write",
  readonly: false,
  group: "Custom",
};

const customReadTool = {
  type: "function" as const,
  function: { name: "custom_read" },
  displayTitle: "Custom Read",
  readonly: true,
  group: "Custom",
};

const existingPlan = {
  id: "plan-1",
  title: "Test plan",
  objective: "Test objective",
  summary: "Test summary",
  tasks: [],
};

function select(
  mode: string,
  withPlan = true,
  images = true,
  extraTools: any[] = [],
  toolSettings: Record<string, string> = {},
  mcp = true,
  experimental: Record<string, unknown> = {},
  configOverrides: Record<string, unknown> = {},
  contextLength?: number,
  toolGroupSettings: Record<string, string> = {},
) {
  const chat = {
    title: "Local model",
    provider: "ollama",
    model: "qwen3",
    contextLength,
    capabilities: { uploadImage: images },
  };
  return selectActiveTools({
    session: { mode, plan: withPlan ? existingPlan : undefined },
    config: {
      config: {
        tools: [
          ...(mcp ? [mcpTool, mcpReadTool] : []),
          searchMcpToolsTool,
          callMcpToolTool,
          createPlanTool,
          updatePlanTool,
          terminalTool,
          customWriteTool,
          customReadTool,
          takeScreenshotTool,
          readImageTool,
          ...extraTools,
        ],
        modelsByRole: {
          chat: [
            chat,
            {
              title: "Vision model",
              provider: "ollama",
              model: "lfm3-vl",
              capabilities: { uploadImage: true },
            },
          ],
        },
        selectedModelByRole: { chat },
        experimental,
        ...configOverrides,
      },
    },
    ui: { toolSettings, toolGroupSettings },
  } as any);
}

describe("selectActiveTools with MCP discovery", () => {
  it("sends a small MCP catalogue directly instead of the lookup tools", () => {
    const names = select("agent").map((tool) => tool.function.name);
    expect(names).toContain("github_create_pull_request");
    expect(names).not.toContain(BuiltInToolNames.SearchMcpTools);
    expect(names).not.toContain(BuiltInToolNames.CallMcpTool);
    expect(names).toContain(BuiltInToolNames.RunTerminalCommand);
    expect(names).toContain(BuiltInToolNames.UpdatePlan);
    expect(names).not.toContain(BuiltInToolNames.CreatePlan);
  });

  it("uses the lookup tools when MCP tools exceed the configured token budget", () => {
    const names = select("agent", true, true, [], {}, true, {
      directMcpToolsMaxTokens: 0,
    }).map((tool) => tool.function.name);
    expect(names).not.toContain("github_create_pull_request");
    expect(names).toContain(BuiltInToolNames.SearchMcpTools);
    expect(names).toContain(BuiltInToolNames.CallMcpTool);
  });

  it("direct budget scales with context, explicit config wins", () => {
    expect(directMcpToolsBudget(undefined, 32768)).toBe(8192);
    expect(directMcpToolsBudget(undefined, undefined)).toBe(8192);
    expect(directMcpToolsBudget(0, 32768)).toBe(0);
    expect(directMcpToolsBudget(1234, 32768)).toBe(1234);
    expect(directMcpToolsBudget(undefined, 8192)).toBe(8192);
    expect(directMcpToolsBudget(undefined, 1048576)).toBe(262144);
  });

  it("offers a 26-tool catalogue of about 5150 tokens directly at 32768 context", () => {
    const catalogue = Array.from({ length: 26 }, (_, i) => ({
      type: "function" as const,
      function: {
        name: `scene_tool_${i}`,
        description: "Scene operation with structured result. ".repeat(18),
        parameters: { type: "object", properties: {} },
      },
      displayTitle: `Scene tool ${i}`,
      readonly: false,
      uri: `mcp://scene/scene_tool_${i}`,
      group: "Scene",
    }));
    const tokens =
      JSON.stringify(catalogue.map((tool) => tool.function)).length / 4;
    expect(tokens).toBeGreaterThan(4500);
    expect(tokens).toBeLessThan(6000);
    const names = select(
      "agent",
      true,
      true,
      catalogue,
      {},
      true,
      {},
      {},
      32768,
    ).map((tool) => tool.function.name);
    for (let i = 0; i < 26; i++) {
      expect(names).toContain(`scene_tool_${i}`);
    }
    expect(names).not.toContain(BuiltInToolNames.SearchMcpTools);
    expect(names).not.toContain(BuiltInToolNames.CallMcpTool);
    // Explicit 0 still forces wrapper discovery.
    const wrapped = select(
      "agent",
      true,
      true,
      catalogue,
      {},
      true,
      { directMcpToolsMaxTokens: 0 },
      {},
      32768,
    ).map((tool) => tool.function.name);
    expect(wrapped).not.toContain("scene_tool_0");
    expect(wrapped).toContain(BuiltInToolNames.SearchMcpTools);
    // All tools of an activated server are direct by default even
    // when the reported context is tiny or unknown (2026-12-26).
    for (const contextLength of [8192, undefined]) {
      const direct = select(
        "agent",
        true,
        true,
        catalogue,
        {},
        true,
        {},
        {},
        contextLength,
      ).map((tool) => tool.function.name);
      expect(direct).toContain("scene_tool_0");
      expect(direct).toContain("scene_tool_25");
      expect(direct).not.toContain(BuiltInToolNames.SearchMcpTools);
    }
    // Group exclude and disabled policy still win over direct offering.
    const excluded = select(
      "agent",
      true,
      true,
      catalogue,
      {},
      true,
      {},
      {},
      32768,
      { Scene: "exclude" },
    ).map((tool) => tool.function.name);
    expect(excluded).not.toContain("scene_tool_0");
    const disabled = select(
      "agent",
      true,
      true,
      catalogue,
      { scene_tool_0: "disabled" },
      true,
      {},
      {},
      32768,
    ).map((tool) => tool.function.name);
    expect(disabled).not.toContain("scene_tool_0");
    expect(disabled).toContain("scene_tool_1");
  });

  it("never sends an MCP tool that is turned off", () => {
    const names = select("agent", true, true, [], {
      github_create_pull_request: "disabled",
    }).map((tool) => tool.function.name);
    expect(names).not.toContain("github_create_pull_request");
  });

  it("model payload excludes a 288-tool MCP catalogue (REA-sized)", () => {
    // Regression test for PR #83 review P1: registering every MCP tool
    // in config.tools must not leak their schemas into the per-turn
    // payload; only search_mcp_tools/call_mcp_tool represent MCP.
    const catalogue = Array.from({ length: 288 }, (_, i) => ({
      type: "function" as const,
      function: {
        name: `rea_inspect_artifact_${i}`,
        description: "Reverse-engineer artifact ".repeat(50),
        parameters: {
          type: "object",
          properties: Object.fromEntries(
            Array.from({ length: 40 }, (_, j) => [
              `arg_${j}`,
              { type: "object", description: "nested ".repeat(100) },
            ]),
          ),
        },
      },
      displayTitle: `REA inspect_artifact_${i}`,
      readonly: false,
      uri: `mcp://rea/inspect_artifact_${i}`,
      group: "REA",
    }));
    const active = select("agent", true, true, catalogue);
    const names = active.map((tool) => tool.function.name);
    expect(names).toContain(BuiltInToolNames.SearchMcpTools);
    expect(names).toContain(BuiltInToolNames.CallMcpTool);
    expect(names.some((name) => name.startsWith("rea_"))).toBe(false);
    expect(active.some((tool) => tool.uri?.startsWith("mcp://"))).toBe(false);
    const payload = JSON.stringify(active);
    expect(payload).not.toContain("rea_inspect_artifact_287");
    expect(payload.length).toBeLessThan(60_000);
  });

  it("drops MCP lookup tools when no MCP server provides tools", () => {
    const names = select("agent", true, true, [], {}, false).map(
      (tool) => tool.function.name,
    );
    expect(names).not.toContain(BuiltInToolNames.SearchMcpTools);
    expect(names).not.toContain(BuiltInToolNames.CallMcpTool);
    expect(names).toContain(BuiltInToolNames.RunTerminalCommand);
  });

  it("does not expose plan progress controls before a plan exists", () => {
    const names = select("agent", false).map((tool) => tool.function.name);
    expect(names).not.toContain(BuiltInToolNames.UpdatePlan);
  });

  it("limits Plan built-in tools to read-only, terminal, plus create_plan, MCP wrapper stays", () => {
    const names = select("plan", true, true, [], {}, true, {
      directMcpToolsMaxTokens: 0,
    }).map((tool) => tool.function.name);
    expect(names).toContain("custom_read");
    expect(names).not.toContain("custom_write");
    expect(names).toContain(BuiltInToolNames.SearchMcpTools);
    expect(names).toContain(BuiltInToolNames.CallMcpTool);
    expect(names).toContain(BuiltInToolNames.RunTerminalCommand);
    expect(names).toContain(BuiltInToolNames.CreatePlan);
    expect(names).toContain(BuiltInToolNames.UpdatePlan);
    // Explicit wrapper budget: direct MCP tools stay out, the wrapper
    // pair represents every MCP tool in Plan mode.
    expect(names).not.toContain("github_create_pull_request");
    expect(names).not.toContain("graph_query");
  });

  it("offers every MCP tool directly in Plan mode, read and write", () => {
    const names = select("plan").map((tool) => tool.function.name);
    expect(names).toContain("graph_query");
    expect(names).toContain("github_create_pull_request");
    expect(names).toContain(BuiltInToolNames.CreatePlan);
    expect(names).not.toContain("custom_write");
    expect(names).toContain(BuiltInToolNames.RunTerminalCommand);
  });

  it("offers terminal trio in Plan, none in Chat, disabled policy still drops it", () => {
    const trio = [
      BuiltInToolNames.TerminalSession,
      BuiltInToolNames.InteractiveTerminal,
    ].map((name) => ({
      type: "function" as const,
      function: { name },
      displayTitle: name,
      readonly: false,
      group: "Built-in",
    }));
    const plan = select("plan", true, true, trio).map(
      (tool) => tool.function.name,
    );
    expect(plan).toContain(BuiltInToolNames.RunTerminalCommand);
    expect(plan).toContain(BuiltInToolNames.TerminalSession);
    expect(plan).toContain(BuiltInToolNames.InteractiveTerminal);
    const chat = select("chat", true, true, trio).map(
      (tool) => tool.function.name,
    );
    expect(chat).not.toContain(BuiltInToolNames.RunTerminalCommand);
    expect(chat).not.toContain(BuiltInToolNames.TerminalSession);
    expect(chat).not.toContain(BuiltInToolNames.InteractiveTerminal);
    const disabled = select("plan", true, true, trio, {
      [BuiltInToolNames.RunTerminalCommand]: "disabled",
    }).map((tool) => tool.function.name);
    expect(disabled).not.toContain(BuiltInToolNames.RunTerminalCommand);
    expect(disabled).toContain(BuiltInToolNames.TerminalSession);
  });

  it("Plan direct MCP offering follows trust, enabled, and connected status", () => {
    const status = (overrides: Record<string, unknown>) => ({
      id: "github",
      name: "github",
      status: "connected",
      trust: "trusted",
      enabled: true,
      tools: [],
      ...overrides,
    });
    const planNames = (statuses: unknown[]) =>
      select(
        "plan",
        true,
        true,
        [],
        {},
        true,
        {},
        {
          mcpServerStatuses: statuses,
        },
      ).map((tool) => tool.function.name);
    expect(planNames([status({})])).toContain("github_create_pull_request");
    expect(planNames([status({ trust: "untrusted" })])).not.toContain(
      "github_create_pull_request",
    );
    expect(planNames([status({ enabled: false })])).not.toContain(
      "github_create_pull_request",
    );
    expect(planNames([status({ status: "disabled" })])).not.toContain(
      "github_create_pull_request",
    );
    expect(planNames([status({ status: "error" })])).not.toContain(
      "github_create_pull_request",
    );
  });

  it("limits Chat mode to explicitly read-only non-shell, non-MCP tools", () => {
    const names = select("chat").map((tool) => tool.function.name);
    expect(names).toContain("custom_read");
    expect(names).not.toContain("custom_write");
    expect(names).not.toContain(BuiltInToolNames.RunTerminalCommand);
    expect(names).not.toContain(BuiltInToolNames.CallMcpTool);
    expect(names).not.toContain(BuiltInToolNames.SearchMcpTools);
    expect(names).not.toContain("github_create_pull_request");
  });

  it("offers screen capture only to models that accept images", () => {
    const names = (images: boolean) =>
      select("agent", true, images).map((tool) => tool.function.name);
    expect(names(true)).toContain(BuiltInToolNames.TakeScreenshot);
    expect(names(false)).not.toContain(BuiltInToolNames.TakeScreenshot);
  });

  it("hides direct image-output MCP tools from a text-only model without a describer, keeps text MCP tools (issue 446)", () => {
    const imageMcpTool = {
      type: "function" as const,
      function: { name: "browser_shot" },
      displayTitle: "Browser shot",
      readonly: true,
      uri: "mcp://browser/shot",
      group: "Browser",
      mcpModalities: {
        input: ["text"],
        output: ["image", "text"],
        source: "preset",
      },
    };
    const textMcpTool = {
      ...imageMcpTool,
      function: { name: "browser_snapshot" },
      displayTitle: "Browser snapshot",
      uri: "mcp://browser/snapshot",
      mcpModalities: {
        input: ["text"],
        output: ["text"],
        source: "preset",
      },
    };
    const names = (images: boolean, experimental = {}) =>
      select(
        "agent",
        true,
        images,
        [imageMcpTool, textMcpTool],
        {},
        true,
        experimental,
      ).map((tool) => tool.function.name);
    expect(names(false)).not.toContain("browser_shot");
    expect(names(false)).toContain("browser_snapshot");
    expect(names(true)).toContain("browser_shot");
    expect(
      names(false, { modelRoles: { imageDescription: "Vision model" } }),
    ).toContain("browser_shot");
  });

  it("missing modelsByRole.chat and missing modalities live-resolve without crashing", () => {
    const bareShot = {
      type: "function" as const,
      function: { name: "browser_take_screenshot" },
      displayTitle: "Browser take_screenshot",
      readonly: true,
      uri: "mcp://browser/take_screenshot",
      group: "Browser",
      originalFunctionName: "take_screenshot",
    };
    const bareSnap = {
      ...bareShot,
      function: { name: "browser_take_snapshot" },
      displayTitle: "Browser take_snapshot",
      uri: "mcp://browser/take_snapshot",
      originalFunctionName: "take_snapshot",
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
    const names = (experimental = {}, overrides: any = {}) =>
      select(
        "agent",
        true,
        false,
        [bareShot, bareSnap],
        {},
        true,
        experimental,
        { mcpServerStatuses: statuses, ...overrides },
      ).map((tool) => tool.function.name);
    expect(names()).not.toContain("browser_take_screenshot");
    expect(names()).toContain("browser_take_snapshot");
    // Describer addition shows it, removal hides it again.
    expect(
      names({ modelRoles: { imageDescription: "Vision model" } }),
    ).toContain("browser_take_screenshot");
    expect(
      names({ modelRoles: { imageDescription: "Local model" } }),
    ).not.toContain("browser_take_screenshot");
    // Missing modelsByRole.chat: no crash, fail closed.
    expect(() => names({}, { modelsByRole: undefined })).not.toThrow();
    expect(names({}, { modelsByRole: undefined })).not.toContain(
      "browser_take_screenshot",
    );
    expect(names({}, { modelsByRole: {} })).toContain("browser_take_snapshot");
  });

  it("offers image tools to a text-only model only when an image description model can see images", () => {
    const names = (imageDescription?: string) =>
      select("agent", true, false, [], {}, true, {
        modelRoles: { imageDescription },
      }).map((tool) => tool.function.name);
    expect(names()).not.toContain(BuiltInToolNames.ReadImage);
    expect(names("Local model")).not.toContain(BuiltInToolNames.ReadImage);
    expect(names("Vision model")).toContain(BuiltInToolNames.ReadImage);
    expect(names("Vision model")).toContain(BuiltInToolNames.TakeScreenshot);
    expect(names()).not.toContain(BuiltInToolNames.TakeScreenshot);
  });
});

describe("Screen and Shell policies", () => {
  const disabled = {
    [BuiltInToolNames.TakeScreenshot]: "disabled",
    [BuiltInToolNames.RunTerminalCommand]: "disabled",
  };
  const names = (mode: string, toolSettings = {}) =>
    select(mode, true, true, [], toolSettings).map(
      (tool) => tool.function.name,
    );

  it("offers Screen in every mode and Shell in Agent and Plan by default", () => {
    expect(names("agent")).toContain(BuiltInToolNames.TakeScreenshot);
    expect(names("agent")).toContain(BuiltInToolNames.RunTerminalCommand);
    expect(names("plan")).toContain(BuiltInToolNames.TakeScreenshot);
    expect(names("plan")).toContain(BuiltInToolNames.RunTerminalCommand);
    expect(names("chat")).toContain(BuiltInToolNames.TakeScreenshot);
    expect(names("chat")).not.toContain(BuiltInToolNames.RunTerminalCommand);
    expect(names("plan")).toContain(BuiltInToolNames.CreatePlan);
    expect(names("plan")).not.toContain(BuiltInToolNames.MultiEdit);
  });

  it("still drops Screen for a model that cannot see images", () => {
    const withoutImages = select("agent", true, false, [], {}).map(
      (tool) => tool.function.name,
    );
    expect(withoutImages).not.toContain(BuiltInToolNames.TakeScreenshot);
  });

  it("honors a stored Off policy for Screen and Shell", () => {
    for (const mode of ["agent", "plan", "chat"]) {
      expect(names(mode, disabled)).not.toContain(
        BuiltInToolNames.TakeScreenshot,
      );
      expect(names(mode, disabled)).not.toContain(
        BuiltInToolNames.RunTerminalCommand,
      );
    }
  });
});
