import { z } from "zod";

import { CapacitySnapshot, parseCapacitySnapshot } from "./capacityTelemetry";
import { parseRepairReplanState, RepairReplanState } from "./repairReplan";
import { CheckOutcome, CheckRecord, parseCheckRecords } from "./verification";

/**
 * Phase A subagent contracts (issue #418).
 *
 * Pure module shared by backend orchestration and the chat UI. It holds
 * the worker lifecycle, the typed result schema, context caps, and the
 * robust JSON extraction ported as an invariant from PR #129. It does
 * not restore any part of the fleet platform removed in PR #169.
 */

export const WORKER_RESULT_SCHEMA_VERSION = 1;

export const workerStatusSchema = z.enum([
  "queued",
  "running",
  "cancelling",
  "completed",
  "failed",
  "cancelled",
  "timed_out",
  "budget_exhausted",
  "blocked",
  "interrupted",
]);
export type WorkerStatus = z.infer<typeof workerStatusSchema>;

export const TERMINAL_WORKER_STATUSES: ReadonlySet<WorkerStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
  "timed_out",
  "budget_exhausted",
  "blocked",
  "interrupted",
]);

/**
 * Legal lifecycle transitions, ported as an invariant from PR #118 and
 * rewritten for the Phase A state set. Terminal states have no exits, so
 * a late result can never overwrite a cancelled or timed out worker.
 */
const LEGAL_TRANSITIONS: Record<WorkerStatus, readonly WorkerStatus[]> = {
  queued: ["running", "cancelling", "cancelled", "interrupted", "blocked"],
  running: [
    "cancelling",
    "completed",
    "failed",
    "cancelled",
    "timed_out",
    "budget_exhausted",
    "blocked",
    "interrupted",
  ],
  cancelling: ["cancelled", "timed_out", "failed", "interrupted"],
  completed: [],
  failed: [],
  cancelled: [],
  timed_out: [],
  budget_exhausted: [],
  blocked: [],
  interrupted: [],
};

export function canTransitionWorker(
  from: WorkerStatus,
  to: WorkerStatus,
): boolean {
  return LEGAL_TRANSITIONS[from].includes(to);
}

export function transitionWorker(
  from: WorkerStatus,
  to: WorkerStatus,
): WorkerStatus {
  if (!canTransitionWorker(from, to)) {
    throw new Error(`Illegal worker transition: ${from} -> ${to}`);
  }
  return to;
}

export const RESULT_CAPS = {
  summaryChars: 1200,
  maxFindings: 12,
  claimChars: 600,
  maxEvidencePerFinding: 6,
  pathChars: 300,
  observationChars: 400,
  maxFilesRead: 40,
  maxBlockers: 8,
  blockerChars: 400,
  /** About 2k tokens per worker at roughly 4 chars per token. */
  resultChars: 8000,
  /** About 6k tokens total returned to the parent. */
  totalResultChars: 24000,
} as const;

const cappedString = (max: number) => z.string().min(1).max(max);

export const workerEvidenceSchema = z.object({
  path: cappedString(RESULT_CAPS.pathChars),
  line: z.number().int().min(1).optional(),
  observation: cappedString(RESULT_CAPS.observationChars),
  /**
   * Set by the orchestrator, never trusted from the model: true only
   * when the file was actually accessed during the run and the line,
   * when given, exists in that file. Absent or false means the
   * location is model-reported and unverified.
   */
  verified: z.boolean().optional(),
});
export type WorkerEvidence = z.infer<typeof workerEvidenceSchema>;

export const workerFindingSchema = z.object({
  claim: cappedString(RESULT_CAPS.claimChars),
  evidence: z
    .array(workerEvidenceSchema)
    .max(RESULT_CAPS.maxEvidencePerFinding),
});
export type WorkerFinding = z.infer<typeof workerFindingSchema>;

export const workerResultStatusSchema = z.enum([
  "completed",
  "failed",
  "cancelled",
  "timed_out",
  "budget_exhausted",
  "blocked",
]);
export type WorkerResultStatus = z.infer<typeof workerResultStatusSchema>;

export const workerResultSchema = z.object({
  schemaVersion: z.literal(WORKER_RESULT_SCHEMA_VERSION),
  status: workerResultStatusSchema,
  summary: z.string().max(RESULT_CAPS.summaryChars),
  findings: z.array(workerFindingSchema).max(RESULT_CAPS.maxFindings),
  filesRead: z
    .array(cappedString(RESULT_CAPS.pathChars))
    .max(RESULT_CAPS.maxFilesRead),
  blockers: z
    .array(cappedString(RESULT_CAPS.blockerChars))
    .max(RESULT_CAPS.maxBlockers),
  truncated: z.boolean().optional(),
});
export type WorkerResult = z.infer<typeof workerResultSchema>;

