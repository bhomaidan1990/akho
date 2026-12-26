import { describe, expect, it } from "vitest";

import {
  DecompositionPlan,
  validateDecompositionPlan,
} from "./decompositionPlan";
import {
  checkTypedWorkerResult,
  SubtaskExecutionRecord,
  synthesizeSequentialEvidence,
  waitingReasonFor,
  ZERO_USAGE,
} from "./sequentialExecution";
import { WorkerResult } from "./workerResult";

function plan(): DecompositionPlan {
  const result = validateDecompositionPlan({
    schemaVersion: 1,
    objective: "Trace routing and workers",
    subtasks: [
      {
        id: "a",
        objective: "Trace routing",
        acceptanceCriteria: ["evidence"],
        dependencies: [],
        requiredReadCapabilities: ["grep_search", "read_file"],
        risk: "low",
        budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
      },
      {
        id: "b",
        objective: "Trace workers",
        acceptanceCriteria: ["evidence"],
        dependencies: ["a"],
        requiredReadCapabilities: ["read_file"],
        risk: "low",
        budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
      },
    ],
  });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.plan;
}

const good: WorkerResult = {
  schemaVersion: 1,
  status: "completed",
  summary: "Routing is gated",
  findings: [
    {
      claim: "Flag gates routing",
      evidence: [
        {
          path: "backend/config/chatModelRouting.ts",
          line: 191,
          observation: "flag check",
          verified: true,
        },
      ],
    },
  ],
  filesRead: ["backend/config/chatModelRouting.ts"],
  blockers: [],
};

function record(
  id: string,
  status: SubtaskExecutionRecord["status"],
  result?: WorkerResult,
): SubtaskExecutionRecord {
  return {
    id,
    objective: id,
    status,
    attempt: 1,
    result,
    usage: { ...ZERO_USAGE, tokens: 100, toolCalls: 2, wallMs: 50 },
    repairTurns: 0,
  };
}

describe("checkTypedWorkerResult", () => {
  it("accepts verified evidence-backed success", () => {
    expect(checkTypedWorkerResult(good, plan().subtasks[0]).ok).toBe(true);
  });

  it("rejects empty and unsupported success", () => {
    const task = plan().subtasks[0];
    expect(
      checkTypedWorkerResult(
        { ...good, summary: " ", findings: [], filesRead: [] },
        task,
      ).ok,
    ).toBe(false);
    expect(
      checkTypedWorkerResult(
        {
          ...good,
          findings: [{ claim: "x", evidence: [] }],
        },
        task,
      ).ok,
    ).toBe(false);
    expect(
      checkTypedWorkerResult(
        {
          ...good,
          findings: [
            {
              claim: "x",
              evidence: [{ path: "a.ts", observation: "y", verified: false }],
            },
          ],
        },
        task,
      ).ok,
    ).toBe(false);
  });

  it("rejects out-of-scope evidence paths", () => {
    const task = plan().subtasks[0];
    for (const path of ["/etc/passwd", "../secret.ts", "https://x.test/a"]) {
      expect(
        checkTypedWorkerResult(
          {
            ...good,
            findings: [{ claim: "x", evidence: [{ path, observation: "y" }] }],
            filesRead: [path],
          },
          task,
        ).ok,
      ).toBe(false);
    }
  });

  it("passes honest blocked results with a reason, rejects silent ones", () => {
    const task = plan().subtasks[0];
    expect(
      checkTypedWorkerResult(
        {
          schemaVersion: 1,
          status: "blocked",
          summary: "",
          findings: [],
          filesRead: [],
          blockers: ["tool unavailable"],
        },
        task,
      ).ok,
    ).toBe(true);
    expect(
      checkTypedWorkerResult(
        {
          schemaVersion: 1,
          status: "blocked",
          summary: "",
          findings: [],
          filesRead: [],
          blockers: [],
        },
        task,
      ).ok,
    ).toBe(false);
  });
});

describe("waitingReasonFor and synthesis", () => {
  it("names waiting and blocked dependency reasons", () => {
    const p = plan();
    const records = new Map([
      ["a", record("a", "running")],
      ["b", record("b", "waiting")],
    ]);
    expect(waitingReasonFor(p.subtasks[1], records)).toContain(
      "Waiting for dependency a",
    );
    records.set("a", record("a", "failed"));
    expect(waitingReasonFor(p.subtasks[1], records)).toContain(
      "Blocked: dependency a ended as failed",
    );
    records.set("a", record("a", "completed", good));
    expect(waitingReasonFor(p.subtasks[1], records)).toBeUndefined();
  });

  it("synthesizes bounded typed findings without transcripts", () => {
    const synthesis = synthesizeSequentialEvidence(plan(), [
      record("a", "completed", good),
      {
        ...record("b", "blocked"),
        waitingReason: "Blocked: dependency a ended as failed",
      },
    ]);
    expect(synthesis.status).toBe("partial");
    expect(synthesis.text).toContain("Flag gates routing");
    expect(synthesis.text).toContain("backend/config/chatModelRouting.ts:191");
    expect(synthesis.text.length).toBeLessThanOrEqual(24000);
    expect(synthesis.totals.tokens).toBe(200);
    expect(synthesis.totals.costUsd).toBeUndefined();
  });
});

describe("conflict attribution", () => {
  it("contradictory findings stay attributed, never merged", () => {
    const record = (
      id: string,
      claim: string,
      observation: string,
    ): SubtaskExecutionRecord => ({
      id,
      objective: id,
      status: "completed",
      attempt: 1,
      usage: { ...ZERO_USAGE },
      repairTurns: 0,
      result: {
        schemaVersion: 1,
        status: "completed",
        summary: claim,
        findings: [
          {
            claim,
            evidence: [
              {
                path: "backend/a.ts",
                line: 10,
                observation,
                verified: true,
              },
            ],
          },
        ],
        filesRead: ["backend/a.ts"],
        blockers: [],
      },
    });
    const synthesis = synthesizeSequentialEvidence(plan(), [
      record("a", "Flag gates routing", "flag check present"),
      record("b", "Routing is ungated", "no flag check"),
    ]);
    expect(synthesis.conflicts).toHaveLength(1);
    expect(synthesis.conflicts[0].location).toBe("backend/a.ts:10");
    expect(
      synthesis.conflicts[0].entries.map((entry) => entry.subtaskId),
    ).toEqual(["a", "b"]);
    expect(synthesis.text).toContain("Conflict at backend/a.ts:10");
    expect(synthesis.text).toContain("attributed, not merged");
    // Both findings survive per subtask.
    expect(synthesis.subtasks[0].findings[0].claim).toBe("Flag gates routing");
    expect(synthesis.subtasks[1].findings[0].claim).toBe("Routing is ungated");
  });

  it("agreeing findings produce no conflict", () => {
    const synthesis = synthesizeSequentialEvidence(plan(), [
      {
        id: "a",
        objective: "a",
        status: "completed",
        attempt: 1,
        usage: { ...ZERO_USAGE },
        repairTurns: 0,
        result: good,
      },
    ]);
    expect(synthesis.conflicts).toEqual([]);
  });
});
