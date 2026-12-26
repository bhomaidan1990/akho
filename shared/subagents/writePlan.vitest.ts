import { describe, expect, it } from "vitest";

import { validateDecompositionPlan } from "./decompositionPlan";
import {
  buildWritePlanApprovalRequest,
  writePlanApprovalPrompt,
  writePlanApprovalsSatisfied,
  writePlanPresentation,
} from "./writePlan";

const writeTask = (id: string, dependencies: string[] = []) => ({
  id,
  objective: `Edit ${id}`,
  acceptanceCriteria: [`${id} done`],
  dependencies,
  requiredReadCapabilities: ["read_file"],
  kind: "write",
  mode: "write",
  writeCapabilities: ["edit_file"],
  risk: "normal",
  budget: {
    contextTokens: 10000,
    toolCalls: 10,
    timeSeconds: 120,
    costUsd: 0.01,
  },
});
const readTask = (id: string, dependencies: string[] = []) => ({
  id,
  objective: `Read ${id}`,
  acceptanceCriteria: [`${id} answered`],
  dependencies,
  requiredReadCapabilities: ["read_file"],
  risk: "low",
  budget: {
    contextTokens: 8000,
    toolCalls: 8,
    timeSeconds: 60,
    costUsd: 0.005,
  },
});
const plan = {
  schemaVersion: 1,
  objective: "Fix the thing",
  subtasks: [readTask("inspect"), writeTask("patch", ["inspect"])],
};

describe("write subtask schema gate", () => {
  it("planner output cannot grant itself write permission by default", () => {
    const result = validateDecompositionPlan(plan);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join(" ")).toContain("explicit write plan approval");
    }
  });

  it("validates write tasks only when explicitly allowed", () => {
    const result = validateDecompositionPlan(plan, undefined, {
      allowWriteTasks: true,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.order).toEqual(["inspect", "patch"]);
      expect(result.plan.subtasks[1].kind).toBe("write");
    }
  });

  it("rejects kind and mode mismatch and read tasks with write caps", () => {
    const mismatch = {
      ...plan,
      subtasks: [
        readTask("inspect"),
        { ...writeTask("patch", ["inspect"]), mode: "read-only" },
      ],
    };
    expect(
      validateDecompositionPlan(mismatch, undefined, { allowWriteTasks: true })
        .ok,
    ).toBe(false);
    const escalation = {
      ...plan,
      subtasks: [
        { ...readTask("inspect"), writeCapabilities: ["write_file"] },
        writeTask("patch", ["inspect"]),
      ],
    };
    expect(
      validateDecompositionPlan(escalation, undefined, {
        allowWriteTasks: true,
      }).ok,
    ).toBe(false);
    const shell = {
      ...plan,
      subtasks: [
        readTask("inspect"),
        {
          ...writeTask("patch", ["inspect"]),
          writeCapabilities: ["run_terminal_command"],
        },
      ],
    };
    expect(
      validateDecompositionPlan(shell, undefined, { allowWriteTasks: true }).ok,
    ).toBe(false);
  });
});

describe("write plan approval presentation", () => {
  const validation = validateDecompositionPlan(plan, undefined, {
    allowWriteTasks: true,
  });
  if (!validation.ok) throw new Error("fixture plan must validate");
  const request = buildWritePlanApprovalRequest({
    plan: validation.plan,
    order: validation.order,
    planHash: validation.planHash,
    totals: validation.totals,
    modelTitle: "Fake Cloud",
    origin: "cloud",
    testExecutionEnabled: true,
  });

  it("presents sequence, model, origin, budgets, and cost before approval", () => {
    const text = writePlanPresentation(request);
    expect(text).toContain("inspect");
    expect(text).toContain("patch");
    expect(text).toContain("Fake Cloud");
    expect(text).toContain("origin: cloud");
    expect(text).toContain("estimated cost");
    expect(text).toContain("does not approve Apply");
    expect(text).toContain("not sandboxed");
  });

  it("requires separate approvals and binds them to the plan hash", () => {
    expect(request.requiredApprovals).toEqual([
      "write-plan",
      "paid-cloud",
      "test-execution",
    ]);
    expect(request.applyApproval).toBe("separate-human-action");
    expect(
      writePlanApprovalsSatisfied(request, [
        { kind: "write-plan", planHash: request.planHash, approved: true },
      ]),
    ).toBe(false);
    expect(
      writePlanApprovalsSatisfied(
        request,
        request.requiredApprovals.map((kind) => ({
          kind,
          planHash: "other-hash",
          approved: true,
        })),
      ),
    ).toBe(false);
    expect(
      writePlanApprovalsSatisfied(
        request,
        request.requiredApprovals.map((kind) => ({
          kind,
          planHash: request.planHash,
          approved: true,
        })),
      ),
    ).toBe(true);
    expect(writePlanApprovalPrompt(request, "paid-cloud")).toContain(
      "Separate approval",
    );
    expect(writePlanApprovalPrompt(request, "test-execution")).toContain(
      "host permissions",
    );
  });

  it("a denial wins over a contradictory approval (issue #11)", () => {
    const decisions = request.requiredApprovals.map((kind) => ({
      kind,
      planHash: request.planHash,
      approved: true,
    }));
    expect(
      writePlanApprovalsSatisfied(request, [
        ...decisions,
        {
          kind: "write-plan" as const,
          planHash: request.planHash,
          approved: false,
        },
      ]),
    ).toBe(false);
  });

  it("local origin with tests blocked needs only plan approval", () => {
    const local = buildWritePlanApprovalRequest({
      plan: validation.plan,
      order: validation.order,
      planHash: validation.planHash,
      totals: validation.totals,
      modelTitle: "Local",
      origin: "local",
      testExecutionEnabled: false,
    });
    expect(local.requiredApprovals).toEqual(["write-plan"]);
    expect(local.testExecution).toBe("blocked");
  });
});
