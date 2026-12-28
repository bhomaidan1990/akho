import {
  DecompositionBudgetLimits,
  DecompositionPlan,
  validateDecompositionPlan,
} from "./decompositionPlan";
import {
  assessCheckProvenance,
  CheckRecord,
  normalizeCheckRecord,
} from "./verification";

/**
 * Bounded repair, evidence-based replanning, and approval gates
 * (issue #20, M3.S3).
 *
 * Pure module. Verification failures may drive at most two repair
 * attempts per task. After that the task is BLOCKED with evidence
 * and a next action, and worker retries cannot reset the count.
 * A replan is allowed only when executed deterministic verifier
 * evidence proves an assumption, dependency, evidence location, or
 * scope expectation was wrong. Stale evidence never qualifies.
 * Scope, cost, paid or cloud origin, capability, and write changes
 * require explicit approval. A read-to-write transition always
 * requires approval and is routed only through the M5 boundary:
 * this module never turns a read-only plan into write execution.
 * Repair history is recorded for provenance only and is never fed
 * into adaptive routing in this milestone.
 */

export const REPAIR_REPLAN_SCHEMA_VERSION = 1;
export const MAX_REPAIR_ATTEMPTS = 2;

export type FailureCategory =
  | "unsupported-claim"
  | "missing-evidence"
  | "scope-mismatch"
  | "dependency-wrong"
  | "assumption-wrong"
  | "validation-failure"
  | "stale-evidence"
  | "check-unavailable"
  | "budget-exhausted"
  | "unknown";

export type RepairOutcome =
  "repaired" | "still-failing" | "blocked" | "not-run";

export interface RepairHistoryEntry {
  schemaVersion: typeof REPAIR_REPLAN_SCHEMA_VERSION;
  id: string;
  subtaskId?: string;
  attempt: number;
  /** 1 or 2. A third repair attempt is never valid. */
  repairAttempt: number;
  failureCategory: FailureCategory;
  modelId?: string;
  outcome: RepairOutcome;
  tokens: number;
  latencyMs: number;
  /** Undefined means unknown cost, never treated as zero. */
  costUsd?: number;
  checkIds: string[];
  provenanceRef: string;
  startedAt: number;
  endedAt: number;
  reason?: string;
}

export type ApprovalReason =
  | "scope-change"
  | "cost-increase"
  | "paid-cloud-origin"
  | "write-access"
  | "capability-change"
  | "read-to-write"
  | "write-plan"
  | "test-execution";

export type ApprovalStatus = "pending" | "approved" | "denied" | "blocked";

export interface ApprovalState {
  schemaVersion: typeof REPAIR_REPLAN_SCHEMA_VERSION;
  id: string;
  kind:
    "replan" | "read-to-write" | "write-plan" | "paid-cloud" | "test-execution";
  status: ApprovalStatus;
  reasons: ApprovalReason[];
  decisionReason: string;
  originatingCheckIds: string[];
  planVersion?: number;
  proposedPlanHash?: string;
  requestedAt: number;
  decidedAt?: number;
  nextAction?: string;
}

export interface RepairReplanState {
  schemaVersion: typeof REPAIR_REPLAN_SCHEMA_VERSION;
  repairAttempts: number;
  replanCount: number;
  planVersion?: number;
  decisionReason?: string;
  approval?: ApprovalState;
  history: RepairHistoryEntry[];
  blocked?: {
    evidenceCheckIds: string[];
    nextAction: string;
  };
}

const CAPS = {
  idChars: 128,
  reasonChars: 512,
  maxCheckIds: 16,
  maxHistory: 32,
} as const;

