import { resolveCapacity } from "@continuedev/shared/subagents/capacityTelemetry";
import {
  DecompositionPlan,
  validateDecompositionPlan,
} from "@continuedev/shared/subagents/decompositionPlan";
import { WorkerResult } from "@continuedev/shared/subagents/workerResult";

import {
  executeSequentialPlan,
  SubtaskRunner,
} from "../subagents/sequentialExecutor";

/**
 * Fixed serial vs parallel read-only benchmark (issue #23).
 *
 * Deterministic and offline: the same fixed plans, fixture model
 * usage, and fixture workspace evidence run through the real
 * executor twice, once serially (no admission, the safe-default
 * flag-off path) and once with trusted capacity three admission.
 * Fixture workers really wait, so wall time and observed
 * concurrency are measured, not asserted. No live model runs, so
 * no answer-quality or model-latency claim.
 */
export const PARALLEL_READONLY_BENCHMARK_VERSION = 1;
export const PARALLEL_BENCHMARK_CAPACITY = 3;

function subtask(
  id: string,
  dependencies: string[] = [],
): DecompositionPlan["subtasks"][number] {
  return {
    id,
    objective: `Investigate ${id}`,
    acceptanceCriteria: [`Evidence for ${id}`],
    dependencies,
    requiredReadCapabilities: ["grep_search", "read_file"],
    risk: "low",
    budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
    status: "pending",
    mode: "read-only",
    kind: "read",
    writeCapabilities: [],
    requiresVision: false,
  };
}

export interface ParallelBenchmarkTask {
  id: string;
  plan: DecompositionPlan;
  blockedSubtaskIds?: string[];
  /** Independent work exists, so parallel latency should improve. */
  eligible: boolean;
}

export const PARALLEL_BENCHMARK_TASKS: ParallelBenchmarkTask[] = [
  {
    id: "four-independent",
    plan: {
      schemaVersion: 1,
      objective: "Trace four areas",
      subtasks: [subtask("a"), subtask("b"), subtask("c"), subtask("d")],
    },
    eligible: true,
  },
  {
    id: "dependency-chain",
    plan: {
      schemaVersion: 1,
      objective: "Trace chain",
      subtasks: [subtask("a"), subtask("b", ["a"]), subtask("c", ["b"])],
    },
    eligible: false,
  },
  {
    id: "mixed-dag",
    plan: {
      schemaVersion: 1,
      objective: "Trace mixed graph",
      subtasks: [
        subtask("a"),
        subtask("b"),
        subtask("c", ["a", "b"]),
        subtask("d"),
      ],
    },
    eligible: true,
  },
  {
    id: "blocked-independent",
    plan: {
      schemaVersion: 1,
      objective: "Trace with blocker",
      subtasks: [subtask("a"), subtask("b"), subtask("c")],
    },
    blockedSubtaskIds: ["a"],
    eligible: true,
  },
];

const FIXTURE_WALL_MS = 30;
const FIXTURE_TOKENS = 350;
const FIXTURE_CONTEXT = 900;
const FIXTURE_COST_USD = 0.0035;

function fixtureResult(id: string): WorkerResult {
  return {
    schemaVersion: 1,
    status: "completed",
    summary: `Evidence for ${id}`,
    findings: [
      {
        claim: `Finding ${id}`,
        evidence: [
          {
            path: `backend/${id}.ts`,
            line: 1,
            observation: "fixture evidence",
            verified: true,
          },
        ],
      },
    ],
    filesRead: [`backend/${id}.ts`],
    blockers: [],
  };
}

export interface ParallelBenchmarkSide {
  success: boolean;
  wallMs: number;
  tokens: number;
  contextTokens: number;
  costUsd: number;
  failures: number;
  workersStarted: number;
  maxConcurrency: number;
  /** Busy worker time over wall time times capacity, 0..1. */
  utilization: number;
}

export interface ParallelBenchmarkRow {
  taskId: string;
  eligible: boolean;
  serial: ParallelBenchmarkSide;
  parallel: ParallelBenchmarkSide;
}

