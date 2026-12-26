import { describe, expect, it, vi } from "vitest";

import { planDecomposition } from "./decompositionPlanner";

const complexSignals = {
  taskType: "complex" as const,
  scopeFiles: 30,
  contextTokens: 80000,
  contextLimit: 100000,
  independentAreas: 3,
  acceptanceCriteria: 4,
  risk: "normal" as const,
};

const task = (id: string, dependencies: string[] = []) => ({
  id,
  objective: `Investigate ${id}`,
  acceptanceCriteria: [`${id} answered`],
  dependencies,
  requiredReadCapabilities: ["read_file"],
  risk: "low",
  budget: { contextTokens: 5000, toolCalls: 5, timeSeconds: 60 },
});

const validPlan = {
  schemaVersion: 1,
  objective: "Understand the system",
  subtasks: [task("b", ["a"]), task("a")],
};

describe("planDecomposition", () => {
  it("flag off bypasses without calling the planner", async () => {
    const planner = vi.fn(async () => validPlan);
    const result = await planDecomposition({
      enabled: false,
      signals: complexSignals,
      planner,
    });
    expect(result.mode).toBe("single-agent");
    expect(planner).not.toHaveBeenCalled();
    expect(result.workersStarted).toBe(0);
  });

  it("simple task bypasses without calling the planner", async () => {
    const planner = vi.fn(async () => validPlan);
    const result = await planDecomposition({
      enabled: true,
      signals: {
        taskType: "simple",
        scopeFiles: 100,
        independentAreas: 1,
        acceptanceCriteria: 1,
        risk: "low",
      },
      planner,
    });
    expect(result.mode).toBe("single-agent");
    expect(planner).not.toHaveBeenCalled();
    expect(result.notice).toContain("single-agent");
  });

  it("valid plan decomposes in sequential order, zero workers started", async () => {
    const notices: string[] = [];
    const result = await planDecomposition({
      enabled: true,
      signals: complexSignals,
      planner: async () => JSON.stringify(validPlan),
      onNotice: (notice) => notices.push(notice),
    });
    expect(result.mode).toBe("decomposed");
    expect(result.order).toEqual(["a", "b"]);
    expect(result.workersStarted).toBe(0);
    expect(notices).toHaveLength(1);
  });

  it("one bounded repair can fix malformed output", async () => {
    const planner = vi
      .fn()
      .mockResolvedValueOnce("{not json")
      .mockResolvedValueOnce(validPlan);
    const result = await planDecomposition({
      enabled: true,
      signals: complexSignals,
      planner,
    });
    expect(result.mode).toBe("decomposed");
    expect(result.repairAttempted).toBe(true);
    expect(planner).toHaveBeenCalledTimes(2);
    expect(planner.mock.calls[1][0].errors.length).toBeGreaterThan(0);
  });

  it("invalid after repair falls back visibly, zero workers", async () => {
    const notices: string[] = [];
    const planner = vi.fn(async () => ({
      schemaVersion: 1,
      objective: "x",
      subtasks: [task("a", ["b"]), task("b", ["a"])],
    }));
    const result = await planDecomposition({
      enabled: true,
      signals: complexSignals,
      planner,
      onNotice: (notice) => notices.push(notice),
    });
    expect(result.mode).toBe("single-agent");
    expect(result.workersStarted).toBe(0);
    expect(planner).toHaveBeenCalledTimes(2);
    expect(result.notice).toContain("falling back");
    expect(result.notice).toContain("No workers started");
    expect(notices).toEqual([result.notice]);
  });

  it("planner failure and unavailability fall back, never throw", async () => {
    const throwing = await planDecomposition({
      enabled: true,
      signals: complexSignals,
      planner: async () => {
        throw new Error("model down");
      },
    });
    expect(throwing.mode).toBe("single-agent");
    expect(throwing.notice).toContain("unavailable");

    const empty = await planDecomposition({
      enabled: true,
      signals: complexSignals,
      planner: async () => null,
    });
    expect(empty.mode).toBe("single-agent");
    expect(empty.workersStarted).toBe(0);
  });

  it("capability escalation in planner output is rejected", async () => {
    const escalated = {
      ...validPlan,
      subtasks: [
        { ...task("a"), requiredReadCapabilities: ["edit_file"] },
        task("b"),
      ],
    };
    const result = await planDecomposition({
      enabled: true,
      signals: complexSignals,
      planner: async () => escalated,
    });
    expect(result.mode).toBe("single-agent");
    expect(result.workersStarted).toBe(0);
  });
});