const CATEGORIES: readonly FailureCategory[] = [
  "unsupported-claim",
  "missing-evidence",
  "scope-mismatch",
  "dependency-wrong",
  "assumption-wrong",
  "validation-failure",
  "stale-evidence",
  "check-unavailable",
  "budget-exhausted",
  "unknown",
];
const OUTCOMES: readonly RepairOutcome[] = [
  "repaired",
  "still-failing",
  "blocked",
  "not-run",
];
const APPROVAL_REASONS: readonly ApprovalReason[] = [
  "scope-change",
  "cost-increase",
  "paid-cloud-origin",
  "write-access",
  "capability-change",
  "read-to-write",
  "write-plan",
  "test-execution",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function bound(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}
function cleanString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim()
    ? bound(value.trim(), max)
    : undefined;
}
function cleanNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}
function cleanIds(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return [
    ...new Set(
      value
        .map((id) => cleanString(id, CAPS.idChars))
        .filter((id): id is string => id !== undefined),
    ),
  ].slice(0, CAPS.maxCheckIds);
}

/** Normalize one untrusted repair history entry, or reject it. */
export function normalizeRepairHistoryEntry(
  input: unknown,
): RepairHistoryEntry | undefined {
  if (
    !isRecord(input) ||
    input.schemaVersion !== REPAIR_REPLAN_SCHEMA_VERSION
  ) {
    return undefined;
  }
  const id = cleanString(input.id, CAPS.idChars);
  const provenanceRef = cleanString(input.provenanceRef, 300);
  const repairAttempt =
    typeof input.repairAttempt === "number" &&
    Number.isInteger(input.repairAttempt)
      ? input.repairAttempt
      : 0;
  if (
    !id ||
    !provenanceRef ||
    repairAttempt < 1 ||
    repairAttempt > MAX_REPAIR_ATTEMPTS
  ) {
    return undefined;
  }
  const startedAt = cleanNumber(input.startedAt);
  return {
    schemaVersion: REPAIR_REPLAN_SCHEMA_VERSION,
    id,
    ...(cleanString(input.subtaskId, CAPS.idChars)
      ? { subtaskId: cleanString(input.subtaskId, CAPS.idChars) }
      : {}),
    attempt:
      typeof input.attempt === "number" &&
      Number.isInteger(input.attempt) &&
      input.attempt >= 1
        ? input.attempt
        : 1,
    repairAttempt,
    failureCategory: CATEGORIES.includes(
      input.failureCategory as FailureCategory,
    )
      ? (input.failureCategory as FailureCategory)
      : "unknown",
    ...(cleanString(input.modelId, CAPS.idChars)
      ? { modelId: cleanString(input.modelId, CAPS.idChars) }
      : {}),
    outcome: OUTCOMES.includes(input.outcome as RepairOutcome)
      ? (input.outcome as RepairOutcome)
      : "not-run",
    tokens: Math.floor(cleanNumber(input.tokens)),
    latencyMs: Math.floor(cleanNumber(input.latencyMs)),
    ...(typeof input.costUsd === "number" &&
    Number.isFinite(input.costUsd) &&
    input.costUsd >= 0
      ? { costUsd: input.costUsd }
      : {}),
    checkIds: cleanIds(input.checkIds),
    provenanceRef,
    startedAt,
    endedAt: Math.max(startedAt, cleanNumber(input.endedAt, startedAt)),
    ...(cleanString(input.reason, CAPS.reasonChars)
      ? { reason: cleanString(input.reason, CAPS.reasonChars) }
      : {}),
  };
}

export function parseRepairHistory(input: unknown): RepairHistoryEntry[] {
  if (!Array.isArray(input)) {
    return [];
  }
  const seen = new Set<string>();
  return input
    .slice(0, CAPS.maxHistory)
    .map(normalizeRepairHistoryEntry)
    .filter((entry): entry is RepairHistoryEntry => {
      if (!entry || seen.has(entry.id)) {
        return false;
      }
      seen.add(entry.id);
      return true;
    });
}

/** Repair attempts already used for one task, across all retries. */
export function repairAttemptsUsed(
  history: RepairHistoryEntry[],
  subtaskId?: string,
): number {
  return history.filter(
    (entry) => subtaskId === undefined || entry.subtaskId === subtaskId,
  ).length;
}

