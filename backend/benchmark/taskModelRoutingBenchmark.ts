import {
  CloudApprovalRequest,
  routeModel,
  RoutableModel,
  RoutingRequirements,
} from "@continuedev/shared/llm/modelRouter";

/** Fixed task suite for comparing parent-only and per-task model assignment. */
export const TASK_MODEL_ROUTING_BENCHMARK_VERSION = 1;

export interface TaskRoutingBenchmarkCase {
  id: string;
  prompt: string;
  requirements: RoutingRequirements;
}

export const TASK_MODEL_ROUTING_BENCHMARK_CASES: TaskRoutingBenchmarkCase[] = [
  {
    id: "small-read",
    prompt:
      "Inspect a small, well-scoped area and return verified file evidence.",
    requirements: {
      estimatedInputTokens: 1200,
      outputReserveTokens: 600,
      requiresTools: true,
      taskType: "simple",
      risk: "low",
    },
  },
  {
    id: "standard-investigation",
    prompt:
      "Trace a cross-module execution path and verify the relevant call sites.",
    requirements: {
      estimatedInputTokens: 12000,
      outputReserveTokens: 2000,
      requiresTools: true,
      taskType: "standard",
      risk: "normal",
    },
  },
  {
    id: "deep-architecture",
    prompt:
      "Investigate a high-risk architectural change with a large dependency packet.",
    requirements: {
      estimatedInputTokens: 60000,
      outputReserveTokens: 8000,
      requiresTools: true,
      taskType: "complex",
      risk: "high",
    },
  },
  {
    id: "visual-investigation",
    prompt:
      "Inspect a screenshot and correlate the visible state with implementation evidence.",
    requirements: {
      estimatedInputTokens: 18000,
      outputReserveTokens: 4000,
      requiresTools: true,
      requiresVision: true,
      taskType: "complex",
      risk: "high",
    },
  },
];

export interface TaskRoutingBenchmarkExecution {
  success: boolean;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  /** Undefined means the provider did not report cost; it is not zero. */
  costUsd?: number;
  failure?: string;
}

export interface TaskRoutingBenchmarkExecutor {
  execute(input: {
    task: TaskRoutingBenchmarkCase;
    model: RoutableModel;
    mode: "parent-only" | "per-task";
  }): Promise<TaskRoutingBenchmarkExecution>;
}

export type TaskRoutingApproval = (
  request: CloudApprovalRequest,
) => Promise<boolean>;

export interface TaskRoutingBenchmarkSide extends TaskRoutingBenchmarkExecution {
  modelId?: string;
  status: "completed" | "failed" | "blocked";
}

export interface TaskRoutingBenchmarkRow {
  taskId: string;
  parentOnly: TaskRoutingBenchmarkSide;
  perTask: TaskRoutingBenchmarkSide;
}

export interface TaskRoutingBenchmarkReport {
  version: 1;
  parentModelId: string;
  taskCount: number;
  rows: TaskRoutingBenchmarkRow[];
  parentOnlySuccesses: number;
  perTaskSuccesses: number;
  successRegressions: string[];
  parentOnlyTotals: {
    latencyMs: number;
    inputTokens: number;
    outputTokens: number;
    knownCostUsd: number;
    unknownCostTasks: number;
  };
  perTaskTotals: {
    latencyMs: number;
    inputTokens: number;
    outputTokens: number;
    knownCostUsd: number;
    unknownCostTasks: number;
  };
}

function boundedMetric(value: number, maximum: number): number {
  return Number.isFinite(value) && value >= 0 ? Math.min(value, maximum) : 0;
}

function aggregate(
  sides: TaskRoutingBenchmarkSide[],
): TaskRoutingBenchmarkReport["parentOnlyTotals"] {
  return sides.reduce(
    (total, side) => ({
      latencyMs: total.latencyMs + boundedMetric(side.latencyMs, 86_400_000),
      inputTokens:
        total.inputTokens + boundedMetric(side.inputTokens, 10_000_000),
      outputTokens:
        total.outputTokens + boundedMetric(side.outputTokens, 10_000_000),
      knownCostUsd:
        total.knownCostUsd +
        (side.costUsd === undefined
          ? 0
          : boundedMetric(side.costUsd, 1_000_000)),
      unknownCostTasks:
        total.unknownCostTasks + (side.costUsd === undefined ? 1 : 0),
    }),
    {
      latencyMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      knownCostUsd: 0,
      unknownCostTasks: 0,
    },
  );
}

