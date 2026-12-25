/**
 * Diagnostics failure ledger contracts (issue #394).
 *
 * Local-only recurring failure memory. Events are allowlisted and
 * redacted before persistence: no prompts, chat content, tool
 * arguments or results, secrets, file contents, screenshots, full
 * private paths, or raw session, workspace, or lease ids.
 */
import type { ModelKindClass } from "../llm/modelKind";
import type { McpLoopStop } from "../tools/operations";

export type { ModelKindClass };

export type DiagnosticsMode = "off" | "monitor" | "safe-repairs";

export type FailureSeverity = "info" | "warning" | "severe";

export type FailureRecoveryOutcome =
  "recovered" | "user_action_needed" | "failed" | "unknown";

export interface FailureEvent {
  id: string;
  timestamp: number;
  fingerprint: string;
  category: string;
  source: string;
  reason?: string;
  severity: FailureSeverity;
  toolName?: string;
  mcpServerId?: string;
  /** Failing argument field names only. Never argument values. */
  fieldNames?: string[];
  providerKind?: string;
  /**
   * Coarse model kind class only (issue #477), for example
   * "local/system-message" or "cloud/native-tool". Never a model
   * name, provider key, endpoint host, or workspace path. Absent
   * on events recorded before kind attribution; those group as
   * "unknown" in the breakdown below.
   */
  modelKind?: ModelKindClass;
  sessionFingerprint?: string;
  workspaceFingerprint?: string;
  /**
   * Hash of the originating tool call id, for exact-delivery
   * dedupe. The raw id is never stored.
   */
  eventFingerprint?: string;
  recovery: FailureRecoveryOutcome;
  /**
   * Session-state recovery outcome (issue 440): attempted and
   * recovered, attempted and failed, or not attempted. Names and
   * classification only, never argument values or session ids.
   */
  sessionRecovery?: "recovered" | "failed" | "not-attempted";
  /**
   * Init outcome when recovery was attempted (issue 440): trusted
   * init tool identity, its classification, and attempt count.
   * Never argument values or session ids.
   */
  sessionRecoveryInit?: {
    toolName: string;
    classification: string;
    attempts: number;
  };
  /** MCP connection lifecycle generation at the failure (issue 440). */
  connectionGeneration?: number;
  appVersion?: string;
  engineGeneration?: number;
  /** Normalized, redacted, bounded message. Never raw user content. */
  message: string;
}

export interface RecurringFailureIssue {
  fingerprint: string;
  title: string;
  category: string;
  source: string;
  severity: FailureSeverity;
  count: number;
  firstSeen: number;
  lastSeen: number;
  sessionsAffected: number;
  /**
   * Event count per coarse model kind class (issue #477). Kind is
   * deliberately not part of the fingerprint: the same failure
   * from a local and a cloud model stays one recurring issue with
   * shared snooze and resolved state, and this breakdown carries
   * the attribution. Events without a stored kind count as
   * "unknown".
   */
  modelKinds: Record<string, number>;
  /** Share of events with recovery outcome "recovered", 0 to 1. */
  recoveryRate: number;
  /** Threshold crossed and not currently snoozed. */
  attention: boolean;
  snoozedUntil?: number;
  /** Set when a later recovery resolved every event in this issue. */
  resolvedAt?: number;
  /** Newest evidence first, bounded. */
  evidence: FailureEvent[];
}

export interface DiagnosticsListResult {
  mode: DiagnosticsMode;
  issues: RecurringFailureIssue[];
  attentionCount: number;
  totalEvents: number;
  corruptLines: number;
}

export interface DiagnosticsDismissInput {
  fingerprint: string;
}

export interface DiagnosticsSetModeInput {
  mode: DiagnosticsMode;
}

/**
 * Frontend-reported MCP tool failure (issue #436), for example an
 * unknown-tool denial that never reaches backend tool execution.
 * Allowlist-validated in backend: classification must be a known MCP
 * error code, names must be identifier-like, and no argument values,
 * error payloads, or secrets are accepted in this shape.
 */
export interface DiagnosticsRecordMcpToolFailureInput {
  classification: string;
  serverId?: string;
  toolName?: string;
  fieldNames?: string[];
  sessionId?: string;
  /**
   * Coarse model kind class derived by the frontend with the
   * shared derivation (issue #477). Backend allowlist-validates
   * it; anything else records as "unknown". Never a model name.
   */
  modelKind?: ModelKindClass;
  /**
   * Originating tool call id, for exact-delivery dedupe. Bounded
   * opaque value: backend validates the shape and stores only a
   * hash. Optional for backward compatibility with older senders,
   * which keep the legacy time-window dedupe.
   */
  eventId?: string;
}

