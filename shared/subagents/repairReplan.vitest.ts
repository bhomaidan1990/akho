import { describe, expect, it } from "vitest";

import {
  assessVerificationFailure,
  decideApproval,
  MAX_REPAIR_ATTEMPTS,
  parseRepairReplanState,
  RepairHistoryEntry,
  validateReplanProposal,
} from "./repairReplan";
import { CheckRecord } from "./verification";

const expected = { runId: "run-1", attempt: 1, revision: "hash-a" };

function check(partial: Partial<CheckRecord> = {}): CheckRecord {
  return {
    schemaVersion: 1,
    id: "evidence",
    type: "evidence",
    runId: "run-1",
    attempt: 1,
    revision: "hash-a",
    cwd: ".",
    procedureKind: "procedure",
    procedure: "check evidence",
    startedAt: 1,
    endedAt: 2,
    exitStatus: null,
    outcome: "FAIL",
    evidenceKind: "executed",
    output: "missing backend/a.ts:3",
    outputTruncated: false,
    artifactRefs: [],
    reason: "Required evidence location is missing.",
    required: true,
    ...partial,
  };
}

function history(count: number): RepairHistoryEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    schemaVersion: 1 as const,
    id: `repair-${index + 1}`,
    subtaskId: "a",
    attempt: 1,
    repairAttempt: index + 1,
    failureCategory: "unsupported-claim" as const,
    modelId: "fake",
    outcome: "still-failing" as const,
    tokens: 10,
    latencyMs: 5,
    checkIds: ["completion-claim"],
    provenanceRef: "check:completion-claim:hash-a",
    startedAt: 1,
    endedAt: 2,
  }));
}

function plan(objectiveB = "Trace b", costB?: number, capsB = ["read_file"]) {
  return {
    schemaVersion: 1,
    objective: "Trace areas",
    subtasks: [
      {
        id: "a",
        objective: "Trace a",
        acceptanceCriteria: ["evidence"],
        dependencies: [],
        requiredReadCapabilities: ["read_file"],
        risk: "low",
        budget: {
          contextTokens: 8000,
          toolCalls: 8,
          timeSeconds: 300,
          costUsd: 0,
        },
      },
      {
        id: "b",
        objective: objectiveB,
        acceptanceCriteria: ["evidence"],
        dependencies: ["a"],
        requiredReadCapabilities: capsB,
        risk: "low",
        budget: {
          contextTokens: 8000,
          toolCalls: 8,
          timeSeconds: 300,
          ...(costB === undefined ? {} : { costUsd: costB }),
        },
      },
    ],
  };
}

describe("assessVerificationFailure", () => {
  it("allows at most two repairs, then BLOCKED", () => {
    const claim = check({
      id: "completion-claim",
      type: "completion-claim",
      reason: "Completion claim is unsupported.",
    });
    expect(
      assessVerificationFailure({
        checks: [claim],
        expected,
        repairHistory: history(1),
        subtaskId: "a",
      }).action,
    ).toBe("repair");
    const blocked = assessVerificationFailure({
      checks: [claim],
      expected,
      repairHistory: history(MAX_REPAIR_ATTEMPTS),
      subtaskId: "a",
    });
    expect(blocked.action).toBe("blocked");
    expect(blocked.decisionReason).toContain("BLOCKED");
    expect(blocked.nextAction).toContain("Review");
  });

  it("missing evidence is replan eligible, stale evidence is blocked", () => {
    expect(
      assessVerificationFailure({
        checks: [check()],
        expected,
        repairHistory: [],
      }).action,
    ).toBe("replan-eligible");
    const stale = assessVerificationFailure({
      checks: [check({ revision: "old" })],
      expected,
      repairHistory: [],
    });
    expect(stale.action).toBe("blocked");
    expect(stale.failureCategory).toBe("stale-evidence");
  });

  it("critic failure alone never proves a wrong assumption", () => {
    const critic = check({
      id: "critic",
      type: "critic",
      evidenceKind: "inferred",
      required: false,
      reason: "Assumption wrong according to critic.",
    });
    expect(
      assessVerificationFailure({
        checks: [critic],
        expected,
        repairHistory: [],
      }).action,
    ).toBe("repair");
  });

  it("required NOT RUN and exhausted budget block visibly", () => {
    expect(
      assessVerificationFailure({
        checks: [check({ outcome: "NOT RUN", evidenceKind: "not-executed" })],
        expected,
        repairHistory: [],
      }).failureCategory,
    ).toBe("check-unavailable");
    expect(
      assessVerificationFailure({
        checks: [check()],
        expected,
        repairHistory: [],
        budgetExhausted: true,
      }).failureCategory,
    ).toBe("budget-exhausted");
  });
});

