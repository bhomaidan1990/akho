import { afterEach, describe, expect, it, vi } from "vitest";
import { MCPManagerSingleton } from "../context/mcp/MCPManagerSingleton";
import { callMcpToolTool } from "@continuedev/shared/tools/definitions/callMcpTool";
import { callTool, encodeMCPToolUri } from "./callTool";
import { computeMcpSessionRecoveryApprovalBinding } from "@continuedev/shared/context/mcp/mcpSessionRecovery";

/**
 * Generic session-state recovery (issue 440). Fixture stateful server
 * with declared session metadata: the session-bound tool fails with
 * No active session until the declared init tool runs. Recovery must
 * be one approved re-init plus one retry with the original arguments.
 */
function fixture(options: {
  serverId: string;
  sessionId: string;
  declared?: boolean;
  approved?: boolean;
  dropAfterInit?: boolean;
  initFails?: boolean;
  metadata?: any;
  binding?: "valid" | "none" | "forged" | "stale";
  initDelayMs?: number;
  initStructured?: Record<string, unknown>;
  readSchema?: any;
  initSchema?: any;
  mutateFirstArgs?: boolean;
  noSession?: boolean;
}) {
  const metadata =
    options.metadata ??
    (options.declared === false
      ? undefined
      : {
          initTool: "begin_workspace",
          initArguments: {},
          sessionBoundTools: ["read_state", "write_state"],
        });
  let sessionActive = false;
  const calls: Array<[string, unknown]> = [];
  const callToolMock = vi.fn(async (toolName: string, args: unknown) => {
    calls.push([toolName, structuredClone(args)]);
    if (
      options.mutateFirstArgs &&
      calls.length === 1 &&
      args &&
      typeof args === "object"
    ) {
      (args as any).page = "mutated";
      (args as any).nested = { changed: true };
    }
    if (toolName === "begin_workspace" && options.initDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.initDelayMs));
    }
    if (toolName === "begin_workspace") {
      if (options.initFails) {
        return {
          content: [{ type: "text", text: "Error: init unavailable" }],
          isError: true,
        };
      }
      sessionActive = !options.dropAfterInit;
      return {
        content: [{ type: "text", text: "workspace ready" }],
        structuredContent: options.initStructured,
        isError: false,
      };
    }
    if (toolName === "read_state" || toolName === "write_state") {
      return sessionActive
        ? {
            content: [{ type: "text", text: `${toolName} ok` }],
            isError: false,
          }
        : {
            content: [
              {
                type: "text",
                text: "Error: No active session. Call begin_workspace first.",
              },
            ],
            isError: true,
          };
    }
    return {
      content: [{ type: "text", text: `${toolName} ok` }],
      isError: false,
    };
  });
  const connection = {
    status: "connected",
    connectionGeneration: 3,
    options: {
      id: options.serverId,
      name: options.serverId,
      command: "fixture-server",
      ...(metadata === undefined ? {} : { sessionRecovery: metadata }),
    },
    tools: [
      {
        name: "begin_workspace",
        inputSchema: options.initSchema ?? { type: "object" },
      },
      {
        name: "read_state",
        inputSchema: options.readSchema ?? {
          type: "object",
          properties: { page: { type: "string" } },
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: "write_state",
        inputSchema: {
          type: "object",
          required: ["xml"],
          properties: { xml: { type: "string" } },
        },
      },
      { name: "stateless_ping", inputSchema: { type: "object" } },
    ],
    callTool: callToolMock,
  };
  vi.spyOn(MCPManagerSingleton.getInstance(), "getConnection").mockReturnValue(
    connection as any,
  );
  const mkTool = (name: string) => ({
    type: "function" as const,
    function: { name: `fx_${name}`, description: name, parameters: {} },
    displayTitle: name,
    uri: encodeMCPToolUri(options.serverId, name),
    group: "Fixture",
  });
  const extras = {
    tool: callMcpToolTool,
    sessionId: options.noSession ? undefined : options.sessionId,
    mcpSessionRecoveryApproved: options.approved !== false,
    config: {
      tools: [
        mkTool("begin_workspace"),
        mkTool("read_state"),
        mkTool("write_state"),
        mkTool("stateless_ping"),
      ],
    },
  } as any;
  const attempt = (toolName: string, args: object, id: string) => {
    extras.mcpSessionRecoveryApprovalBinding =
      options.binding === "none"
        ? undefined
        : options.binding === "forged"
          ? "forged-binding"
          : metadata && typeof metadata === "object"
            ? computeMcpSessionRecoveryApprovalBinding({
                serverId: options.serverId,
                toolName,
                toolCallId: id,
                metadata:
                  options.binding === "stale"
                    ? { ...metadata, initArguments: { stale: true } }
                    : metadata,
                originalArguments: args as Record<string, unknown>,
              })
            : undefined;
    return callTool(
      callMcpToolTool,
      {
        id,
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: options.serverId,
            tool_name: toolName,
            arguments: args,
          }),
        },
      } as any,
      extras,
    );
  };
  return { attempt, calls, callToolMock, connection, extras };
}

