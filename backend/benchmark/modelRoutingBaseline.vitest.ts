import { describe, expect, it } from "vitest";

import {
  BENCHMARK_TASKS,
  MODEL_ROUTING_BENCHMARK_VERSION,
  runModelRoutingBenchmark,
} from "./modelRoutingBaseline";

describe("model routing baseline benchmark (issue #14)", () => {
  it("routed selection has no task-success regression vs single-model baseline", () => {
    const report = runModelRoutingBenchmark();
    // Deterministic offline selection benchmark only. It measures
    // eligibility of the selected model and routing decision time,
    // not live model answer quality or latency.
    expect(report.version).toBe(MODEL_ROUTING_BENCHMARK_VERSION);
    expect(report.taskCount).toBe(BENCHMARK_TASKS.length);
    expect(report.regressions).toEqual([]);
    expect(report.routedSuccess).toBeGreaterThanOrEqual(report.baselineSuccess);
    // Measured fixture outcome: baseline succeeds on simple, tool,
    // and cost-capped tasks. Routed also succeeds on vision, large
    // context, and complex tool-vision. Impossible context fails
    // both sides and is reported, not hidden.
    expect(report.baselineSuccess).toBe(3);
    expect(report.routedSuccess).toBe(6);
    expect(report.routingValidationFailures).toHaveLength(1);
    expect(report.routingValidationFailures[0]).toContain("impossible-context");
  });

  it("reports tokens, estimated cost, and decision latency per side", () => {
    const report = runModelRoutingBenchmark();
    for (const task of report.tasks) {
      expect(task.routed.inputTokens).toBeGreaterThan(0);
      expect(task.routed.outputTokens).toBeGreaterThan(0);
      expect(task.baseline.inputTokens).toBe(task.routed.inputTokens);
      expect(task.baseline.outputTokens).toBe(task.routed.outputTokens);
      expect(task.routed.decisionLatencyMs).toBeGreaterThanOrEqual(0);
      expect(task.baseline.decisionLatencyMs).toBeGreaterThanOrEqual(0);
    }
    expect(report.medianDecisionLatencyMs.routed).toBeGreaterThanOrEqual(0);
    expect(report.totalEstimatedCost.routed).toBeGreaterThanOrEqual(0);
    const byId = Object.fromEntries(
      report.tasks.map((task) => [task.taskId, task]),
    );
    expect(byId["vision-task"].routed.modelId).toBe("strong-ssh");
    expect(byId["vision-task"].baseline.success).toBe(false);
    expect(byId["cost-capped-strong"].routed.modelId).toBe("strong-ssh");
    expect(byId["simple-text"].routed.modelId).toBe("fast-local");
  });

  it("selection results are deterministic across runs", () => {
    const strip = (report: ReturnType<typeof runModelRoutingBenchmark>) =>
      report.tasks.map((task) => ({
        taskId: task.taskId,
        baseline: { ...task.baseline, decisionLatencyMs: 0 },
        routed: { ...task.routed, decisionLatencyMs: 0 },
      }));
    expect(strip(runModelRoutingBenchmark())).toEqual(
      strip(runModelRoutingBenchmark()),
    );
  });
});