export function emptyWorkerResult(
  status: WorkerResultStatus,
  summary: string,
  blockers: string[] = [],
): WorkerResult {
  return {
    schemaVersion: WORKER_RESULT_SCHEMA_VERSION,
    status,
    summary: summary.slice(0, RESULT_CAPS.summaryChars),
    findings: [],
    filesRead: [],
    blockers: blockers
      .slice(0, RESULT_CAPS.maxBlockers)
      .map((blocker) => blocker.slice(0, RESULT_CAPS.blockerChars)),
  };
}

function truncateText(
  value: string,
  max: number,
): { text: string; truncated: boolean } {
  if (value.length <= max) {
    return { text: value, truncated: false };
  }
  const marker = " [truncated]";
  return {
    text: value.slice(0, Math.max(0, max - marker.length)) + marker,
    truncated: true,
  };
}

/**
 * Enforce field and total caps with visible truncation. Applied to every
 * result before it reaches the parent, whatever the model produced.
 */
export function capWorkerResult(input: WorkerResult): WorkerResult {
  let truncated = input.truncated === true;
  const cap = (value: string, max: number): string => {
    const result = truncateText(value, max);
    truncated = truncated || result.truncated;
    return result.text;
  };

  const findings = input.findings
    .slice(0, RESULT_CAPS.maxFindings)
    .map((finding) => ({
      claim: cap(finding.claim, RESULT_CAPS.claimChars),
      evidence: finding.evidence
        .slice(0, RESULT_CAPS.maxEvidencePerFinding)
        .map((evidence) => ({
          path: cap(evidence.path, RESULT_CAPS.pathChars),
          ...(evidence.line !== undefined ? { line: evidence.line } : {}),
          observation: cap(evidence.observation, RESULT_CAPS.observationChars),
          ...(evidence.verified !== undefined
            ? { verified: evidence.verified }
            : {}),
        })),
    }));
  if (input.findings.length > RESULT_CAPS.maxFindings) {
    truncated = true;
  }

  const result: WorkerResult = {
    schemaVersion: WORKER_RESULT_SCHEMA_VERSION,
    status: input.status,
    summary: cap(input.summary, RESULT_CAPS.summaryChars),
    findings,
    filesRead: [...new Set(input.filesRead)]
      .slice(0, RESULT_CAPS.maxFilesRead)
      .map((path) => cap(path, RESULT_CAPS.pathChars)),
    blockers: input.blockers
      .slice(0, RESULT_CAPS.maxBlockers)
      .map((blocker) => cap(blocker, RESULT_CAPS.blockerChars)),
  };

  while (
    JSON.stringify(result).length > RESULT_CAPS.resultChars &&
    result.findings.length > 0
  ) {
    result.findings.pop();
    truncated = true;
  }
  while (
    JSON.stringify(result).length > RESULT_CAPS.resultChars &&
    result.filesRead.length > 0
  ) {
    result.filesRead.pop();
    truncated = true;
  }
  if (truncated) {
    result.truncated = true;
  }
  return result;
}

/** Cap the combined payload returned to the parent, visibly. */
export function capTotalResults(results: WorkerResult[]): WorkerResult[] {
  const capped = results.map(capWorkerResult);
  let total = capped.reduce(
    (sum, result) => sum + JSON.stringify(result).length,
    0,
  );
  for (
    let i = capped.length - 1;
    i >= 0 && total > RESULT_CAPS.totalResultChars;
    i--
  ) {
    const result = capped[i];
    while (total > RESULT_CAPS.totalResultChars && result.findings.length > 0) {
      const removed = result.findings.pop();
      total -= JSON.stringify(removed).length;
      result.truncated = true;
    }
  }
  return capped;
}

/**
 * Extract the first balanced JSON object from model text. Handles code
 * fences, leading prose, and trailing tokens after the object, the
 * failure mode fixed in PR #129. Returns undefined when no balanced
 * object exists.
 */
