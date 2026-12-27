import { beforeEach, describe, expect, it, vi } from "vitest";
import { InternalMcpOptions } from "../..";
import MCPConnection from "./MCPConnection";
import { MCPManagerSingleton } from "./MCPManagerSingleton";

// Create test versions with stubbed behavior
class TestMCPConnection extends MCPConnection {
  constructor(options: InternalMcpOptions) {
    super(options);

    // Override with test implementations
    (this as any).client = {
      close: async () => {},
      connect: async () => {},
      getServerCapabilities: () => ({}),
      listResources: async () => ({ resources: [] }),
      listTools: async () => ({ tools: [] }),
      listPrompts: async () => ({ prompts: [] }),
    } as any;

    this.abortController = new AbortController();
    this.connectClient = vi.fn().mockResolvedValue(undefined);
    this.getStatus = vi
      .fn()
      .mockReturnValue({ status: "connected", errors: [] });
  }
}

describe("MCPManagerSingleton", () => {
  let manager: MCPManagerSingleton;
  const testOptions: InternalMcpOptions = {
    name: "test-mcp",
    id: "test-id",
    type: "stdio",
    command: "test-command",
    args: [],
  };

  beforeEach(() => {
    // Reset singleton
    (MCPManagerSingleton as any).instance = undefined;
    manager = MCPManagerSingleton.getInstance();

    // Replace the connections map with our own that will use TestMCPConnection
    const connectionsMap = new Map<string, MCPConnection>();
    Object.defineProperty(manager, "connections", {
      value: connectionsMap,
      writable: true,
    });

    // Override createConnection to use our TestMCPConnection
    manager.createConnection = function (
      id: string,
      options: InternalMcpOptions,
    ): MCPConnection {
      if (this.connections.has(id)) {
        return this.connections.get(id)!;
      }
      const connection = new TestMCPConnection(options);
      this.connections.set(id, connection);
      return connection;
    };
  });

  describe("getInstance", () => {
    it("should create singleton instance", () => {
      const instance1 = MCPManagerSingleton.getInstance();
      const instance2 = MCPManagerSingleton.getInstance();
      expect(instance1).toBe(instance2);
    });
  });

  describe("createConnection", () => {
    it("should create new connection if none exists", () => {
      const connection = manager.createConnection("test-id", testOptions);
      expect(connection).toBeInstanceOf(MCPConnection);
    });

    it("should return existing connection if exists", () => {
      const connection1 = manager.createConnection("test-id", testOptions);
      const connection2 = manager.createConnection("test-id", testOptions);
      expect(connection1).toBe(connection2);
    });
  });

  describe("getConnection", () => {
    it("should return undefined for non-existent connection", () => {
      expect(manager.getConnection("non-existent")).toBeUndefined();
    });

    it("should return existing connection", () => {
      const connection = manager.createConnection("test-id", testOptions);
      expect(manager.getConnection("test-id")).toBe(connection);
    });
  });

  describe("setConnections", () => {
    it("should add new connections", () => {
      const servers = [testOptions];
      manager.setConnections(servers, false);
      expect(manager.getConnection(testOptions.id)).toBeInstanceOf(
        MCPConnection,
      );
    });

    it("should remove old connections", () => {
      // Create initial connection
      const connection = manager.createConnection(
        "test-id",
        testOptions,
      ) as TestMCPConnection;
      const abortSpy = vi.spyOn(connection.abortController, "abort");
      const closeSpy = vi.spyOn((connection as any).client, "close");

      // Remove it by setting empty server list
      manager.setConnections([], false);

      expect(abortSpy).toHaveBeenCalled();
      expect(closeSpy).toHaveBeenCalled();
      expect(manager.getConnection("test-id")).toBeUndefined();
    });
  });

  describe("compareTransportOptions", () => {
    it("detects stdio cwd and timeout changes", () => {
      expect(
        (manager as any).compareTransportOptions(
          { ...testOptions, cwd: "/workspace/one" },
          { ...testOptions, cwd: "/workspace/two" },
        ),
      ).toBe(false);
      expect(
        (manager as any).compareTransportOptions(
          { ...testOptions, timeout: 1000 },
          { ...testOptions, timeout: 2000 },
        ),
      ).toBe(false);
    });

    it("detects HTTP authentication and request header changes", () => {
      const first: InternalMcpOptions = {
        id: "http",
        name: "HTTP",
        type: "streamable-http",
        url: "https://example.com/mcp",
        requestOptions: { headers: { Authorization: "Bearer first" } },
      };
      const second: InternalMcpOptions = {
        ...first,
        requestOptions: { headers: { Authorization: "Bearer second" } },
      };
      expect((manager as any).compareTransportOptions(first, second)).toBe(
        false,
      );
    });
  });

  describe("refreshConnection", () => {
    it("should refresh specific connection", async () => {
      const connection = manager.createConnection(
        "test-id",
        testOptions,
      ) as TestMCPConnection;

      await manager.refreshConnection("test-id");

      expect(connection.connectClient).toHaveBeenCalledWith(
        true,
        expect.any(AbortSignal),
      );
    });

    it("should throw error for non-existent connection", async () => {
      await expect(manager.refreshConnection("non-existent")).rejects.toThrow(
        "MCP Connection non-existent not found",
      );
    });
  });

  describe("refreshConnectionsForSecret", () => {
    it("reconnects only enabled servers referencing the rotated secret", async () => {
      const crawl = manager.createConnection("crawl4ai", {
        id: "crawl4ai",
        name: "crawl4ai",
        type: "streamable-http",
        url: "https://api.crawl4ai.com/mcp",
        requestOptions: {
          headers: {
            Authorization: "Bearer ${{ secrets.CRAWL4AI_API_KEY }}",
          },
        },
      }) as TestMCPConnection;
      const other = manager.createConnection(
        "test-id",
        testOptions,
      ) as TestMCPConnection;
      await expect(
        manager.refreshConnectionsForSecret("CRAWL4AI_API_KEY"),
      ).resolves.toEqual(["crawl4ai"]);
      expect(crawl.connectClient).toHaveBeenCalledWith(
        true,
        expect.any(AbortSignal),
      );
      expect(other.connectClient).not.toHaveBeenCalled();
    });
  });

  describe("refreshConnectionsForSecret unchanged value", () => {
    it("does not reconnect when the injected secret value is unchanged", async () => {
      const crawl = manager.createConnection("crawl4ai", {
        id: "crawl4ai",
        name: "crawl4ai",
        type: "streamable-http",
        url: "https://api.crawl4ai.com/mcp",
        requestOptions: {
          headers: {
            Authorization: "Bearer ${{ secrets.CRAWL4AI_API_KEY }}",
          },
        },
      }) as TestMCPConnection;
      crawl.status = "connected";
      // Settings re-lists servers on every config update and main
      // re-injects referenced secrets before listServers. An
      // unchanged value must not force a reconnect, or status
      // flaps Connecting / Not connected in a loop.
      await expect(
        manager.refreshConnectionsForSecret("CRAWL4AI_API_KEY", false),
      ).resolves.toEqual([]);
      expect(crawl.connectClient).not.toHaveBeenCalled();
      expect(crawl.status).toBe("connected");
    });
  });

  describe("refreshConnections", () => {
    it("should refresh all connections", async () => {
      const connection1 = manager.createConnection("test-id-1", {
        ...testOptions,
        id: "test-id-1",
      }) as TestMCPConnection;

      const connection2 = manager.createConnection("test-id-2", {
        ...testOptions,
        id: "test-id-2",
      }) as TestMCPConnection;

      await manager.refreshConnections(true);

      expect(connection1.connectClient).toHaveBeenCalledWith(
        true,
        expect.any(AbortSignal),
      );
      expect(connection2.connectClient).toHaveBeenCalledWith(
        true,
        expect.any(AbortSignal),
      );
    });

    it("should call onConnectionsRefreshed if defined", async () => {
      const mockCallback = vi.fn();
      manager.onConnectionsRefreshed = mockCallback;
      manager.createConnection("test-id", testOptions);

      await manager.refreshConnections(true);

      expect(mockCallback).toHaveBeenCalled();
    });
  });

  describe("getStatuses", () => {
    it("should return statuses for all connections", () => {
      const connection = manager.createConnection(
        "test-id",
        testOptions,
      ) as TestMCPConnection;
      const mockStatus = { status: "connected", errors: [] };
      connection.getStatus = vi.fn().mockReturnValue(mockStatus);

      const statuses = manager.getStatuses();
      expect(statuses).toHaveLength(1);
      // Statuses are serializable snapshots: no SDK client leaks
      // through the adapter boundary (mcpAdapter.ts).
      expect(statuses[0]).toEqual(mockStatus);
      expect(statuses[0]).not.toHaveProperty("client");
    });
  });
});
