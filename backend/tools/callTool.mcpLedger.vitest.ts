import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCPManagerSingleton } from "../context/mcp/MCPManagerSingleton";
import { callMcpToolTool } from "@continuedev/shared/tools/definitions/callMcpTool";
import { callTool, encodeMCPToolUri } from "./callTool";

const SECRET = "sk-ledger-secret-value-1234567890";

describe("MCP tool failures recorded in failure ledger (issue 436)", () => {
  let dir: string;
  const prev = process.env.CONTINUE_USER_DATA_DIR;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-call-ledger-"));
    process.env.CONTINUE_USER_DATA_DIR = dir;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (prev === undefined) delete process.env.CONTINUE_USER_DATA_DIR;
    else process.env.CONTINUE_USER_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function events(): any[] {
    const file = path.join(dir, "diagnostics", "failures.jsonl");
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }
  function rawLedger(): string {
    const file = path.join(dir, "diagnostics", "failures.jsonl");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  }
  function mockConnection(connection: any) {
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection);
  }
  const targetTool = {
    type: "function" as const,
    function: { name: "draw_create", description: "Create", parameters: {} },
    displayTitle: "Draw create_new_diagram",
    uri: encodeMCPToolUri("next-ai-draw-io", "create_new_diagram"),
    group: "Draw",
  };
  let wrapperCallCount = 0;
  function wrapperCall(args: any, sessionId?: string) {
    // Unique event and session per call: ledger dedupe is exact by
    // event plus session, so reusing both across tests lets a delayed
    // record from an earlier test suppress or stand in for this one
    // when the temp ledger directory changes between tests.
    wrapperCallCount += 1;
    return callTool(
      callMcpToolTool,
      {
        id: "c1-" + wrapperCallCount,
        type: "function",
        function: { name: "call_mcp_tool", arguments: JSON.stringify(args) },
      } as any,
      {
        tool: callMcpToolTool,
        sessionId: sessionId ?? "session-436-" + wrapperCallCount,
        config: { tools: [targetTool] },
      } as any,
    );
  }

  it("records local validation failure with field names only, secret absent from disk", async () => {
    mockConnection({
      status: "connected",
      options: {},
      tools: [
        {
          name: "create_new_diagram",
          inputSchema: {
            type: "object",
            required: ["xml"],
            properties: {
              xml: { type: "string" },
              api_key: { type: "string" },
            },
          },
        },
      ],
      callTool: vi.fn(),
    });
    const result = await wrapperCall({
      server_id: "next-ai-draw-io",
      tool_name: "create_new_diagram",
      arguments: { api_key: SECRET },
    });
    expect(result.errorMessage).toContain("missing required: xml");
    const stored = events();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      mcpServerId: "next-ai-draw-io",
      toolName: "create_new_diagram",
      reason: "VALIDATION_FAILED",
      fieldNames: ["xml"],
    });
    expect(stored[0].sessionFingerprint).toBeTruthy();
    expect(rawLedger()).not.toContain(SECRET);
    expect(rawLedger()).not.toContain("session-436");
  });

  it("records thrown MCP errors with classification", async () => {
    mockConnection({
      status: "connected",
      options: {},
      tools: [
        {
          name: "create_new_diagram",
          inputSchema: {
            type: "object",
            properties: { xml: { type: "string" } },
          },
        },
      ],
      callTool: vi.fn().mockRejectedValue(new Error("No active session")),
    });
    const result = await wrapperCall({
      server_id: "next-ai-draw-io",
      tool_name: "create_new_diagram",
      arguments: { xml: "<x/>" },
    });
    expect(result.errorMessage).toContain("No active session");
    const stored = events();
    expect(stored).toHaveLength(1);
    expect(stored[0].toolName).toBe("create_new_diagram");
    expect(stored[0].reason).toBe(result.mcpError?.code);
    expect(stored[0].reason).toBeTruthy();
  });

  it("records isError results once", async () => {
    mockConnection({
      status: "connected",
      options: {},
      tools: [
        {
          name: "create_new_diagram",
          inputSchema: {
            type: "object",
            properties: { xml: { type: "string" } },
          },
        },
      ],
      callTool: vi.fn().mockResolvedValue({
        isError: true,
        content: [{ type: "text", text: "xml is required and must be valid" }],
      }),
    });
    const result = await wrapperCall({
      server_id: "next-ai-draw-io",
      tool_name: "create_new_diagram",
      arguments: { xml: SECRET },
    });
    expect(result.errorMessage).toBeTruthy();
    const stored = events();
    expect(stored).toHaveLength(1);
    expect(stored[0].reason).toBe(result.mcpError?.code);
    expect(rawLedger()).not.toContain(SECRET);
  });

  it("records backend unknown-tool denial", async () => {
    const result = await wrapperCall({
      server_id: "next-ai-draw-io",
      tool_name: "invented_tool",
      arguments: { token: SECRET },
    });
    expect(result.errorMessage).toContain("Unknown MCP tool");
    const stored = events();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      mcpServerId: "next-ai-draw-io",
      reason: "TOOL_NOT_FOUND",
    });
    // Unknown model-supplied tool names are stored as one-way
    // placeholders, never verbatim.
    expect(stored[0].toolName).toMatch(/^unknown-[0-9a-f]{12}$/);
    expect(rawLedger()).not.toContain("invented_tool");
    expect(rawLedger()).not.toContain(SECRET);
  });

  it("records direct MCP uri validation failure", async () => {
    mockConnection({
      status: "connected",
      options: {},
      tools: [
        {
          name: "create_new_diagram",
          inputSchema: {
            type: "object",
            required: ["xml"],
            properties: { xml: { type: "string" } },
          },
        },
      ],
      callTool: vi.fn(),
    });
    const result = await callTool(
      targetTool as any,
      {
        id: "c2",
        type: "function",
        function: { name: "draw_create", arguments: "{}" },
      } as any,
      {
        tool: targetTool,
        sessionId: "session-direct",
        config: { tools: [targetTool] },
      } as any,
    );
    expect(result.errorMessage).toContain("missing required: xml");
    expect(events()).toHaveLength(1);
    expect(events()[0].fieldNames).toEqual(["xml"]);
  });

  it("does not record downstream processing failure after MCP success", async () => {
    mockConnection({
      status: "connected",
      options: {},
      tools: [
        {
          name: "create_new_diagram",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      // Malformed content makes result processing throw after the
      // MCP call itself succeeded.
      callTool: vi.fn().mockResolvedValue({ isError: false, content: null }),
    });
    const result = await wrapperCall({
      server_id: "next-ai-draw-io",
      tool_name: "create_new_diagram",
      arguments: {},
    });
    expect(result.errorMessage).toBeTruthy();
    expect(events()).toHaveLength(0);
  });

  it("records nothing on success", async () => {
    mockConnection({
      status: "connected",
      options: {},
      tools: [
        {
          name: "create_new_diagram",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      callTool: vi.fn().mockResolvedValue({
        isError: false,
        content: [{ type: "text", text: "ok" }],
      }),
    });
    const result = await wrapperCall({
      server_id: "next-ai-draw-io",
      tool_name: "create_new_diagram",
      arguments: {},
    });
    expect(result.errorMessage).toBeUndefined();
    expect(events()).toHaveLength(0);
  });

  it("records no field names for state and timeout failures naming schema fields", async () => {
    const schema = {
      type: "object",
      properties: {
        session: { type: "string" },
        xml: { type: "string" },
      },
    };
    mockConnection({
      status: "connected",
      options: {},
      tools: [{ name: "create_new_diagram", inputSchema: schema }],
      callTool: vi.fn().mockRejectedValue(new Error("No active session")),
    });
    const state = await wrapperCall(
      {
        server_id: "next-ai-draw-io",
        tool_name: "create_new_diagram",
        arguments: { xml: "<x/>" },
      },
      "session-state",
    );
    expect(state.errorMessage).toContain("No active session");
    expect(events()).toHaveLength(1);
    expect(events()[0].fieldNames).toBeUndefined();

    mockConnection({
      status: "connected",
      options: {},
      tools: [{ name: "create_new_diagram", inputSchema: schema }],
      callTool: vi
        .fn()
        .mockRejectedValue(new Error("xml upload timed out after 30s")),
    });
    const timeout = await wrapperCall(
      {
        server_id: "next-ai-draw-io",
        tool_name: "create_new_diagram",
        arguments: { xml: "<x/>" },
      },
      "session-timeout",
    );
    expect(timeout.errorMessage).toContain("timed out");
    expect(events()).toHaveLength(2);
    expect(events()[1].fieldNames).toBeUndefined();
  });

  it("keeps field names for server-reported validation failures", async () => {
    mockConnection({
      status: "connected",
      options: {},
      tools: [
        {
          name: "create_new_diagram",
          inputSchema: {
            type: "object",
            properties: { xml: { type: "string" } },
          },
        },
      ],
      callTool: vi.fn().mockResolvedValue({
        isError: true,
        content: [
          { type: "text", text: "Validation failed: xml must be a string" },
        ],
      }),
    });
    const result = await wrapperCall({
      server_id: "next-ai-draw-io",
      tool_name: "create_new_diagram",
      arguments: { xml: "<x/>" },
    });
    expect(result.mcpError?.code).toBe("VALIDATION_FAILED");
    expect(events()).toHaveLength(1);
    expect(events()[0].fieldNames).toEqual(["xml"]);
  });

  it.each([
    ["null content", null],
    ["non-array content", "boom"],
    ["missing content", undefined],
  ])("classifies malformed isError result with %s", async (_label, content) => {
    mockConnection({
      status: "connected",
      options: {},
      tools: [
        {
          name: "create_new_diagram",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      callTool: vi.fn().mockResolvedValue({ isError: true, content }),
    });
    const result = await wrapperCall(
      {
        server_id: "next-ai-draw-io",
        tool_name: "create_new_diagram",
        arguments: {},
      },
      `session-malformed-${_label}`,
    );
    expect(result.errorMessage).toBeTruthy();
    expect(result.errorMessage).not.toContain("Cannot read properties");
    expect(result.mcpError?.code).toBeTruthy();
    expect(events()).toHaveLength(1);
    expect(events()[0].reason).toBe(result.mcpError?.code);
    expect(events()[0].toolName).toBe("create_new_diagram");
  });

  it("records unparseable wrapper arguments as validation with extracted identity", async () => {
    const result = await callTool(
      callMcpToolTool,
      {
        id: "c-parse",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments:
            '{"server_id":"next-ai-draw-io","tool_name":"create_new_diagram","arguments":{"xml":',
        },
      } as any,
      {
        tool: callMcpToolTool,
        sessionId: "session-parse",
        config: { tools: [targetTool] },
      } as any,
    );
    expect(result.errorMessage).toBeTruthy();
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      mcpServerId: "next-ai-draw-io",
      toolName: "create_new_diagram",
      reason: "VALIDATION_FAILED",
    });
  });

  it("records unparseable wrapper arguments without identity as validation", async () => {
    const result = await callTool(
      callMcpToolTool,
      {
        id: "c-parse-none",
        type: "function",
        function: { name: "call_mcp_tool", arguments: "not json at all {{{" },
      } as any,
      {
        tool: callMcpToolTool,
        sessionId: "session-parse-none",
        config: { tools: [targetTool] },
      } as any,
    );
    expect(result.errorMessage).toBeTruthy();
    expect(events()).toHaveLength(1);
    expect(events()[0].reason).toBe("VALIDATION_FAILED");
    expect(events()[0].mcpServerId).toBeUndefined();
    expect(events()[0].toolName).toBeUndefined();
  });

  function abortingConnection(captured: { signal?: AbortSignal }) {
    const abortError = Object.assign(new Error("The operation was aborted"), {
      name: "AbortError",
    });
    const callToolFn = vi.fn((_name: string, _args: any, options: any) => {
      captured.signal = options?.signal;
      return new Promise((_resolve, reject) => {
        const timer = setTimeout(() => reject(abortError), 80);
        options?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(abortError);
          },
          { once: true },
        );
      });
    });
    return callToolFn;
  }
  function wrapperCallWithSignal(
    args: any,
    sessionId: string,
    abortSignal?: AbortSignal,
    tool: any = targetTool,
  ) {
    return callTool(
      callMcpToolTool,
      {
        id: `c-${sessionId}`,
        type: "function",
        function: { name: "call_mcp_tool", arguments: JSON.stringify(args) },
      } as any,
      {
        tool: callMcpToolTool,
        toolCallId: `c-${sessionId}`,
        sessionId,
        abortSignal,
        config: { tools: [tool] },
      } as any,
    );
  }

  it("cancellation during side-effecting call: signal passed, no ledger, duplicate guard armed", async () => {
    const captured: { signal?: AbortSignal } = {};
    const callToolFn = abortingConnection(captured);
    mockConnection({
      status: "connected",
      options: {},
      tools: [
        {
          name: "create_new_diagram",
          inputSchema: {
            type: "object",
            properties: { xml: { type: "string" } },
          },
        },
      ],
      callTool: callToolFn,
    });
    const controller = new AbortController();
    const pending = wrapperCallWithSignal(
      {
        server_id: "next-ai-draw-io",
        tool_name: "create_new_diagram",
        arguments: { xml: "<x/>" },
      },
      "session-abort-write",
      controller.signal,
    );
    setTimeout(() => controller.abort(), 10);
    const result = await pending;
    expect(captured.signal).toBe(controller.signal);
    expect(result.errorMessage).toMatch(/cancel|abort/i);
    expect(result.mcpError).toBeUndefined();
    expect(events()).toHaveLength(0);
    // Identical retry is blocked by the duplicate guard, not dispatched.
    const retry = await wrapperCallWithSignal(
      {
        server_id: "next-ai-draw-io",
        tool_name: "create_new_diagram",
        arguments: { xml: "<x/>" },
      },
      "session-abort-write",
    );
    expect(retry.errorMessage).toContain("Blocked duplicate MCP call");
    expect(callToolFn).toHaveBeenCalledTimes(1);
  });

  it("cancellation during read-only call: no ledger, no guard, retry succeeds", async () => {
    const captured: { signal?: AbortSignal } = {};
    const aborting = abortingConnection(captured);
    const readTool = { ...targetTool, readonly: true };
    mockConnection({
      status: "connected",
      options: {},
      tools: [
        {
          name: "create_new_diagram",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: { xml: { type: "string" } },
          },
        },
      ],
      callTool: aborting,
    });
    const controller = new AbortController();
    const pending = wrapperCallWithSignal(
      {
        server_id: "next-ai-draw-io",
        tool_name: "create_new_diagram",
        arguments: { xml: "<x/>" },
      },
      "session-abort-read",
      controller.signal,
      readTool,
    );
    setTimeout(() => controller.abort(), 10);
    const result = await pending;
    expect(result.errorMessage).toMatch(/cancel|abort/i);
    expect(events()).toHaveLength(0);
    const okFn = vi.fn().mockResolvedValue({
      isError: false,
      content: [{ type: "text", text: "ok" }],
    });
    mockConnection({
      status: "connected",
      options: {},
      tools: [
        {
          name: "create_new_diagram",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: { xml: { type: "string" } },
          },
        },
      ],
      callTool: okFn,
    });
    const retry = await wrapperCallWithSignal(
      {
        server_id: "next-ai-draw-io",
        tool_name: "create_new_diagram",
        arguments: { xml: "<x/>" },
      },
      "session-abort-read",
      undefined,
      readTool,
    );
    expect(retry.errorMessage).toBeUndefined();
    expect(okFn).toHaveBeenCalledTimes(1);
    expect(events()).toHaveLength(0);
  });

  it("pre-aborted call is not dispatched and arms no guard", async () => {
    const callToolFn = vi.fn().mockResolvedValue({
      isError: false,
      content: [{ type: "text", text: "ok" }],
    });
    mockConnection({
      status: "connected",
      options: {},
      tools: [
        {
          name: "create_new_diagram",
          inputSchema: {
            type: "object",
            properties: { xml: { type: "string" } },
          },
        },
      ],
      callTool: callToolFn,
    });
    const controller = new AbortController();
    controller.abort();
    const result = await wrapperCallWithSignal(
      {
        server_id: "next-ai-draw-io",
        tool_name: "create_new_diagram",
        arguments: { xml: "<x/>" },
      },
      "session-pre-abort",
      controller.signal,
    );
    expect(result.errorMessage).toMatch(/cancel|abort/i);
    expect(callToolFn).not.toHaveBeenCalled();
    expect(events()).toHaveLength(0);
    const retry = await wrapperCallWithSignal(
      {
        server_id: "next-ai-draw-io",
        tool_name: "create_new_diagram",
        arguments: { xml: "<x/>" },
      },
      "session-pre-abort",
    );
    expect(retry.errorMessage).toBeUndefined();
    expect(callToolFn).toHaveBeenCalledTimes(1);
  });

  it("ledger write failure leaves tool error and classification unchanged", async () => {
    // Force the ledger append to throw: failures.jsonl is a directory.
    fs.mkdirSync(path.join(dir, "diagnostics", "failures.jsonl"), {
      recursive: true,
    });
    mockConnection({
      status: "connected",
      options: {},
      tools: [
        {
          name: "create_new_diagram",
          inputSchema: {
            type: "object",
            properties: { xml: { type: "string" } },
          },
        },
      ],
      callTool: vi.fn().mockRejectedValue(new Error("No active session")),
    });
    const result = await wrapperCall(
      {
        server_id: "next-ai-draw-io",
        tool_name: "create_new_diagram",
        arguments: { xml: "<x/>" },
      },
      "session-ledger-throw",
    );
    expect(result.errorMessage).toContain("No active session");
    expect(result.mcpError?.code).toBeTruthy();
    expect(result.mcpError?.toolName).toBe("create_new_diagram");
  });
});