export function normalizeApprovalState(
  input: unknown,
): ApprovalState | undefined {
  if (
    !isRecord(input) ||
    input.schemaVersion !== REPAIR_REPLAN_SCHEMA_VERSION
  ) {
    return undefined;
  }
  const id = cleanString(input.id, CAPS.idChars);
  const decisionReason = cleanString(input.decisionReason, CAPS.reasonChars);
  if (!id || !decisionReason) {
    return undefined;
  }
  const status: ApprovalStatus =
    input.status === "approved" ||
    input.status === "denied" ||
    input.status === "blocked"
      ? input.status
      : "pending";
  const requestedAt = cleanNumber(input.requestedAt);
  return {
    schemaVersion: REPAIR_REPLAN_SCHEMA_VERSION,
    id,
    kind:
      input.kind === "read-to-write" ||
      input.kind === "write-plan" ||
      input.kind === "paid-cloud" ||
      input.kind === "test-execution"
        ? input.kind
        : "replan",
    status,
    reasons: Array.isArray(input.reasons)
      ? [...new Set(input.reasons)].filter((reason): reason is ApprovalReason =>
          APPROVAL_REASONS.includes(reason as ApprovalReason),
        )
      : [],
    decisionReason,
    originatingCheckIds: cleanIds(input.originatingCheckIds),
    ...(typeof input.planVersion === "number" &&
    Number.isInteger(input.planVersion) &&
    input.planVersion >= 1
      ? { planVersion: input.planVersion }
      : {}),
    ...(cleanString(input.proposedPlanHash, 128)
      ? { proposedPlanHash: cleanString(input.proposedPlanHash, 128) }
      : {}),
    requestedAt,
    ...(typeof input.decidedAt === "number" && Number.isFinite(input.decidedAt)
      ? { decidedAt: Math.max(requestedAt, input.decidedAt) }
      : {}),
    ...(cleanString(input.nextAction, CAPS.reasonChars)
      ? { nextAction: cleanString(input.nextAction, CAPS.reasonChars) }
      : {}),
  };
}

export function parseRepairReplanState(
  input: unknown,
): RepairReplanState | undefined {
  if (
    !isRecord(input) ||
    input.schemaVersion !== REPAIR_REPLAN_SCHEMA_VERSION
  ) {
    return undefined;
  }
  const history = parseRepairHistory(input.history);
  const approval = normalizeApprovalState(input.approval);
  const blockedRaw = isRecord(input.blocked) ? input.blocked : undefined;
  const nextAction = blockedRaw
    ? cleanString(blockedRaw.nextAction, CAPS.reasonChars)
    : undefined;
  return {
    schemaVersion: REPAIR_REPLAN_SCHEMA_VERSION,
    repairAttempts: Math.min(
      CAPS.maxHistory,
      Math.floor(cleanNumber(input.repairAttempts, history.length)),
    ),
    replanCount: Math.min(16, Math.floor(cleanNumber(input.replanCount))),
    ...(typeof input.planVersion === "number" &&
    Number.isInteger(input.planVersion) &&
    input.planVersion >= 1
      ? { planVersion: input.planVersion }
      : {}),
    ...(cleanString(input.decisionReason, CAPS.reasonChars)
      ? { decisionReason: cleanString(input.decisionReason, CAPS.reasonChars) }
      : {}),
    ...(approval ? { approval } : {}),
    history,
    ...(nextAction
      ? {
          blocked: {
            evidenceCheckIds: cleanIds(blockedRaw?.evidenceCheckIds),
            nextAction,
          },
        }
      : {}),
  };
}

