import type { ManagedMcpServer } from "@continuedev/shared";
import type { McpPreset } from "@continuedev/shared/context/mcp/mcpPresets";
import { describe, expect, it } from "vitest";
import { mcpPresetRowState } from "./mcpPresetRow";

const preset = {
  id: "blender-lab",
  title: "Blender Lab MCP",
  description: "Official Blender MCP server for scene work in chat.",
  setupNote: "Requires Blender and uv.",
  homepage: "https://www.blender.org/lab/mcp-server/",
  scope: "workspace",
  startDisabled: true,
  server: {
    name: "blender-lab",
    type: "stdio",
    command: "uvx",
    args: ["blender-mcp"],
  },
} as McpPreset;

function server(overrides: Partial<ManagedMcpServer>): ManagedMcpServer {
  return {
    id: "blender-lab",
    name: "blender-lab",
    command: "uvx",
    args: ["blender-mcp"],
    status: "disabled",
    trust: "trusted",
    enabled: false,
    tools: [],
    errors: [],
    infos: [],
    origin: "workspace-continue",
    ...overrides,
  } as ManagedMcpServer;
}

describe("mcpPresetRowState", () => {
  it("offers a clear add action when the preset is not added", () => {
    const state = mcpPresetRowState(preset, []);
    expect(state.added).toBe(false);
    expect(state.action).toBe("add");
    expect(state.buttonLabel).toBe("Add preset, starts disabled");
  });

  it("offers Trust & start in the row for an untrusted added preset", () => {
    const state = mcpPresetRowState(preset, [
      server({ status: "untrusted", trust: "untrusted" }),
    ]);
    expect(state.added).toBe(true);
    expect(state.statusLabel).toBe("Awaiting trust");
    expect(state.action).toBe("trust");
    expect(state.buttonLabel).toBe("Trust & start");
  });

  it("offers Enable & start in the row for a trusted disabled preset", () => {
    const state = mcpPresetRowState(preset, [server({})]);
    expect(state.statusLabel).toBe("Disabled");
    expect(state.action).toBe("enable");
    expect(state.buttonLabel).toBe("Enable & start");
  });

  it("shows live status instead of a dead Added button when connected", () => {
    const state = mcpPresetRowState(preset, [
      server({
        status: "connected",
        enabled: true,
        tools: Array.from({ length: 26 }, (_, i) => ({
          name: `tool_${i}`,
        })) as never,
      }),
    ]);
    expect(state.action).toBe("none");
    expect(state.buttonLabel).toBe("Active: 26 tools active");
    expect(state.statusLabel).toBe("Active: Connected, 26 tools active");
  });

  it("matches a renamed server by command and args", () => {
    const state = mcpPresetRowState(preset, [
      server({
        id: "scene",
        name: "scene",
        status: "connected",
        enabled: true,
      }),
    ]);
    expect(state.added).toBe(true);
    expect(state.server?.name).toBe("scene");
  });
});