describe("validateReplanProposal", () => {
  it("evidence-linked scope and capability change requires approval", () => {
    const result = validateReplanProposal({
      currentPlan: plan("Trace b", 0),
      proposedPlan: plan("Trace b and c", 0, ["read_file", "grep_search"]),
      checks: [check()],
      expected,
      originatingCheckIds: ["evidence"],
      currentPlanVersion: 1,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.planVersion).toBe(2);
      expect(result.approvalReasons).toContain("scope-change");
      expect(result.approvalReasons).toContain("capability-change");
      expect(result.requiresApproval).toBe(true);
    }
  });

  it("cost increase, cloud origin, and read-to-write require approval", () => {
    const result = validateReplanProposal({
      currentPlan: plan("Trace b", 0),
      proposedPlan: plan("Trace b", 2),
      checks: [check()],
      expected,
      originatingCheckIds: ["evidence"],
      currentPlanVersion: 1,
      currentOrigin: "local",
      proposedOrigin: "cloud",
      requestedMode: "write",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.approvalReasons).toEqual(
        expect.arrayContaining([
          "cost-increase",
          "paid-cloud-origin",
          "write-access",
          "read-to-write",
        ]),
      );
      expect(result.writeTransition).toBe(true);
      expect(result.decisionReason).toContain("M5 isolation boundary");
    }
  });

  it("rejects stale, inferred, unsupported, identical, and over-budget replans", () => {
    const base = {
      currentPlan: plan("Trace b", 0),
      proposedPlan: plan("Trace other", 0),
      expected,
      originatingCheckIds: ["evidence"],
      currentPlanVersion: 1,
    };
    expect(
      validateReplanProposal({ ...base, checks: [check({ attempt: 2 })] }).ok,
    ).toBe(false);
    expect(
      validateReplanProposal({
        ...base,
        checks: [
          check({ type: "critic", evidenceKind: "inferred", required: false }),
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateReplanProposal({
        ...base,
        checks: [
          check({
            id: "evidence",
            type: "completion-claim",
            reason: "unsupported",
          }),
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateReplanProposal({
        ...base,
        proposedPlan: plan("Trace b", 0),
        checks: [check()],
      }).ok,
    ).toBe(false);
    const overBudget = validateReplanProposal({
      ...base,
      checks: [check()],
      remainingBudget: { contextTokens: 10, toolCalls: 1, timeSeconds: 1 },
    });
    expect(overBudget.ok).toBe(false);
    if (!overBudget.ok) {
      expect(overBudget.errors.join(" ")).toContain("remaining context budget");
    }
  });

  it("denial blocks with a safe fallback and state round-trips bounded", () => {
    const denied = decideApproval(
      {
        schemaVersion: 1,
        id: "approval-1",
        kind: "replan",
        status: "pending",
        reasons: ["scope-change"],
        decisionReason: "Scope changed.",
        originatingCheckIds: ["evidence"],
        planVersion: 2,
        requestedAt: 10,
      },
      false,
      20,
    );
    expect(denied.status).toBe("denied");
    expect(denied.nextAction).toContain("no workers started");
    const parsed = parseRepairReplanState({
      schemaVersion: 1,
      repairAttempts: 2,
      replanCount: 1,
      planVersion: 2,
      decisionReason: "Blocked after repairs.",
      approval: denied,
      history: history(2),
      blocked: { evidenceCheckIds: ["evidence"], nextAction: "Review." },
    });
    expect(parsed?.history).toHaveLength(2);
    expect(parsed?.approval?.status).toBe("denied");
    expect(parsed?.blocked?.nextAction).toBe("Review.");
  });
});