/** Deterministic failure category from one check record. */
export function classifyCheckFailure(check: CheckRecord): FailureCategory {
  const text = `${check.reason ?? ""} ${check.output}`.toLowerCase();
  if (text.includes("stale evidence") || text.includes("duplicate check")) {
    return "stale-evidence";
  }
  if (check.outcome === "NOT RUN" || check.outcome === "SKIPPED") {
    return "check-unavailable";
  }
  if (
    check.artifactRefs.some((ref) => ref.startsWith("dependency-wrong")) ||
    (text.includes("dependency") && text.includes("wrong"))
  ) {
    return "dependency-wrong";
  }
  if (
    check.artifactRefs.some((ref) => ref.startsWith("assumption-wrong")) ||
    (text.includes("assumption") && text.includes("wrong"))
  ) {
    return "assumption-wrong";
  }
  if (check.type === "diff-scope") {
    return "scope-mismatch";
  }
  if (check.type === "evidence") {
    return "missing-evidence";
  }
  if (check.type === "completion-claim") {
    return "unsupported-claim";
  }
  if (check.type === "command") {
    return "validation-failure";
  }
  if (text.includes("budget")) {
    return "budget-exhausted";
  }
  return "unknown";
}

const REPLAN_CATEGORIES: ReadonlySet<FailureCategory> = new Set([
  "missing-evidence",
  "scope-mismatch",
  "dependency-wrong",
  "assumption-wrong",
]);

export interface FailureAssessment {
  action: "none" | "repair" | "replan-eligible" | "blocked";
  failureCategory: FailureCategory;
  originatingCheckIds: string[];
  repairAttemptsUsed: number;
  decisionReason: string;
  nextAction?: string;
}

/**
 * Decide repair, replan eligibility, or BLOCKED from verifier
 * evidence. Only exact run, attempt, and revision evidence counts.
 * A critic verdict alone is inferred and cannot prove a wrong
 * assumption, so it never makes a replan eligible.
 */
