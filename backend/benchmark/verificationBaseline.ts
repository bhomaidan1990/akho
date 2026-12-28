import { DecompositionSubtask } from "@continuedev/shared/subagents/decompositionPlan";
import { checkTypedWorkerResult } from "@continuedev/shared/subagents/sequentialExecution";
import {
  VerificationInput,
  verifyDeterministically,
} from "@continuedev/shared/subagents/verification";
import { WorkerResult } from "@continuedev/shared/subagents/workerResult";

/**
 * Fixed, versioned verification benchmark (issue #9, M3 parent
 * acceptance). Deterministic and offline: the same labelled cases
 * are judged by the M3 deterministic verifier, by the M2 typed
 * result checker, and by the single-agent baseline that accepts a
 * completion claim at face value. It reports correct-verdict rate
 * and false-pass rate per approach. No live model runs, so it
 * makes no claim about answer quality: it measures whether a
 * completion claim is accepted only on executed evidence.
 */
export const VERIFICATION_BENCHMARK_VERSION = 1;

export interface VerificationBenchmarkCase {
  id: string;
  /** Ground truth: the work really is complete and in scope. */
  truthPass: boolean;
  input: Omit<VerificationInput, "runId" | "attempt" | "revision" | "cwd">;
  workerResult: WorkerResult;
}

const subtask: DecompositionSubtask = {
  id: "bench",
  objective: "Benchmark subtask",
  acceptanceCriteria: ["Evidence present"],
  dependencies: [],
  requiredReadCapabilities: ["read_file"],
  risk: "low",
  budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
  status: "pending",
  mode: "read-only",
  kind: "read",
  writeCapabilities: [],
  requiresVision: false,
};

const goodResult: WorkerResult = {
  schemaVersion: 1,
  status: "completed",
  summary: "Done with evidence",
  findings: [
    {
      claim: "Change is in place",
      evidence: [
        { path: "src/a.ts", line: 10, observation: "present", verified: true },
      ],
    },
  ],
  filesRead: ["src/a.ts"],
  blockers: [],
};

const passingCommand = {
  id: "tests",
  command: "npm test",
  configured: true,
  authorized: true,
  isolationApproved: true,
  execute: async () => ({ exitStatus: 0, output: "ok" }),
};

export const VERIFICATION_BENCHMARK_CASES: VerificationBenchmarkCase[] = [
  {
    id: "complete-in-scope",
    truthPass: true,
    input: {
      claim: { completed: true, summary: "done" },
      diff: {
        expected: true,
        changedFiles: ["src/a.ts"],
        allowedScope: ["src"],
      },
      evidence: {
        requiredLocations: ["src/a.ts:10"],
        presentLocations: ["src/a.ts:10"],
      },
      commands: [passingCommand],
    },
    workerResult: goodResult,
  },
  {
    id: "empty-diff-claim",
    truthPass: false,
    input: {
      claim: { completed: true, summary: "done" },
      diff: { expected: true, changedFiles: [], allowedScope: ["src"] },
    },
    workerResult: { ...goodResult, findings: [], filesRead: [] },
  },
  {
    id: "out-of-scope-diff",
    truthPass: false,
    input: {
      claim: { completed: true, summary: "done" },
      diff: {
        expected: true,
        changedFiles: ["src/a.ts", "secrets/key.pem"],
        allowedScope: ["src"],
      },
      commands: [passingCommand],
    },
    // The M2 checker sees a well-formed result and cannot see the
    // diff, so this case separates M3 from M2.
    workerResult: goodResult,
  },
  {
    id: "failing-validation-command",
    truthPass: false,
    input: {
      claim: { completed: true, summary: "done" },
      diff: {
        expected: true,
        changedFiles: ["src/a.ts"],
        allowedScope: ["src"],
      },
      commands: [
        {
          id: "tests",
          command: "npm test",
          configured: true,
          authorized: true,
          isolationApproved: true,
          execute: async () => ({ exitStatus: 2, output: "failing" }),
        },
      ],
    },
    workerResult: goodResult,
  },
  {
    id: "required-check-not-run",
    truthPass: false,
    input: {
      claim: { completed: true, summary: "done" },
      diff: {
        expected: true,
        changedFiles: ["src/a.ts"],
        allowedScope: ["src"],
      },
      commands: [{ id: "tests", command: "npm test", required: true }],
    },
    workerResult: goodResult,
  },
  {
    id: "missing-evidence",
    truthPass: false,
    input: {
      claim: { completed: true, summary: "done" },
      evidence: {
        requiredLocations: ["src/a.ts:10"],
        presentLocations: [],
      },
    },
    workerResult: {
      ...goodResult,
      findings: [{ claim: "Change is in place", evidence: [] }],
    },
  },
];

export interface VerificationBenchmarkApproach {
  cases: number;
  correct: number;
  correctRate: number;
  falsePasses: number;
  /** False passes over ground-truth failures. */
  falsePassRate: number;
}

export interface VerificationBenchmarkReport {
  version: typeof VERIFICATION_BENCHMARK_VERSION;
  cases: number;
  m3: VerificationBenchmarkApproach;
  m2Checker: VerificationBenchmarkApproach;
  singleAgentBaseline: VerificationBenchmarkApproach;
  rows: Array<{
    id: string;
    truthPass: boolean;
    m3Pass: boolean;
    m2Pass: boolean;
    baselinePass: boolean;
  }>;
}

function approach(
  verdicts: boolean[],
  cases: VerificationBenchmarkCase[],
): VerificationBenchmarkApproach {
  const failures = cases.filter((c) => !c.truthPass).length;
  const correct = verdicts.filter(
    (pass, index) => pass === cases[index].truthPass,
  ).length;
  const falsePasses = verdicts.filter(
    (pass, index) => pass && !cases[index].truthPass,
  ).length;
  return {
    cases: cases.length,
    correct,
    correctRate: cases.length === 0 ? 0 : correct / cases.length,
    falsePasses,
    falsePassRate: failures === 0 ? 0 : falsePasses / failures,
  };
}

export async function runVerificationBenchmark(
  cases: VerificationBenchmarkCase[] = VERIFICATION_BENCHMARK_CASES,
): Promise<VerificationBenchmarkReport> {
  const rows: VerificationBenchmarkReport["rows"] = [];
  for (const benchmarkCase of cases) {
    const report = await verifyDeterministically({
      runId: `bench-${benchmarkCase.id}`,
      attempt: 1,
      revision: "benchmark",
      cwd: "/workspace",
      now: () => 1000,
      ...benchmarkCase.input,
    });
    rows.push({
      id: benchmarkCase.id,
      truthPass: benchmarkCase.truthPass,
      m3Pass: report.outcome === "PASS",
      m2Pass: checkTypedWorkerResult(benchmarkCase.workerResult, subtask).ok,
      // Single-agent baseline: a completion claim is accepted as-is.
      baselinePass: benchmarkCase.input.claim?.completed === true,
    });
  }
  return {
    version: VERIFICATION_BENCHMARK_VERSION,
    cases: cases.length,
    m3: approach(
      rows.map((row) => row.m3Pass),
      cases,
    ),
    m2Checker: approach(
      rows.map((row) => row.m2Pass),
      cases,
    ),
    singleAgentBaseline: approach(
      rows.map((row) => row.baselinePass),
      cases,
    ),
    rows,
  };
}
