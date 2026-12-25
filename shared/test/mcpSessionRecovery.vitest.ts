import { describe, expect, it } from "vitest";
import {
  canonicalMcpSessionRecoveryHash,
  computeMcpSessionRecoveryApprovalBinding,
  isMcpSessionBoundTool,
  maskMcpSessionRecoveryForDisplay,
  normalizeMcpSessionRecoveryMetadata,
  resolveMcpSessionRecoverySetting,
} from "../context/mcp/mcpSessionRecovery";
import {
  isNextAiDrawioServer,
  MCP_PRESETS,
  mcpSessionRecoveryForServer,
  NEXT_AI_DRAWIO_SESSION_RECOVERY,
} from "../context/mcp/mcpPresets";
import {
  mcpServerInputToJsonConfig,
  normalizeMcpServerInput,
  parseMcpServerJsonPaste,
} from "../context/mcp/mcpServerInput";

describe("MCP session recovery metadata (issue 440)", () => {
  it("normalizes declared metadata and rejects unusable shapes", () => {
    expect(
      normalizeMcpSessionRecoveryMetadata({
        initTool: "begin_workspace",
        initArguments: {},
        sessionBoundTools: ["read_state", "read_state"],
      }),
    ).toEqual({
      initTool: "begin_workspace",
      initArguments: {},
      sessionBoundTools: ["read_state"],
    });
    expect(normalizeMcpSessionRecoveryMetadata(undefined)).toBeUndefined();
    expect(
      normalizeMcpSessionRecoveryMetadata({ initTool: "bad tool!" }),
    ).toBeUndefined();
    expect(
      normalizeMcpSessionRecoveryMetadata({
        initTool: "begin",
        sessionBoundTools: [],
      }),
    ).toBeUndefined();
  });

  it("session-bound check excludes the init tool and unlisted tools", () => {
    const metadata = {
      initTool: "begin_workspace",
      sessionBoundTools: ["read_state"],
    };
    expect(isMcpSessionBoundTool(metadata, "read_state")).toBe(true);
    expect(isMcpSessionBoundTool(metadata, "begin_workspace")).toBe(false);
    expect(isMcpSessionBoundTool(metadata, "stateless_ping")).toBe(false);
    expect(isMcpSessionBoundTool(undefined, "read_state")).toBe(false);
    expect(isMcpSessionBoundTool({ initTool: "begin" }, "anything_else")).toBe(
      true,
    );
  });

  it("Draw.io preset metadata is data, recognized by invocation not name", () => {
    expect(NEXT_AI_DRAWIO_SESSION_RECOVERY.initTool).toBe("start_session");
    expect(NEXT_AI_DRAWIO_SESSION_RECOVERY.sessionBoundTools).toContain(
      "get_diagram",
    );
    expect(NEXT_AI_DRAWIO_SESSION_RECOVERY.sessionBoundTools).toContain(
      "create_new_diagram",
    );
    expect(
      isNextAiDrawioServer({
        command: "npx",
        args: ["-y", "@next-ai-drawio/mcp-server@0.4.15"],
      }),
    ).toBe(true);
    expect(
      isNextAiDrawioServer({
        command: "npx",
        args: ["some-other-server", "@next-ai-drawio/mcp-server@0.4.15"],
      }),
    ).toBe(false);
    expect(
      mcpSessionRecoveryForServer({
        command: "npx",
        args: ["-y", "@next-ai-drawio/mcp-server@0.4.15"],
      }),
    ).toEqual(NEXT_AI_DRAWIO_SESSION_RECOVERY);
    // A user-chosen name never selects metadata.
    expect(mcpSessionRecoveryForServer({ command: "node" })).toBeUndefined();
  });

  it("declared metadata wins over preset metadata and round-trips JSON", () => {
    const declared = {
      initTool: "begin_workspace",
      sessionBoundTools: ["read_state"],
    };
    expect(
      mcpSessionRecoveryForServer({
        command: "npx",
        args: ["-y", "@next-ai-drawio/mcp-server@0.4.15"],
        sessionRecovery: declared,
      }),
    ).toEqual(declared);
    const input = normalizeMcpServerInput({
      name: "fixture",
      type: "stdio",
      command: "fixture-server",
      sessionRecovery: declared,
    });
    const json = mcpServerInputToJsonConfig(input);
    expect(json.sessionRecovery).toEqual(declared);
    const parsed = parseMcpServerJsonPaste(
      JSON.stringify({ mcpServers: { fixture: json } }),
    );
    expect(parsed[0].sessionRecovery).toEqual(declared);
  });
});

