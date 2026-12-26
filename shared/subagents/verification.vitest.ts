import { describe, expect, it, vi } from "vitest";

import {
  assessApplyVerification,
  assessCheckProvenance,
  normalizeCheckRecord,
  parseCheckRecords,
  verifyDeterministically,
} from "./verification";

const base = {
  runId: "run-1",
  attempt: 2,
  revision: "abc123",
  cwd: "/workspace",
  now: () => 1000,
};

describe("deterministic verification (issue #19)", () => {
  it("detects empty diff and out-of-scope files", async () => {
    const empty = await verifyDeterministically({
      ...base,
      claim: { completed: true },
      diff: { expected: true, changedFiles: [], allowedScope: ["src"] },
    });
    expect(empty.outcome).toBe("FAIL");
    expect(empty.checks.find((c) => c.id === "diff-scope")?.reason).toContain(
      "Empty diff",
    );
    const out = await verifyDeterministically({
      ...base,
      diff: {
        expected: true,
        changedFiles: ["src/a.ts", "secrets/key.pem"],
        allowedScope: ["src"],
      },
    });
    expect(out.outcome).toBe("FAIL");
    expect(out.checks[0].reason).toContain("Out-of-scope");
  });

  it("detects missing evidence and unsupported completion", async () => {
    const report = await verifyDeterministically({
      ...base,
      claim: { completed: true, summary: "done" },
      evidence: {
        requiredLocations: ["src/a.ts:10"],
        presentLocations: [],
      },
    });
    expect(report.outcome).toBe("FAIL");
    expect(
      report.checks.find((c) => c.id === "completion-claim")?.reason,
    ).toContain("Unsupported completion claim");
    const bare = await verifyDeterministically({
      ...base,
      claim: { completed: true },
    });
    expect(bare.outcome).toBe("FAIL");
  });

  it("keeps PASS FAIL SKIPPED NOT RUN distinct for commands", async () => {
    const report = await verifyDeterministically({
      ...base,
      commands: [
        { id: "unconfigured", command: "npm test" },
        {
          id: "gated",
          command: "npm test",
          configured: true,
          execute: vi.fn(async () => ({ exitStatus: 0 })),
        },
        {
          id: "failing",
          command: "npm run typecheck",
          configured: true,
          authorized: true,
          isolationApproved: true,
          execute: async () => ({ exitStatus: 2, output: "type error" }),
        },
        {
          id: "cancelled",
          command: "npm run lint",
          configured: true,
          authorized: true,
          isolationApproved: true,
          execute: async () => ({ exitStatus: null, cancelled: true }),
        },
      ],
    });
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(byId.unconfigured.outcome).toBe("NOT RUN");
    expect(byId.gated.outcome).toBe("NOT RUN");
    expect(byId.gated.reason).toContain("M5 isolation");
    expect(byId.failing.outcome).toBe("FAIL");
    expect(byId.failing.exitStatus).toBe(2);
    expect(byId.cancelled.outcome).toBe("NOT RUN");
    expect(byId["diff-scope"].outcome).toBe("SKIPPED");
    expect(report.outcome).toBe("FAIL");
    for (const check of report.checks) {
      expect(check.runId).toBe("run-1");
      expect(check.attempt).toBe(2);
      expect(check.revision).toBe("abc123");
      expect(check.cwd).toBe("/workspace");
    }
  });

  it("passes only on executed deterministic evidence", async () => {
    const report = await verifyDeterministically({
      ...base,
      claim: { completed: true },
      diff: {
        expected: true,
        changedFiles: ["src/a.ts"],
        allowedScope: ["src"],
      },
      evidence: {
        requiredLocations: ["src/a.ts:10"],
        presentLocations: ["src/a.ts:10"],
      },
      commands: [
        {
          id: "tests",
          command: "npm test",
          configured: true,
          authorized: true,
          isolationApproved: true,
          execute: async () => ({ exitStatus: 0, output: "ok" }),
        },
      ],
    });
    expect(report.outcome).toBe("PASS");
    expect(
      report.checks
        .filter((c) => c.required)
        .every((c) => c.evidenceKind === "executed"),
    ).toBe(true);
  });

  it("critic cannot upgrade skipped or unrun checks and is not run then", async () => {
    const run = vi.fn(async () => ({
      outcome: "PASS" as const,
      critic: { modelId: "critic-model", costUsd: 0.01 },
    }));
    const report = await verifyDeterministically({
      ...base,
      commands: [{ id: "tests", command: "npm test" }],
      critic: { criterion: "Looks complete", run },
    });
    expect(run).not.toHaveBeenCalled();
    expect(report.outcome).toBe("NOT RUN");
    expect(report.checks.find((c) => c.id === "tests")?.outcome).toBe(
      "NOT RUN",
    );
    expect(report.checks.find((c) => c.id === "critic")?.outcome).toBe(
      "NOT RUN",
    );
  });

  it("critic verdict is inferred, separate, and carries model and cost", async () => {
    const report = await verifyDeterministically({
      ...base,
      evidence: {
        requiredLocations: ["src/a.ts:1"],
        presentLocations: ["src/a.ts:1"],
      },
      critic: {
        criterion: "Explanation is clear",
        run: async () => ({
          outcome: "PASS",
          output: "clear",
          critic: { modelId: "critic-model", origin: "local", costUsd: 0 },
        }),
      },
    });
    const critic = report.checks.find((c) => c.id === "critic");
    expect(critic?.outcome).toBe("PASS");
    expect(critic?.evidenceKind).toBe("inferred");
    expect(critic?.required).toBe(false);
    expect(critic?.critic).toEqual({
      modelId: "critic-model",
      origin: "local",
      costUsd: 0,
    });
    expect(report.outcome).toBe("PASS");
  });

  it("downgrades inconsistent PASS and stale or duplicate evidence", () => {
    const record = {
      schemaVersion: 1,
      id: "tests",
      type: "command",
      runId: "run-1",
      attempt: 2,
      revision: "abc123",
      cwd: "/workspace",
      procedureKind: "command",
      procedure: "npm test",
      startedAt: 1,
      endedAt: 2,
      exitStatus: null,
      outcome: "PASS",
      evidenceKind: "inferred",
      output: "x".repeat(5000),
      artifactRefs: [],
      required: true,
    };
    const normalized = normalizeCheckRecord(record);
    expect(normalized?.outcome).toBe("NOT RUN");
    expect(normalized?.output.length).toBeLessThanOrEqual(1000);
    expect(normalized?.outputTruncated).toBe(true);

    const good = normalizeCheckRecord({
      ...record,
      exitStatus: 0,
      evidenceKind: "executed",
      output: "ok",
    })!;
    const assessed = assessCheckProvenance([good, good], {
      runId: "run-1",
      attempt: 2,
      revision: "different",
    });
    expect(assessed.every((c) => c.outcome === "NOT RUN")).toBe(true);
    expect(assessed[0].reason).toContain("Stale evidence");
  });

  it("outcomes survive serialization round trip", async () => {
    const report = await verifyDeterministically({
      ...base,
      commands: [{ id: "tests", command: "npm test" }],
    });
    const parsed = parseCheckRecords(JSON.parse(JSON.stringify(report.checks)));
    expect(parsed.map((c) => c.outcome)).toEqual(
      report.checks.map((c) => c.outcome),
    );
    expect(parseCheckRecords([{ schemaVersion: 99 }])).toEqual([]);
    expect(parseCheckRecords("nope")).toEqual([]);
  });
});