export function extractJsonObject(text: string): unknown {
  const start = text.indexOf("{");
  if (start === -1) {
    return undefined;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth++;
    } else if (char === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

export type ParsedWorkerResult =
  { ok: true; result: WorkerResult } | { ok: false; error: string };

/**
 * Validate a candidate result from a submit_result tool call or from
 * extracted JSON text. Missing schemaVersion and status are filled by
 * the orchestrator, never trusted from the model.
 */
export function parseWorkerResult(
  candidate: unknown,
  status: WorkerResultStatus = "completed",
): ParsedWorkerResult {
  if (candidate === null || typeof candidate !== "object") {
    return { ok: false, error: "Result is not a JSON object." };
  }
  const record = candidate as Record<string, unknown>;
  // Caps truncate visibly instead of rejecting: a small model that
  // writes a long observation still produced real evidence, and the
  // parent sees the [truncated] marker. Types stay strict.
  let truncated = false;
  const capStr = (value: unknown, max: number): unknown => {
    if (typeof value !== "string") {
      return value;
    }
    const result = truncateText(value, max);
    truncated = truncated || result.truncated;
    return result.text;
  };
  const findings = Array.isArray(record.findings)
    ? record.findings.slice(0, RESULT_CAPS.maxFindings).map((finding) => {
        if (finding === null || typeof finding !== "object") {
          return finding;
        }
        const f = finding as Record<string, unknown>;
        return {
          claim: capStr(f.claim, RESULT_CAPS.claimChars),
          evidence: Array.isArray(f.evidence)
            ? f.evidence
                .slice(0, RESULT_CAPS.maxEvidencePerFinding)
                .map((evidence) => {
                  if (evidence === null || typeof evidence !== "object") {
                    return evidence;
                  }
                  const e = evidence as Record<string, unknown>;
                  return {
                    path: capStr(e.path, RESULT_CAPS.pathChars),
                    ...(typeof e.line === "number"
                      ? { line: Math.max(1, Math.floor(e.line)) }
                      : {}),
                    observation: capStr(
                      e.observation,
                      RESULT_CAPS.observationChars,
                    ),
                    // verified is orchestrator-set; a model-supplied
                    // value is deliberately not copied here.
                  };
                })
            : f.evidence,
        };
      })
    : [];
  if (
    Array.isArray(record.findings) &&
    record.findings.length > RESULT_CAPS.maxFindings
  ) {
    truncated = true;
  }
  const capList = (value: unknown, maxItems: number, maxChars: number) =>
    Array.isArray(value)
      ? value.slice(0, maxItems).map((item) => capStr(item, maxChars))
      : [];
  // A model may honestly declare blocked or failed, never a
  // terminal state owned by the orchestrator such as cancelled.
  const declaredStatus =
    record.status === "blocked" || record.status === "failed"
      ? record.status
      : status;
  const normalized = {
    schemaVersion: WORKER_RESULT_SCHEMA_VERSION,
    status: declaredStatus,
    summary:
      typeof record.summary === "string"
        ? capStr(record.summary, RESULT_CAPS.summaryChars)
        : "",
    findings,
    filesRead: capList(
      record.filesRead,
      RESULT_CAPS.maxFilesRead,
      RESULT_CAPS.pathChars,
    ),
    blockers: capList(
      record.blockers,
      RESULT_CAPS.maxBlockers,
      RESULT_CAPS.blockerChars,
    ),
    ...(truncated ? { truncated: true } : {}),
  };
  const parsed = workerResultSchema.safeParse(normalized);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      error: `Invalid worker result at ${issue.path.join(".") || "root"}: ${issue.message}`,
    };
  }
  return { ok: true, result: capWorkerResult(parsed.data) };
}

export interface WorkerDiffFile {
  path: string;
  status: string;
  additions?: number;
  deletions?: number;
  binary?: boolean;
  renamedFrom?: string;
}

export interface WorkerDiffSummary {
  baseCommit: string;
  files: WorkerDiffFile[];
  patchPreview: string;
  truncated?: boolean;
  /** Complete-diff content hash rechecked at Apply, issue #24. */
  contentHash?: string;
}

/**
 * Truthful isolation state for a write worker, issue #24. A git
 * worktree is workspace isolation only, never an OS sandbox.
 * Repository test execution is either blocked or explicitly
 * approved host execution; there is no implicit sandbox claim.
 */
export interface WorkerIsolationState {
  workspace: "git-worktree";
  process: "host";
  testExecution: "blocked" | "host-approved";
  description: string;
}

/** Bounded scheduling explanation for one worker, issue #23. */
export interface WorkerSchedulingState {
  /** Parallel read-only admission enabled for this run. */
  parallelEnabled: boolean;
  origin: "local" | "ssh" | "remote" | "cloud" | "unknown";
  /** Effective resource limit governing this worker. */
  resourceLimit: number;
  poolKey: string;
  capacityStatus: string;
  /** Bounded usage. Undefined cost means unknown, never zero. */
  usage: {
    contextTokens: number;
    toolCalls: number;
    tokens: number;
    costUsd?: number;
  };
}

