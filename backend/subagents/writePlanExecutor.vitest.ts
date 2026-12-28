import { describe, expect, it } from "vitest";

import { validateDecompositionPlan } from "@continuedev/shared/subagents/decompositionPlan";
import { emptyWorkerResult } from "@continuedev/shared/subagents/workerResult";

import { executeWritePlanSequentially } from "./writePlanExecutor";

const task = (
  id: string,
  kind: "read" | "write",
  dependencies: string[] = [],
) => ({
  id,
  objective: `${kind} ${id}`,
  acceptanceCriteria: [`${id} done`],
  dependencies,
  requiredReadCapabilities: ["read_file"],
  ...(kind === "write"
    ? { kind, mode: "write", writeCapabilities: ["edit_file"] }
    : {}),
  risk: "normal",
  budget: { contextTokens: 10000, toolCalls: 10, timeSeconds: 120 },
});
const planInput = {
  schemaVersion: 1,
  objective: "Fix",
  subtasks: [
    task("inspect", "read"),
    task("patch", "write", ["inspect"]),
    task("verify", "write", ["patch"]),
  ],
};
const validation = validateDecompositionPlan(planInput, undefined, {
  allowWriteTasks: true,
});
if (!validation.ok) throw new Error("fixture plan must validate");
const completed = {
  result: {
    ...emptyWorkerResult("completed", "done"),
    status: "completed" as const,
  },
};

describe("executeWritePlanSequentially", () => {
  it("runs strictly one at a time in dependency order", async () => {
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;
    const result = await executeWritePlanSequentially({
      plan: validation.plan,
      order: validation.order,
      runSubtask: async ({ subtask }) => {
        started.push(subtask.id);
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return completed;
      },
    });
    expect(started).toEqual(["inspect", "patch", "verify"]);
    expect(maxActive).toBe(1);
    expect(result.status).toBe("completed");
    expect(result.workersStarted).toBe(3);
  });

  it("pending diff stops the sequence and blocks later writers", async () => {
    const started: string[] = [];
    const result = await executeWritePlanSequentially({
      plan: validation.plan,
      order: validation.order,
      runSubtask: async ({ subtask }) => {
        started.push(subtask.id);
        return subtask.id === "patch"
          ? { ...completed, pendingDiff: true }
          : completed;
      },
    });
    expect(started).toEqual(["inspect", "patch"]);
    expect(result.status).toBe("pending-diff");
    expect(result.records[1].status).toBe("pending-diff");
    expect(result.records[2].status).toBe("waiting");
    expect(result.notice).toContain("Apply or Reject");
  });

  it("failed dependency stops dependent writes", async () => {
    const started: string[] = [];
    const result = await executeWritePlanSequentially({
      plan: validation.plan,
      order: validation.order,
      runSubtask: async ({ subtask }) => {
        started.push(subtask.id);
        return {
          result: emptyWorkerResult("failed", "nope", ["boom"]),
        };
      },
    });
    expect(started).toEqual(["inspect"]);
    expect(result.status).toBe("failed");
    expect(result.records[1].status).toBe("waiting");
  });

  it("retry with prior completed ids does not duplicate work", async () => {
    const started: string[] = [];
    const result = await executeWritePlanSequentially({
      plan: validation.plan,
      order: validation.order,
      attempt: 2,
      priorCompletedIds: ["inspect", "patch"],
      onlySubtaskIds: ["verify"],
      runSubtask: async ({ subtask, attempt }) => {
        started.push(`${subtask.id}:${attempt}`);
        return completed;
      },
    });
    expect(started).toEqual(["verify:2"]);
    expect(result.status).toBe("completed");
    expect(result.records[0].attempt).toBe(1);
  });

  it("cancellation before start starts zero workers", async () => {
    const controller = new AbortController();
    controller.abort();
    let started = 0;
    const result = await executeWritePlanSequentially({
      plan: validation.plan,
      order: validation.order,
      parentSignal: controller.signal,
      runSubtask: async () => {
        started++;
        return completed;
      },
    });
    expect(started).toBe(0);
    expect(result.status).toBe("cancelled");
  });
});
