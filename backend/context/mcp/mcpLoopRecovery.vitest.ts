import { describe, expect, it } from "vitest";
import {
  currentMcpLoopStop,
  mcpLoopBudgetExhausted,
  recordMcpLoopFailure,
} from "./mcpLoopRecovery";
import { McpValidationLoopGuard } from "./mcpValidationLoopGuard";

const fail = (
  guard: McpValidationLoopGuard,
  overrides: Partial<Parameters<typeof recordMcpLoopFailure>[0]> = {},
) =>
  recordMcpLoopFailure(
    {
      sessionId: "s1",
      serverId: "draw",
      toolName: "create_new_diagram",
      code: "RESOURCE_NOT_FOUND",
      signature: "code:RESOURCE_NOT_FOUND,state:no-active-session",
      ...overrides,
    },
    guard,
  );

describe("recordMcpLoopFailure (issue 437)", () => {
  it("escalates at the second identical failure and stops at the third", () => {
    const guard = new McpValidationLoopGuard();
    expect(fail(guard).escalation).toBeUndefined();
    const second = fail(guard);
    expect(second.escalation).toContain("second identical");
    expect(second.stop).toBeUndefined();
    const third = fail(guard);
    expect(third.stop?.consecutiveFailures).toBe(3);
    expect(third.stop?.summary).toContain("Stopped MCP failure loop");
    expect(third.stop?.summary).toContain("Recovery steps:");
    expect(third.stop?.failureSequence).toHaveLength(3);
  });

  it("stops alternating failures at the consecutive budget with the exact sequence", () => {
    const guard = new McpValidationLoopGuard();
    const codes = [
      ["TOOL_NOT_FOUND", "invented_one"],
      ["RESOURCE_NOT_FOUND", "create_new_diagram"],
      ["TOOL_NOT_FOUND", "invented_two"],
      ["RESOURCE_NOT_FOUND", "create_new_diagram"],
      ["TOOL_NOT_FOUND", "invented_three"],
    ] as const;
    let state;
    for (const [code, toolName] of codes) {
      state = fail(guard, {
        code,
        toolName,
        signature: `code:${code}:${toolName}`,
      });
    }
    expect(state?.stop?.failureSequence).toEqual([
      "TOOL_NOT_FOUND (invented_one)",
      "RESOURCE_NOT_FOUND (create_new_diagram)",
      "TOOL_NOT_FOUND (invented_two)",
      "RESOURCE_NOT_FOUND (create_new_diagram)",
      "TOOL_NOT_FOUND (invented_three)",
    ]);
    expect(mcpLoopBudgetExhausted("s1", "draw", guard)).toBe(true);
    // Blocked attempt summary preserves the recorded sequence.
    const blocked = currentMcpLoopStop(
      {
        sessionId: "s1",
        serverId: "draw",
        toolName: "create_new_diagram",
        code: "STATE_CONFLICT",
      },
      guard,
    );
    expect(blocked?.failureSequence).toEqual(state?.stop?.failureSequence);
  });

  it("isolates sessions and servers and bounds storage", () => {
    const guard = new McpValidationLoopGuard();
    for (let i = 0; i < 5; i++) fail(guard);
    expect(mcpLoopBudgetExhausted("s1", "draw", guard)).toBe(true);
    expect(mcpLoopBudgetExhausted("s2", "draw", guard)).toBe(false);
    expect(mcpLoopBudgetExhausted("s1", "other", guard)).toBe(false);
    for (let i = 0; i < 250; i++) {
      fail(guard, { sessionId: `bulk-${i}`, serverId: `srv-${i}` });
    }
    expect(guard.size).toBeLessThanOrEqual(200);
    expect(guard.consecutiveSize).toBeLessThanOrEqual(200);
  });

  it("safe-stops without a session id instead of returning an unrestricted turn", () => {
    const guard = new McpValidationLoopGuard();
    const state = fail(guard, { sessionId: undefined });
    expect(state.status).toBe("unavailable");
    expect(state.consecutiveFailures).toBe(0);
    expect(state.stop?.summary).toContain("accounting unavailable");
    expect(state.stop?.summary).toContain(
      "stopped to prevent repeated failures",
    );
    expect(guard.size).toBe(0);
  });

  it("escalates through five repeated failures and stops at the budget", () => {
    const guard = new McpValidationLoopGuard();
    const states = [1, 2, 3, 4, 5].map((n) =>
      fail(guard, {
        code: n % 2 ? "TOOL_NOT_FOUND" : "RESOURCE_NOT_FOUND",
        toolName: `tool_${n}`,
        signature: `code:failure-${n}`,
        eventId: `event-${n}`,
      }),
    );
    expect(states[0].stop).toBeUndefined();
    expect(states[2].escalation).toContain("consecutive MCP failure 3");
    expect(states[3].escalation).toContain("consecutive MCP failure 4");
    expect(states[4].stop?.consecutiveFailures).toBe(5);
    expect(states[4].stop?.failureSequence).toHaveLength(5);
  });

  it("normalizes loop identity: identifier verbatim, unsafe hashed, missing bucketed", () => {
    const guard = new McpValidationLoopGuard();
    const unsafe = fail(guard, {
      serverId: "server with spaces and secret!",
      toolName: "tool/with/slashes",
      eventId: "unsafe-1",
    });
    expect(unsafe.failureSequence[0]).toMatch(
      /^RESOURCE_NOT_FOUND \(unknown-[0-9a-f]{12}\)$/,
    );
    expect(JSON.stringify(unsafe)).not.toContain("secret");
    const missing = fail(guard, {
      serverId: "",
      toolName: "",
      signature: "code:missing",
      eventId: "missing-1",
    });
    expect(missing.failureSequence.at(-1)).toContain("(unknown-tool)");
    expect(mcpLoopBudgetExhausted("s1", "unknown-server", guard)).toBe(false);
    expect(guard.consecutiveCount("s1", "unknown-server")).toBe(1);
    const verbatim = fail(guard, { eventId: "verbatim-1" });
    expect(verbatim.failureSequence.at(-1)).toContain("(create_new_diagram)");
  });

  it("eventId delivery is idempotent, distinct parallel events count, late duplicate cannot un-stop", async () => {
    const guard = new McpValidationLoopGuard();
    const first = fail(guard, { eventId: "same-event" });
    const duplicate = fail(guard, { eventId: "same-event" });
    expect(duplicate).toEqual(first);
    expect(guard.consecutiveCount("s1", "draw")).toBe(1);
    const parallel = await Promise.all(
      ["p1", "p2", "p3"].map(async (eventId, i) =>
        fail(guard, {
          eventId,
          toolName: `parallel_${i}`,
          signature: `code:parallel-${i}`,
        }),
      ),
    );
    expect(parallel.map((state) => state.consecutiveFailures)).toEqual([
      2, 3, 4,
    ]);
    const stopped = fail(guard, {
      eventId: "stop-event",
      toolName: "parallel_3",
      signature: "code:parallel-3",
    });
    expect(stopped.stop).toBeDefined();
    const late = fail(guard, { eventId: "same-event" });
    expect(late).toEqual(first);
    const lateStop = fail(guard, { eventId: "stop-event" });
    expect(lateStop.stop?.summary).toBe(stopped.stop?.summary);
    expect(guard.consecutiveCount("s1", "draw")).toBe(5);
  });

  it("enforces the unchanged-retry allowance by failure class", () => {
    const guard = new McpValidationLoopGuard();
    // maxAttempts 0: one failure, identical retry blocked.
    guard.recordFailure("s1", "draw", "tool_a", "sig", "hash-a", 0);
    expect(guard.blockedIdentical("s1", "draw", "tool_a", "hash-a")).toBe(true);
    expect(guard.blockedIdentical("s1", "draw", "tool_a", "hash-b")).toBe(
      false,
    );
    // maxAttempts 2: two unchanged retries allowed, then blocked.
    guard.recordFailure("s1", "draw", "tool_b", "sig", "hash-b", 2);
    guard.recordFailure("s1", "draw", "tool_b", "sig", "hash-b", 2);
    expect(guard.blockedIdentical("s1", "draw", "tool_b", "hash-b")).toBe(
      false,
    );
    guard.recordFailure("s1", "draw", "tool_b", "sig", "hash-b", 2);
    expect(guard.blockedIdentical("s1", "draw", "tool_b", "hash-b")).toBe(true);
  });
});