export function assessVerificationFailure(input: {
  checks: CheckRecord[];
  expected: { runId: string; attempt: number; revision: string };
  repairHistory: RepairHistoryEntry[];
  subtaskId?: string;
  budgetExhausted?: boolean;
}): FailureAssessment {
  const used = repairAttemptsUsed(input.repairHistory, input.subtaskId);
  const normalized = input.checks
    .map(normalizeCheckRecord)
    .filter((check): check is CheckRecord => check !== undefined);
  const assessed = assessCheckProvenance(normalized, input.expected);
  const stale = assessed.filter(
    (check, index) =>
      check.outcome === "NOT RUN" &&
      normalized[index].outcome !== "NOT RUN" &&
      (check.reason?.includes("Stale evidence") ||
        check.reason?.includes("Duplicate check")),
  );
  if (stale.length > 0) {
    return {
      action: "blocked",
      failureCategory: "stale-evidence",
      originatingCheckIds: stale.map((check) => check.id),
      repairAttemptsUsed: used,
      decisionReason:
        "Verifier evidence is stale or duplicated, so it cannot drive repair or replanning.",
      nextAction:
        "Re-run verification for the exact run, attempt, and revision, then decide again.",
    };
  }
  if (input.budgetExhausted) {
    return {
      action: "blocked",
      failureCategory: "budget-exhausted",
      originatingCheckIds: assessed
        .filter((check) => check.required && check.outcome === "FAIL")
        .map((check) => check.id),
      repairAttemptsUsed: used,
      decisionReason: "The repair or replan budget is exhausted.",
      nextAction:
        "Approve a larger budget explicitly or continue as a single agent with the evidence shown.",
    };
  }
  const failed = assessed.filter(
    (check) => check.required && check.outcome === "FAIL",
  );
  const criticFailed = assessed.filter(
    (check) => check.type === "critic" && check.outcome === "FAIL",
  );
  const unavailable = assessed.filter(
    (check) => check.required && check.outcome === "NOT RUN",
  );
  if (failed.length === 0 && criticFailed.length === 0) {
    if (unavailable.length > 0) {
      return {
        action: "blocked",
        failureCategory: "check-unavailable",
        originatingCheckIds: unavailable.map((check) => check.id),
        repairAttemptsUsed: used,
        decisionReason:
          "A required check was not run, so success cannot be claimed and repair has no evidence to act on.",
        nextAction:
          "Configure or authorize the missing check, or accept the NOT RUN result explicitly.",
      };
    }
    return {
      action: "none",
      failureCategory: "unknown",
      originatingCheckIds: [],
      repairAttemptsUsed: used,
      decisionReason: "No required verification check failed.",
    };
  }
  const deterministic = failed.filter(
    (check) => check.evidenceKind === "executed" && check.type !== "critic",
  );
  const replanChecks = deterministic.filter((check) =>
    REPLAN_CATEGORIES.has(classifyCheckFailure(check)),
  );
  if (replanChecks.length > 0) {
    const category = classifyCheckFailure(replanChecks[0]);
    return {
      action: "replan-eligible",
      failureCategory: category,
      originatingCheckIds: replanChecks.map((check) => check.id),
      repairAttemptsUsed: used,
      decisionReason: `Executed verifier evidence (${replanChecks
        .map((check) => check.id)
        .join(
          ", ",
        )}) proves a ${category} failure, so an evidence-linked replan may be proposed.`,
      nextAction:
        "Propose a revised plan linked to the originating checks. Scope, cost, origin, capability, or write changes need approval.",
    };
  }
  const originating = [...failed, ...criticFailed];
  const category =
    originating.length > 0 ? classifyCheckFailure(originating[0]) : "unknown";
  if (used >= MAX_REPAIR_ATTEMPTS) {
    return {
      action: "blocked",
      failureCategory: category,
      originatingCheckIds: originating.map((check) => check.id),
      repairAttemptsUsed: used,
      decisionReason: `Verification still fails after ${MAX_REPAIR_ATTEMPTS} repair attempts. The task is BLOCKED and worker retries cannot reset the repair count.`,
      nextAction:
        "Review the originating check evidence and decide manually, or propose an evidence-linked replan if an assumption or dependency is wrong.",
    };
  }
  return {
    action: "repair",
    failureCategory: category,
    originatingCheckIds: originating.map((check) => check.id),
    repairAttemptsUsed: used,
    decisionReason: `Verification failed (${originating
      .map((check) => check.id)
      .join(
        ", ",
      )}). Repair attempt ${used + 1} of ${MAX_REPAIR_ATTEMPTS} is allowed.`,
  };
}

export interface ReplanProposalInput {
  currentPlan: unknown;
  proposedPlan: unknown;
  checks: CheckRecord[];
  expected: { runId: string; attempt: number; revision: string };
  originatingCheckIds: string[];
  currentPlanVersion: number;
  currentOrigin?: string;
  proposedOrigin?: string;
  requestedMode?: "read-only" | "write";
  limits?: DecompositionBudgetLimits;
  remainingBudget?: {
    contextTokens: number;
    toolCalls: number;
    timeSeconds: number;
    costUsd?: number;
  };
}

export type ReplanProposalResult =
  | {
      ok: true;
      plan: DecompositionPlan;
      order: string[];
      totals: {
        contextTokens: number;
        toolCalls: number;
        timeSeconds: number;
        costUsd?: number;
      };
      planHash: string;
      planVersion: number;
      approvalReasons: ApprovalReason[];
      requiresApproval: boolean;
      writeTransition: boolean;
      decisionReason: string;
      originatingCheckIds: string[];
    }
  | { ok: false; errors: string[] };

function originNeedsApproval(
  currentOrigin: string | undefined,
  proposedOrigin: string | undefined,
): boolean {
  const current = (currentOrigin ?? "local").toLowerCase();
  const proposed = (proposedOrigin ?? current).toLowerCase();
  const paid = (origin: string) =>
    origin === "cloud" || origin === "paid" || origin === "unknown";
  return paid(proposed) && !paid(current);
}

