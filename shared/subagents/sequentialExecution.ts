import type {
  DecompositionPlan,
  DecompositionSubtask,
} from "./decompositionPlan";
import type { RepairHistoryEntry } from "./repairReplan";
import { capTotalResults, RESULT_CAPS, WorkerResult } from "./workerResult";

/**
 * Sequential read-only execution contracts (issue #17, M2.S3).
 *
 * Pure module: deterministic typed-result checking, dependency
 * waiting reasons, and bounded evidence synthesis. Execution itself
 * lives in the backend executor and reuses the Phase A worker loop.
 * Synthesis carries typed findings only, never worker transcripts.
 */

export type SubtaskExecutionStatus =
  | "pending"
  | "waiting"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "blocked"
  | "timed_out"
  | "budget_exhausted";

export interface SubtaskUsage {
  contextTokens: number;
  toolCalls: number;
  tokens: number;
  wallMs: number;
  /** Undefined means unknown cost, never treated as zero. */
  costUsd?: number;
}

export const ZERO_USAGE: SubtaskUsage = {
  contextTokens: 0,
  toolCalls: 0,
  tokens: 0,
  wallMs: 0,
};

export interface SubtaskExecutionRecord {
  id: string;
  objective: string;
  status: SubtaskExecutionStatus;
  attempt: number;
  waitingReason?: string;
  result?: WorkerResult;
  usage: SubtaskUsage;
  repairTurns: number;
  /** Bounded repair provenance, issue #20. Never adaptive routing input. */
  repairHistory?: RepairHistoryEntry[];
  decisionReason?: string;
}

export function isTerminalSubtaskStatus(
  status: SubtaskExecutionStatus,
): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "blocked" ||
    status === "timed_out" ||
    status === "budget_exhausted"
  );
}

/** Explicit reason a subtask cannot start yet, or undefined when ready. */
export function waitingReasonFor(
  subtask: DecompositionSubtask,
  records: ReadonlyMap<string, SubtaskExecutionRecord>,
): string | undefined {
  for (const dep of subtask.dependencies) {
    const record = records.get(dep);
    if (!record) {
      return `Waiting for dependency ${dep} (not started).`;
    }
    if (record.status === "completed") {
      continue;
    }
    if (isTerminalSubtaskStatus(record.status)) {
      return `Blocked: dependency ${dep} ended as ${record.status}, so this subtask cannot start.`;
    }
    return `Waiting for dependency ${dep} (${record.status}).`;
  }
  return undefined;
}

function isWorkspaceRelativePath(value: string): boolean {
  const v = value.trim().replace(/\\/g, "/");
  return (
    v.length > 0 &&
    !v.includes("\0") &&
    !v.startsWith("/") &&
    !v.startsWith("~") &&
    !/^[a-zA-Z]:/.test(v) &&
    !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(v) &&
    !v.split("/").includes("..")
  );
}

export interface ResultCheck {
  ok: boolean;
  errors: string[];
}

/**
 * Deterministic minimal checker. A success claim needs a summary,
 * at least one finding, and verified workspace-relative evidence
 * for every finding. Empty, unsupported, or out-of-scope success
 * is rejected. Honest non-success results pass when they carry a
 * summary or blocker, so a blocker is reported, never guessed past.
 */
export function checkTypedWorkerResult(
  result: WorkerResult,
  subtask: DecompositionSubtask,
): ResultCheck {
  const errors: string[] = [];
  if (result.status !== "completed") {
    if (!result.summary.trim() && result.blockers.length === 0) {
      errors.push(
        `subtask ${subtask.id}: ${result.status} result has no summary or blocker reason`,
      );
    }
    return { ok: errors.length === 0, errors };
  }
  if (!result.summary.trim()) {
    errors.push(`subtask ${subtask.id}: completed result has empty summary`);
  }
  if (result.findings.length === 0) {
    errors.push(
      `subtask ${subtask.id}: completed result has no findings, success is unsupported`,
    );
  }
  if (result.blockers.length > 0) {
    errors.push(
      `subtask ${subtask.id}: completed result also reports blockers, success claim is inconsistent`,
    );
  }
  for (const path of result.filesRead) {
    if (!isWorkspaceRelativePath(path)) {
      errors.push(
        `subtask ${subtask.id}: filesRead path is out of scope: ${path}`,
      );
    }
  }
  result.findings.forEach((finding, index) => {
    if (!finding.claim.trim()) {
      errors.push(
        `subtask ${subtask.id}: finding ${index + 1} has empty claim`,
      );
    }
    if (finding.evidence.length === 0) {
      errors.push(
        `subtask ${subtask.id}: finding ${index + 1} has no evidence, claim is unsupported`,
      );
    }
    for (const evidence of finding.evidence) {
      if (!isWorkspaceRelativePath(evidence.path)) {
        errors.push(
          `subtask ${subtask.id}: evidence path is out of scope: ${evidence.path}`,
        );
      }
      if (
        evidence.line !== undefined &&
        (!Number.isInteger(evidence.line) || evidence.line < 1)
      ) {
        errors.push(
          `subtask ${subtask.id}: evidence line is invalid for ${evidence.path}`,
        );
      }
      if (!evidence.observation.trim()) {
        errors.push(
          `subtask ${subtask.id}: evidence observation is empty for ${evidence.path}`,
        );
      }
      if (evidence.verified === false) {
        errors.push(
          `subtask ${subtask.id}: evidence at ${evidence.path} is unverified, claim is unsupported`,
        );
      }
    }
  });
  if (result.findings.length > 0 && result.filesRead.length === 0) {
    errors.push(
      `subtask ${subtask.id}: findings cite evidence but no files were read, success is unsupported`,
    );
  }
  return { ok: errors.length === 0, errors };
}