describe("session recovery coherence fixes", () => {
  const drawio = {
    command: "npx",
    args: ["-y", "@next-ai-drawio/mcp-server@0.4.15"],
  };
  it("false opts out and invalid explicit metadata fails closed", () => {
    expect(resolveMcpSessionRecoverySetting(false).kind).toBe("disabled");
    expect(
      resolveMcpSessionRecoverySetting({ initTool: "bad tool!" }).kind,
    ).toBe("invalid");
    expect(
      mcpSessionRecoveryForServer({ ...drawio, sessionRecovery: false }),
    ).toBe(false);
    expect(
      mcpSessionRecoveryForServer({
        ...drawio,
        sessionRecovery: { initTool: "bad tool!" },
      }),
    ).toBeUndefined();
    const input = normalizeMcpServerInput({
      name: "draw",
      type: "stdio",
      command: "npx",
      args: drawio.args,
      sessionRecovery: false,
    });
    expect(mcpServerInputToJsonConfig(input).sessionRecovery).toBe(false);
    expect(
      parseMcpServerJsonPaste(
        JSON.stringify({
          mcpServers: { draw: mcpServerInputToJsonConfig(input) },
        }),
      )[0].sessionRecovery,
    ).toBe(false);
  });
  it("canonical hash covers values, dedupes bound tools, distinguishes shapes", () => {
    const a = {
      initTool: "begin",
      initArguments: { tenant: "one", nested: { b: 2, a: 1 } },
      sessionBoundTools: ["read", "read", "write"],
    };
    const b = {
      sessionBoundTools: ["write", "read"],
      initArguments: { nested: { a: 1, b: 2 }, tenant: "one" },
      initTool: "begin",
    };
    expect(canonicalMcpSessionRecoveryHash(a)).toBe(
      canonicalMcpSessionRecoveryHash(b),
    );
    expect(canonicalMcpSessionRecoveryHash(a)).not.toContain("one");
    expect(
      canonicalMcpSessionRecoveryHash({
        ...a,
        initArguments: { tenant: "two" },
      }),
    ).not.toBe(canonicalMcpSessionRecoveryHash(a));
    const shapes = [
      undefined,
      false,
      { initTool: "begin" },
      { initTool: 3 },
      { initTool: "begin", initArguments: [] },
      "begin",
      null,
    ].map(canonicalMcpSessionRecoveryHash);
    expect(new Set(shapes).size).toBe(shapes.length);
  });
  it("approval binding binds metadata, init and original args, server and call", () => {
    const base = {
      serverId: "draw",
      toolName: "create",
      toolCallId: "call-1",
      metadata: { initTool: "begin", initArguments: { tenant: "one" } },
      originalArguments: { xml: "<a/>" },
    };
    const binding = computeMcpSessionRecoveryApprovalBinding(base);
    expect(binding).not.toContain("one");
    for (const changed of [
      { ...base, serverId: "other" },
      { ...base, toolName: "edit" },
      { ...base, toolCallId: "call-2" },
      {
        ...base,
        metadata: { initTool: "begin", initArguments: { tenant: "two" } },
      },
      { ...base, originalArguments: { xml: "<b/>" } },
    ]) {
      expect(computeMcpSessionRecoveryApprovalBinding(changed)).not.toBe(
        binding,
      );
    }
  });
  it("masks init values for display and preset has one representation", () => {
    const masked = maskMcpSessionRecoveryForDisplay({
      initTool: "begin",
      initArguments: { tenant: "secret-value", count: 2 },
    });
    expect(JSON.stringify(masked)).not.toContain("secret-value");
    expect(Object.keys((masked as any).initArguments)).toEqual([
      "tenant",
      "count",
    ]);
    const preset = MCP_PRESETS.find((item) => item.id === "next-ai-draw-io")!;
    expect(preset.server.sessionRecovery).toEqual(
      NEXT_AI_DRAWIO_SESSION_RECOVERY,
    );
    expect((preset as any).sessionRecovery).toBeUndefined();
  });
});