function scopeChanged(
  current: DecompositionPlan,
  proposed: DecompositionPlan,
): boolean {
  if (current.objective !== proposed.objective) {
    return true;
  }
  const currentById = new Map(current.subtasks.map((task) => [task.id, task]));
  if (currentById.size !== proposed.subtasks.length) {
    return true;
  }
  return proposed.subtasks.some((task) => {
    const before = currentById.get(task.id);
    return (
      !before ||
      before.objective !== task.objective ||
      before.risk !== task.risk ||
      JSON.stringify(before.acceptanceCriteria) !==
        JSON.stringify(task.acceptanceCriteria) ||
      JSON.stringify([...before.dependencies].sort()) !==
        JSON.stringify([...task.dependencies].sort())
    );
  });
}

function capabilityChanged(
  current: DecompositionPlan,
  proposed: DecompositionPlan,
): boolean {
  const currentById = new Map(current.subtasks.map((task) => [task.id, task]));
  return proposed.subtasks.some((task) => {
    const before = currentById.get(task.id);
    if (!before) {
      return task.requiredReadCapabilities.length > 0;
    }
    return (
      JSON.stringify([...before.requiredReadCapabilities].sort()) !==
      JSON.stringify([...task.requiredReadCapabilities].sort())
    );
  });
}

/**
 * Validate an evidence-linked replan proposal. The originating
 * checks must be executed deterministic failures for the exact
 * run, attempt, and revision, in a category that proves an
 * assumption or dependency was wrong. Anything else is rejected
 * before approval is even requested.
 */
