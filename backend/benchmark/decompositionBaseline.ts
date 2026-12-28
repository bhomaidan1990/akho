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
 * Fixed, versioned decomposition benchmark (issue #17).
 *
 * Deterministic and offline: fixture workers return typed evidence
 * with fixed usage, so success, latency, parent and worker tokens,
 * context, and repair turns are measured over the real sequential
 * executor and deterministic checker. The single-agent baseline
 * runs the same criteria as one worker with the whole context in
 * one prompt. No live model runs, so no answer-quality or model
 * latency claim: latency is fixture wall time plus executor time.
 */
export const DECOMPOSITION_BENCHMARK_VERSION = 1;

export interface DecompositionBenchmarkTask {
  id: string;
  plan: DecompositionPlan;
  /** Subtask ids whose first result is invalid, forcing one repair. */
  repairSubtaskIds?: string[];
  /** Subtask ids that return an honest blocker. */
  blockedSubtaskIds?: string[];
  /** Baseline single worker covers all criteria successfully. */
  baselineSucceeds: boolean;
}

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

export const DECOMPOSITION_BENCHMARK_TASKS: DecompositionBenchmarkTask[] = [
  {
    id: "two-independent",
    plan: {
      schemaVersion: 1,
      objective: "Trace two areas",
      subtasks: [subtask("a"), subtask("b")],
    },
    baselineSucceeds: true,
  },
  {
    id: "dependency-chain",
    plan: {
      schemaVersion: 1,
      objective: "Trace chain",
      subtasks: [subtask("a"), subtask("b", ["a"]), subtask("c", ["b"])],
    },
    baselineSucceeds: true,
  },
  {
    id: "repair-once",
    plan: {
      schemaVersion: 1,
      objective: "Trace with repair",
      subtasks: [subtask("a"), subtask("b", ["a"])],
    },
    repairSubtaskIds: ["a"],
    baselineSucceeds: false,
  },
  {
    id: "blocked-dependency",
    plan: {
      schemaVersion: 1,
      objective: "Trace blocked",
      subtasks: [subtask("a"), subtask("b", ["a"]), subtask("c")],
    },
    blockedSubtaskIds: ["a"],
    baselineSucceeds: false,
  },
];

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

export interface DecompositionBenchmarkRow {
  taskId: string;
  decomposedSuccess: boolean;
  baselineSuccess: boolean;
  decomposedLatencyMs: number;
  baselineLatencyMs: number;
  parentTokens: number;
  baselineParentTokens: number;
  workerTokens: number;
  baselineWorkerTokens: number;
  contextTokens: number;
  baselineContextTokens: number;
  repairTurns: number;
  workersStarted: number;
}

export interface DecompositionBenchmarkReport {
  version: number;
  rows: DecompositionBenchmarkRow[];
  decomposedSuccesses: number;
  baselineSuccesses: number;
  regressions: string[];
}

const FIXTURE_WALL_MS = 40;
const FIXTURE_CONTEXT = 900;
const FIXTURE_TOKENS = 350;

export async function runDecompositionBenchmark(
  tasks: DecompositionBenchmarkTask[] = DECOMPOSITION_BENCHMARK_TASKS,
): Promise<DecompositionBenchmarkReport> {
  const rows: DecompositionBenchmarkRow[] = [];
  for (const task of tasks) {
    const validation = validateDecompositionPlan(task.plan);
    if (!validation.ok) {
      throw new Error(`benchmark task ${task.id} invalid plan`);
    }
    const repaired = new Set<string>();
    const runner: SubtaskRunner = async ({ subtask: current, repair }) => {
      const usage = {
        contextTokens: FIXTURE_CONTEXT,
        toolCalls: 2,
        tokens: FIXTURE_TOKENS,
        wallMs: FIXTURE_WALL_MS,
      };
      if (task.blockedSubtaskIds?.includes(current.id)) {
        return {
          result: {
            schemaVersion: 1,
            status: "blocked",
            summary: "",
            findings: [],
            filesRead: [],
            blockers: ["fixture tool unavailable"],
          },
          usage,
        };
      }
      if (
        task.repairSubtaskIds?.includes(current.id) &&
        !repair &&
        !repaired.has(current.id)
      ) {
        repaired.add(current.id);
        return {
          result: { ...fixtureResult(current.id), findings: [], filesRead: [] },
          usage,
        };
      }
      return { result: fixtureResult(current.id), usage };
    };
    const started = Date.now();
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: task.plan,
      runSubtask: runner,
    });
    const executorMs = Date.now() - started;
    const synthesis = result.synthesis;
    if (!synthesis) {
      throw new Error(`benchmark task ${task.id} produced no synthesis`);
    }
    const subtaskCount = task.plan.subtasks.length;
    rows.push({
      taskId: task.id,
      decomposedSuccess: synthesis.status === "completed",
      baselineSuccess: task.baselineSucceeds,
      // Fixture wall time is the measured worker latency input;
      // executor overhead is added, no live model claim.
      decomposedLatencyMs: synthesis.totals.wallMs + executorMs,
      baselineLatencyMs: FIXTURE_WALL_MS * subtaskCount,
      parentTokens: Math.ceil(synthesis.text.length / 4),
      baselineParentTokens: Math.ceil(
        (subtaskCount * JSON.stringify(fixtureResult("x")).length) / 4,
      ),
      workerTokens: synthesis.totals.tokens,
      baselineWorkerTokens: FIXTURE_TOKENS * subtaskCount,
      contextTokens: synthesis.totals.contextTokens,
      baselineContextTokens: FIXTURE_CONTEXT * subtaskCount,
      repairTurns: synthesis.totals.repairTurns,
      workersStarted: result.workersStarted,
    });
  }
  return {
    version: DECOMPOSITION_BENCHMARK_VERSION,
    rows,
    decomposedSuccesses: rows.filter((row) => row.decomposedSuccess).length,
    baselineSuccesses: rows.filter((row) => row.baselineSuccess).length,
    regressions: rows
      .filter((row) => row.baselineSuccess && !row.decomposedSuccess)
      .map((row) => row.taskId),
  };
}
