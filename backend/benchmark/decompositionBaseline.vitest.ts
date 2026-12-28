import { describe, expect, it } from "vitest";

import {
  DECOMPOSITION_BENCHMARK_TASKS,
  runDecompositionBenchmark,
} from "./decompositionBaseline";

describe("decomposition baseline benchmark", () => {
  it("measures success, latency, tokens, context, and repair turns", async () => {
    const report = await runDecompositionBenchmark();
    expect(report.version).toBe(1);
    expect(report.rows).toHaveLength(DECOMPOSITION_BENCHMARK_TASKS.length);
    // Blocked dependency task is partial by design, not a regression:
    // baseline also fails it. Repair task succeeds decomposed only.
    expect(report.decomposedSuccesses).toBe(3);
    expect(report.baselineSuccesses).toBe(2);
    expect(report.regressions).toEqual([]);
    for (const row of report.rows) {
      expect(row.decomposedLatencyMs).toBeGreaterThan(0);
      expect(row.parentTokens).toBeGreaterThan(0);
      expect(row.workerTokens).toBeGreaterThan(0);
      expect(row.contextTokens).toBeGreaterThan(0);
      expect(row.workersStarted).toBeGreaterThan(0);
    }
    const repair = report.rows.find((row) => row.taskId === "repair-once");
    expect(repair?.repairTurns).toBe(1);
    expect(repair?.decomposedSuccess).toBe(true);
    const blocked = report.rows.find(
      (row) => row.taskId === "blocked-dependency",
    );
    expect(blocked?.decomposedSuccess).toBe(false);
    expect(blocked?.baselineSuccess).toBe(false);
  });
});