export interface SequentialSynthesis {
  schemaVersion: 1;
  objective: string;
  status: "completed" | "partial" | "blocked" | "failed";
  subtasks: Array<{
    id: string;
    status: SubtaskExecutionStatus;
    attempt: number;
    waitingReason?: string;
    repairTurns: number;
    decisionReason?: string;
    summary?: string;
    findings: WorkerResult["findings"];
    blockers: string[];
  }>;
  totals: SubtaskUsage & { repairTurns: number };
  /** Bounded parent-facing text. Typed findings only, no transcripts. */
  text: string;
  truncated?: boolean;
}

export function synthesizeSequentialEvidence(
  plan: DecompositionPlan,
  records: SubtaskExecutionRecord[],
): SequentialSynthesis {
  const byId = new Map(records.map((record) => [record.id, record]));
  const ordered = plan.subtasks.map(
    (task) =>
      byId.get(task.id) ?? {
        id: task.id,
        objective: task.objective,
        status: "pending" as const,
        attempt: 0,
        usage: { ...ZERO_USAGE },
        repairTurns: 0,
      },
  );
  const capped = capTotalResults(
    ordered.map(
      (record) =>
        record.result ?? {
          schemaVersion: 1 as const,
          status: "blocked" as const,
          summary: "",
          findings: [],
          filesRead: [],
          blockers: record.waitingReason ? [record.waitingReason] : [],
        },
    ),
  );
  const completed = ordered.filter((r) => r.status === "completed").length;
  const status: SequentialSynthesis["status"] =
    completed === ordered.length
      ? "completed"
      : completed > 0
        ? "partial"
        : ordered.some((r) => r.status === "blocked")
          ? "blocked"
          : "failed";
  const totals = ordered.reduce(
    (sum, record) => ({
      contextTokens: sum.contextTokens + record.usage.contextTokens,
      toolCalls: sum.toolCalls + record.usage.toolCalls,
      tokens: sum.tokens + record.usage.tokens,
      wallMs: sum.wallMs + record.usage.wallMs,
      costUsd:
        sum.costUsd === undefined || record.usage.costUsd === undefined
          ? undefined
          : sum.costUsd + record.usage.costUsd,
      repairTurns: sum.repairTurns + record.repairTurns,
    }),
    { ...ZERO_USAGE, costUsd: 0 as number | undefined, repairTurns: 0 },
  );
  if (ordered.length === 0) {
    totals.costUsd = undefined;
  }

  const subtasks = ordered.map((record, index) => ({
    id: record.id,
    status: record.status,
    attempt: record.attempt,
    ...(record.waitingReason ? { waitingReason: record.waitingReason } : {}),
    repairTurns: record.repairTurns,
    ...(record.decisionReason ? { decisionReason: record.decisionReason } : {}),
    ...(capped[index].summary ? { summary: capped[index].summary } : {}),
    findings: capped[index].findings,
    blockers: capped[index].blockers,
  }));

  const lines: string[] = [
    `Sequential read-only decomposition (${status}): ${plan.objective}`,
  ];
  for (const subtask of subtasks) {
    lines.push(`[${subtask.id}] ${subtask.status}: ${subtask.summary ?? ""}`);
    if (subtask.waitingReason) {
      lines.push(`  ${subtask.waitingReason}`);
    }
    if (subtask.repairTurns > 0 || subtask.decisionReason) {
      lines.push(
        `  Repairs: ${subtask.repairTurns}${subtask.decisionReason ? `. ${subtask.decisionReason}` : ""}`,
      );
    }
    for (const finding of subtask.findings) {
      lines.push(`  Finding: ${finding.claim}`);
      for (const evidence of finding.evidence) {
        lines.push(
          `    Evidence: ${evidence.path}${evidence.line ? `:${evidence.line}` : ""} ${evidence.observation}`,
        );
      }
    }
    for (const blocker of subtask.blockers) {
      lines.push(`  Blocker: ${blocker}`);
    }
  }
  let text = lines.join("\n");
  let truncated = capped.some((result) => result.truncated);
  if (text.length > RESULT_CAPS.totalResultChars) {
    text = text.slice(0, RESULT_CAPS.totalResultChars - 14) + "\n[truncated]";
    truncated = true;
  }
  return {
    schemaVersion: 1,
    objective: plan.objective,
    status,
    subtasks,
    totals,
    text,
    ...(truncated ? { truncated: true } : {}),
  };
}