export function validateReplanProposal(
  input: ReplanProposalInput,
): ReplanProposalResult {
  const current = validateDecompositionPlan(input.currentPlan, input.limits);
  if (!current.ok) {
    return {
      ok: false,
      errors: current.errors.map((error) => `current plan: ${error}`),
    };
  }
  const proposed = validateDecompositionPlan(input.proposedPlan, input.limits);
  if (!proposed.ok) {
    return {
      ok: false,
      errors: proposed.errors.map((error) => `proposed plan: ${error}`),
    };
  }
  const errors: string[] = [];
  if (proposed.planHash === current.planHash) {
    errors.push("proposed plan is identical to the current plan");
  }
  const originatingIds = cleanIds(input.originatingCheckIds);
  if (originatingIds.length === 0) {
    errors.push("replan must link at least one originating check");
  }
  const normalized = input.checks
    .map(normalizeCheckRecord)
    .filter((check): check is CheckRecord => check !== undefined);
  const assessed = assessCheckProvenance(normalized, input.expected);
  const byId = new Map(assessed.map((check) => [check.id, check]));
  for (const id of originatingIds) {
    const check = byId.get(id);
    if (!check) {
      errors.push(`originating check ${id} was not supplied`);
      continue;
    }
    if (check.outcome !== "FAIL") {
      errors.push(
        `originating check ${id} is ${check.outcome}, not an executed failure`,
      );
      continue;
    }
    if (check.evidenceKind !== "executed" || check.type === "critic") {
      errors.push(
        `originating check ${id} is inferred evidence and cannot prove a wrong assumption`,
      );
      continue;
    }
    if (!REPLAN_CATEGORIES.has(classifyCheckFailure(check))) {
      errors.push(
        `originating check ${id} (${classifyCheckFailure(check)}) does not prove an assumption or dependency was wrong`,
      );
    }
  }
  const remaining = input.remainingBudget;
  if (remaining) {
    if (proposed.totals.contextTokens > remaining.contextTokens) {
      errors.push("proposed plan exceeds the remaining context budget");
    }
    if (proposed.totals.toolCalls > remaining.toolCalls) {
      errors.push("proposed plan exceeds the remaining tool budget");
    }
    if (proposed.totals.timeSeconds > remaining.timeSeconds) {
      errors.push("proposed plan exceeds the remaining time budget");
    }
    if (remaining.costUsd !== undefined) {
      if (proposed.totals.costUsd === undefined) {
        errors.push(
          "proposed plan cost is unknown and cannot bypass the remaining cost budget",
        );
      } else if (proposed.totals.costUsd > remaining.costUsd) {
        errors.push("proposed plan exceeds the remaining cost budget");
      }
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const reasons = new Set<ApprovalReason>();
  const budgetIncreased =
    proposed.totals.contextTokens > current.totals.contextTokens ||
    proposed.totals.toolCalls > current.totals.toolCalls ||
    proposed.totals.timeSeconds > current.totals.timeSeconds;
  if (scopeChanged(current.plan, proposed.plan) || budgetIncreased) {
    reasons.add("scope-change");
  }
  if (capabilityChanged(current.plan, proposed.plan)) {
    reasons.add("capability-change");
  }
  if (
    (current.totals.costUsd !== undefined &&
      proposed.totals.costUsd === undefined) ||
    (current.totals.costUsd !== undefined &&
      proposed.totals.costUsd !== undefined &&
      proposed.totals.costUsd > current.totals.costUsd)
  ) {
    reasons.add("cost-increase");
  }
  if (originNeedsApproval(input.currentOrigin, input.proposedOrigin)) {
    reasons.add("paid-cloud-origin");
  }
  const writeTransition = input.requestedMode === "write";
  if (writeTransition) {
    reasons.add("write-access");
    reasons.add("read-to-write");
  }
  const approvalReasons = APPROVAL_REASONS.filter((reason) =>
    reasons.has(reason),
  );
  const planVersion = Math.max(1, Math.floor(input.currentPlanVersion)) + 1;
  return {
    ok: true,
    plan: proposed.plan,
    order: proposed.order,
    totals: proposed.totals,
    planHash: proposed.planHash,
    planVersion,
    approvalReasons,
    requiresApproval: approvalReasons.length > 0,
    writeTransition,
    decisionReason:
      `Evidence-linked replan to plan version ${planVersion} from checks ${originatingIds.join(", ")}.` +
      (approvalReasons.length > 0
        ? ` Approval required: ${approvalReasons.join(", ")}.`
        : " No scope, cost, origin, capability, or write increase, so no approval is required.") +
      (writeTransition
        ? " Write execution is routed only through the M5 isolation boundary, never through the read-only plan path."
        : ""),
    originatingCheckIds: originatingIds,
  };
}

/** Human-readable approval prompt naming reasons and evidence. */
export function replanApprovalPrompt(approval: ApprovalState): string {
  return (
    `Replan approval requested (${approval.reasons.join(", ") || "approval"}). ` +
    `${approval.decisionReason} Originating checks: ${approval.originatingCheckIds.join(", ") || "none"}. ` +
    "Allow this replan? Denial blocks it and keeps the previous plan result."
  );
}

/** Settle a pending approval. Denial blocks or safely falls back. */
export function decideApproval(
  approval: ApprovalState,
  approved: boolean,
  now: number = Date.now(),
): ApprovalState {
  if (approval.status !== "pending") {
    return approval;
  }
  return {
    ...approval,
    status: approved ? "approved" : "denied",
    decidedAt: now,
    nextAction: approved
      ? approval.kind === "read-to-write"
        ? "Route the write only through the M5 isolation boundary."
        : approval.kind === "write-plan" ||
            approval.kind === "paid-cloud" ||
            approval.kind === "test-execution"
          ? "Execute the approved write plan sequentially. Apply remains a separate human action."
          : "Execute the approved plan version."
      : approval.kind === "write-plan" ||
          approval.kind === "paid-cloud" ||
          approval.kind === "test-execution"
        ? "Write plan approval denied. No write workers started and no files changed."
        : "Replan denied. Keep the previous plan result as BLOCKED or continue as a single agent, no workers started for the replan.",
  };
}
