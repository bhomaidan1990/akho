import { describe, expect, it } from "vitest";

import { evaluateRetrievalCases } from "./evaluate.mjs";

describe("retrieval benchmark evaluator", () => {
  it("compares legacy and listwise context using hit rate, recall, and MRR", () => {
    const result = evaluateRetrievalCases(
      [
        {
          query: "find the parser",
          taskType: "bugfix",
          expectedPaths: ["src/parser.ts", "src/tokenizer.ts"],
          baselinePaths: ["src/other.ts", "src/parser.ts"],
          selectedPaths: ["src/tokenizer.ts", "src/parser.ts"],
          baselineTaskSuccess: true,
          listwiseTaskSuccess: true,
        },
        {
          query: "fix the cache",
          taskType: "feature",
          expectedPaths: ["src/cache.ts"],
          baselinePaths: ["src/cache.ts"],
          selectedPaths: ["src/other.ts"],
          baselineTaskSuccess: true,
          listwiseTaskSuccess: false,
        },
      ],
      2,
    );

    expect(result.queries).toBe(2);
    expect(result.baseline.hits).toBe(2);
    expect(result.listwise.hits).toBe(1);
    expect(result.baseline.recall).toBeCloseTo(2 / 3);
    expect(result.listwise.recall).toBeCloseTo(2 / 3);
    expect(result.baseline.mrr).toBe(0.75);
    expect(result.listwise.mrr).toBe(0.5);
    expect(result.delta.hits).toBe(-1);
    expect(result.perTaskType.bugfix.queries).toBe(1);
    expect(result.perTaskType.feature.listwise.hits).toBe(0);
    expect(result.downstreamTaskSuccess.baseline.rate).toBe(1);
    expect(result.downstreamTaskSuccess.listwise.rate).toBe(0.5);
    expect(result.downstreamTaskSuccess.deltaRate).toBe(-0.5);
  });

  it("rejects empty or incomplete benchmark inputs", () => {
    expect(() => evaluateRetrievalCases([])).toThrow();
    expect(() =>
      evaluateRetrievalCases([
        {
          query: "missing fields",
          expectedPaths: [],
          baselinePaths: [],
          selectedPaths: [],
        },
      ]),
    ).toThrow();
  });

  it("compares downstream success only on paired task outcomes", () => {
    const result = evaluateRetrievalCases([
      {
        query: "legacy-only task",
        expectedPaths: ["src/a.ts"],
        baselinePaths: ["src/a.ts"],
        selectedPaths: ["src/a.ts"],
        baselineTaskSuccess: true,
      },
      {
        query: "listwise-only task",
        expectedPaths: ["src/b.ts"],
        baselinePaths: ["src/b.ts"],
        selectedPaths: ["src/b.ts"],
        listwiseTaskSuccess: false,
      },
    ]);

    expect(result.downstreamTaskSuccess.baseline.evaluated).toBe(0);
    expect(result.downstreamTaskSuccess.listwise.evaluated).toBe(0);
    expect(result.downstreamTaskSuccess.deltaRate).toBeNull();
  });

  it("does not invent downstream success scores when they are not supplied", () => {
    const result = evaluateRetrievalCases([
      {
        query: "find the parser",
        expectedPaths: ["src/parser.ts"],
        baselinePaths: ["src/parser.ts"],
        selectedPaths: ["src/parser.ts"],
      },
    ]);

    expect(result.downstreamTaskSuccess.baseline.rate).toBeNull();
    expect(result.downstreamTaskSuccess.listwise.rate).toBeNull();
    expect(result.downstreamTaskSuccess.deltaRate).toBeNull();
  });
});