describe("Apply verification gate (issue #26)", () => {
  const hash = "a".repeat(64);
  const expected = {
    runId: "run-1",
    attempt: 2,
    revision: "abc123",
    diffContentHash: hash,
    changedFiles: ["src/a.ts"],
  };
  async function passingChecks() {
    const report = await verifyDeterministically({
      ...base,
      diffContentHash: hash,
      claim: { completed: true },
      diff: {
        expected: true,
        changedFiles: ["src/a.ts"],
        allowedScope: ["src"],
      },
      evidence: {
        requiredLocations: ["src/a.ts:10"],
        presentLocations: ["src/a.ts:10"],
      },
    });
    expect(report.outcome).toBe("PASS");
    return report.checks;
  }

  it("allows Apply only for exact run attempt revision and diff", async () => {
    const checks = await passingChecks();
    expect(assessApplyVerification(checks, expected).applicable).toBe(true);
    for (const stale of [
      { ...expected, runId: "run-2" },
      { ...expected, attempt: 3 },
      { ...expected, revision: "def456" },
      { ...expected, diffContentHash: "b".repeat(64) },
      { ...expected, diffContentHash: undefined },
      { ...expected, changedFiles: [] },
    ]) {
      const gate = assessApplyVerification(checks, stale);
      expect(gate.applicable).toBe(false);
      expect(gate.reasons.length).toBeGreaterThan(0);
    }
    expect(assessApplyVerification([], expected).applicable).toBe(false);
    expect(assessApplyVerification(undefined, expected).applicable).toBe(false);
  });

  it("blocks on failed, skipped, not-run, and forged PASS checks", async () => {
    const checks = await passingChecks();
    const failed = checks.map((check) =>
      check.id === "diff-scope"
        ? { ...check, outcome: "FAIL" as const, reason: "out of scope" }
        : check,
    );
    expect(assessApplyVerification(failed, expected).applicable).toBe(false);
    const notRun = [
      ...checks,
      {
        ...checks[0],
        id: "validation-commands",
        type: "command" as const,
        procedureKind: "command" as const,
        procedure: "npm test",
        outcome: "NOT RUN" as const,
        evidenceKind: "not-executed" as const,
        exitStatus: null,
        required: true,
      },
    ];
    const gate = assessApplyVerification(notRun, expected);
    expect(gate.applicable).toBe(false);
    expect(gate.reasons.join(" ")).toContain("NOT RUN");
    const forged = checks.map((check) =>
      check.id === "completion-claim"
        ? { ...check, evidenceKind: "inferred" as const }
        : check,
    );
    expect(assessApplyVerification(forged, expected).applicable).toBe(false);
    const criticOnly = checks.filter((check) => check.type !== "diff-scope");
    expect(assessApplyVerification(criticOnly, expected).applicable).toBe(
      false,
    );
  });
});
