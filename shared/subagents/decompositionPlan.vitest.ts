import { describe, expect, it } from "vitest";

import {
  assessDecomposition,
  decompositionToPlanDocument,
  validateDecompositionPlan,
} from "./decompositionPlan";

const task = (id: string, dependencies: string[] = [], extra = {}) => ({
  id,
  objective: `Investigate ${id}`,
  acceptanceCriteria: [`${id} answered with evidence`],
  dependencies,
  requiredReadCapabilities: ["read_file", "grep_search"],
  risk: "normal",
  budget: { contextTokens: 10000, toolCalls: 10, timeSeconds: 120 },
  ...extra,
});

const plan = (subtasks: unknown[]) => ({
  schemaVersion: 1,
  objective: "Understand the system",
  subtasks,
});

describe("assessDecomposition", () => {
  it("bypasses simple tasks", () => {
    const result = assessDecomposition({
      taskType: "simple",
      scopeFiles: 2,
      independentAreas: 1,
      acceptanceCriteria: 1,
      risk: "low",
    });
    expect(result.decompose).toBe(false);
  });

  it("multi-file scope alone never triggers", () => {
    const result = assessDecomposition({
      taskType: "complex",
      scopeFiles: 200,
      contextTokens: 90000,
      contextLimit: 100000,
      independentAreas: 1,
      acceptanceCriteria: 1,
      risk: "high",
    });
    expect(result.decompose).toBe(false);
  });

  it("triggers on independent areas, criteria and context pressure", () => {
    const result = assessDecomposition({
      taskType: "complex",
      scopeFiles: 30,
      contextTokens: 80000,
      contextLimit: 100000,
      independentAreas: 3,
      acceptanceCriteria: 4,
      risk: "normal",
    });
    expect(result.decompose).toBe(true);
    expect(result.score).toBeGreaterThanOrEqual(4);
  });

  it("unknown context pressure does not invent a score", () => {
    const result = assessDecomposition({
      taskType: "standard",
      scopeFiles: 5,
      independentAreas: 2,
      acceptanceCriteria: 2,
      risk: "low",
    });
    expect(result.decompose).toBe(false);
  });
});

