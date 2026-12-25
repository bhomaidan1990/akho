import { describe, expect, it } from "vitest";
import {
  classifyMcpToolFailure,
  isMcpSessionStateFailure,
  MCP_ERROR_CODES,
  presetFromServerUrl,
  type McpToolFailureInput,
} from "./mcpErrorClassification";

function classify(overrides: Partial<McpToolFailureInput> = {}) {
  return classifyMcpToolFailure({
    serverId: "inventory",
    toolName: "create_item",
    effect: "side-effecting",
    message: "something went wrong",
    ...overrides,
  });
}

describe("classifyMcpToolFailure", () => {
  it("marks a side-effecting timeout as side-effect unknown with mandatory guidance", () => {
    const result = classify({
      timedOut: true,
      message: 'MCP tool "create_item" timed out after 20s',
      availableReadTools: ["list_items", "get_item", "search_items", "extra"],
    });
    expect(result.code).toBe("SIDE_EFFECT_UNKNOWN");
    expect(result.sideEffectUnknown).toBe(true);
    expect(result.retrySafe).toBe(false);
    expect(result.stateImpact).toBe("possibly-applied");
    expect(result.guidance).toContain(
      "Do not retry blindly, state may already be changed, verify with a read-only tool first.",
    );
    expect(result.suggestedReadTools).toEqual([
      "list_items",
      "get_item",
      "search_items",
    ]);
    expect(result.guidance).toContain("list_items");
  });

  it("marks a read-only timeout as retryable", () => {
    const result = classify({
      effect: "read-only",
      toolName: "list_items",
      mcpErrorCode: -32001,
      message: 'MCP tool "list_items" timed out after 20s',
    });
    expect(result.code).toBe("NETWORK_TIMEOUT");
    expect(result.sideEffectUnknown).toBe(false);
    expect(result.retrySafe).toBe(true);
    expect(result.maxAttempts).toBe(2);
  });

  it("marks a side-effecting 5xx as side-effect unknown", () => {
    const result = classify({
      httpStatus: 503,
      message: "upstream unavailable",
    });
    expect(result.code).toBe("SIDE_EFFECT_UNKNOWN");
    expect(result.sideEffectUnknown).toBe(true);
    expect(result.retrySafe).toBe(false);
    expect(result.guidance).toContain("Do not retry blindly");
  });

  it("marks a read-only 5xx as a retryable upstream error", () => {
    const result = classify({
      effect: "read-only",
      httpStatus: 502,
      message: "bad gateway",
    });
    expect(result.code).toBe("UPSTREAM_ERROR");
    expect(result.retrySafe).toBe(true);
  });

  it("classifies rate limiting and parses Retry-After from the message", () => {
    const result = classify({
      effect: "read-only",
      httpStatus: 429,
      message: "Too many requests. Retry-After: 12",
    });
    expect(result.code).toBe("RATE_LIMITED");
    expect(result.retrySafe).toBe(true);
    expect(result.retryAfterMs).toBe(12_000);
    expect(result.guidance).toContain("12s");
  });

  it("prefers an explicit retryAfterMs over message text", () => {
    const result = classify({
      httpStatus: 429,
      retryAfterMs: 45_000,
      message: "rate limit exceeded, retry after 5 seconds",
    });
    expect(result.retryAfterMs).toBe(45_000);
  });

  it("does not treat a 403 rate limit as permission denied", () => {
    const result = classify({
      httpStatus: 403,
      message: "API rate limit exceeded for this installation",
    });
    expect(result.code).toBe("RATE_LIMITED");
  });

  it("classifies a plain 403 as permission denied", () => {
    const result = classify({
      httpStatus: 403,
      message: "Forbidden",
    });
    expect(result.code).toBe("PERMISSION_DENIED");
    expect(result.retrySafe).toBe(false);
    expect(result.userActionRequired).toBe(true);
  });

  it("distinguishes expired credentials from missing credentials", () => {
    expect(
      classify({ httpStatus: 401, message: "token has expired" }).code,
    ).toBe("AUTH_EXPIRED");
    expect(classify({ httpStatus: 401, message: "Unauthorized" }).code).toBe(
      "AUTH_MISSING",
    );
    const missing = classify({ message: "missing api key for this server" });
    expect(missing.code).toBe("AUTH_MISSING");
    expect(missing.userActionRequired).toBe(true);
  });

  it("classifies validation failures from MCP codes and narrow text", () => {
    expect(
      classify({ mcpErrorCode: -32602, message: "Invalid params" }).code,
    ).toBe("VALIDATION_FAILED");
    const text = classify({
      httpStatus: 422,
      message: "validation failed: name is required",
    });
    expect(text.code).toBe("VALIDATION_FAILED");
    expect(text.retrySafe).toBe(false);
    expect(text.guidance).toContain("Correct the arguments");
  });

  it("classifies server enum validation as validation with listed values", () => {
    const mode = classify({
      toolName: "look",
      message:
        "Unknown mode 'vi'. Use one of: viewport, camera, angles, frames",
    });
    expect(mode.code).toBe("VALIDATION_FAILED");
    expect(mode.stateImpact).toBe("none");
    expect(mode.sideEffectUnknown).toBe(false);
    expect(mode.guidance).toContain('"mode"');
    expect(mode.guidance).toContain("viewport, camera, angles, frames");
    expect(mode.guidance).toContain("corrected retry");
    expect(mode.guidance).not.toContain("verify with a read-only tool");
    expect(mode.guidance).not.toContain(
      "Stop after one failed recovery attempt",
    );
    expect(mode.guidance).not.toContain("UNKNOWN_FAILURE");

    const shading = classify({
      toolName: "look",
      message:
        "Unknown shading 'none'. Use one of: solid, material, rendered, wireframe, xray",
      schemaContext: {
        fields: [{ name: "shading", required: false, type: "string|null" }],
        failingFields: [{ name: "shading", kind: "invalid" }],
      },
    });
    expect(shading.code).toBe("VALIDATION_FAILED");
    expect(shading.stateImpact).toBe("none");
    expect(shading.guidance).toContain(
      "solid, material, rendered, wireframe, xray",
    );
    expect(shading.guidance).toContain('omit "shading"');
  });

  it("classifies invalid-value enum variants but not loose unknown text", () => {
    expect(
      classify({
        message: "Invalid format 'yaml': must be one of json, xml, csv.",
      }).code,
    ).toBe("VALIDATION_FAILED");
    expect(
      classify({
        effect: "read-only",
        message: "unknown mode of transport, use one of the doors",
      }).code,
    ).toBe("UNKNOWN_FAILURE");
  });

  it("classifies not found and conflict", () => {
    expect(classify({ httpStatus: 404, message: "item not found" }).code).toBe(
      "RESOURCE_NOT_FOUND",
    );
    expect(classify({ message: "resource not found: item 7" }).code).toBe(
      "RESOURCE_NOT_FOUND",
    );
    expect(
      classify({ httpStatus: 409, message: "version conflict" }).code,
    ).toBe("STATE_CONFLICT");
  });

  it("classifies unknown failures without retrying unchanged", () => {
    const result = classify({ effect: "read-only" });
    expect(result.code).toBe("UNKNOWN_FAILURE");
    expect(result.retrySafe).toBe(false);
    expect(result.guidance).toContain("Do not retry unchanged");
  });

  it("never scrapes an HTTP status from the first 3-digit number", () => {
    const result = classify({
      effect: "read-only",
      message: "worker 503 on port 4290 reported a problem after 404 tries",
    });
    expect(result.code).toBe("UNKNOWN_FAILURE");
  });

  it("does not fire validation on loose invalid or required words", () => {
    const result = classify({
      effect: "read-only",
      message: "the cached state is invalid and a required cleanup is pending",
    });
    expect(result.code).toBe("UNKNOWN_FAILURE");
  });

  it("classifies MCP protocol codes before text heuristics", () => {
    expect(classify({ mcpErrorCode: -32601, message: "rate limit" }).code).toBe(
      "TOOL_NOT_FOUND",
    );
    // Parse failure is distinct from a server protocol failure: a
    // dropped text-form call never reached the server and is
    // corrected by re-emitting the exact format, bounded by the
    // parse feedback cap.
    const parseFailed = classify({
      mcpErrorCode: -32700,
      message: "parse error",
    });
    expect(parseFailed.code).toBe("PARSE_FAILED");
    expect(parseFailed.retrySafe).toBe(true);
    expect(parseFailed.maxAttempts).toBe(2);
    expect(
      classify({ mcpErrorCode: -32600, message: "invalid request" }).code,
    ).toBe("PROTOCOL_ERROR");
    const closed = classify({
      mcpErrorCode: -32000,
      message: "connection closed",
    });
    expect(closed.code).toBe("SIDE_EFFECT_UNKNOWN");
    expect(closed.sideEffectUnknown).toBe(true);
  });

  it("classifies unreachable servers and DNS failures", () => {
    expect(classify({ message: "connect ECONNREFUSED 127.0.0.1" }).code).toBe(
      "MCP_SERVER_UNREACHABLE",
    );
    expect(
      classify({ message: "getaddrinfo ENOTFOUND example.invalid" }).code,
    ).toBe("DNS_FAILURE");
  });

  it("preserves structuredContent, redacted and capped", () => {
    const result = classify({
      message: "request failed",
      structuredContent: {
        code: "quota",
        apiKey: "sk-secretvalue123456",
        detail: "x".repeat(2000),
      },
    });
    expect(result.structuredContentSummary).not.toBeNull();
    expect(result.structuredContentSummary).toContain("quota");
    expect(result.structuredContentSummary).not.toContain("sk-secretvalue");
    expect(result.structuredContentSummary).toContain("truncated");
    expect(result.structuredContentSummary).toContain("keys:");
    expect(result.structuredContentSummary!.length).toBeLessThan(1100);
    expect(result.guidance).toContain("Structured error content:");
  });

  it("never silently drops unserializable structuredContent", () => {
    const circular: Record<string, unknown> = { code: "loop" };
    circular.self = circular;
    const result = classify({
      message: "request failed",
      structuredContent: circular,
    });
    expect(result.structuredContentSummary).toContain("keys:");
    expect(result.structuredContentSummary).toContain("code");
    expect(result.guidance).toContain("Structured error content:");
  });

  it("keeps guidance compact and carries no confidence number", () => {
    const result = classify({
      timedOut: true,
      availableReadTools: ["list_items"],
      structuredContent: { code: "timeout" },
    });
    expect(result.guidance.split("\n").length).toBeLessThanOrEqual(5);
    expect(result).not.toHaveProperty("confidence");
    expect(result.guidance).not.toMatch(/confidence/i);
  });

  it("derives preset identity from the server URL host only", () => {
    expect(presetFromServerUrl("https://api.githubcopilot.com/mcp/")).toBe(
      "github",
    );
    expect(presetFromServerUrl("https://mcp.exa.ai/mcp")).toBe("exa");
    expect(presetFromServerUrl("https://api.crawl4ai.com/mcp")).toBe(
      "crawl4ai",
    );
    expect(presetFromServerUrl("https://example.com/mcp")).toBeUndefined();
    expect(
      presetFromServerUrl("http://api.githubcopilot.com/mcp/"),
    ).toBeUndefined();
    expect(presetFromServerUrl(undefined)).toBeUndefined();
    expect(presetFromServerUrl("not a url")).toBeUndefined();
  });

  it("gives GitHub-specific guidance for rate limit and auth", () => {
    const rate = classify({
      preset: "github",
      httpStatus: 403,
      message: "You have exceeded a secondary rate limit",
    });
    expect(rate.code).toBe("RATE_LIMITED");
    expect(rate.guidance).toContain("GitHub rate limit");
    const auth = classify({
      preset: "github",
      httpStatus: 401,
      message: "Bad credentials",
    });
    expect(auth.code).toBe("AUTH_MISSING");
    expect(auth.guidance).toContain("read-only token");
  });

  it("gives Exa-specific guidance for keyless limit and refused connection", () => {
    const rate = classify({
      preset: "exa",
      effect: "read-only",
      httpStatus: 429,
      message: "rate limit",
    });
    expect(rate.code).toBe("RATE_LIMITED");
    expect(rate.guidance).toContain("Exa keyless limit");
    const refused = classify({
      preset: "exa",
      effect: "read-only",
      httpStatus: 403,
      message: "Forbidden",
    });
    expect(refused.code).toBe("PERMISSION_DENIED");
    expect(refused.retrySafe).toBe(false);
    expect(refused.guidance).toContain("Exa refused this connection");
    const generic = classify({
      effect: "read-only",
      httpStatus: 403,
      message: "Forbidden",
    });
    expect(generic.guidance).not.toContain("Exa");
  });

  it("classifies Crawl4AI quota and denied preset tools", () => {
    const quota = classify({
      preset: "crawl4ai",
      httpStatus: 402,
      message: "insufficient credits",
    });
    expect(quota.code).toBe("QUOTA_EXCEEDED");
    expect(quota.userActionRequired).toBe(true);
    expect(quota.guidance).toContain("Crawl4AI credits");
    const denied = classify({
      preset: "crawl4ai",
      message:
        'Tool "get_account" is not allowed for this MCP preset. Allowed tools: search',
    });
    expect(denied.code).toBe("PERMISSION_DENIED");
    expect(denied.guidance).toContain("exposes search only");
  });

  it("supports a Tool label for built-in tool failures", () => {
    const result = classify({
      label: "Tool",
      serverId: "builtin",
      toolName: "run_terminal_command",
      message: "command timed out after 120s",
    });
    expect(result.code).toBe("SIDE_EFFECT_UNKNOWN");
    expect(result.guidance).toContain(
      "Tool failure classification: SIDE_EFFECT_UNKNOWN",
    );
  });

  it("only emits codes from the closed set", () => {
    const inputs: Partial<McpToolFailureInput>[] = [
      { timedOut: true },
      { effect: "read-only", timedOut: true },
      { httpStatus: 429, message: "rate limit" },
      { httpStatus: 402, message: "payment required" },
      { httpStatus: 401, message: "unauthorized" },
      { httpStatus: 401, message: "token expired" },
      { httpStatus: 403, message: "forbidden" },
      { httpStatus: 422, message: "validation failed" },
      { httpStatus: 404, message: "not found" },
      { httpStatus: 409, message: "conflict" },
      { effect: "read-only", httpStatus: 500, message: "error" },
      { mcpErrorCode: -32601, message: "unknown tool" },
      { mcpErrorCode: -32700, message: "parse" },
      { message: "ECONNREFUSED" },
      { message: "ENOTFOUND" },
      { message: "blocked by policy" },
      { message: "something else" },
    ];
    for (const input of inputs) {
      expect(MCP_ERROR_CODES).toContain(classify(input).code);
    }
  });

  it("gives unrelated MCP servers generic session recovery guidance", () => {
    const result = classify({
      serverId: "inventory",
      message: "Error: No active session. The session must be initialized.",
    });
    expect(result.code).toBe("RESOURCE_NOT_FOUND");
    expect(result.stateImpact).toBe("none");
    expect(result.sideEffectUnknown).toBe(false);
    expect(result.guidance).toContain("discovered tools and documentation");
    expect(result.guidance).not.toContain("Call start_session once");
    expect(result.guidance).toContain(
      "Do not assume a tool named start_session exists",
    );
  });

  it("uses the explicitly configured Draw.io session recovery capability", () => {
    const result = classify({
      serverId: "next-ai-draw-io",
      sessionRecovery: { toolName: "start_session", arguments: {} },
      message:
        "Error: No active session. Call start_session first. To continue an earlier diagram, pass its session_id.",
    });
    expect(result.code).toBe("RESOURCE_NOT_FOUND");
    expect(result.stateImpact).toBe("none");
    expect(result.sideEffectUnknown).toBe(false);
    expect(result.guidance).toContain(
      "Call start_session once with empty arguments {}",
    );
  });

  it("does not misclassify an expired auth session as no active session", () => {
    const result = classify({ message: "session has expired, sign in again" });
    expect(result.code).not.toBe("RESOURCE_NOT_FOUND");
  });
});