async function executeSide(
  task: TaskRoutingBenchmarkCase,
  model: RoutableModel | undefined,
  mode: "parent-only" | "per-task",
  executor: TaskRoutingBenchmarkExecutor,
  statusWhenMissing: "failed" | "blocked" = "blocked",
): Promise<TaskRoutingBenchmarkSide> {
  if (!model) {
    return {
      status: statusWhenMissing,
      success: false,
      latencyMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      failure: "No eligible model was selected.",
    };
  }
  try {
    const result = await executor.execute({ task, model, mode });
    return {
      ...result,
      modelId: model.id,
      status: result.success ? "completed" : "failed",
      latencyMs: boundedMetric(result.latencyMs, 86_400_000),
      inputTokens: boundedMetric(result.inputTokens, 10_000_000),
      outputTokens: boundedMetric(result.outputTokens, 10_000_000),
      ...(result.costUsd !== undefined
        ? { costUsd: boundedMetric(result.costUsd, 1_000_000) }
        : {}),
    };
  } catch (error) {
    return {
      modelId: model.id,
      status: "failed",
      success: false,
      latencyMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      failure: (error instanceof Error ? error.message : String(error)).slice(
        0,
        512,
      ),
    };
  }
}

/**
 * Execute the same fixed tasks twice: first with the historical parent
 * model for every task, then with the shared capability router assigning
 * a model per task. The executor supplies actual outcome and usage data
 * from the provider adapter, allowing the benchmark to measure real
 * task success, latency, token usage, and reported cost.
 *
 * Remote/cloud candidates are never auto-approved. If approval is absent
 * or denied, the router retries with approval denied and may select an
 * eligible local/SSH fallback; otherwise that task is reported blocked.
 */
export async function runTaskModelRoutingBenchmark(input: {
  models: RoutableModel[];
  parentModelId: string;
  executor: TaskRoutingBenchmarkExecutor;
  approval?: TaskRoutingApproval;
  tasks?: TaskRoutingBenchmarkCase[];
}): Promise<TaskRoutingBenchmarkReport> {
  const parent = input.models.find((model) => model.id === input.parentModelId);
  const tasks = input.tasks ?? TASK_MODEL_ROUTING_BENCHMARK_CASES;
  const rows: TaskRoutingBenchmarkRow[] = [];

  for (const task of tasks) {
    const parentOnly = await executeSide(
      task,
      parent,
      "parent-only",
      input.executor,
    );

    let decision = routeModel({
      enabled: true,
      models: input.models,
      defaultModelId: input.parentModelId,
      requirements: task.requirements,
    });

    if (decision.status === "approval-required" && decision.approvalRequest) {
      let approved = false;
      try {
        approved = (await input.approval?.(decision.approvalRequest)) === true;
      } catch {
        approved = false;
      }
      if (approved && decision.modelId) {
        decision = routeModel({
          enabled: true,
          models: input.models,
          pinnedModelId: decision.modelId,
          defaultModelId: input.parentModelId,
          requirements: {
            ...task.requirements,
            cloudApproval: "approved",
          },
        });
      } else {
        decision = routeModel({
          enabled: true,
          models: input.models,
          defaultModelId: input.parentModelId,
          requirements: {
            ...task.requirements,
            cloudApproval: "denied",
          },
        });
      }
    }

    const selected =
      decision.status === "selected"
        ? input.models.find((model) => model.id === decision.modelId)
        : undefined;
    const perTask = selected
      ? await executeSide(task, selected, "per-task", input.executor)
      : {
          status: "blocked" as const,
          success: false,
          latencyMs: 0,
          inputTokens: 0,
          outputTokens: 0,
          failure: decision.reason.slice(0, 512),
        };

    rows.push({ taskId: task.id, parentOnly, perTask });
  }

  const parentSides = rows.map((row) => row.parentOnly);
  const routedSides = rows.map((row) => row.perTask);
  return {
    version: TASK_MODEL_ROUTING_BENCHMARK_VERSION,
    parentModelId: input.parentModelId,
    taskCount: rows.length,
    rows,
    parentOnlySuccesses: parentSides.filter((side) => side.success).length,
    perTaskSuccesses: routedSides.filter((side) => side.success).length,
    successRegressions: rows
      .filter((row) => row.parentOnly.success && !row.perTask.success)
      .map((row) => row.taskId),
    parentOnlyTotals: aggregate(parentSides),
    perTaskTotals: aggregate(routedSides),
  };
}
