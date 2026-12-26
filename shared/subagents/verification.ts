/**
 * Deterministic verification and check provenance (issue #19, M3.S2).
 *
 * Pure module. Every check is a versioned record tied to an exact
 * run, attempt, and revision. PASS, FAIL, SKIPPED, and NOT RUN are
 * distinct end to end: unavailable, cancelled, unconfigured, or
 * unexecuted checks are NOT RUN, never PASS. A critic runs only
 * when deterministic checks cannot decide, its verdict is recorded
 * as inferred evidence in its own record, and it can never upgrade
 * a skipped, unavailable, or unrun check. Repository-controlled
 * commands stay gated by the M5 isolation policy: without explicit
 * authorization and isolation approval they are NOT RUN.
 */

export const CHECK_RECORD_SCHEMA_VERSION = 1;

export type CheckOutcome = "PASS" | "FAIL" | "SKIPPED" | "NOT RUN";
export type CheckType =
  "diff-scope" | "evidence" | "completion-claim" | "command" | "critic";
export type EvidenceKind = "executed" | "inferred" | "not-executed";

export const CHECK_CAPS = {
  idChars: 128,
  procedureChars: 512,
  cwdChars: 512,
  revisionChars: 256,
  outputChars: 1000,
  reasonChars: 512,
  maxArtifactRefs: 16,
  artifactRefChars: 300,
  maxChecks: 64,
} as const;

export interface CriticProvenance {
  modelId: string;
  origin?: string;
  /** Undefined means unknown cost, never treated as zero. */
  costUsd?: number;
}

export interface CheckRecord {
  schemaVersion: typeof CHECK_RECORD_SCHEMA_VERSION;
  id: string;
  type: CheckType;
  runId: string;
  attempt: number;
  revision: string;
  cwd: string;
  procedureKind: "command" | "procedure";
  procedure: string;
  startedAt: number;
  endedAt: number;
  exitStatus: number | null;
  outcome: CheckOutcome;
  evidenceKind: EvidenceKind;
  output: string;
  outputTruncated: boolean;
  artifactRefs: string[];
  reason?: string;
  required: boolean;
  critic?: CriticProvenance;
  /**
   * Complete-diff content hash this check was executed against,
   * issue #26. Apply requires it to match the reviewed diff, so
   * verification of one diff can never authorize another.
   */
  diffContentHash?: string;
}