describe("schema-aware guidance (issue 439)", () => {
  it("names field, pattern and omit-optional for invented session_id", () => {
    const result = classify({
      toolName: "start_session",
      mcpErrorCode: -32602,
      message: "validation failed: session_id does not match pattern",
      schemaContext: {
        fields: [
          {
            name: "session_id",
            required: false,
            type: "string",
            pattern: "^mcp-[a-z0-9-]{1,64}$",
          },
        ],
        failingFields: [{ name: "session_id", kind: "invalid" }],
      },
    });
    expect(result.code).toBe("VALIDATION_FAILED");
    expect(result.guidance).toContain("session_id");
    expect(result.guidance).toContain("^mcp-[a-z0-9-]{1,64}$");
    expect(result.guidance).toContain('omit "session_id"');
    expect(result.guidance).toContain("instead of inventing");
  });

  it("names missing required xml with its short description", () => {
    const result = classify({
      toolName: "create_new_diagram",
      message: "validation failed: missing required: xml",
      schemaContext: {
        fields: [
          {
            name: "xml",
            required: true,
            type: "string",
            description: "the mxCell elements of one page",
          },
        ],
        failingFields: [{ name: "xml", kind: "missing" }],
      },
    });
    expect(result.guidance).toContain('required field "xml"');
    expect(result.guidance).toContain("mxCell elements of one page");
    expect(result.guidance).not.toContain("omit");
  });

  it("names recovery sequence and never suggests session_id the schema lacks", () => {
    const result = classify({
      toolName: "create_new_diagram",
      sessionRecovery: { toolName: "start_session", arguments: {} },
      message: "Error: No active session",
      schemaContext: {
        fields: [{ name: "xml", required: true, type: "string" }],
      },
    });
    expect(result.guidance).toContain(
      "Call start_session once with empty arguments {}",
    );
    expect(result.guidance).toContain("retry create_new_diagram once");
    expect(result.guidance).toContain("(xml)");
    expect(result.guidance).toContain(
      "Do not pass session_id to create_new_diagram, its schema does not list it",
    );
  });

  it("only allows session_id the schema lists when recovery returned one", () => {
    const result = classify({
      toolName: "create_new_diagram",
      sessionRecovery: { toolName: "start_session", arguments: {} },
      message: "Error: No active session",
      schemaContext: {
        fields: [
          { name: "xml", required: true, type: "string" },
          { name: "session_id", required: false, type: "string" },
        ],
      },
    });
    expect(result.guidance).not.toContain("does not list it");
    expect(result.guidance).toContain("do not invent");
  });

  it("names closest exact tool and the complete configured list", () => {
    const result = classify({
      toolName: "create_diagram",
      mcpErrorCode: -32601,
      message: "unknown tool",
      schemaContext: {
        availableTools: ["start_session", "create_new_diagram", "get_diagram"],
      },
    });
    expect(result.code).toBe("TOOL_NOT_FOUND");
    expect(result.guidance).toContain("Closest exact name: create_new_diagram");
    expect(result.guidance).toContain(
      "create_new_diagram, get_diagram, start_session",
    );
  });

  it("explicitly truncates a long configured tool list", () => {
    const tools = Array.from({ length: 30 }, (_, i) => `tool_${i}`);
    const result = classify({
      toolName: "tool_99",
      mcpErrorCode: -32601,
      message: "unknown tool",
      schemaContext: { availableTools: tools },
    });
    expect(result.guidance).toContain("first 8 of 30");
    expect(result.guidance).toContain("truncated");
    expect(result.guidance).not.toContain("tool_29");
  });

  it("does not suggest an unrelated closest tool", () => {
    const result = classify({
      toolName: "deleted_tool",
      mcpErrorCode: -32601,
      message: "unknown tool",
      schemaContext: { availableTools: ["list_items", "get_item"] },
    });
    expect(result.guidance).not.toContain("Closest exact name");
    expect(result.guidance).toContain("get_item, list_items");
  });

  it("keeps guidance bounded and free of argument values", () => {
    const fields = Array.from({ length: 60 }, (_, i) => ({
      name: `field_${i}`,
      required: i % 2 === 0,
      type: "string",
      pattern: `^${"a".repeat(500)}$`,
      description: "detail ".repeat(200),
    }));
    const result = classify({
      message: "validation failed for field_0 with value hunter2secret",
      schemaContext: {
        fields,
        failingFields: fields.map((f) => ({
          name: f.name,
          kind: "invalid" as const,
        })),
        availableTools: Array.from(
          { length: 80 },
          (_, i) => `tool_${i}_${"x".repeat(80)}`,
        ),
      },
    });
    expect(result.guidance.length).toBeLessThan(2200);
    expect(result.guidance).not.toContain("hunter2secret");
  });
});

describe("isMcpSessionStateFailure (issue 440)", () => {
  it("detects narrow session-state failures", () => {
    expect(isMcpSessionStateFailure("Error: No active session")).toBe(true);
    expect(isMcpSessionStateFailure("session not found")).toBe(true);
    expect(classify({ message: "Error: No active session" }).sessionState).toBe(
      true,
    );
  });

  it("never treats auth session errors as session-state failures", () => {
    expect(
      isMcpSessionStateFailure("No active session, please sign in again"),
    ).toBe(false);
    expect(isMcpSessionStateFailure("session not found for token")).toBe(false);
    const expired = classify({
      message: "session has expired, sign in again",
    });
    expect(expired.sessionState).toBe(false);
    expect(expired.code).toBe("AUTH_EXPIRED");
  });
});