/**
 * Loop-accounting codes accepted over IPC. POLICY_DENIED is loop-only:
 * it is deliberately not an MCP ledger classification, so a policy
 * denial can count toward the failure budget without creating a
 * diagnostics ledger event. PARSE_FAILED is for a dropped text-form
 * tool call with MCP intent (see the BEGIN_ARG handling); it is a
 * ledger classification because the model produced an unusable call.
 */
export const MCP_LOOP_FAILURE_CODES = [
  "SIDE_EFFECT_UNKNOWN",
  "NETWORK_TIMEOUT",
  "RATE_LIMITED",
  "QUOTA_EXCEEDED",
  "AUTH_MISSING",
  "AUTH_EXPIRED",
  "PERMISSION_DENIED",
  "VALIDATION_FAILED",
  "RESOURCE_NOT_FOUND",
  "STATE_CONFLICT",
  "UPSTREAM_ERROR",
  "TOOL_NOT_FOUND",
  "PROTOCOL_ERROR",
  "MCP_SERVER_UNREACHABLE",
  "DNS_FAILURE",
  "DESTRUCTIVE_ACTION_BLOCKED",
  "UNKNOWN_FAILURE",
  "POLICY_DENIED",
  "PARSE_FAILED",
] as const;

export type McpLoopFailureCode = (typeof MCP_LOOP_FAILURE_CODES)[number];

/**
 * Awaited MCP loop accounting (issue #437), separate from the
 * best-effort diagnostics ledger report above. The frontend awaits
 * this before deciding whether another model turn may run; the
 * ledger report is fire-and-forget and can never approve, deny, or
 * stop a run. Names and field names only, never argument values.
 */
export interface McpRecordLoopFailureInput {
  classification: McpLoopFailureCode;
  serverId?: string;
  toolName?: string;
  fieldNames?: string[];
  sessionId?: string;
  /** Originating tool call id: exact-delivery idempotency identity. */
  eventId?: string;
  /** Bounded detail token, for example a policy denial reason. */
  detailCode?: string;
}

export interface McpLoopStateRecord {
  consecutiveFailures: number;
  identicalFailures: number;
  failureSequence: string[];
  escalation?: string;
  stop?: McpLoopStop;
}

/**
 * Discriminated loop-accounting result. "counted" is the only outcome
 * that may let the run continue inside the budget. Every other
 * outcome (timeout, rejection, error, malformed reply, missing
 * session) is "unavailable" and must safe-stop the run: an
 * uncounted failure must never hand the model an unrestricted turn.
 */
export type McpRecordLoopFailureResult =
  | { status: "counted"; loop: McpLoopStateRecord }
  | {
      status: "unavailable";
      reason: "missing-session" | "invalid-report" | "accounting-error";
      stop: McpLoopStop;
    };

export function mcpLoopAccountingUnavailableStop(): McpLoopStop {
  return {
    consecutiveFailures: 0,
    failureSequence: [],
    recoverySteps: [
      "Start a new chat session, or retry after the connection to the core process recovers.",
    ],
    summary:
      "MCP failure loop accounting unavailable: stopped to prevent repeated failures. " +
      "The tool call was denied and no further model turn was started because this failure could not be counted in the session loop budget. " +
      "Start a new chat session, or retry after the connection to the core process recovers.",
  };
}

function isBoundedStringArray(
  value: unknown,
  maxItems: number,
  maxChars: number,
): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= maxItems &&
    value.every((item) => typeof item === "string" && item.length <= maxChars)
  );
}

function isMcpLoopStop(value: unknown): value is McpLoopStop {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const stop = value as Record<string, unknown>;
  return (
    typeof stop.consecutiveFailures === "number" &&
    Number.isFinite(stop.consecutiveFailures) &&
    stop.consecutiveFailures >= 0 &&
    stop.consecutiveFailures <= 1000 &&
    isBoundedStringArray(stop.failureSequence, 20, 256) &&
    isBoundedStringArray(stop.recoverySteps, 10, 1000) &&
    typeof stop.summary === "string" &&
    stop.summary.length > 0 &&
    stop.summary.length <= 4000
  );
}

