import { describe, expect, it } from "vitest";

import {
  capTotalResults,
  capWorkerResult,
  canTransitionWorker,
  clampMaxWorkers,
  emptyWorkerResult,
  extractJsonObject,
  parseWorkerResult,
  parseWorkerRunSnapshot,
  RESULT_CAPS,
  transitionWorker,
  WorkerResult,
} from "./workerResult";

describe("worker lifecycle transitions", () => {
  it("allows the normal queued to completed path", () => {
    expect(canTransitionWorker("queued", "running")).toBe(true);
    expect(canTransitionWorker("running", "completed")).toBe(true);
    expect(transitionWorker("running", "cancelling")).toBe("cancelling");
    expect(canTransitionWorker("cancelling", "cancelled")).toBe(true);
  });

  it("rejects exits from terminal states so late results cannot win", () => {
    for (const terminal of [
      "completed",
      "failed",
      "cancelled",
      "timed_out",
      "budget_exhausted",
      "blocked",
      "interrupted",
    ] as const) {
      expect(canTransitionWorker(terminal, "running")).toBe(false);
      expect(canTransitionWorker(terminal, "completed")).toBe(false);
    }
    expect(() => transitionWorker("cancelled", "completed")).toThrow(
      "Illegal worker transition",
    );
  });

  it("rejects skipping the queue", () => {
    expect(canTransitionWorker("queued", "completed")).toBe(false);
  });
});

describe("extractJsonObject", () => {
  it("parses a plain object", () => {
    expect(extractJsonObject('{"a":1}')).toEqual({ a: 1 });
  });

  it("parses fenced JSON with trailing tokens, the PR #129 failure", () => {
    const text =
      'Here is the result:\n```json\n{"summary":"done","findings":[]}\n```\nHope that helps } {';
    expect(extractJsonObject(text)).toEqual({
      summary: "done",
      findings: [],
    });
  });

  it("ignores braces inside strings", () => {
    expect(extractJsonObject('{"summary":"a } b { c"} trailing')).toEqual({
      summary: "a } b { c",
    });
  });

  it("returns undefined for prose without an object", () => {
    expect(extractJsonObject("no json here")).toBeUndefined();
    expect(extractJsonObject('{"unterminated":')).toBeUndefined();
  });
});

describe("parseWorkerResult", () => {
  it("accepts a valid result and stamps schema version and status", () => {
    const parsed = parseWorkerResult({
      summary: "Found it",
      findings: [
        {
          claim: "callTool dispatches built-ins",
          evidence: [
            {
              path: "backend/tools/callTool.ts",
              line: 410,
              observation: "switch",
            },
          ],
        },
      ],
      filesRead: ["backend/tools/callTool.ts"],
      blockers: [],
      confidence: 0.9,
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.result.schemaVersion).toBe(1);
      expect(parsed.result.status).toBe("completed");
      expect(parsed.result).not.toHaveProperty("confidence");
    }
  });

  it("rejects malformed findings with a plain error", () => {
    const parsed = parseWorkerResult({
      summary: "x",
      findings: [{ claim: "y", evidence: [{ path: "a.ts" }] }],
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error).toContain("Invalid worker result");
    }
  });

  it("rejects non-objects", () => {
    expect(parseWorkerResult("prose").ok).toBe(false);
    expect(parseWorkerResult(undefined).ok).toBe(false);
  });
});

describe("result caps", () => {
  it("truncates fields visibly and enforces the per-worker cap", () => {
    const big: WorkerResult = {
      schemaVersion: 1,
      status: "completed",
      summary: "s".repeat(5000),
      findings: Array.from({ length: 30 }, (_, i) => ({
        claim: `claim ${i} ` + "c".repeat(1000),
        evidence: Array.from({ length: 10 }, () => ({
          path: "p".repeat(500),
          observation: "o".repeat(1000),
        })),
      })),
      filesRead: Array.from({ length: 100 }, (_, i) => `file${i}.ts`),
      blockers: Array.from({ length: 20 }, () => "b".repeat(1000)),
    };
    const capped = capWorkerResult(big);
    expect(capped.truncated).toBe(true);
    expect(capped.summary).toContain("[truncated]");
    expect(capped.findings.length).toBeLessThanOrEqual(RESULT_CAPS.maxFindings);
    expect(JSON.stringify(capped).length).toBeLessThanOrEqual(
      RESULT_CAPS.resultChars + 100,
    );
  });

  it("caps the total payload returned to the parent", () => {
    const make = (): WorkerResult => ({
      ...emptyWorkerResult("completed", "summary"),
      findings: Array.from({ length: 12 }, (_, i) => ({
        claim: `claim ${i} ` + "c".repeat(500),
        evidence: [
          { path: "a.ts", line: 1, observation: "o".repeat(300) },
          { path: "b.ts", line: 2, observation: "o".repeat(300) },
        ],
      })),
    });
    const capped = capTotalResults([make(), make(), make()]);
    const total = capped.reduce(
      (sum, result) => sum + JSON.stringify(result).length,
      0,
    );
    expect(total).toBeLessThanOrEqual(RESULT_CAPS.totalResultChars + 500);
    expect(capped.some((result) => result.truncated)).toBe(true);
  });
});

describe("parseWorkerRunSnapshot", () => {
  it("parses a snapshot embedded in tool output", () => {
    const snapshot = {
      runId: "run-1",
      createdAt: 1,
      workers: [
        {
          workerId: "w1",
          title: "Research",
          status: "cancelled",
          modelTitle: "Local",
          modelLocation: "Local",
          elapsedMs: 10,
          tokensUsed: 5,
          contextTokens: 100,
          toolsAllowed: ["ls"],
          toolsCalled: [],
          validationFailures: 0,
        },
      ],
    };
    expect(parseWorkerRunSnapshot(JSON.stringify(snapshot))).toEqual(snapshot);
    expect(parseWorkerRunSnapshot("not json")).toBeUndefined();
  });
});

describe("clampMaxWorkers", () => {
  it("clamps to 1..3 with default 3", () => {
    expect(clampMaxWorkers(undefined)).toBe(3);
    expect(clampMaxWorkers(0)).toBe(1);
    expect(clampMaxWorkers(99)).toBe(3);
    expect(clampMaxWorkers(2)).toBe(2);
  });
});

describe("parseWorkerResult caps", () => {
  it("truncates overlong observation visibly instead of rejecting", () => {
    const parsed = parseWorkerResult({
      summary: "s",
      findings: [
        {
          claim: "c",
          evidence: [{ path: "a.ts", line: 3, observation: "x".repeat(900) }],
        },
      ],
      filesRead: ["a.ts"],
      blockers: [],
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.result.truncated).toBe(true);
      expect(
        parsed.result.findings[0].evidence[0].observation.length,
      ).toBeLessThanOrEqual(400);
      expect(parsed.result.findings[0].evidence[0].observation).toContain(
        "[truncated]",
      );
    }
  });
});