describe("MCP session-state recovery (issue 440)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("recovers get-style read with one re-init and one retry, original arguments unchanged", async () => {
    const { attempt, calls } = fixture({
      serverId: "fx-read-440",
      sessionId: "sess-read-440",
    });
    const result = await attempt("read_state", { page: "p1" }, "r1");
    expect(result.errorMessage).toBeUndefined();
    const contents = result.contextItems.map((item) => item.content).join(" ");
    expect(contents).toContain("read_state ok");
    expect(contents).toContain("re-initialized");
    expect(calls).toEqual([
      ["read_state", { page: "p1" }],
      ["begin_workspace", {}],
      ["read_state", { page: "p1" }],
    ]);
  });

  it("recovers side-effecting write once, no session_id invented", async () => {
    const { attempt, calls } = fixture({
      serverId: "fx-write-440",
      sessionId: "sess-write-440",
    });
    const result = await attempt("write_state", { xml: "<a/>" }, "w1");
    expect(result.errorMessage).toBeUndefined();
    expect(calls).toEqual([
      ["write_state", { xml: "<a/>" }],
      ["begin_workspace", {}],
      ["write_state", { xml: "<a/>" }],
    ]);
    expect(JSON.stringify(calls)).not.toContain("session_id");
  });

  it("without declared metadata stays guidance-only, never guesses init by name", async () => {
    const { attempt, calls } = fixture({
      serverId: "fx-nodecl-440",
      sessionId: "sess-nodecl-440",
      declared: false,
    });
    const result = await attempt("read_state", {}, "n1");
    expect(result.errorMessage).toContain("No active session");
    expect(calls).toEqual([["read_state", {}]]);
  });

  it("without recovery approval does not re-init", async () => {
    const { attempt, calls } = fixture({
      serverId: "fx-noapprove-440",
      sessionId: "sess-noapprove-440",
      approved: false,
    });
    const result = await attempt("read_state", {}, "a1");
    expect(result.errorMessage).toContain("No active session");
    expect(calls).toEqual([["read_state", {}]]);
  });

  it("second session loss stops with summary and blocks further session-bound calls", async () => {
    const { attempt, calls } = fixture({
      serverId: "fx-second-440",
      sessionId: "sess-second-440",
      dropAfterInit: true,
    });
    const result = await attempt("read_state", {}, "s1");
    expect(result.errorMessage).toContain("No active session");
    expect(result.errorMessage).toContain("recovery");
    expect(result.mcpError?.loopStop).toBeDefined();
    expect(calls).toEqual([
      ["read_state", {}],
      ["begin_workspace", {}],
      ["read_state", {}],
    ]);
    const blocked = await attempt("read_state", {}, "s2");
    expect(blocked.mcpError?.loopStop).toBeDefined();
    expect(calls).toHaveLength(3);
    // The init tool itself stays available so the user or model can
    // start a fresh session explicitly; that success resets the guard.
    const init = await attempt("begin_workspace", {}, "s3");
    expect(init.errorMessage).toBeUndefined();
  });

  it("init failure stops cleanly without retrying the original", async () => {
    const { attempt, calls } = fixture({
      serverId: "fx-initfail-440",
      sessionId: "sess-initfail-440",
      initFails: true,
    });
    const result = await attempt("write_state", { xml: "<a/>" }, "i1");
    expect(result.errorMessage).toContain("No active session");
    expect(result.errorMessage).toContain("begin_workspace");
    expect(calls).toEqual([
      ["write_state", { xml: "<a/>" }],
      ["begin_workspace", {}],
    ]);
  });

  it("stateless neighbor and normal session-bound success are unchanged", async () => {
    const { attempt, calls } = fixture({
      serverId: "fx-neighbor-440",
      sessionId: "sess-neighbor-440",
    });
    const ping = await attempt("stateless_ping", {}, "p1");
    expect(ping.errorMessage).toBeUndefined();
    expect(ping.contextItems[0].content).toBe("stateless_ping ok");
    await attempt("begin_workspace", {}, "p2");
    const read = await attempt("read_state", {}, "p3");
    expect(read.errorMessage).toBeUndefined();
    expect(read.contextItems[0].content).toBe("read_state ok");
    expect(calls).toEqual([
      ["stateless_ping", {}],
      ["begin_workspace", {}],
      ["read_state", {}],
    ]);
  });
});

