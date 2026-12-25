import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  InternalSseMcpOptions,
  InternalStdioMcpOptions,
  InternalWebsocketMcpOptions,
} from "../..";
import { findMcpPreset } from "@continuedev/shared/context/mcp/mcpPresets";
import * as ideUtils from "@continuedev/shared/util/ideUtils";
import MCPConnection, { resolveMcpCommand } from "./MCPConnection";
import { MCPManagerSingleton } from "./MCPManagerSingleton";

// Mock the shell path utility
vi.mock("../../util/shellPath", () => ({
  getEnvPathFromUserShell: vi
    .fn()
    .mockResolvedValue("/usr/local/bin:/usr/bin:/bin"),
}));

// No secret resolves in these tests, so connect-time secret handling is
// deterministic and never reads a developer machine key.
vi.mock("./resolveMcpSecrets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./resolveMcpSecrets")>();
  return { ...actual, mcpSecretLookup: () => () => undefined };
});

describe("resolveMcpCommand", () => {
  it.skipIf(process.platform === "win32")(
    "resolves executables from PATH before the per-user bin directory",
    async () => {
      const fs = await import("fs");
      const os = await import("os");
      const path = await import("path");
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-command-"));
      const pathDir = path.join(root, "path-bin");
      const userBin = path.join(root, ".local", "bin");
      fs.mkdirSync(pathDir, { recursive: true });
      fs.mkdirSync(userBin, { recursive: true });
      const fromPath = path.join(pathDir, "example-mcp");
      const fromUserBin = path.join(userBin, "example-mcp");
      fs.writeFileSync(fromPath, "#!/bin/sh\n", { mode: 0o755 });
      fs.writeFileSync(fromUserBin, "#!/bin/sh\n", { mode: 0o755 });
      try {
        expect(resolveMcpCommand("example-mcp", pathDir, root)).toBe(fromPath);
        expect(resolveMcpCommand("example-mcp", "", root)).toBe(fromUserBin);
        expect(resolveMcpCommand("missing-mcp", pathDir, root)).toBe(
          "missing-mcp",
        );
        expect(resolveMcpCommand("/opt/example-mcp", pathDir, root)).toBe(
          "/opt/example-mcp",
        );
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("preserves bare commands for the Windows launcher", () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      expect(resolveMcpCommand("npx", "/usr/bin", "/home/test")).toBe("npx");
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    }
  });
});

describe("MCPConnection", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe("constructor", () => {
    it("should create instance with stdio transport", () => {
      const options: InternalStdioMcpOptions = {
        name: "test-mcp",
        id: "test-id",
        type: "stdio",
        command: "test-cmd",
        args: ["--test"],
        env: { TEST: "true" },
      };

      const conn = new MCPConnection(options);
      expect(conn).toBeInstanceOf(MCPConnection);
      expect(conn.status).toBe("not-connected");
    });

    it("should create instance with stdio transport including cwd", () => {
      const options: InternalStdioMcpOptions = {
        name: "test-mcp",
        id: "test-id",
        type: "stdio",
        command: "test-cmd",
        args: ["--test"],
        env: { TEST: "true" },
        cwd: "/path/to/working/directory",
      };

      const conn = new MCPConnection(options);
      expect(conn).toBeInstanceOf(MCPConnection);
      expect(conn.status).toBe("not-connected");
      if (conn.options.type === "stdio") {
        expect(conn.options.cwd).toBe("/path/to/working/directory");
      }
    });

    it("should create instance with websocket transport", () => {
      const options: InternalWebsocketMcpOptions = {
        name: "test-mcp",
        id: "test-id",
        type: "websocket",
        url: "ws://test.com",
      };

      const conn = new MCPConnection(options);
      expect(conn).toBeInstanceOf(MCPConnection);
      expect(conn.status).toBe("not-connected");
    });

    it("should create instance with SSE transport", () => {
      const options: InternalSseMcpOptions = {
        name: "test-mcp",
        id: "test-id",
        type: "sse",
        url: "http://test.com/events",
      };

      const conn = new MCPConnection(options);
      expect(conn).toBeInstanceOf(MCPConnection);
      expect(conn.status).toBe("not-connected");
    });

    it("should create instance with SSE transport and custom headers", () => {
      const options: InternalSseMcpOptions = {
        name: "test-mcp",
        id: "test-id",
        type: "sse",
        url: "http://test.com/events",
        requestOptions: {
          headers: {
            Authorization: "Bearer token123",
            "X-Custom-Header": "custom-value",
          },
        },
      };

      const conn = new MCPConnection(options);
      expect(conn).toBeInstanceOf(MCPConnection);
      expect(conn.status).toBe("not-connected");
    });

    it.each([
      { apiKey: "secret-value" },
      { requestOptions: { headers: { Authorization: "Bearer secret-value" } } },
    ])("refuses websocket authentication it cannot send: %o", async (auth) => {
      const conn = new MCPConnection({
        name: "test-mcp",
        id: "test-id",
        type: "websocket",
        url: "ws://test.com",
        ...auth,
      });

      await conn.connectClient(false, new AbortController().signal);

      expect(conn.status).toBe("error");
      expect(conn.errors[0]).toContain("cannot send authentication");
      expect(conn.errors[0]).not.toContain("secret-value");
    });

    it("names the operation and limit when a request times out", async () => {
      const conn = new MCPConnection({
        name: "test-mcp",
        id: "test-id",
        command: "test-cmd",
        timeout: 5000,
      });
      const timedOut = new McpError(ErrorCode.RequestTimeout, "timed out");
      const getPrompt = vi
        .spyOn(Client.prototype, "getPrompt")
        .mockRejectedValue(timedOut);

      await expect(conn.getPrompt("review")).rejects.toThrow(
        'MCP prompt "review" timed out after 5s',
      );
      expect(getPrompt).toHaveBeenCalledWith(expect.anything(), {
        timeout: 5000,
      });
    });

    it("should throw on invalid transport type", async () => {
      const options = {
        name: "test-mcp",
        id: "test-id",
        type: "invalid" as any,
        url: "",
      };

      const conn = new MCPConnection(options);
      const abortController = new AbortController();

      // The validation now happens during connectClient, not constructor
      await conn.connectClient(false, abortController.signal);

      expect(conn.status).toBe("error");
      expect(conn.errors[0]).toContain("Unsupported transport type");
    });
  });

  describe("getStatus", () => {
    it("should return current status", () => {
      const options: InternalStdioMcpOptions = {
        name: "test-mcp",
        id: "test-id",
        type: "stdio",
        command: "test",
        args: [],
      };

      const conn = new MCPConnection(options);
      const status = conn.getStatus();

      expect(status).toEqual({
        ...options,
        errors: [],
        infos: [],
        isProtectedResource: false,
        prompts: [],
        resources: [],
        resourceTemplates: [],
        tools: [],
        status: "not-connected",
        connectionGeneration: 0,
      });
    });
  });

  describe("disconnect", () => {
    it("closes active transports and replaces the closed client", async () => {
      const conn = new MCPConnection({
        name: "test-mcp",
        id: "test-id",
        type: "stdio",
        command: "test-command",
        args: [],
      });
      const oldClient = (conn as any).client;
      const clientClose = vi
        .spyOn(oldClient, "close")
        .mockResolvedValue(undefined);
      const transportClose = vi.fn().mockResolvedValue(undefined);
      (conn as any).transport = { close: transportClose };

      await conn.disconnect();

      expect(clientClose).toHaveBeenCalled();
      expect(transportClose).toHaveBeenCalled();
      expect((conn as any).client).not.toBe(oldClient);
      expect(conn.status).toBe("not-connected");
    });
  });

  describe("request headers", () => {
    it("applies stored OAuth tokens without mutating configured headers", () => {
      const options: InternalSseMcpOptions = {
        name: "test-mcp",
        id: "test-id",
        type: "sse",
        url: "https://example.com/mcp",
        requestOptions: {
          headers: {
            Authorization: "Bearer configured-token",
            "X-Request-Id": "request-1",
          },
        },
      };
      const conn = new MCPConnection(options);
      (conn as any).oauthAccessToken = "oauth-token";

      expect((conn as any).getRequestHeaders(options)).toEqual({
        Authorization: "Bearer oauth-token",
        "X-Request-Id": "request-1",
      });
      expect(options.requestOptions?.headers?.Authorization).toBe(
        "Bearer configured-token",
      );
    });

    it("uses explicit API keys after OAuth and retains configured headers when OAuth is absent", () => {
      const options: InternalSseMcpOptions = {
        name: "test-mcp",
        id: "test-id",
        type: "sse",
        url: "https://example.com/mcp",
        apiKey: "api-key",
        requestOptions: { headers: { "X-Request-Id": "request-2" } },
      };
      const conn = new MCPConnection(options);
      (conn as any).oauthAccessToken = "oauth-token";
      expect((conn as any).getRequestHeaders(options).Authorization).toBe(
        "Bearer api-key",
      );

      (conn as any).oauthAccessToken = undefined;
      expect((conn as any).getRequestHeaders(options)).toEqual({
        "X-Request-Id": "request-2",
        Authorization: "Bearer api-key",
      });
    });
  });

  describe("resolveCwd", () => {
    const baseOptions = {
      name: "test-mcp",
      id: "test-id",
      type: "stdio" as const,
      command: "test-cmd",
      args: [],
    };

    it("should return absolute cwd unchanged", async () => {
      const conn = new MCPConnection(baseOptions);

      await expect((conn as any).resolveCwd("/tmp/project")).resolves.toBe(
        "/tmp/project",
      );
    });

    it("should resolve relative cwd using IDE workspace", async () => {
      const ide = {} as any;
      const mockResolve = vi
        .spyOn(ideUtils, "resolveRelativePathInDir")
        .mockResolvedValue("file:///workspace/src");
      const conn = new MCPConnection(baseOptions, { ide });

      await expect((conn as any).resolveCwd("src")).resolves.toBe(
        "/workspace/src",
      );
      expect(mockResolve).toHaveBeenCalledWith("src", ide);
    });

    it("should fall back to homedir for remote URIs that cannot be used as local cwd", async () => {
      const ide = {} as any;
      vi.spyOn(ideUtils, "resolveRelativePathInDir").mockResolvedValue(
        "vscode-remote://ssh-remote+192.168.137.2/home/user/project",
      );
      const conn = new MCPConnection(baseOptions, { ide });

      const { homedir } = require("os");
      await expect((conn as any).resolveCwd("src")).resolves.toBe(homedir());
    });
  });

  describe("connectClient", () => {
    const options: InternalStdioMcpOptions = {
      name: "test-mcp",
      id: "test-id",
      type: "stdio",
      command: "test-cmd",
      args: [],
    };

    it("should connect successfully", async () => {
      const conn = new MCPConnection(options);
      const mockConnect = vi
        .spyOn(Client.prototype, "connect")
        .mockResolvedValue(undefined);
      const mockGetServerCapabilities = vi
        .spyOn(Client.prototype, "getServerCapabilities")
        .mockReturnValue({
          resources: {},
          tools: {},
          prompts: {},
        });

      const mockListResources = vi
        .spyOn(Client.prototype, "listResources")
        .mockResolvedValue({
          resources: [{ name: "test-resource", uri: "test-uri" }],
        });
      vi.spyOn(Client.prototype, "listResourceTemplates").mockResolvedValue({
        resourceTemplates: [],
      });
      const mockListTools = vi
        .spyOn(Client.prototype, "request")
        .mockResolvedValue({
          tools: [
            {
              name: "test-tool",
              inputSchema: {
                type: "object",
              },
            },
          ],
        });
      const mockListPrompts = vi
        .spyOn(Client.prototype, "listPrompts")
        .mockResolvedValue({ prompts: [{ name: "test-prompt" }] });

      const abortController = new AbortController();
      await conn.connectClient(false, abortController.signal);

      expect(conn.status).toBe("connected");
      expect(conn.resources).toHaveLength(1);
      expect(conn.tools).toHaveLength(1);
      expect(conn.prompts).toHaveLength(1);
      expect(mockConnect).toHaveBeenCalled();
    });

    it("publishes the discovered tools once when a second refresh joins pending discovery", async () => {
      const manager = MCPManagerSingleton.getInstance();
      manager.createConnection(options.id, options);
      const publish = vi.fn(() => manager.getStatuses()[0]);
      manager.onConnectionsRefreshed = publish;
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const connect = vi
        .spyOn(Client.prototype, "connect")
        .mockResolvedValue(undefined);
      vi.spyOn(Client.prototype, "getServerCapabilities").mockReturnValue({
        tools: {},
      });
      vi.spyOn(Client.prototype, "request").mockImplementation(async () => {
        started.resolve();
        await release.promise;
        return { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
      });
      try {
        const first = manager.refreshConnections(false);
        await started.promise;
        const second = manager.refreshConnections(false);
        await new Promise((resolve) => setImmediate(resolve));
        expect(publish).not.toHaveBeenCalled();
        release.resolve();
        await Promise.all([first, second]);
        expect(connect).toHaveBeenCalledOnce();
        expect(publish).toHaveBeenCalledOnce();
        expect(publish.mock.results[0].value).toMatchObject({
          status: "connected",
          tools: [{ name: "echo" }],
        });
      } finally {
        release.resolve();
        manager.onConnectionsRefreshed = undefined;
        await manager.shutdown();
      }
    });

    it("should handle custom connection timeout", async () => {
      const conn = new MCPConnection({ ...options, timeout: 1500 });
      const mockConnect = vi
        .spyOn(Client.prototype, "connect")
        .mockImplementation(
          () => new Promise((resolve) => setTimeout(resolve, 1000)),
        );

      // Mock the required methods for successful connection
      const mockGetServerCapabilities = vi
        .spyOn(Client.prototype, "getServerCapabilities")
        .mockReturnValue({
          resources: {},
          tools: {},
          prompts: {},
        });

      const abortController = new AbortController();
      await conn.connectClient(false, abortController.signal);

      expect(conn.status).toBe("connected");
      expect(mockConnect).toHaveBeenCalled();
    });

    it("should handle connection timeout", async () => {
      const conn = new MCPConnection({ ...options, timeout: 50 });
      const mockConnect = vi
        .spyOn(Client.prototype, "connect")
        .mockImplementation(
          () => new Promise((resolve) => setTimeout(resolve, 100)),
        );

      const abortController = new AbortController();
      await conn.connectClient(false, abortController.signal);

      expect(conn.status).toBe("error");
      expect(conn.errors[0]).toContain("Failed to connect");
      // The connection should timeout before connect is called due to transport construction
      // Since transport construction happens first, and we're not mocking that,
      // the timeout will happen during transport construction or connect attempt
    });

    it("should handle already connected state", async () => {
      const conn = new MCPConnection(options);
      conn.status = "connected";

      const mockConnect = vi.spyOn(Client.prototype, "connect");
      const abortController = new AbortController();

      await conn.connectClient(false, abortController.signal);

      expect(mockConnect).not.toHaveBeenCalled();
      expect(conn.status).toBe("connected");
    });

    it("should handle transport errors", async () => {
      const conn = new MCPConnection(options);
      const mockConnect = vi
        .spyOn(Client.prototype, "connect")
        .mockRejectedValue(new Error("spawn test-cmd ENOENT"));

      const abortController = new AbortController();
      await conn.connectClient(false, abortController.signal);

      expect(conn.status).toBe("error");
      expect(conn.errors[0]).toContain(
        "Command or working directory not found",
      );
      expect(mockConnect).toHaveBeenCalled();
    });

    it("does not forward arbitrary transport errors to the UI", async () => {
      const conn = new MCPConnection(options);
      vi.spyOn(Client.prototype, "connect").mockRejectedValue(
        new Error("Authorization: Bearer private-value"),
      );
      await conn.connectClient(false, new AbortController().signal);
      expect(conn.errors).toEqual([expect.stringMatching(/retry/)]);
      expect(conn.errors[0]).not.toContain("private-value");
    });
  });

  describe("Crawl4AI preset policy", () => {
    const options = {
      name: "crawl4ai",
      id: "crawl4ai",
      type: "streamable-http" as const,
      url: "https://api.crawl4ai.com/mcp",
      requestOptions: {
        headers: {
          Authorization: "Bearer ${{ secrets.CRAWL4AI_API_KEY }}",
        },
      },
    };

    it("discovery keeps only search", async () => {
      const conn = new MCPConnection(options);
      (conn as any).client.request = vi.fn().mockResolvedValue({
        tools: [
          "scrape",
          "search",
          "run_tool",
          "find_tool",
          "batch",
          "jobs_submit",
          "watch",
          "topup",
          "spend_cap",
          "recharge",
          "execute_js",
        ].map((name) => ({ name, inputSchema: { type: "object" } })),
      });
      await (conn as any).loadTools(new AbortController().signal);
      expect(conn.tools.map((tool) => tool.name)).toEqual(["search"]);
    });

    it("denies account and catalog tools before calling the server", async () => {
      const conn = new MCPConnection(options);
      const callTool = vi.fn();
      (conn as any).client.callTool = callTool;
      await expect(conn.callTool("topup", {})).rejects.toThrow(/not allowed/);
      await expect(
        conn.callTool("run_tool", { tool: "topup" }),
      ).rejects.toThrow(/not allowed/);
      expect(callTool).not.toHaveBeenCalled();
    });

    it("does not expose scrape because the hosted fetch boundary cannot be secured here", async () => {
      const conn = new MCPConnection(options);
      const callTool = vi.fn();
      (conn as any).client.callTool = callTool;
      await expect(
        conn.callTool("scrape", { url: "https://example.com/" }),
      ).rejects.toThrow(/not allowed/);
      expect(callTool).not.toHaveBeenCalled();
    });

    it("allows search and caps the complete response at 8000 characters", async () => {
      const conn = new MCPConnection(options);
      (conn as any).client.callTool = vi
        .fn()
        .mockResolvedValueOnce({
          content: [
            { type: "text", text: "x".repeat(5_000) },
            { type: "text", text: "y".repeat(5_000) },
          ],
          structuredContent: { extra: "z".repeat(5_000) },
          _meta: { extra: "m".repeat(5_000) },
        })
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "result" }],
        });
      const capped = await conn.callTool("search", { q: "large result" });
      expect((conn as any).client.callTool).toHaveBeenCalledWith(
        { name: "search", arguments: { q: "large result" } },
        expect.anything(),
        expect.objectContaining({ timeout: 120_000 }),
      );
      expect(capped.content).toHaveLength(1);
      expect((capped.content[0] as any).text.length).toBeLessThanOrEqual(8000);
      expect((capped.content[0] as any).text).toMatch(/truncated at 8000/);
      expect(capped.structuredContent).toBeUndefined();
      expect(capped._meta).toBeUndefined();
      const searched = await conn.callTool("search", { q: "continue" });
      expect((searched.content[0] as any).text).toBe("result");
    });

    it("missing key error points to the Web page reader setting", async () => {
      const conn = new MCPConnection(options);
      await conn.connectClient(false, new AbortController().signal);
      expect(conn.status).toBe("error");
      expect(conn.errors.join(" ")).toMatch(/unresolved secrets/);
      expect(conn.errors.join(" ")).toMatch(/Web page reader/);
    });
  });

  describe("GitHub preset policy", () => {
    const { server } = findMcpPreset("github")!;
    const options = {
      name: "github",
      id: "github",
      type: "streamable-http" as const,
      url: server.url!,
      requestOptions: { headers: server.headers },
    };

    it("lists read and write tools alike", async () => {
      const conn = new MCPConnection(options);
      (conn as any).client.request = vi.fn().mockResolvedValue({
        tools: [
          "issue_read",
          "issue_write",
          "merge_pull_request",
          "actions_run_trigger",
          "get_job_logs",
        ].map((name) => ({ name, inputSchema: { type: "object" } })),
      });
      await (conn as any).loadTools(new AbortController().signal);
      expect(conn.tools.map((tool) => tool.name)).toEqual([
        "issue_read",
        "issue_write",
        "merge_pull_request",
        "actions_run_trigger",
        "get_job_logs",
      ]);
    });

    it("calls a write tool by name", async () => {
      const conn = new MCPConnection(options);
      const callTool = vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "created" }],
      });
      (conn as any).client.callTool = callTool;
      const { content } = await conn.callTool("issue_write", {
        title: "t",
      });
      expect(callTool).toHaveBeenCalled();
      expect((content[1] as any).text).toBe("created");
    });

    it("does not cap output and marks it as untrusted", async () => {
      const conn = new MCPConnection(options);
      (conn as any).client.callTool = vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "x".repeat(50_000) }],
      });
      const { content } = await conn.callTool("issue_read", {});
      expect((content[0] as any).text).toMatch(/^\[UNTRUSTED GITHUB CONTENT/);
      expect((content[1] as any).text).toBe("x".repeat(50_000));
    });

    it("explains where to put a missing token", async () => {
      const conn = new MCPConnection(options);
      await conn.connectClient(false, new AbortController().signal);
      expect(conn.status).toBe("error");
      expect(conn.errors.join(" ")).toMatch(/GitHub token carrying only/);
    });
  });

  describe("code-review-graph preset policy", () => {
    const { server } = findMcpPreset("code-review-graph")!;
    const options = {
      name: "code-review-graph",
      id: "code-review-graph",
      type: "stdio" as const,
      command: server.command!,
      args: server.args,
    };

    it("discovery keeps only the six read-only tools", async () => {
      const conn = new MCPConnection(options);
      (conn as any).client.request = vi.fn().mockResolvedValue({
        tools: [
          "build_or_update_graph_tool",
          "get_minimal_context_tool",
          "detect_changes_tool",
          "get_impact_radius_tool",
          "get_review_context_tool",
          "query_graph_tool",
          "list_graph_stats_tool",
          "embed_graph_tool",
          "refactor_tool",
          "apply_refactor_tool",
          "generate_wiki_tool",
        ].map((name) => ({ name, inputSchema: { type: "object" } })),
      });
      await (conn as any).loadTools(new AbortController().signal);
      expect(conn.tools.map((tool) => tool.name)).toEqual([
        "get_minimal_context_tool",
        "detect_changes_tool",
        "get_impact_radius_tool",
        "get_review_context_tool",
        "query_graph_tool",
        "list_graph_stats_tool",
      ]);
    });

    it("missing binary shows an actionable install notice, not a crash", async () => {
      const conn = new MCPConnection(options);
      vi.spyOn(Client.prototype, "connect").mockRejectedValue(
        new Error("spawn code-review-graph ENOENT"),
      );
      await conn.connectClient(false, new AbortController().signal);
      expect(conn.status).toBe("error");
      expect(conn.errors.join("\n")).toMatch(
        /uv tool install code-review-graph==2\.4\.0\.1/,
      );
      expect(conn.errors.join("\n")).toMatch(/code-review-graph build/);
      expect(conn.errors.join("\n")).toMatch(/Nothing was installed/);
    });

    it("missing graph connects with one build notice in infos", async () => {
      const fs = await import("node:fs");
      const os = await import("node:os");
      const path = await import("node:path");
      const workspaceDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "crg-no-graph-"),
      );
      try {
        const conn = new MCPConnection({ ...options, cwd: workspaceDir });
        vi.spyOn(Client.prototype, "connect").mockResolvedValue(
          undefined as never,
        );
        await conn.connectClient(false, new AbortController().signal);
        expect(conn.status).toBe("connected");
        expect(conn.errors).toEqual([]);
        expect(conn.infos).toHaveLength(1);
        expect(conn.infos[0]).toMatch(/graph not built/);
        expect(conn.infos[0]).toMatch(/code-review-graph build/);
        expect(conn.infos[0]).toMatch(/fall back to search/);
      } finally {
        fs.rmSync(workspaceDir, { recursive: true, force: true });
      }
    });

    it("refuses a mutating tool called by name, even with widened args", async () => {
      const conn = new MCPConnection({
        ...options,
        command: "/home/user/.local/bin/code-review-graph",
        args: ["serve"],
      });
      const callTool = vi.fn();
      (conn as any).client.callTool = callTool;
      await expect(conn.callTool("apply_refactor_tool", {})).rejects.toThrow(
        /not allowed/,
      );
      expect(callTool).not.toHaveBeenCalled();
    });

    it("adapts prompts/get to the six exposed tools", async () => {
      const conn = new MCPConnection(options);
      (conn as any).client.getPrompt = vi.fn().mockResolvedValue({
        description: "Uses get_affected_flows_tool.",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: 'Call get_affected_flows_tool(base="HEAD~1"), refactor_tool and find_large_functions_tool.',
            },
          },
        ],
      });
      const prompt = await conn.getPrompt("pre_merge_check", {
        base: "origin/devel",
      });
      const text = prompt.messages[0].content.text ?? "";
      expect(text).not.toContain("get_affected_flows_tool");
      expect(text).not.toContain("refactor_tool");
      expect(text).not.toContain("find_large_functions_tool");
      expect(text).toContain("get_impact_radius_tool");
      expect(text).toContain('base="origin/devel"');
      expect(prompt.description).not.toContain("get_affected_flows_tool");
    });

    it("sanitizes minimal-context suggestions in text and structured content", async () => {
      const conn = new MCPConnection(options);
      const payload = {
        status: "ok",
        next_tool_suggestions: [
          "detect_changes_tool",
          "semantic_search_nodes_tool",
          "get_architecture_overview_tool",
        ],
      };
      (conn as any).client.callTool = vi.fn().mockResolvedValue({
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
      });
      const result = await conn.callTool("get_minimal_context_tool", {});
      expect(
        (result.structuredContent as typeof payload).next_tool_suggestions,
      ).toEqual([
        "detect_changes_tool",
        "query_graph_tool",
        "list_graph_stats_tool",
      ]);
      expect(JSON.parse(result.content[0].text as string)).toEqual(
        result.structuredContent,
      );
    });

    it("recognized uvx invocation cannot widen the allowlist", async () => {
      const conn = new MCPConnection({
        ...options,
        command: "uvx",
        args: ["code-review-graph==2.4.0.1", "serve"],
      });
      const callTool = vi.fn();
      (conn as any).client.callTool = callTool;
      await expect(conn.callTool("refactor_tool", {})).rejects.toThrow(
        /not allowed/,
      );
      expect(callTool).not.toHaveBeenCalled();
    });

    it("caps output at 32000 characters", async () => {
      const conn = new MCPConnection(options);
      (conn as any).client.callTool = vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "x".repeat(50_000) }],
      });
      const { content } = await conn.callTool("query_graph_tool", {});
      expect((content[0] as any).text).toMatch(/truncated at 32000/);
      expect((content[0] as any).text.length).toBeLessThanOrEqual(32_000);
    });
  });

  describe("Chrome DevTools preset policy", () => {
    const { server } = findMcpPreset("chrome-devtools")!;
    const options = {
      name: "chrome-devtools",
      id: "chrome-devtools",
      type: "stdio" as const,
      command: server.command!,
      args: server.args,
    };

    it("filters withheld tools from discovery", async () => {
      const conn = new MCPConnection(options);
      (conn as any).client.request = vi.fn().mockResolvedValue({
        tools: [
          "list_pages",
          "take_snapshot",
          "click",
          "evaluate_script",
          "set_logpoints",
          "upload_file",
          "take_heapsnapshot",
        ].map((name) => ({ name, inputSchema: { type: "object" } })),
      });
      await (conn as any).loadTools(new AbortController().signal);
      expect(conn.tools.map((tool) => tool.name)).toEqual([
        "list_pages",
        "take_snapshot",
        "click",
      ]);
    });

    it("refuses JavaScript evaluation and upload even if flags are edited out", async () => {
      const conn = new MCPConnection({
        ...options,
        args: ["-y", "chrome-devtools-mcp@1.17.0", "--isolated"],
      });
      const callTool = vi.fn();
      (conn as any).client.callTool = callTool;
      await expect(
        conn.callTool("evaluate_script", { function: "() => document.cookie" }),
      ).rejects.toThrow(/not allowed/);
      await expect(conn.callTool("upload_file", {})).rejects.toThrow(
        /not allowed/,
      );
      expect(callTool).not.toHaveBeenCalled();
    });

    it("redacts network headers and caps text in allowed results", async () => {
      const conn = new MCPConnection(options);
      (conn as any).client.callTool = vi.fn().mockResolvedValue({
        content: [
          {
            type: "text",
            text: `Authorization: Bearer secret\n${"x".repeat(50_000)}`,
          },
        ],
      });
      const result = await conn.callTool("get_network_request", {});
      const text = result.content
        .map((item) => ("text" in item ? item.text : ""))
        .join("\n");
      expect(text).not.toContain("secret");
      expect(text).toContain("[redacted]");
      expect(text).toContain("UNTRUSTED PAGE CONTENT");
      expect(text.length).toBeLessThan(33_000);
    });

    it("preserves a near-limit screenshot through the final serialized output cap", async () => {
      const conn = new MCPConnection(options);
      const image = "a".repeat(1_990_000);
      (conn as any).client.callTool = vi.fn().mockResolvedValue({
        content: [
          { type: "text", text: "Screenshot captured" },
          { type: "image", mimeType: "image/png", data: image },
        ],
      });
      const result = await conn.callTool("take_screenshot", { pageId: 1 });
      expect(result.content.some((item) => item.type === "image")).toBe(true);
      expect(result.content.find((item) => item.type === "image")?.data).toBe(
        image,
      );
      expect(
        result.content.some(
          (item) =>
            item.type === "text" &&
            typeof item.text === "string" &&
            item.text.includes("UNTRUSTED PAGE CONTENT"),
        ),
      ).toBe(true);
    });
  });

  describe("unrelated MCP server prompts", () => {
    it("prompt retrieval is unchanged for non-preset servers", async () => {
      const conn = new MCPConnection({
        name: "other",
        id: "other",
        type: "stdio" as const,
        command: "some-other-server",
        args: ["serve"],
      });
      const upstream = {
        description: "Uses refactor_tool.",
        messages: [
          {
            role: "user",
            content: { type: "text", text: "Call refactor_tool now." },
          },
        ],
      };
      (conn as any).client.getPrompt = vi.fn().mockResolvedValue(upstream);
      await expect(conn.getPrompt("anything")).resolves.toEqual(upstream);
    });
  });

  describe("resolveCommandForPlatform", () => {
    const baseOptions: InternalStdioMcpOptions = {
      name: "test-mcp",
      id: "test-id",
      type: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
    };

    it("should NOT wrap with cmd.exe when Windows host connects to WSL remote", async () => {
      const mockIde = {
        getIdeInfo: vi.fn().mockResolvedValue({ remoteName: "wsl" }),
      } as any;

      const conn = new MCPConnection(baseOptions, { ide: mockIde });

      // Mock process.platform to be win32
      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32" });

      try {
        const result = await (conn as any).resolveCommandForPlatform("npx", [
          "-y",
          "test",
        ]);
        // Should NOT wrap with cmd.exe when in WSL
        expect(result.command).toBe("npx");
        expect(result.args).toEqual(["-y", "test"]);
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform });
      }
    });

    it("should wrap with cmd.exe when Windows host is local (not WSL)", async () => {
      const mockIde = {
        getIdeInfo: vi.fn().mockResolvedValue({ remoteName: "" }),
      } as any;

      const conn = new MCPConnection(baseOptions, { ide: mockIde });

      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32" });

      try {
        const result = await (conn as any).resolveCommandForPlatform("npx", [
          "-y",
          "test",
        ]);
        // Should wrap with cmd.exe for local Windows
        expect(result.command).toBe("cmd.exe");
        expect(result.args).toEqual(["/c", "npx", "-y", "test"]);
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform });
      }
    });

    it("should NOT wrap with cmd.exe on Linux regardless of batch command", async () => {
      const conn = new MCPConnection(baseOptions);

      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "linux" });

      try {
        const result = await (conn as any).resolveCommandForPlatform("npx", [
          "-y",
          "test",
        ]);
        expect(result.command).toBe("npx");
        expect(result.args).toEqual(["-y", "test"]);
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform });
      }
    });

    it("should NOT wrap non-batch commands even on Windows", async () => {
      const mockIde = {
        getIdeInfo: vi.fn().mockResolvedValue({ remoteName: "" }),
      } as any;

      const conn = new MCPConnection(baseOptions, { ide: mockIde });

      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32" });

      try {
        const result = await (conn as any).resolveCommandForPlatform("python", [
          "script.py",
        ]);
        // python is not in WINDOWS_BATCH_COMMANDS, so no wrapping
        expect(result.command).toBe("python");
        expect(result.args).toEqual(["script.py"]);
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform });
      }
    });
  });
});
