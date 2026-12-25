import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import MCPConnection from "./MCPConnection";
import { MCPManagerSingleton } from "./MCPManagerSingleton";
import { collectMcpPages } from "./mcpPagination";

/**
 * P0.6 protocol-feature tests against a real SDK server over an
 * in-memory transport pair: cursor pagination, list_changed refresh,
 * resources/updated, progress, cancellation, and negotiated
 * metadata. The connection's stdio transport construction is stubbed
 * to return the client end of the pair; everything above the
 * transport is the production code path.
 */

const tool = (name: string) => ({
  name,
  description: name,
  inputSchema: { type: "object" as const },
});

interface Harness {
  connection: MCPConnection;
  manager: MCPManagerSingleton;
  server: Server;
  state: {
    tools: Tool[];
    prompts: { name: string }[];
    resources: { uri: string; name: string }[];
    templates: { uriTemplate: string; name: string }[];
    cancelledCalls: string[];
  };
  cleanup: () => Promise<void>;
}

async function connectHarness(
  tools: Tool[] = [tool("alpha"), tool("beta")],
): Promise<Harness> {
  const state: Harness["state"] = {
    tools,
    prompts: [{ name: "greet" }],
    resources: [{ uri: "file:///a.txt", name: "a" }],
    templates: [{ uriTemplate: "file:///{name}", name: "files" }],
    cancelledCalls: [],
  };
  const server = new Server(
    { name: "feature-test-server", version: "9.9.9" },
    {
      capabilities: {
        tools: { listChanged: true },
        prompts: { listChanged: true },
        resources: { listChanged: true, subscribe: true },
      },
    },
  );
  // Paginated tools/list: one tool per page, with a duplicate of the
  // first tool on the last page to pin de-duplication.
  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    const cursor = request.params?.cursor;
    const index = cursor ? Number(cursor) : 0;
    const items =
      index < state.tools.length ? [state.tools[index]] : [state.tools[0]];
    return {
      tools: items,
      ...(index < state.tools.length && {
        nextCursor: String(index + 1),
      }),
    };
  });
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: state.prompts,
  }));
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: state.resources,
  }));
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: state.templates,
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request.params.name;
    if (name === "progress-tool") {
      const progressToken = request.params._meta?.progressToken;
      if (progressToken !== undefined) {
        await extra.sendNotification({
          method: "notifications/progress",
          params: {
            progressToken,
            progress: 1,
            total: 2,
            message: "halfway",
          },
        });
      }
      return { content: [{ type: "text", text: "done" }] };
    }
    if (name === "slow-tool") {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 10_000);
        extra.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            state.cancelledCalls.push(name);
            resolve();
          },
          { once: true },
        );
      });
      return { content: [{ type: "text", text: "slow done" }] };
    }
    return { content: [{ type: "text", text: `called ${name}` }] };
  });

  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const manager = MCPManagerSingleton.getInstance();
  const options = {
    id: "feature-test",
    name: "feature-test",
    type: "stdio" as const,
    command: "unused",
    args: [],
    timeout: 5000,
  };
  vi.spyOn(
    MCPConnection.prototype as any,
    "constructStdioTransport",
  ).mockResolvedValue(clientTransport);
  await new Promise<void>((resolve) => {
    manager.onConnectionsRefreshed = resolve;
    manager.setConnections([options], false);
  });
  manager.onConnectionsRefreshed = undefined;
  const connection = manager.connections.get(options.id)!;
  expect(connection.status).toBe("connected");

  return {
    connection,
    manager,
    server,
    state,
    cleanup: async () => {
      manager.onConnectionsRefreshed = undefined;
      await manager.shutdown();
      await server.close();
    },
  };
}

