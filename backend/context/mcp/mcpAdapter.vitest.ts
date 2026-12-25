import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { InternalMcpOptions } from "../..";
import MCPConnection from "./MCPConnection";
import {
  MCP_ADVERTISED_CLIENT_CAPABILITIES,
  MCP_CLIENT_INFO,
  McpServerAdapter,
  mcpTransportKind,
} from "./mcpAdapter";

/**
 * Contract tests for the narrow MCP adapter boundary (P0.5, #62).
 * #63 (protocol features) and #64 (tool discovery/context) consume
 * `McpServerAdapter`; these tests pin what they may rely on and that
 * SDK types stay behind the boundary. They do not test protocol
 * features the client does not implement.
 */

const here = path.dirname(fileURLToPath(import.meta.url));

function stdioOptions(
  overrides: Partial<InternalMcpOptions> = {},
): InternalMcpOptions {
  return {
    id: "adapter-test",
    name: "adapter-test",
    type: "stdio",
    command: "test-command",
    args: [],
    timeout: 12345,
    ...overrides,
  } as InternalMcpOptions;
}

/** Replace the private SDK client with a recording stub. */
function stubClient(connection: MCPConnection) {
  const client = {
    close: vi.fn().mockResolvedValue(undefined),
    callTool: vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "ok" }],
      isError: false,
    }),
    getPrompt: vi.fn().mockResolvedValue({
      messages: [{ role: "user", content: { type: "text", text: "hi" } }],
    }),
    readResource: vi.fn().mockResolvedValue({
      contents: [{ uri: "file:///x", text: "body" }],
    }),
  };
  (connection as any).client = client;
  return client;
}

