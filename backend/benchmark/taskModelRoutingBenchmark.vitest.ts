import { describe, expect, it } from "vitest";

import type { RoutableModel } from "@continuedev/shared/llm/modelRouter";
import {
  runTaskModelRoutingBenchmark,
  TASK_MODEL_ROUTING_BENCHMARK_CASES,
} from "./taskModelRoutingBenchmark";

const models: RoutableModel[] = [
  {
    id: "parent-balanced",
    tier: "balanced",
    origin: "local",
    contextLength: 32768,
    capabilities: { toolUse: true, imageInput: false },
    healthy: true,
  },
  {
    id: "fast-local",
    tier: "fast",
    origin: "local",
    contextLength: 8192,
    capabilities: { toolUse: true, imageInput: false },
    healthy: true,
  },
  {
    id: "strong-ssh",
    tier: "strong",
    origin: "ssh",
    contextLength: 131072,
    capabilities: { toolUse: true, imageInput: true },
    healthy: true,
  },
];

function executionFixture(input: {
  task: (typeof TASK_MODEL_ROUTING_BENCHMARK_CASES)[number];
  model: RoutableModel;
}) {
  const { task, model } = input;
  const requirements = task.requirements;
  const success =
    model.healthy === true &&
    (!requirements.requiresTools || model.capabilities?.toolUse === true) &&
    (!requirements.requiresVision || model.capabilities?.imageInput === true) &&
    (model.contextLength ?? 0) >=
      requirements.estimatedInputTokens + requirements.outputReserveTokens;
  return {
    success,
    latencyMs: model.tier === "fast" ? 80 : model.tier === "strong" ? 260 : 170,
    inputTokens: requirements.estimatedInputTokens,
    outputTokens: requirements.outputReserveTokens,
    costUsd: model.origin === "ssh" ? 0.0008 : 0.0002,
    failure: success
      ? undefined
      : "model failed task capability or context checks",
  };
}

describe("task model routing benchmark", () => {
  it("compares parent-only and per-task execution using success, latency, tokens and cost", async () => {
    const report = await runTaskModelRoutingBenchmark({
      models,
      parentModelId: "parent-balanced",
      executor: {
        execute: async ({ task, model }) => executionFixture({ task, model }),
      },
    });

    expect(report.version).toBe(1);
    expect(report.taskCount).toBe(TASK_MODEL_ROUTING_BENCHMARK_CASES.length);
    expect(report.parentOnlySuccesses).toBe(2);
    expect(report.perTaskSuccesses).toBe(4);
    expect(report.successRegressions).toEqual([]);

    const visual = report.rows.find(
      (row) => row.taskId === "visual-investigation",
    );
    expect(visual?.parentOnly.success).toBe(false);
    expect(visual?.perTask.success).toBe(true);
    expect(visual?.perTask.modelId).toBe("strong-ssh");

    expect(report.perTaskTotals.latencyMs).toBeGreaterThan(0);
    expect(report.perTaskTotals.inputTokens).toBeGreaterThan(0);
    expect(report.perTaskTotals.outputTokens).toBeGreaterThan(0);
    expect(report.perTaskTotals.knownCostUsd).toBeGreaterThan(0);
    expect(report.perTaskTotals.unknownCostTasks).toBe(0);
    expect(report.parentOnlyTotals.knownCostUsd).toBeGreaterThan(0);
  });

  it("keeps unavailable model cost unknown rather than reporting zero", async () => {
    const report = await runTaskModelRoutingBenchmark({
      models,
      parentModelId: "parent-balanced",
      tasks: [TASK_MODEL_ROUTING_BENCHMARK_CASES[0]],
      executor: {
        execute: async ({ task, model }) => ({
          ...executionFixture({ task, model }),
          costUsd: undefined,
        }),
      },
    });

    expect(report.parentOnlyTotals.knownCostUsd).toBe(0);
    expect(report.parentOnlyTotals.unknownCostTasks).toBe(1);
    expect(report.perTaskTotals.unknownCostTasks).toBe(1);
  });

  it("requires approval for remote self-hosted models and falls back on denial", async () => {
    const remote: RoutableModel = {
      id: "remote-self-hosted",
      tier: "strong",
      origin: "remote",
      contextLength: 131072,
      capabilities: { toolUse: true, imageInput: true },
      healthy: true,
    };
    const local: RoutableModel = {
      ...models[0],
      id: "local-fallback",
      tier: "fast",
      contextLength: 131072,
      capabilities: { toolUse: true, imageInput: true },
    };
    const requests: string[] = [];
    const task = TASK_MODEL_ROUTING_BENCHMARK_CASES.find(
      (entry) => entry.id === "deep-architecture",
    )!;

    const report = await runTaskModelRoutingBenchmark({
      models: [remote, local],
      parentModelId: local.id,
      tasks: [task],
      approval: async (request) => {
        requests.push(
          `${request.modelId}|${request.origin}|${request.costClass}`,
        );
        return false;
      },
      executor: {
        execute: async ({ task: currentTask, model }) =>
          executionFixture({ task: currentTask, model }),
      },
    });

    expect(requests).toEqual(["remote-self-hosted|remote|unknown"]);
    expect(report.rows[0].perTask.modelId).toBe("local-fallback");
    expect(report.rows[0].perTask.status).toBe("completed");
    expect(report.rows[0].perTask.success).toBe(true);
  });

  it("blocks cloud/remote execution when approval is required but no approver is supplied", async () => {
    const remote: RoutableModel = {
      id: "remote",
      tier: "strong",
      origin: "remote",
      contextLength: 131072,
      capabilities: { toolUse: true, imageInput: true },
      healthy: true,
    };
    const task = TASK_MODEL_ROUTING_BENCHMARK_CASES.find(
      (entry) => entry.id === "visual-investigation",
    )!;

    const report = await runTaskModelRoutingBenchmark({
      models: [remote],
      parentModelId: "remote",
      tasks: [task],
      executor: {
        execute: async ({ task: currentTask, model }) =>
          executionFixture({ task: currentTask, model }),
      },
    });

    expect(report.rows[0].perTask.status).toBe("blocked");
    expect(report.rows[0].perTask.success).toBe(false);
    expect(report.rows[0].perTask.failure).toContain("approval");
  });
});