describe("MCP protocol features (P0.6)", () => {
  let harness: Harness | undefined;
  afterEach(async () => {
    await harness?.cleanup();
    harness = undefined;
    vi.restoreAllMocks();
  });

  it("paginates tools/list with de-duplication and lists other primitives", async () => {
    harness = await connectHarness();
    expect(harness.connection.tools.map((t) => t.name)).toEqual([
      "alpha",
      "beta",
    ]);
    expect(harness.connection.prompts.map((p) => p.name)).toEqual(["greet"]);
    expect(harness.connection.resources.map((r) => r.uri)).toEqual([
      "file:///a.txt",
    ]);
    expect(
      harness.connection.resourceTemplates.map((t) => t.uriTemplate),
    ).toEqual(["file:///{name}"]);
  });

  it("surfaces negotiated server name/version and protocol version, no secrets", async () => {
    harness = await connectHarness();
    expect(harness.connection.serverInfo).toMatchObject({
      name: "feature-test-server",
      version: "9.9.9",
    });
    expect(harness.connection.serverInfo?.protocolVersion).toBeTruthy();
    const status = harness.connection.getStatus();
    expect(status.serverInfo).toEqual(harness.connection.serverInfo);
    expect(JSON.stringify(status)).not.toMatch(
      /authorization|bearer|access_token/i,
    );
  });

  it("publishes same-count tool changes to the manager after refreshing", async () => {
    harness = await connectHarness();
    const { manager, connection } = harness;
    const refreshed = vi.fn(() => manager.getStatuses()[0].tools);
    manager.onConnectionsRefreshed = refreshed;
    manager.setConnections([connection.options], false);
    const kinds: string[] = [];
    const unsubscribe = harness.connection.onListChanged((kind) =>
      kinds.push(kind),
    );
    harness.state.tools = [tool("alpha"), tool("gamma")];
    await harness.server.sendToolListChanged();
    await vi.waitFor(() => {
      expect(harness!.connection.tools.map((t) => t.name)).toEqual([
        "alpha",
        "gamma",
      ]);
    });
    expect(kinds).toEqual(["tools"]);
    expect(refreshed).toHaveBeenCalledTimes(1);
    expect(refreshed).toHaveReturnedWith([tool("alpha"), tool("gamma")]);
    unsubscribe();
  });

  it("validates earlier pages and excludes tools requiring tasks", async () => {
    harness = await connectHarness([
      tool("alpha"),
      {
        ...tool("beta"),
        execution: { taskSupport: "optional" },
        outputSchema: {
          type: "object",
          properties: { count: { type: "number" } },
          required: ["count"],
        },
      },
      { ...tool("task"), execution: { taskSupport: "required" } },
    ]);
    const { connection, server } = harness;
    expect(connection.tools.map((t) => t.name)).toEqual(["alpha", "beta"]);
    await expect(connection.callTool("beta", {})).rejects.toThrow(
      "did not return structured content",
    );
    const call = vi.fn(async () => ({
      content: [],
      structuredContent: { count: "bad" },
    }));
    server.setRequestHandler(CallToolRequestSchema, call);
    await expect(connection.callTool("task", {})).rejects.toThrow(
      "requires task-based execution",
    );
    expect(call).not.toHaveBeenCalled();
    await expect(connection.callTool("beta", {})).rejects.toThrow(
      "does not match",
    );
    server.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [],
      structuredContent: { count: 1 },
    }));
    await expect(connection.callTool("beta", {})).resolves.toMatchObject({
      structuredContent: { count: 1 },
    });
    server.setRequestHandler(CallToolRequestSchema, async () => ({
      isError: true,
      content: [],
    }));
    await expect(connection.callTool("beta", {})).resolves.toMatchObject({
      isError: true,
    });
  });

  it("keeps the last complete validator set until a refresh succeeds", async () => {
    harness = await connectHarness([
      tool("alpha"),
      { ...tool("beta"), outputSchema: { type: "object" } },
    ]);
    const { connection, server, manager } = harness;
    const refreshed = vi.fn();
    manager.onConnectionsRefreshed = refreshed;
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [tool("beta")],
      nextCursor: "loop",
    }));
    await server.sendToolListChanged();
    await vi.waitFor(() =>
      expect(connection.errors[0]).toContain("repeated cursor"),
    );
    expect(refreshed).not.toHaveBeenCalled();
    await expect(connection.callTool("beta", {})).rejects.toThrow(
      "did not return structured content",
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [tool("alpha"), tool("beta")],
    }));
    await server.sendToolListChanged();
    await vi.waitFor(() => expect(refreshed).toHaveBeenCalledTimes(1));
    expect(connection.errors).toEqual([]);
    await expect(connection.callTool("beta", {})).resolves.toHaveProperty(
      "content",
    );
  });

  it("does not reconnect or notify after disabling during a forced refresh", async () => {
    harness = await connectHarness();
    const { manager, connection } = harness;
    const refreshed = vi.fn();
    manager.onConnectionsRefreshed = refreshed;
    const refresh = manager.refreshConnection(connection.options.id);
    await connection.disconnect(true);
    await refresh;
    expect(refreshed).not.toHaveBeenCalled();
    expect(connection.status).toBe("disabled");
    expect(connection.tools).toEqual([]);
  });

  it("cancels a pending list refresh before transport close completes", async () => {
    harness = await connectHarness();
    const { manager, connection, server } = harness;
    const refreshed = vi.fn();
    manager.onConnectionsRefreshed = refreshed;
    const started = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<void>();
    server.setRequestHandler(ListToolsRequestSchema, async (_, extra) => {
      started.resolve(extra.signal);
      await finish.promise;
      return { tools: [tool("stale")] };
    });
    await server.sendToolListChanged();
    const signal = await started.promise;
    const close = vi
      .spyOn(InMemoryTransport.prototype, "close")
      .mockReturnValue(finish.promise);
    const disconnect = connection.disconnect(true);
    try {
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
    } finally {
      finish.resolve();
      await disconnect;
      close.mockRestore();
    }
    expect(refreshed).not.toHaveBeenCalled();
    expect(connection.errors).toEqual([]);
    expect(connection.tools).toEqual([]);
    expect(connection.status).toBe("disabled");
  });

  it("refreshes prompts and resources/templates on list_changed", async () => {
    harness = await connectHarness();
    const refreshed = vi.fn();
    harness.manager.onConnectionsRefreshed = refreshed;
    harness.state.prompts = [{ name: "farewell" }];
    harness.state.resources = [{ uri: "file:///b.txt", name: "b" }];
    harness.state.templates = [
      { uriTemplate: "https://example.com/{id}", name: "web" },
    ];
    await harness.server.sendPromptListChanged();
    await harness.server.sendResourceListChanged();
    await vi.waitFor(() => {
      expect(harness!.connection.prompts.map((p) => p.name)).toEqual([
        "farewell",
      ]);
      expect(harness!.connection.resources.map((r) => r.uri)).toEqual([
        "file:///b.txt",
      ]);
      expect(
        harness!.connection.resourceTemplates.map((t) => t.uriTemplate),
      ).toEqual(["https://example.com/{id}"]);
    });
    expect(refreshed).toHaveBeenCalledTimes(2);
  });

  it("publishes refreshed resources if the template list fails", async () => {
    harness = await connectHarness();
    const { connection, manager, server, state } = harness;
    const refreshed = vi.fn();
    manager.onConnectionsRefreshed = refreshed;
    state.resources = [{ uri: "file:///b.txt", name: "b" }];
    server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
      throw new Error("template failure");
    });
    await server.sendResourceListChanged();
    await vi.waitFor(() => expect(refreshed).toHaveBeenCalledTimes(1));
    expect(connection.resources).toEqual(state.resources);
    expect(connection.resourceTemplates).toEqual(state.templates);
    expect(connection.errors[0]).toContain("Error refreshing resources");
    expect(connection.errors[0]).not.toContain("template failure");
  });

  it("tracks resources/updated and notifies listeners", async () => {
    harness = await connectHarness();
    const seen: string[] = [];
    harness.connection.onResourceUpdated((uri) => seen.push(uri));
    await harness.server.sendResourceUpdated({ uri: "file:///a.txt" });
    await vi.waitFor(() => {
      expect(seen).toEqual(["file:///a.txt"]);
    });
    expect(harness.connection.updatedResourceUris).toEqual(["file:///a.txt"]);
  });

  it("propagates progress notifications to the callTool callback", async () => {
    harness = await connectHarness();
    const progress: unknown[] = [];
    const result = await harness.connection.callTool(
      "progress-tool",
      {},
      { onProgress: (p) => progress.push(p) },
    );
    expect(JSON.stringify(result)).toContain("done");
    expect(progress).toEqual([{ progress: 1, total: 2, message: "halfway" }]);
  });

  it("cancels an in-flight tool call via AbortSignal", async () => {
    harness = await connectHarness();
    const controller = new AbortController();
    const call = harness.connection.callTool(
      "slow-tool",
      {},
      { signal: controller.signal },
    );
    // Let the request reach the server, then cancel.
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    await expect(call).rejects.toThrow();
    await vi.waitFor(() => {
      expect(harness!.state.cancelledCalls).toEqual(["slow-tool"]);
    });
  });
});

describe("collectMcpPages caps and de-duplication (P0.6)", () => {
  it("de-duplicates by key across pages, first occurrence wins", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({
        items: [
          { name: "a", v: 1 },
          { name: "b", v: 1 },
        ],
        nextCursor: "2",
      })
      .mockResolvedValueOnce({ items: [{ name: "a", v: 2 }] });
    await expect(
      collectMcpPages<{ name: string; v: number }>(fetchPage, {
        dedupeKey: (item) => item.name,
      }),
    ).resolves.toEqual([
      { name: "a", v: 1 },
      { name: "b", v: 1 },
    ]);
  });

  it("fails closed past the item cap instead of truncating", async () => {
    const fetchPage = vi.fn().mockResolvedValue({
      items: [1, 2, 3],
      nextCursor: "more",
    });
    await expect(collectMcpPages(fetchPage, { maxItems: 2 })).rejects.toThrow(
      "exceeded the 2-item safety limit",
    );
  });

  it("rejects invalid item limits", async () => {
    await expect(collectMcpPages(vi.fn(), { maxItems: 0 })).rejects.toThrow(
      "maxItems must be a positive safe integer",
    );
  });
});
