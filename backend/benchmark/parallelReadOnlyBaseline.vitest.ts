import { describe, expect, it } from "vitest";

import {
  PARALLEL_BENCHMARK_CAPACITY,
  PARALLEL_BENCHMARK_TASKS,
  runParallelReadOnlyBenchmark,
} from "./parallelReadOnlyBaseline";

describe("parallel read-only benchmark (issue #23)", () => {
  it("parallel improves eligible latency with no success, cost, or reliability regression", async () => {
    const report = await runParallelReadOnlyBenchmark();
    console.log(JSON.stringify(report));
    expect(report.version).toBe(1);
    expect(report.capacity).toBe(PARALLEL_BENCHMARK_CAPACITY);
    expect(report.rows).toHaveLength(PARALLEL_BENCHMARK_TASKS.length);
    expect(report.regressions).toEqual([]);
    expect(report.parallelSuccesses).toBe(report.serialSuccesses);
    for (const row of report.rows) {
      expect(row.parallel.tokens).toBe(row.serial.tokens);
      expect(row.parallel.costUsd).toBeCloseTo(row.serial.costUsd);
      expect(row.parallel.failures).toBe(row.serial.failures);
      expect(row.serial.maxConcurrency).toBe(1);
      expect(row.parallel.maxConcurrency).toBeLessThanOrEqual(
        PARALLEL_BENCHMARK_CAPACITY,
      );
      expect(row.parallel.utilization).toBeGreaterThan(0);
      expect(row.parallel.utilization).toBeLessThanOrEqual(1);
      if (row.eligible) {
        expect(row.parallel.wallMs).toBeLessThan(row.serial.wallMs);
        expect(row.parallel.maxConcurrency).toBeGreaterThan(1);
      }
    }
    const chain = report.rows.find((row) => row.taskId === "dependency-chain");
    expect(chain?.parallel.maxConcurrency).toBe(1);
    const blocked = report.rows.find(
      (row) => row.taskId === "blocked-independent",
    );
    expect(blocked?.serial.success).toBe(false);
    expect(blocked?.parallel.success).toBe(false);
    expect(blocked?.parallel.failures).toBe(1);
  });
});