/** Runtime shape check for the loop-accounting IPC reply. */
export function isMcpRecordLoopFailureResult(
  value: unknown,
): value is McpRecordLoopFailureResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const result = value as Record<string, unknown>;
  if (result.status === "unavailable") {
    return (
      (result.reason === "missing-session" ||
        result.reason === "invalid-report" ||
        result.reason === "accounting-error") &&
      isMcpLoopStop(result.stop)
    );
  }
  if (result.status !== "counted") return false;
  const loop = result.loop as Record<string, unknown> | undefined;
  if (!loop || typeof loop !== "object" || Array.isArray(loop)) {
    return false;
  }
  return (
    typeof loop.consecutiveFailures === "number" &&
    Number.isFinite(loop.consecutiveFailures) &&
    loop.consecutiveFailures >= 1 &&
    loop.consecutiveFailures <= 1000 &&
    typeof loop.identicalFailures === "number" &&
    Number.isFinite(loop.identicalFailures) &&
    loop.identicalFailures >= 1 &&
    loop.identicalFailures <= 1000 &&
    isBoundedStringArray(loop.failureSequence, 20, 256) &&
    (loop.escalation === undefined ||
      (typeof loop.escalation === "string" &&
        loop.escalation.length <= 2000)) &&
    (loop.stop === undefined || isMcpLoopStop(loop.stop))
  );
}

/** Deterministic root-cause diagnosis (issue #395). Diagnosis only. */
export type DiagnosisConfidence = "high" | "medium" | "low";

export type DiagnosisEvidenceRole = "direct" | "downstream" | "context";

export interface DiagnosisEvidence {
  eventId: string;
  timestamp: number;
  source: string;
  category: string;
  role: DiagnosisEvidenceRole;
  /** Normalized, redacted summary. Never raw user content. */
  summary: string;
}

export interface DiagnosisReport {
  fingerprint: string;
  /** Plain-language likely root, or null when no root is supported. */
  likelyRoot: string | null;
  rootKind: string;
  confidence: DiagnosisConfidence;
  confidenceReasons: string[];
  unknowns: string[];
  /** Chronological, oldest first. */
  evidence: DiagnosisEvidence[];
  directFailures: string[];
  downstreamSymptoms: string[];
  firstSeen: number;
  lastSeen: number;
  sessionsAffected: number;
  recoveryRate: number;
  recoveryWorks: boolean;
  /** Allowlisted repair id from the safe-repair catalog, if any. */
  suggestedRepairId?: string;
  codeFixArea?: string;
  verificationCheck: string;
  markdown: string;
  githubIssueDraft: string;
}

export interface DiagnosticsDiagnoseInput {
  fingerprint: string;
}

export interface DiagnosticsExportReportInput {
  fingerprint: string;
  format: "markdown" | "github-issue";
}

export interface DiagnosticsExportReportResult {
  filename: string;
  content: string;
}

/** Health-check registry and allowlisted safe repairs (issue #396). */
export type HealthStatus = "PASS" | "FAIL" | "SKIPPED" | "NOT RUN";

export interface HealthCheckResult {
  id: string;
  title: string;
  status: HealthStatus;
  timestamp: number;
  /** Bounded, redacted detail. Never secrets or full private paths. */
  detail: string;
  suggestedRepairId?: string;
}

export interface DiagnosticsHealthResult {
  mode: DiagnosticsMode;
  checks: HealthCheckResult[];
  /** Repair ids implemented in this build. */
  implementedRepairIds: string[];
}

export type RepairId =
  | "mcp-reconnect"
  | "mcp-disable"
  | "corrupt-session-quarantine"
  | "speech-backend-select";

export interface RepairPreviewInput {
  repairId: string;
  /** Typed per repair, validated in backend. Never a path or command. */
  params: Record<string, string>;
}

export interface RepairPreview {
  repairId: string;
  title: string;
  /** Exact change in plain language. No secret values. */
  preview: string;
  /** Hash of repair id, params, and preview. Approval must echo it. */
  previewToken: string;
  healthCheckId: string;
}

export interface RepairApplyInput extends RepairPreviewInput {
  /** Explicit approval of this specific preview. Blanket consent is invalid. */
  approved: true;
  previewToken: string;
}

export type RepairOutcome =
  "applied" | "rolled-back" | "rollback-failed" | "rejected" | "failed";

export interface RepairApplyResult {
  repairId: string;
  outcome: RepairOutcome;
  detail: string;
  health?: HealthCheckResult;
  /** Backup location class only, never a full private path. */
  backupClass?: string;
}