describe("validateDecompositionPlan", () => {
  it("accepts a valid plan and orders sequentially by dependency", () => {
    const result = validateDecompositionPlan(
      plan([task("synthesis", ["a", "b"]), task("a"), task("b", ["a"])]),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.order).toEqual(["a", "b", "synthesis"]);
      expect(result.planHash).toMatch(/^[0-9a-f]{8}$/);
      const doc = decompositionToPlanDocument(result.plan, {
        id: "plan-1",
        title: "Decomposition",
        now: 123,
      });
      expect(doc.tasks.map((t) => t.id)).toEqual(["a", "b", "synthesis"]);
      expect(doc.tasks[2].dependencies).toEqual(["a", "b"]);
      expect(doc.tasks[0].status).toBe("pending");
    }
  });

  it("preserves explicit vision requirements and defaults them off", () => {
    const withVision = validateDecompositionPlan(
      plan([task("a", [], { requiresVision: true }), task("b")]),
    );
    expect(withVision.ok).toBe(true);
    if (withVision.ok) {
      expect(withVision.plan.subtasks[0].requiresVision).toBe(true);
      expect(withVision.plan.subtasks[1].requiresVision).toBe(false);
    }
    const malformed = validateDecompositionPlan(
      plan([task("a", [], { requiresVision: "yes" }), task("b")]),
    );
    expect(malformed.ok).toBe(false);
  });

  it("preserves bounded task context and required file scope through validation and PlanDocument conversion", () => {
    const context =
      "Original request constraints and relevant workspace file paths.";
    const files = ["src/a.ts", "test/a.test.ts"];
    const result = validateDecompositionPlan(
      plan([
        task("a", [], { context, files }),
        task("b", [], {
          context: "Inspect related tests.",
          files: ["src/b.ts"],
        }),
      ]),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.plan.subtasks[0].context).toBe(context);
      expect(result.plan.subtasks[0].files).toEqual(files);
      const doc = decompositionToPlanDocument(result.plan, {
        id: "plan-context",
        title: "Context handoff",
        now: 123,
      });
      expect(doc.tasks[0].description).toBe("Investigate a");
      expect(doc.tasks[0].context).toBe(context);
      expect(doc.tasks[0].files).toEqual(files);
    }
    const tooLong = validateDecompositionPlan(
      plan([task("a", [], { context: "x".repeat(12001) }), task("b")]),
    );
    expect(tooLong.ok).toBe(false);
  });

  it("bounds and validates the required workspace file list", () => {
    const valid = validateDecompositionPlan(
      plan([
        task("a", [], { files: ["src/a.ts", "test/a.test.ts"] }),
        task("b"),
      ]),
    );
    expect(valid.ok).toBe(true);
    expect(
      validateDecompositionPlan(
        plan([
          task("a", [], {
            files: Array.from({ length: 41 }, () => "src/a.ts"),
          }),
          task("b"),
        ]),
      ).ok,
    ).toBe(false);
    expect(
      validateDecompositionPlan(
        plan([task("a", [], { files: [""] }), task("b")]),
      ).ok,
    ).toBe(false);
  });

  it("rejects malformed output", () => {
    expect(validateDecompositionPlan("nope").ok).toBe(false);
    expect(validateDecompositionPlan(plan([task("only")])).ok).toBe(false);
    expect(
      validateDecompositionPlan({
        ...plan([task("a"), task("b")]),
        schemaVersion: 2,
      }).ok,
    ).toBe(false);
  });

  it("allows exactly one write task only for an explicitly approved Plan dispatch", () => {
    const singleWrite = plan([
      task("single-write", [], {
        objective: "Implement the reviewed change",
        kind: "write",
        mode: "write",
        writeCapabilities: ["edit_file"],
        risk: "normal",
      }),
    ]);

    expect(validateDecompositionPlan(singleWrite).ok).toBe(false);
    expect(
      validateDecompositionPlan(singleWrite, undefined, {
        allowWriteTasks: true,
      }).ok,
    ).toBe(false);
    const approved = validateDecompositionPlan(singleWrite, undefined, {
      allowWriteTasks: true,
      allowSingleWriteTask: true,
    });
    expect(approved.ok).toBe(true);
    if (approved.ok) {
      expect(approved.order).toEqual(["single-write"]);
      expect(approved.plan.subtasks).toHaveLength(1);
    }

    const singleRead = plan([task("single-read")]);
    expect(
      validateDecompositionPlan(singleRead, undefined, {
        allowWriteTasks: true,
        allowSingleWriteTask: true,
      }).ok,
    ).toBe(false);
  });

  it("rejects nested subtasks and unknown fields (issue #8)", () => {
    const nested = validateDecompositionPlan(
      plan([task("a", [], { subtasks: [task("inner")] }), task("b")]),
    );
    expect(nested.ok).toBe(false);
    const smuggled = validateDecompositionPlan(
      plan([task("a", [], { terminal: true }), task("b")]),
    );
    expect(smuggled.ok).toBe(false);
    const planLevel = validateDecompositionPlan({
      ...plan([task("a"), task("b")]),
      workers: 4,
    });
    expect(planLevel.ok).toBe(false);
  });

  it("rejects duplicate ids and unknown dependencies", () => {
    const dup = validateDecompositionPlan(plan([task("a"), task("a")]));
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.errors.join(" ")).toContain("duplicate");
    const unknown = validateDecompositionPlan(
      plan([task("a", ["ghost"]), task("b")]),
    );
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.errors.join(" ")).toContain("unknown");
  });

  it("rejects cycles and self dependencies", () => {
    const cycle = validateDecompositionPlan(
      plan([task("a", ["b"]), task("b", ["a"])]),
    );
    expect(cycle.ok).toBe(false);
    if (!cycle.ok) expect(cycle.errors.join(" ")).toContain("cycle");
    expect(
      validateDecompositionPlan(plan([task("a", ["a"]), task("b")])).ok,
    ).toBe(false);
  });

  it("rejects over-limit task counts and string limits", () => {
    const many = Array.from({ length: 9 }, (_, i) => task(`t${i}`));
    expect(validateDecompositionPlan(plan(many)).ok).toBe(false);
    const long = task("a", [], { objective: "x".repeat(601) });
    expect(validateDecompositionPlan(plan([long, task("b")])).ok).toBe(false);
  });

  it("rejects capability escalation and write mode attempts", () => {
    const write = task("a", [], { requiredReadCapabilities: ["edit_file"] });
    expect(validateDecompositionPlan(plan([write, task("b")])).ok).toBe(false);
    const terminal = task("a", [], {
      requiredReadCapabilities: ["run_terminal_command"],
    });
    expect(validateDecompositionPlan(plan([terminal, task("b")])).ok).toBe(
      false,
    );
    const mode = task("a", [], { mode: "write" });
    expect(validateDecompositionPlan(plan([mode, task("b")])).ok).toBe(false);
    const smuggled = task("a", [], { permissions: ["write"] });
    expect(validateDecompositionPlan(plan([smuggled, task("b")])).ok).toBe(
      false,
    );
    const claimed = task("a", [], { status: "completed" });
    expect(validateDecompositionPlan(plan([claimed, task("b")])).ok).toBe(
      false,
    );
  });

  it("rejects aggregate budget exhaustion", () => {
    const big = (id: string) =>
      task(id, [], {
        budget: { contextTokens: 150000, toolCalls: 80, timeSeconds: 1000 },
      });
    const result = validateDecompositionPlan(plan([big("a"), big("b")]));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toContain("aggregate");
  });

  it("unknown cost cannot bypass a configured cost cap", () => {
    const result = validateDecompositionPlan(plan([task("a"), task("b")]), {
      maxContextTokens: 200000,
      maxToolCalls: 120,
      maxTimeSeconds: 1800,
      maxCostUsd: 1,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toContain("cost");
  });

  it("rejects dependency depth beyond the limit", () => {
    const chain = [
      task("a"),
      task("b", ["a"]),
      task("c", ["b"]),
      task("d", ["c"]),
      task("e", ["d"]),
    ];
    const result = validateDecompositionPlan(plan(chain));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toContain("depth");
  });
});