export interface WorkerRoutingTrace {
  traceVersion: 1;
  policyVersion: 1;
  modelSetVersion: string;
  modelId: string;
  source: "explicit" | "pinned" | "automatic" | "default" | "none";
  origin: "local" | "ssh" | "remote" | "cloud" | "unknown";
  tier?: "fast" | "balanced" | "strong";
  estimatedCost?: number;
  reason: string;
  excluded: Array<{
    modelId: string;
    reasons: string[];
  }>;
}

export interface WorkerSnapshot {
  workerId: string;
  /** Execution attempt, 1-based. Retry creates a new attempt (442). */
  attempt?: number;
  /** Owning run for this worker when a snapshot merges parallel runs. */
  runId?: string;
  /** Decomposition subtask id when this worker runs a plan subtask. */
  subtaskId?: string;
  /** Explicit dependency or budget waiting reason, issue #17. */
  waitingReason?: string;
  scheduling?: WorkerSchedulingState;
  /** Bounded model assignment trace for this specific worker. */
  routing?: WorkerRoutingTrace;
  repairAttempts?: number;
  decisionReason?: string;
  title: string;
  status: WorkerStatus;
  modelTitle: string;
  modelLocation: string;
  startedAt?: number;
  endedAt?: number;
  elapsedMs: number;
  tokensUsed: number;
  contextTokens: number;
  toolsAllowed: string[];
  toolsCalled: string[];
  validationFailures: number;
  error?: string;
  result?: WorkerResult;
  mode?: "read" | "write";
  isolation?: WorkerIsolationState;
  diff?: WorkerDiffSummary;
  applyState?:
    "pending" | "applied" | "rejected" | "conflict" | "abandoned" | "none";
  /** Verification checks bound to this worker diff, issue #26. */
  checks?: CheckRecord[];
  verificationOutcome?: CheckOutcome;
  /** Why Apply is unavailable, when verification does not pass. */
  applyBlockedReason?: string;
}

export interface WorkerRunSnapshot {
  runId: string;
  sessionId?: string;
  toolCallId?: string;
  createdAt: number;
  workers: WorkerSnapshot[];
  /**
   * Durable journal health when Phase C journaling is configured.
   * durable is false whenever persistence is degraded: the run is
   * then session-only and must not be presented as durable.
   */
  persistence?: {
    durable: boolean;
    degraded: boolean;
    error?: string;
  };
  /** Deterministic verification checks for this run (issue #19). */
  checks?: CheckRecord[];
  verificationOutcome?: CheckOutcome;
  /** Repair, replan, approval, and blocker state, issue #20. */
  repairReplan?: RepairReplanState;
  /** Bounded capacity snapshot behind scheduling, issue #21. */
  capacity?: CapacitySnapshot;
}

