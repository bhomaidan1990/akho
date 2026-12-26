import {
  routeModel,
  RoutableModel,
  RoutingRequirements,
} from "@continuedev/shared/llm/modelRouter";

/**
 * Fixed, versioned selection benchmark for model routing (issue
 * #14). Deterministic and offline: it measures routed selection
 * against the single-model baseline (routing disabled, configured
 * default model) over the same task set and the same model
 * inventory. Selection success means the chosen model is eligible
 * for the task hard requirements. It does not run live models, so
 * it makes no claim about answer quality or model latency. The
 * only latency measured is routing decision time.
 */
export const MODEL_ROUTING_BENCHMARK_VERSION = 1;

export const BENCHMARK_BASELINE_MODEL_ID = "balanced-local";

export const BENCHMARK_INVENTORY: RoutableModel[] = [
  {
    id: "fast-local",
    tier: "fast",
    origin: "local",
    contextLength: 8192,
    capabilities: { toolUse: false, imageInput: false },
    healthy: true,
  },
  {
    id: BENCHMARK_BASELINE_MODEL_ID,
    tier: "balanced",
    origin: "local",
    contextLength: 32768,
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
  {
    id: "strong-cloud",
    tier: "strong",
    origin: "cloud",
    contextLength: 200000,
    capabilities: { toolUse: true, imageInput: true },
    pricing: {
      inputPerMillion: 3,
      outputPerMillion: 15,
      source: "benchmark-fixture",
      asOf: "2026-01-01",
    },
    healthy: true,
  },
];

export interface BenchmarkTask {
  id: string;
  requirements: RoutingRequirements;
}

export const BENCHMARK_TASKS: BenchmarkTask[] = [
  {
    id: "simple-text",
    requirements: {
      estimatedInputTokens: 500,
      outputReserveTokens: 500,
      taskType: "simple",
      risk: "low",
    },
  },
  {
    id: "tool-task",
    requirements: {
      estimatedInputTokens: 2000,
      outputReserveTokens: 1000,
      requiresTools: true,
      taskType: "standard",
    },
  },
  {
    id: "vision-task",
    requirements: {
      estimatedInputTokens: 3000,
      outputReserveTokens: 1000,
      requiresVision: true,
    },
  },
  {
    id: "large-context",
    requirements: {
      estimatedInputTokens: 60000,
      outputReserveTokens: 8000,
      taskType: "complex",
    },
  },
  {
    id: "complex-tool-vision",
    requirements: {
      estimatedInputTokens: 20000,
      outputReserveTokens: 4000,
      requiresTools: true,
      requiresVision: true,
      taskType: "complex",
      risk: "high",
    },
  },
  {
    id: "cost-capped-strong",
    requirements: {
      estimatedInputTokens: 10000,
      outputReserveTokens: 2000,
      requiresTools: true,
      preferredTier: "strong",
      maxCost: 0.001,
    },
  },
  {
    id: "impossible-context",
    requirements: {
      estimatedInputTokens: 500000,
      outputReserveTokens: 10000,
    },
  },
];

export interface BenchmarkSideResult {
  modelId?: string;
  status: string;
  /** Selected model is eligible for the task hard requirements. */
  success: boolean;
  decisionLatencyMs: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCost?: number;
  failure?: string;
}

export interface BenchmarkTaskResult {
  taskId: string;
  baseline: BenchmarkSideResult;
  routed: BenchmarkSideResult;
}

export interface ModelRoutingBenchmarkReport {
  version: number;
  baselineModelId: string;
  inventoryIds: string[];
  tasks: BenchmarkTaskResult[];
  baselineSuccess: number;
  routedSuccess: number;
  taskCount: number;
  /** Tasks where baseline succeeded and routed failed. Must be empty. */
  regressions: string[];
  routingValidationFailures: string[];
  totalEstimatedCost: { baseline: number; routed: number };
  medianDecisionLatencyMs: { baseline: number; routed: number };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
}

function runSide(task: BenchmarkTask, routed: boolean): BenchmarkSideResult {
  const requirements: RoutingRequirements = {
    ...task.requirements,
    cloudApproval: "approved",
  };
  const start = performance.now();
  const decision = routeModel({
    enabled: routed,
    models: BENCHMARK_INVENTORY,
    defaultModelId: BENCHMARK_BASELINE_MODEL_ID,
    requirements,
  });
  const decisionLatencyMs = performance.now() - start;
  // Eligibility of the chosen model, checked through the same hard
  // filters by validating it as a pinned selection. The baseline
  // path selects its default without validation, so an ineligible
  // baseline choice is a selection failure, not a success.
  const eligible =
    decision.status === "selected" &&
    decision.modelId !== undefined &&
    routeModel({
      enabled: true,
      models: BENCHMARK_INVENTORY,
      pinnedModelId: decision.modelId,
      requirements,
    }).status === "selected";
  return {
    modelId: decision.modelId,
    status: decision.status,
    success: eligible,
    decisionLatencyMs,
    inputTokens: task.requirements.estimatedInputTokens,
    outputTokens: task.requirements.outputReserveTokens,
    estimatedCost: decision.estimatedCost,
    failure: eligible
      ? undefined
      : decision.status === "selected"
        ? `selected model ${decision.modelId} is ineligible for task requirements`
        : decision.reason,
  };
}

export function runModelRoutingBenchmark(): ModelRoutingBenchmarkReport {
  const tasks = BENCHMARK_TASKS.map((task) => ({
    taskId: task.id,
    baseline: runSide(task, false),
    routed: runSide(task, true),
  }));
  const sumCost = (side: "baseline" | "routed") =>
    tasks.reduce((sum, task) => sum + (task[side].estimatedCost ?? 0), 0);
  return {
    version: MODEL_ROUTING_BENCHMARK_VERSION,
    baselineModelId: BENCHMARK_BASELINE_MODEL_ID,
    inventoryIds: BENCHMARK_INVENTORY.map((model) => model.id),
    tasks,
    baselineSuccess: tasks.filter((task) => task.baseline.success).length,
    routedSuccess: tasks.filter((task) => task.routed.success).length,
    taskCount: tasks.length,
    regressions: tasks
      .filter((task) => task.baseline.success && !task.routed.success)
      .map((task) => task.taskId),
    routingValidationFailures: tasks
      .filter((task) => !task.routed.success)
      .map(
        (task) =>
          `${task.taskId}: ${task.routed.failure ?? task.routed.status}`,
      ),
    totalEstimatedCost: {
      baseline: sumCost("baseline"),
      routed: sumCost("routed"),
    },
    medianDecisionLatencyMs: {
      baseline: median(tasks.map((task) => task.baseline.decisionLatencyMs)),
      routed: median(tasks.map((task) => task.routed.decisionLatencyMs)),
    },
  };
}
