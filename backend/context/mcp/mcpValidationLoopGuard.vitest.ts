import { describe, expect, it } from "vitest";
import {
  failureSignature,
  McpValidationLoopGuard,
  validationSignature,
} from "./mcpValidationLoopGuard";

describe("validationSignature", () => {
  it("fingerprints field names and error kinds, never values", () => {
    const a = validationSignature(
      "session_id must match pattern /^mcp-[a-z0-9-]{1,64}$/; session_id is optional, so omit session_id",
    );
    const b = validationSignature(
      "session_id must match pattern /^mcp-[a-z0-9-]{1,64}$/; session_id is optional, so omit session_id",
    );
    expect(a).toBe(b);
    expect(a).toContain("pattern:session_id");
    expect(validationSignature("missing required: xml")).toContain(
      "missing:xml",
    );
    expect(a).not.toBe(validationSignature("missing required: xml"));
  });
});

describe("McpValidationLoopGuard", () => {
  it("counts repeated failures and escalates by count", () => {
    const guard = new McpValidationLoopGuard();
    const sig = "pattern:session_id";
    expect(guard.recordFailure("s1", "draw", "start_session", sig)).toBe(1);
    expect(guard.recordFailure("s1", "draw", "start_session", sig)).toBe(2);
    expect(guard.recordFailure("s1", "draw", "start_session", sig)).toBe(3);
    expect(guard.countFor("s1", "draw", "start_session", sig)).toBe(3);
  });

  it("resets on success for the same server and tool", () => {
    const guard = new McpValidationLoopGuard();
    guard.recordFailure("s1", "draw", "start_session", "pattern:session_id");
    guard.recordFailure("s1", "draw", "start_session", "missing:xml");
    guard.clearForTool("s1", "draw", "start_session");
    expect(
      guard.countFor("s1", "draw", "start_session", "pattern:session_id"),
    ).toBe(0);
    expect(
      guard.recordFailure("s1", "draw", "start_session", "pattern:session_id"),
    ).toBe(1);
  });

  it("isolates sessions, servers, tools, and fingerprints", () => {
    const guard = new McpValidationLoopGuard();
    guard.recordFailure("s1", "draw", "start_session", "pattern:session_id");
    expect(
      guard.countFor("s2", "draw", "start_session", "pattern:session_id"),
    ).toBe(0);
    expect(
      guard.countFor("s1", "other", "start_session", "pattern:session_id"),
    ).toBe(0);
    expect(
      guard.countFor("s1", "draw", "create_new_diagram", "pattern:session_id"),
    ).toBe(0);
    expect(guard.countFor("s1", "draw", "start_session", "missing:xml")).toBe(
      0,
    );
  });

  it("bounds stored entries", () => {
    const guard = new McpValidationLoopGuard();
    for (let i = 0; i < 250; i++) {
      guard.recordFailure(`s${i}`, "draw", "start_session", "pattern:x");
    }
    expect(guard.size).toBeLessThanOrEqual(200);
  });

  it("fingerprints state failures separately from validation failures", () => {
    const state = failureSignature(
      "STATE_CONFLICT",
      "Error: No active session. Call start_session first.",
    );
    expect(state).toContain("state:no-active-session");
    expect(state).not.toBe(
      failureSignature("VALIDATION_FAILED", "missing required: xml"),
    );
    const guard = new McpValidationLoopGuard();
    guard.recordFailure("s1", "draw", "create_new_diagram", state);
    guard.recordFailure("s1", "draw", "create_new_diagram", state);
    expect(guard.maxCountForTool("s1", "draw", "create_new_diagram")).toBe(2);
    guard.clearForTool("s1", "draw", "create_new_diagram");
    expect(guard.maxCountForTool("s1", "draw", "create_new_diagram")).toBe(0);
  });

  it("budgets consecutive alternating failures per server and resets on success", () => {
    const guard = new McpValidationLoopGuard();
    expect(
      guard.recordConsecutiveFailure("s1", "draw", "TOOL_NOT_FOUND").count,
    ).toBe(1);
    expect(
      guard.recordConsecutiveFailure("s1", "draw", "RESOURCE_NOT_FOUND").count,
    ).toBe(2);
    expect(
      guard.recordConsecutiveFailure("s1", "draw", "VALIDATION_FAILED").count,
    ).toBe(3);
    expect(guard.consecutiveCount("s2", "draw")).toBe(0);
    expect(guard.consecutiveCount("s1", "other")).toBe(0);
    guard.clearConsecutive("s1", "draw");
    expect(guard.consecutiveCount("s1", "draw")).toBe(0);
  });
});
