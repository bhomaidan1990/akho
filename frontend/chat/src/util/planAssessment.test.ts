import { describe, expect, it, vi } from "vitest";
import {
  ComplexityAssessment,
  parseComplexityAssessment,
  PlanDecisionGate,
  planOffered,
  explainAgentRoute,
} from "./planAssessment";

const base: ComplexityAssessment = {
  schemaVersion: 1,
  band: "single_step",
  estimatedSteps: 2,
  independentSubtasks: 0,
  dependencyDepth: 1,
  ambiguity: "low",
  risk: "low",
  contextPressure: "low",
  needsInvestigation: false,
  splitRecommended: false,
  planRecommended: false,
  explicitPlanRequest: false,
  confidence: 0.9,
  rationale: "One operation plus verification.",
  subtaskOutline: [],
};

// Labeled eval cases: model assessment in, policy decision out.
const cases: [string, Partial<ComplexityAssessment>, boolean][] = [
  ["FFmpeg single vertical edit with caption and verify", {}, false],
  ["typo fix", { band: "trivial", estimatedSteps: 1 }, false],
  ["explain this function", { band: "trivial", estimatedSteps: 1 }, false],
  ["long single-operation prompt", { estimatedSteps: 3 }, false],
  [
    "short complex refactor",
    {
      band: "complex",
      estimatedSteps: 6,
      dependencyDepth: 3,
      splitRecommended: true,
      planRecommended: true,
    },
    true,
  ],
  [
    "schema migration plus API plus UI plus tests",
    {
      band: "multi_step",
      estimatedSteps: 5,
      dependencyDepth: 3,
      planRecommended: true,
    },
    true,
  ],
  [
    "ambiguous high risk change",
    {
      band: "multi_step",
      ambiguity: "high",
      risk: "high",
      planRecommended: false,
    },
    true,
  ],
  ["explicit plan request", { explicitPlanRequest: true }, true],
  [
    "low confidence multi step",
    { band: "multi_step", confidence: 0.3, planRecommended: false },
    true,
  ],
  [
    "confident multi step no plan",
    {
      band: "multi_step",
      estimatedSteps: 3,
      dependencyDepth: 1,
      planRecommended: false,
    },
    false,
  ],
];

describe("plan assessment policy eval", () => {
  it.each(cases)("%s", (_name, patch, expected) => {
    expect(planOffered({ ...base, ...patch })).toBe(expected);
  });
  it("explains why a simple single-step request stays in Agent", () => {
    const explanation = explainAgentRoute({
      ...base,
      band: "single_step",
      estimatedSteps: 2,
      dependencyDepth: 1,
      independentSubtasks: 0,
    });
    expect(explanation).toContain("Continuing in Agent");
    expect(explanation).toContain("single_step");
    expect(explanation).toContain("does not meet the Plan threshold");
    expect(explanation).toContain("dependency depth 1");
    expect(explanation).toContain("0 independent subtask");
  });

  it("parses strict schema and rejects unknown fields", () => {
    expect(parseComplexityAssessment(JSON.stringify(base))).toEqual(base);
    expect(
      parseComplexityAssessment(JSON.stringify({ ...base, extra: 1 })),
    ).toBeUndefined();
    expect(parseComplexityAssessment("not json")).toBeUndefined();
  });
  it("decision gate is exactly once, timeout continues Agent", async () => {
    vi.useFakeTimers();
    const gate = new PlanDecisionGate();
    const waiting = gate.wait("t1", 10_000);
    expect(gate.resolve("t1", "plan")).toBe(true);
    expect(gate.resolve("t1", "agent")).toBe(false);
    await expect(waiting).resolves.toBe("plan");
    const timed = gate.wait("t2", 10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(timed).resolves.toBe("agent");
    vi.useRealTimers();
  });
});