describe("session recovery coherence fixes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.FX_TENANT;
  });
  it("boolean alone and forged or stale binding do not recover", async () => {
    for (const binding of ["none", "forged", "stale"] as const) {
      const { attempt, calls } = fixture({
        serverId: `fx-bind-${binding}`,
        sessionId: `sess-bind-${binding}`,
        binding,
      });
      const result = await attempt("read_state", {}, `b-${binding}`);
      expect(result.errorMessage).toContain("No active session");
      expect(calls).toEqual([["read_state", {}]]);
      vi.restoreAllMocks();
    }
  });
  it("parallel recovery runs at most one init", async () => {
    const { attempt, calls } = fixture({
      serverId: "fx-parallel-440",
      sessionId: "sess-parallel-440",
      initDelayMs: 30,
    });
    const results = await Promise.all([
      attempt("read_state", { page: "a" }, "par-1"),
      attempt("read_state", { page: "b" }, "par-2"),
    ]);
    expect(calls.filter(([name]) => name === "begin_workspace")).toHaveLength(
      1,
    );
    expect(results.some((result) => !result.errorMessage)).toBe(true);
  });
  it("no-session recovery is bounded by loop accounting safe-stop", async () => {
    const { attempt, calls } = fixture({
      serverId: "fx-nosession-440",
      sessionId: "unused",
      noSession: true,
    });
    const result = await attempt("read_state", {}, "ns-1");
    // Without a session the failure cannot be loop-counted, so the
    // safe-stop wins and no init or retry runs.
    expect(result.errorMessage).toContain("No active session");
    expect(calls.map(([name]) => name)).toEqual(["read_state"]);
  });
  it("resolves init secret refs and fails closed when unresolved", async () => {
    process.env.FX_TENANT = "resolved-tenant";
    const metadata = {
      initTool: "begin_workspace",
      initArguments: { tenant: "${{ secrets.FX_TENANT }}" },
      sessionBoundTools: ["read_state"],
    };
    const ok = fixture({
      serverId: "fx-secret-ok",
      sessionId: "sess-secret-ok",
      metadata,
    });
    expect(
      (await ok.attempt("read_state", {}, "sec-1")).errorMessage,
    ).toBeUndefined();
    expect(ok.calls[1]).toEqual([
      "begin_workspace",
      { tenant: "resolved-tenant" },
    ]);
    vi.restoreAllMocks();
    delete process.env.FX_TENANT;
    const missing = fixture({
      serverId: "fx-secret-missing",
      sessionId: "sess-secret-missing",
      metadata,
    });
    const result = await missing.attempt("read_state", {}, "sec-2");
    expect(result.errorMessage).toContain("No active session");
    expect(missing.calls).toEqual([["read_state", {}]]);
  });
  it("deep snapshots original args and revalidates session id insertion", async () => {
    const mutated = fixture({
      serverId: "fx-snapshot-440",
      sessionId: "sess-snapshot-440",
      mutateFirstArgs: true,
    });
    await mutated.attempt("read_state", { page: "p1" }, "snap-1");
    expect(mutated.calls[2]).toEqual(["read_state", { page: "p1" }]);
    vi.restoreAllMocks();
    const metadata = {
      initTool: "begin_workspace",
      initArguments: {},
      sessionIdResultField: "session_id",
      sessionBoundTools: ["read_state"],
    };
    const invalid = fixture({
      serverId: "fx-revalidate-440",
      sessionId: "sess-revalidate-440",
      metadata,
      initStructured: { session_id: "bad id!" },
      readSchema: {
        type: "object",
        properties: {
          session_id: { type: "string", pattern: "^[a-z0-9-]+$" },
        },
      },
    });
    const bad = await invalid.attempt("read_state", {}, "rev-1");
    expect(bad.errorMessage).toContain("No active session");
    expect(invalid.calls.map(([name]) => name)).toEqual([
      "read_state",
      "begin_workspace",
    ]);
    vi.restoreAllMocks();
    const nullable = fixture({
      serverId: "fx-nullable-440",
      sessionId: "sess-nullable-440",
      metadata,
      initStructured: { session_id: "abc-123" },
      readSchema: {
        type: "object",
        properties: { session_id: { type: ["string", "null"] } },
      },
    });
    const good = await nullable.attempt(
      "read_state",
      { session_id: null },
      "rev-2",
    );
    expect(good.errorMessage).toBeUndefined();
    expect(nullable.calls[2]).toEqual([
      "read_state",
      { session_id: "abc-123" },
    ]);
  });
  it("opt-out and invalid explicit metadata never recover", async () => {
    for (const metadata of [false, { initTool: "bad tool!" }]) {
      const { attempt, calls } = fixture({
        serverId: `fx-optout-${String(metadata === false)}`,
        sessionId: `sess-optout-${String(metadata === false)}`,
        metadata,
      });
      const result = await attempt("read_state", {}, "opt-1");
      expect(result.errorMessage).toContain("No active session");
      expect(calls).toEqual([["read_state", {}]]);
      vi.restoreAllMocks();
    }
  });
});