function bound(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const OUTCOMES: readonly CheckOutcome[] = [
  "PASS",
  "FAIL",
  "SKIPPED",
  "NOT RUN",
];
const TYPES: readonly CheckType[] = [
  "diff-scope",
  "evidence",
  "completion-claim",
  "command",
  "critic",
];

/**
 * Normalize an untrusted check record. Inconsistent PASS claims are
 * downgraded to NOT RUN, never upgraded: PASS requires executed
 * evidence (a critic PASS is inferred, separate, and never
 * required), and a command PASS requires exit status 0. SKIPPED
 * and NOT RUN carry no exit status and no executed evidence.
 */
export function normalizeCheckRecord(input: unknown): CheckRecord | undefined {
  if (!isRecord(input) || input.schemaVersion !== CHECK_RECORD_SCHEMA_VERSION) {
    return undefined;
  }
  const str = (key: string): string =>
    typeof input[key] === "string" ? (input[key] as string) : "";
  const id = bound(str("id").trim(), CHECK_CAPS.idChars);
  const runId = bound(str("runId").trim(), CHECK_CAPS.idChars);
  const revision = bound(str("revision").trim(), CHECK_CAPS.revisionChars);
  const type = TYPES.includes(input.type as CheckType)
    ? (input.type as CheckType)
    : undefined;
  if (!id || !runId || !revision || !type) {
    return undefined;
  }
  const attempt =
    typeof input.attempt === "number" &&
    Number.isInteger(input.attempt) &&
    input.attempt >= 1
      ? input.attempt
      : 1;
  const startedAt =
    typeof input.startedAt === "number" && Number.isFinite(input.startedAt)
      ? input.startedAt
      : 0;
  const endedAt = Math.max(
    startedAt,
    typeof input.endedAt === "number" && Number.isFinite(input.endedAt)
      ? input.endedAt
      : startedAt,
  );
  let outcome: CheckOutcome = OUTCOMES.includes(input.outcome as CheckOutcome)
    ? (input.outcome as CheckOutcome)
    : "NOT RUN";
  let evidenceKind: EvidenceKind =
    input.evidenceKind === "executed" || input.evidenceKind === "inferred"
      ? input.evidenceKind
      : "not-executed";
  let exitStatus =
    typeof input.exitStatus === "number" && Number.isInteger(input.exitStatus)
      ? input.exitStatus
      : null;
  let reason =
    typeof input.reason === "string" && input.reason.trim()
      ? bound(input.reason.trim(), CHECK_CAPS.reasonChars)
      : undefined;
  const procedureKind =
    input.procedureKind === "command" ? "command" : "procedure";
  let required = input.required !== false;

  if (outcome === "SKIPPED" || outcome === "NOT RUN") {
    exitStatus = null;
    evidenceKind = "not-executed";
  }
  if (outcome === "PASS") {
    const criticPass = type === "critic" && evidenceKind === "inferred";
    if (!criticPass && evidenceKind !== "executed") {
      outcome = "NOT RUN";
      exitStatus = null;
      evidenceKind = "not-executed";
      reason = reason ?? "PASS claimed without executed evidence.";
    } else if (procedureKind === "command" && exitStatus !== 0) {
      outcome = "NOT RUN";
      exitStatus = null;
      evidenceKind = "not-executed";
      reason = reason ?? "Command PASS claimed without exit status 0.";
    }
  }
  if (type === "critic") {
    // A critic verdict is inferred evidence. It is never a required
    // deterministic check, so it cannot satisfy one.
    required = false;
    if (outcome === "PASS" || outcome === "FAIL") {
      evidenceKind = "inferred";
      exitStatus = null;
    }
  }
  const rawOutput = typeof input.output === "string" ? input.output : "";
  const outputTruncated =
    input.outputTruncated === true || rawOutput.length > CHECK_CAPS.outputChars;
  const diffContentHash =
    typeof input.diffContentHash === "string" &&
    /^[a-f0-9]{16,128}$/i.test(input.diffContentHash.trim())
      ? input.diffContentHash.trim().toLowerCase()
      : undefined;
  const criticRaw = isRecord(input.critic) ? input.critic : undefined;
  const critic: CriticProvenance | undefined =
    criticRaw &&
    typeof criticRaw.modelId === "string" &&
    criticRaw.modelId.trim()
      ? {
          modelId: bound(criticRaw.modelId.trim(), CHECK_CAPS.idChars),
          ...(typeof criticRaw.origin === "string" && criticRaw.origin.trim()
            ? { origin: bound(criticRaw.origin.trim(), 64) }
            : {}),
          ...(typeof criticRaw.costUsd === "number" &&
          Number.isFinite(criticRaw.costUsd) &&
          criticRaw.costUsd >= 0
            ? { costUsd: criticRaw.costUsd }
            : {}),
        }
      : undefined;
  return {
    schemaVersion: CHECK_RECORD_SCHEMA_VERSION,
    id,
    type,
    runId,
    attempt,
    revision,
    cwd: bound(str("cwd") || ".", CHECK_CAPS.cwdChars),
    procedureKind,
    procedure: bound(str("procedure"), CHECK_CAPS.procedureChars),
    startedAt,
    endedAt,
    exitStatus,
    outcome,
    evidenceKind,
    output: bound(rawOutput, CHECK_CAPS.outputChars),
    outputTruncated,
    artifactRefs: Array.isArray(input.artifactRefs)
      ? input.artifactRefs
          .filter(
            (ref): ref is string => typeof ref === "string" && !!ref.trim(),
          )
          .slice(0, CHECK_CAPS.maxArtifactRefs)
          .map((ref) => bound(ref.trim(), CHECK_CAPS.artifactRefChars))
      : [],
    ...(reason ? { reason } : {}),
    required,
    ...(critic ? { critic } : {}),
    ...(diffContentHash ? { diffContentHash } : {}),
  };
}

export function parseCheckRecords(input: unknown): CheckRecord[] {
  if (!Array.isArray(input)) {
    return [];
  }
  return input
    .slice(0, CHECK_CAPS.maxChecks)
    .map(normalizeCheckRecord)
    .filter((record): record is CheckRecord => record !== undefined);
}

/**
 * Reject stale evidence: a record from another run, attempt, or
 * revision, or a duplicate check id, becomes NOT RUN with the
 * reason recorded. Stale PASS is never silently reused.
 */
export function assessCheckProvenance(
  records: CheckRecord[],
  expected: { runId: string; attempt: number; revision: string },
): CheckRecord[] {
  const seen = new Set<string>();
  return records.slice(0, CHECK_CAPS.maxChecks).map((record) => {
    const stale =
      record.runId !== expected.runId ||
      record.attempt !== expected.attempt ||
      record.revision !== expected.revision;
    const duplicate = seen.has(record.id);
    seen.add(record.id);
    if (!stale && !duplicate) {
      return record;
    }
    return {
      ...record,
      outcome: "NOT RUN" as const,
      evidenceKind: "not-executed" as const,
      exitStatus: null,
      reason: duplicate
        ? `Duplicate check id ${record.id}; only the first record counts.`
        : `Stale evidence for run ${record.runId} attempt ${record.attempt} revision ${record.revision}; expected run ${expected.runId} attempt ${expected.attempt} revision ${expected.revision}.`,
    };
  });
}

export interface CommandCheckSpec {
  id: string;
  command: string;
  required?: boolean;
  /** False or absent means the check is not configured: NOT RUN. */
  configured?: boolean;
  /** Repository-controlled commands need explicit authorization. */
  authorized?: boolean;
  /** M5 isolation gate. Without it the command never runs. */
  isolationApproved?: boolean;
  execute?: () => Promise<{
    exitStatus: number | null;
    output?: string;
    artifactRefs?: string[];
    cancelled?: boolean;
    unavailable?: boolean;
  }>;
}

export interface CriticVerdict {
  outcome: "PASS" | "FAIL" | "NOT RUN";
  output?: string;
  reason?: string;
  critic?: CriticProvenance;
}

export interface VerificationInput {
  runId: string;
  attempt: number;
  revision: string;
  cwd: string;
  /** Binds every produced check to this exact diff, issue #26. */
  diffContentHash?: string;
  now?: () => number;
  claim?: { completed: boolean; summary?: string };
  diff?: {
    /** True when the task was expected to change files. */
    expected: boolean;
    changedFiles: string[];
    /** Allowed path prefixes. Empty means no scope restriction. */
    allowedScope: string[];
  };
  evidence?: {
    requiredLocations: string[];
    presentLocations: string[];
  };
  commands?: CommandCheckSpec[];
  /** Subjective criterion deterministic checks cannot decide. */
  critic?: {
    criterion: string;
    run: () => Promise<CriticVerdict>;
  };
}

export interface VerificationReport {
  schemaVersion: typeof CHECK_RECORD_SCHEMA_VERSION;
  runId: string;
  attempt: number;
  revision: string;
  outcome: CheckOutcome;
  checks: CheckRecord[];
}

function inScope(file: string, allowedScope: string[]): boolean {
  const normalized = file.replace(/\\/g, "/").replace(/^\.\//, "");
  return allowedScope.some((prefix) => {
    const p = prefix
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/\/$/, "");
    return normalized === p || normalized.startsWith(`${p}/`);
  });
}

/**
 * Deterministic-first verification. Diff, evidence, and command
 * checks run first. The critic runs only when every required
 * deterministic check passed and a subjective criterion remains;
 * otherwise its record is NOT RUN and no outcome is upgraded.
 */
export async function verifyDeterministically(
  input: VerificationInput,
): Promise<VerificationReport> {
  const now = input.now ?? Date.now;
  const checks: CheckRecord[] = [];
  const base = {
    schemaVersion: CHECK_RECORD_SCHEMA_VERSION,
    runId: input.runId,
    attempt: input.attempt,
    revision: input.revision,
    cwd: input.cwd,
    ...(input.diffContentHash
      ? { diffContentHash: input.diffContentHash }
      : {}),
  } as const;
  const push = (record: Omit<CheckRecord, keyof typeof base>) => {
    const normalized = normalizeCheckRecord({ ...base, ...record });
    if (normalized) {
      checks.push(normalized);
    }
  };

  // Diff and scope.
  {
    const startedAt = now();
    if (!input.diff?.expected) {
      push({
        id: "diff-scope",
        type: "diff-scope",
        procedureKind: "procedure",
        procedure: "Compare changed files with expected scope",
        startedAt,
        endedAt: now(),
        exitStatus: null,
        outcome: "SKIPPED",
        evidenceKind: "not-executed",
        output: "",
        outputTruncated: false,
        artifactRefs: [],
        reason: "No file change was expected for this run.",
        required: false,
      });
    } else {
      const changed = [...new Set(input.diff.changedFiles)];
      const outOfScope =
        input.diff.allowedScope.length > 0
          ? changed.filter((file) => !inScope(file, input.diff!.allowedScope))
          : [];
      const outcome: CheckOutcome =
        changed.length === 0 || outOfScope.length > 0 ? "FAIL" : "PASS";
      push({
        id: "diff-scope",
        type: "diff-scope",
        procedureKind: "procedure",
        procedure: "Compare changed files with expected scope",
        startedAt,
        endedAt: now(),
        exitStatus: null,
        outcome,
        evidenceKind: "executed",
        output: changed.slice(0, 32).join("\n"),
        outputTruncated: changed.length > 32,
        artifactRefs: changed.slice(0, CHECK_CAPS.maxArtifactRefs),
        reason:
          changed.length === 0
            ? "Empty diff: a change was expected but no file changed."
            : outOfScope.length > 0
              ? `Out-of-scope files: ${outOfScope.slice(0, 8).join(", ")}`
              : undefined,
        required: true,
      });
    }
  }

  // Required evidence locations.
  {
    const startedAt = now();
    const required = input.evidence?.requiredLocations ?? [];
    if (required.length === 0) {
      push({
        id: "evidence-locations",
        type: "evidence",
        procedureKind: "procedure",
        procedure: "Check required evidence locations are present",
        startedAt,
        endedAt: now(),
        exitStatus: null,
        outcome: "SKIPPED",
        evidenceKind: "not-executed",
        output: "",
        outputTruncated: false,
        artifactRefs: [],
        reason: "No evidence locations were required.",
        required: false,
      });
    } else {
      const present = new Set(input.evidence?.presentLocations ?? []);
      const missing = required.filter((location) => !present.has(location));
      push({
        id: "evidence-locations",
        type: "evidence",
        procedureKind: "procedure",
        procedure: "Check required evidence locations are present",
        startedAt,
        endedAt: now(),
        exitStatus: null,
        outcome: missing.length > 0 ? "FAIL" : "PASS",
        evidenceKind: "executed",
        output: [...present].slice(0, 32).join("\n"),
        outputTruncated: present.size > 32,
        artifactRefs: [...present].slice(0, CHECK_CAPS.maxArtifactRefs),
        reason:
          missing.length > 0
            ? `Missing evidence locations: ${missing.slice(0, 8).join(", ")}`
            : undefined,
        required: true,
      });
    }
  }

  // Exact validation commands, gated by authorization and M5 isolation.
  for (const spec of (input.commands ?? []).slice(0, CHECK_CAPS.maxChecks)) {
    const startedAt = now();
    const notRun = (reason: string) =>
      push({
        id: spec.id,
        type: "command",
        procedureKind: "command",
        procedure: spec.command,
        startedAt,
        endedAt: now(),
        exitStatus: null,
        outcome: "NOT RUN",
        evidenceKind: "not-executed",
        output: "",
        outputTruncated: false,
        artifactRefs: [],
        reason,
        required: spec.required !== false,
      });
    if (spec.configured !== true) {
      notRun("Check is not configured.");
      continue;
    }
    if (spec.authorized !== true || spec.isolationApproved !== true) {
      notRun(
        "Repository-controlled command is gated by the M5 isolation policy and was not run.",
      );
      continue;
    }
    if (!spec.execute) {
      notRun("Command executor is unavailable.");
      continue;
    }
    try {
      const result = await spec.execute();
      if (result.cancelled) {
        notRun("Command was cancelled before it completed.");
      } else if (result.unavailable || result.exitStatus === null) {
        notRun("Command tool was unavailable or produced no exit status.");
      } else {
        push({
          id: spec.id,
          type: "command",
          procedureKind: "command",
          procedure: spec.command,
          startedAt,
          endedAt: now(),
          exitStatus: result.exitStatus,
          outcome: result.exitStatus === 0 ? "PASS" : "FAIL",
          evidenceKind: "executed",
          output: result.output ?? "",
          outputTruncated: false,
          artifactRefs: result.artifactRefs ?? [],
          reason:
            result.exitStatus === 0
              ? undefined
              : `Command exited with status ${result.exitStatus}.`,
          required: spec.required !== false,
        });
      }
    } catch (error) {
      notRun(
        `Command tool was unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const deterministic = checks.filter((check) => check.required);
  const deterministicPassed = deterministic.every(
    (check) => check.outcome === "PASS",
  );

  // Critic only where deterministic checks cannot decide, and only
  // after they pass. It never upgrades another check.
  if (input.critic) {
    const startedAt = now();
    if (!deterministicPassed) {
      push({
        id: "critic",
        type: "critic",
        procedureKind: "procedure",
        procedure: input.critic.criterion,
        startedAt,
        endedAt: now(),
        exitStatus: null,
        outcome: "NOT RUN",
        evidenceKind: "not-executed",
        output: "",
        outputTruncated: false,
        artifactRefs: [],
        reason:
          "Deterministic checks did not all pass, so the critic was not run and cannot upgrade them.",
        required: false,
      });
    } else {
      try {
        const verdict = await input.critic.run();
        push({
          id: "critic",
          type: "critic",
          procedureKind: "procedure",
          procedure: input.critic.criterion,
          startedAt,
          endedAt: now(),
          exitStatus: null,
          outcome: verdict.outcome,
          evidenceKind:
            verdict.outcome === "NOT RUN" ? "not-executed" : "inferred",
          output: verdict.output ?? "",
          outputTruncated: false,
          artifactRefs: [],
          reason: verdict.reason,
          required: false,
          critic: verdict.critic,
        });
      } catch (error) {
        push({
          id: "critic",
          type: "critic",
          procedureKind: "procedure",
          procedure: input.critic.criterion,
          startedAt,
          endedAt: now(),
          exitStatus: null,
          outcome: "NOT RUN",
          evidenceKind: "not-executed",
          output: "",
          outputTruncated: false,
          artifactRefs: [],
          reason: `Critic was unavailable: ${error instanceof Error ? error.message : String(error)}`,
          required: false,
        });
      }
    }
  }

  // Completion claim last: it is supported only by the checks above.
  {
    const startedAt = now();
    if (!input.claim?.completed) {
      push({
        id: "completion-claim",
        type: "completion-claim",
        procedureKind: "procedure",
        procedure: "Check the completion claim against recorded checks",
        startedAt,
        endedAt: now(),
        exitStatus: null,
        outcome: "SKIPPED",
        evidenceKind: "not-executed",
        output: "",
        outputTruncated: false,
        artifactRefs: [],
        reason: "No completion was claimed.",
        required: false,
      });
    } else {
      const blockers = checks.filter(
        (check) =>
          (check.required && check.outcome !== "PASS") ||
          check.outcome === "FAIL",
      );
      const supported = checks.some(
        (check) => check.required && check.outcome === "PASS",
      );
      push({
        id: "completion-claim",
        type: "completion-claim",
        procedureKind: "procedure",
        procedure: "Check the completion claim against recorded checks",
        startedAt,
        endedAt: now(),
        exitStatus: null,
        outcome: blockers.length > 0 || !supported ? "FAIL" : "PASS",
        evidenceKind: "executed",
        output: input.claim.summary ?? "",
        outputTruncated: false,
        artifactRefs: [],
        reason:
          blockers.length > 0
            ? `Unsupported completion claim: ${blockers
                .map((check) => `${check.id} is ${check.outcome}`)
                .join(", ")}.`
            : !supported
              ? "Unsupported completion claim: no required check passed."
              : undefined,
        required: true,
      });
    }
  }

  const assessed = assessCheckProvenance(checks, input);
  const required = assessed.filter((check) => check.required);
  const outcome: CheckOutcome = assessed.some(
    (check) => check.outcome === "FAIL",
  )
    ? "FAIL"
    : required.some((check) => check.outcome === "NOT RUN") ||
        assessed.some(
          (check) => check.type === "critic" && check.outcome === "NOT RUN",
        )
      ? "NOT RUN"
      : required.some((check) => check.outcome === "SKIPPED")
        ? "SKIPPED"
        : "PASS";
  return {
    schemaVersion: CHECK_RECORD_SCHEMA_VERSION,
    runId: input.runId,
    attempt: input.attempt,
    revision: input.revision,
    outcome,
    checks: assessed,
  };
}

export interface ApplyVerificationAssessment {
  /** True only when human Apply may be enabled for this exact diff. */
  applicable: boolean;
  /** Bounded human-readable blockers, empty when applicable. */
  reasons: string[];
  /** Normalized, provenance-assessed checks behind the decision. */
  checks: CheckRecord[];
}

/**
 * Verification gate for human Apply, issue #26 (M5.S3).
 *
 * Apply is applicable only when provenance-backed required checks
 * passed for the exact run, attempt, base revision, and complete
 * diff content hash being applied. Empty diffs, a missing content
 * hash, missing evidence, any FAIL, and any required SKIPPED or
 * NOT RUN check are non-applicable: a PASS claim based on skipped
 * or unrun checks never authorizes Apply, and stale verification
 * from another run, attempt, revision, or diff is rejected.
 * A critic verdict is inferred and non-required, so it can block
 * on FAIL but can never satisfy a required deterministic check.
 */
export function assessApplyVerification(
  input: unknown,
  expected: {
    runId: string;
    attempt: number;
    revision: string;
    diffContentHash?: string;
    changedFiles?: string[];
  },
): ApplyVerificationAssessment {
  const reasons: string[] = [];
  const parsed = parseCheckRecords(Array.isArray(input) ? input : []);
  const checks = assessCheckProvenance(parsed, expected);
  if (
    expected.changedFiles !== undefined &&
    expected.changedFiles.length === 0
  ) {
    reasons.push("Diff is empty: there is nothing verified to apply.");
  }
  if (!expected.diffContentHash) {
    reasons.push(
      "Diff has no content hash, so verification cannot be bound to this exact diff.",
    );
  }
  if (checks.length === 0) {
    reasons.push(
      "No verification evidence is recorded for this run, attempt, and base revision.",
    );
  }
  for (const type of ["diff-scope", "completion-claim"] as const) {
    const check = checks.find((entry) => entry.type === type);
    if (!check) {
      reasons.push(`Required ${type} check is missing.`);
    } else if (!check.required || check.outcome !== "PASS") {
      reasons.push(
        `Required ${type} check is ${check.outcome}, not PASS${check.reason ? `: ${check.reason}` : "."}`,
      );
    } else if (check.evidenceKind !== "executed") {
      reasons.push(
        `Required ${type} check has ${check.evidenceKind} evidence, not executed evidence.`,
      );
    } else if (
      expected.diffContentHash &&
      check.diffContentHash !== expected.diffContentHash.toLowerCase()
    ) {
      reasons.push(
        `Required ${type} check was executed against a different diff, so it cannot authorize this Apply.`,
      );
    }
  }
  for (const check of checks) {
    if (check.outcome === "FAIL") {
      reasons.push(
        `Check ${check.id} FAILED${check.reason ? `: ${check.reason}` : "."}`,
      );
    } else if (
      check.required &&
      (check.outcome === "SKIPPED" || check.outcome === "NOT RUN")
    ) {
      reasons.push(
        `Required check ${check.id} is ${check.outcome}${check.reason ? `: ${check.reason}` : "."}`,
      );
    }
  }
  const bounded = [...new Set(reasons)].slice(0, 8);
  return { applicable: bounded.length === 0, reasons: bounded, checks };
}