describe("mcp adapter contract", () => {
  it("advertises no client capabilities it does not implement", () => {
    // No sampling/roots/elicitation handlers exist; advertising any
    // would be a false capability claim. #63 adds entries only with
    // their handlers.
    expect(MCP_ADVERTISED_CLIENT_CAPABILITIES).toEqual({});
    expect(Object.isFrozen(MCP_ADVERTISED_CLIENT_CAPABILITIES)).toBe(true);
    expect(MCP_CLIENT_INFO).toEqual({
      name: "continue-client",
      version: "1.0.0",
    });
  });

  it("reports the declared transport kind for every definition shape", () => {
    expect(mcpTransportKind(stdioOptions())).toBe("stdio");
    expect(
      mcpTransportKind({
        id: "a",
        name: "a",
        command: "cmd",
      } as InternalMcpOptions),
    ).toBe("stdio");
    expect(
      mcpTransportKind({
        id: "a",
        name: "a",
        type: "sse",
        url: "https://example.com/sse",
      }),
    ).toBe("sse");
    expect(
      mcpTransportKind({
        id: "a",
        name: "a",
        type: "streamable-http",
        url: "https://example.com/mcp",
      }),
    ).toBe("streamable-http");
    expect(
      mcpTransportKind({
        id: "a",
        name: "a",
        type: "websocket",
        url: "wss://example.com/mcp",
      }),
    ).toBe("websocket");
    // Untyped URL: streamable-http is tried first, SSE is the
    // connect-time fallback (MCPConnection.connectClient).
    expect(
      mcpTransportKind({
        id: "a",
        name: "a",
        url: "https://example.com/mcp",
      } as InternalMcpOptions),
    ).toBe("streamable-http");
  });

  it("callTool forwards name/arguments with result-schema validation and the configured timeout", async () => {
    const connection: McpServerAdapter = new MCPConnection(stdioOptions());
    const client = stubClient(connection as MCPConnection);

    const result = await connection.callTool("echo", { text: "hello" });

    expect(result.content).toEqual([{ type: "text", text: "ok" }]);
    expect(client.callTool).toHaveBeenCalledTimes(1);
    const [request, schema, options] = client.callTool.mock.calls[0];
    expect(request).toEqual({
      name: "echo",
      arguments: { text: "hello" },
    });
    // The SDK CallToolResultSchema must keep validating results, as
    // it did when callTool.ts invoked the raw client.
    expect(schema).toBeDefined();
    expect(typeof schema.parse).toBe("function");
    // P0.6: a cancellation signal is always forwarded (caller signal
    // and/or disconnect); timeout semantics are unchanged.
    expect(options.timeout).toBe(12345);
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it("getPrompt and getResource forward through the adapter", async () => {
    const connection: McpServerAdapter = new MCPConnection(stdioOptions());
    const client = stubClient(connection as MCPConnection);

    const prompt = await connection.getPrompt("greet", { who: "world" });
    expect(prompt.messages[0].content.text).toBe("hi");
    expect(client.getPrompt).toHaveBeenCalledWith(
      {
        name: "greet",
        arguments: { who: "world" },
      },
      { timeout: 12345 },
    );

    await connection.getPrompt("greet");
    expect(client.getPrompt).toHaveBeenLastCalledWith(
      {
        name: "greet",
        arguments: {},
      },
      { timeout: 12345 },
    );

    const resource = await connection.getResource("file:///x");
    expect(resource.contents[0].text).toBe("body");
    expect(client.readResource).toHaveBeenCalledWith(
      { uri: "file:///x" },
      { timeout: 12345 },
    );
  });

  it("required-argument prompt is retrieved on invocation with supplied args", async () => {
    // Prompts with required arguments are skipped during config load;
    // invoking one must fetch its content with the user's arguments.
    const connection: McpServerAdapter = new MCPConnection(stdioOptions());
    const client = stubClient(connection as MCPConnection);
    client.getPrompt.mockResolvedValue({
      messages: [
        {
          role: "user",
          content: { type: "text", text: "Investigate /bin/ls" },
        },
      ],
    });

    const prompt = await connection.getPrompt("investigate", {
      target: "/bin/ls",
    });

    expect(client.getPrompt).toHaveBeenCalledWith(
      {
        name: "investigate",
        arguments: { target: "/bin/ls" },
      },
      { timeout: 12345 },
    );
    expect(prompt.messages[0].content.text).toBe("Investigate /bin/ls");
  });

  it("status snapshot is serializable and carries no SDK client", () => {
    const connection: McpServerAdapter = new MCPConnection(stdioOptions());
    const status = connection.getStatus();
    expect(status).not.toHaveProperty("client");
    expect(() => JSON.stringify(status)).not.toThrow();
    expect(status.status).toBe("not-connected");
    expect(status.tools).toEqual([]);
  });

  it("disabled disconnect clears advertised primitives", async () => {
    const connection = new MCPConnection(stdioOptions());
    stubClient(connection);
    connection.tools = [
      { name: "echo", inputSchema: { type: "object" } },
    ] as any;
    connection.prompts = [{ name: "greet" }] as any;
    connection.resources = [{ name: "x", uri: "file:///x" }] as any;
    connection.resourceTemplates = [
      { name: "t", uriTemplate: "file:///{id}" },
    ] as any;

    await connection.disconnect(true);

    expect(connection.status).toBe("disabled");
    expect(connection.tools).toEqual([]);
    expect(connection.prompts).toEqual([]);
    expect(connection.resources).toEqual([]);
    expect(connection.resourceTemplates).toEqual([]);
  });

  it("connectClient is a no-op while disabled", async () => {
    const connection = new MCPConnection(stdioOptions());
    const client = stubClient(connection);
    connection.status = "disabled";

    await connection.connectClient(true, new AbortController().signal);

    expect(connection.status).toBe("disabled");
    expect(client.callTool).not.toHaveBeenCalled();
  });

  it("keeps SDK imports behind the adapter boundary", () => {
    // Files outside the implementation must not import the SDK; the
    // adapter contract itself must stay SDK-free so an SDK v2
    // migration is confined to MCPConnection/MCPOauth (plus the two
    // documented type-only leaks in index.d.ts and GlobalContext.ts).
    const sdkFreeFiles = [
      path.join(here, "mcpAdapter.ts"),
      path.join(here, "MCPManagerSingleton.ts"),
      path.join(here, "..", "..", "tools", "callTool.ts"),
      path.join(here, "..", "..", "commands", "slash", "mcpSlashCommand.ts"),
      path.join(here, "..", "..", "config", "profile", "doLoadConfig.ts"),
    ];
    for (const file of sdkFreeFiles) {
      const source = fs.readFileSync(file, "utf8");
      expect(source, file).not.toContain("@modelcontextprotocol/sdk");
    }
  });
});