export const workerSnapshotSchema = z.object({
  workerId: z.string(),
  attempt: z.number().int().min(1).optional(),
  runId: z.string().optional(),
  subtaskId: z.string().optional(),
  waitingReason: z.string().max(512).optional(),
  scheduling: z
    .object({
      parallelEnabled: z.boolean(),
      origin: z.enum(["local", "ssh", "remote", "cloud", "unknown"]),
      resourceLimit: z.number().int().min(1).max(64),
      poolKey: z.string().max(256),
      capacityStatus: z.string().max(64),
      usage: z.object({
        contextTokens: z.number().min(0).max(10_000_000),
        toolCalls: z.number().int().min(0).max(100_000),
        tokens: z.number().min(0).max(10_000_000),
        costUsd: z.number().min(0).max(1_000_000).optional(),
      }),
    })
    .optional(),
  routing: z
    .object({
      traceVersion: z.literal(1),
      policyVersion: z.literal(1),
      modelSetVersion: z.string().max(32),
      modelId: z.string().max(128),
      source: z.enum(["explicit", "pinned", "automatic", "default", "none"]),
      origin: z.enum(["local", "ssh", "remote", "cloud", "unknown"]),
      tier: z.enum(["fast", "balanced", "strong"]).optional(),
      estimatedCost: z.number().nonnegative().optional(),
      reason: z.string().max(240),
      excluded: z
        .array(
          z.object({
            modelId: z.string().max(128),
            reasons: z.array(z.string().max(80)).max(2),
          }),
        )
        .max(2),
    })
    .optional(),
  repairAttempts: z.number().int().min(0).max(32).optional(),
  decisionReason: z.string().max(512).optional(),
  title: z.string(),
  status: workerStatusSchema,
  modelTitle: z.string(),
  modelLocation: z.string(),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
  elapsedMs: z.number(),
  tokensUsed: z.number(),
  contextTokens: z.number(),
  toolsAllowed: z.array(z.string()),
  toolsCalled: z.array(z.string()),
  validationFailures: z.number(),
  error: z.string().optional(),
  result: workerResultSchema.optional(),
  mode: z.enum(["read", "write"]).optional(),
  isolation: z
    .object({
      workspace: z.literal("git-worktree"),
      process: z.literal("host"),
      testExecution: z.enum(["blocked", "host-approved"]),
      description: z.string().max(512),
    })
    .optional(),
  diff: z
    .object({
      baseCommit: z.string(),
      files: z.array(
        z.object({
          path: z.string(),
          status: z.string(),
          additions: z.number().optional(),
          deletions: z.number().optional(),
          binary: z.boolean().optional(),
          renamedFrom: z.string().optional(),
        }),
      ),
      patchPreview: z.string(),
      truncated: z.boolean().optional(),
      contentHash: z.string().max(128).optional(),
    })
    .optional(),
  applyState: z
    .enum(["pending", "applied", "rejected", "conflict", "abandoned", "none"])
    .optional(),
  checks: z.array(z.record(z.string(), z.unknown())).max(64).optional(),
  verificationOutcome: z
    .enum(["PASS", "FAIL", "SKIPPED", "NOT RUN"])
    .optional(),
  applyBlockedReason: z.string().max(1024).optional(),
});

export const workerRunSnapshotSchema = z.object({
  runId: z.string(),
  sessionId: z.string().optional(),
  toolCallId: z.string().optional(),
  createdAt: z.number(),
  workers: z.array(workerSnapshotSchema),
  persistence: z
    .object({
      durable: z.boolean(),
      degraded: z.boolean(),
      error: z.string().optional(),
    })
    .optional(),
  checks: z.array(z.record(z.string(), z.unknown())).max(64).optional(),
  verificationOutcome: z
    .enum(["PASS", "FAIL", "SKIPPED", "NOT RUN"])
    .optional(),
  repairReplan: z.record(z.string(), z.unknown()).optional(),
  capacity: z.record(z.string(), z.unknown()).optional(),
});

/** Parse a run snapshot from tool output text, for the chat UI. */
export function parseWorkerRunSnapshot(
  text: string,
): WorkerRunSnapshot | undefined {
  const candidate = extractJsonObject(text);
  const parsed = workerRunSnapshotSchema.safeParse(candidate);
  if (!parsed.success) {
    return undefined;
  }
  // Normalize check records on the way in: inconsistent PASS
  // downgrades to NOT RUN before the UI can render it (issue #19).
  return {
    ...parsed.data,
    workers: parsed.data.workers.map((worker) => ({
      ...worker,
      checks: worker.checks ? parseCheckRecords(worker.checks) : undefined,
    })),
    checks: parsed.data.checks
      ? parseCheckRecords(parsed.data.checks)
      : undefined,
    repairReplan: parsed.data.repairReplan
      ? parseRepairReplanState(parsed.data.repairReplan)
      : undefined,
    capacity: parsed.data.capacity
      ? parseCapacitySnapshot(parsed.data.capacity)
      : undefined,
  };
}

export const SUBAGENT_PHASE_A_LIMITS = {
  maxWorkers: 3,
  maxStepsPerWorker: 12,
  runTimeoutMs: 10 * 60 * 1000,
  maxToolsPerWorker: 8,
  parentOverheadTokenBudget: 600,
} as const;

export function clampMaxWorkers(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return SUBAGENT_PHASE_A_LIMITS.maxWorkers;
  }
  return Math.min(
    SUBAGENT_PHASE_A_LIMITS.maxWorkers,
    Math.max(1, Math.floor(value)),
  );
}

export const SUBAGENT_PHASE_C_LIMITS = {
  defaultMaxWriters: 2,
  hardMaxWriters: 3,
} as const;

/** Phase C writer cap: default 2, hard max 3, minimum 1. */
export function clampMaxWriters(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return SUBAGENT_PHASE_C_LIMITS.defaultMaxWriters;
  }
  return Math.min(
    SUBAGENT_PHASE_C_LIMITS.hardMaxWriters,
    Math.max(1, Math.floor(value)),
  );
}