export interface ParallelBenchmarkReport {
  version: number;
  capacity: number;
  rows: ParallelBenchmarkRow[];
  serialSuccesses: number;
  parallelSuccesses: number;
  regressions: string[];
}

async function runSide(
  task: ParallelBenchmarkTask,
  parallel: boolean,
): Promise<ParallelBenchmarkSide> {
  let active = 0;
  let maxConcurrency = 0;
  const runner: SubtaskRunner = async ({ subtask: current }) => {
    active += 1;
    maxConcurrency = Math.max(maxConcurrency, active);
    try {
      await new Promise((resolve) => setTimeout(resolve, FIXTURE_WALL_MS));
      const usage = {
        contextTokens: FIXTURE_CONTEXT,
        toolCalls: 2,
        tokens: FIXTURE_TOKENS,
        wallMs: FIXTURE_WALL_MS,
        costUsd: FIXTURE_COST_USD,
      };
      if (task.blockedSubtaskIds?.includes(current.id)) {
        return {
          result: {
            schemaVersion: 1 as const,
            status: "blocked" as const,
            summary: "",
            findings: [],
            filesRead: [],
            blockers: ["fixture tool unavailable"],
          },
          usage,
        };
      }
      return { result: fixtureResult(current.id), usage };
    } finally {
      active -= 1;
    }
  };
  const started = Date.now();
  const result = await executeSequentialPlan({
    enabled: true,
    planInput: task.plan,
    runSubtask: runner,
    admission: parallel
      ? {
          pools: [
            resolveCapacity({
              kind: "model-host",
              origin: "cloud",
              providerId: "benchmark-fixture",
              providerLimit: PARALLEL_BENCHMARK_CAPACITY,
              observedAt: new Date().toISOString(),
              source: "benchmark-fixture",
            }),
          ],
        }
      : undefined,
  });
  const wallMs = Math.max(1, Date.now() - started);
  const synthesis = result.synthesis;
  if (!synthesis) {
    throw new Error(`benchmark task ${task.id} produced no synthesis`);
  }
  const failures = result.records.filter(
    (record) => record.status !== "completed",
  ).length;
  const busyMs = result.workersStarted * FIXTURE_WALL_MS;
  return {
    success: synthesis.status === "completed",
    wallMs,
    tokens: synthesis.totals.tokens,
    contextTokens: synthesis.totals.contextTokens,
    costUsd: synthesis.totals.costUsd ?? 0,
    failures,
    workersStarted: result.workersStarted,
    maxConcurrency,
    utilization: Math.min(
      1,
      busyMs / (wallMs * (parallel ? PARALLEL_BENCHMARK_CAPACITY : 1)),
    ),
  };
}

export async function runParallelReadOnlyBenchmark(
  tasks: ParallelBenchmarkTask[] = PARALLEL_BENCHMARK_TASKS,
): Promise<ParallelBenchmarkReport> {
  const rows: ParallelBenchmarkRow[] = [];
  for (const task of tasks) {
    const validation = validateDecompositionPlan(task.plan);
    if (!validation.ok) {
      throw new Error(`benchmark task ${task.id} invalid plan`);
    }
    const serial = await runSide(task, false);
    const parallel = await runSide(task, true);
    rows.push({ taskId: task.id, eligible: task.eligible, serial, parallel });
  }
  const regressions = rows
    .filter(
      (row) =>
        (row.serial.success && !row.parallel.success) ||
        row.parallel.costUsd > row.serial.costUsd + 1e-9 ||
        row.parallel.failures > row.serial.failures ||
        row.parallel.tokens > row.serial.tokens,
    )
    .map((row) => row.taskId);
  return {
    version: PARALLEL_READONLY_BENCHMARK_VERSION,
    capacity: PARALLEL_BENCHMARK_CAPACITY,
    rows,
    serialSuccesses: rows.filter((row) => row.serial.success).length,
    parallelSuccesses: rows.filter((row) => row.parallel.success).length,
    regressions,
  };
}
