import { describe, expect, it } from "vitest";

import { phaseBWriteWorkerRunId } from "./writeRunIdentity";

describe("phaseBWriteWorkerRunId", () => {
  it("is deterministic and separates attempts, tasks and plans", () => {
    const first = phaseBWriteWorkerRunId(
      "plan-write-plan-a-task-b-1",
      "task-b",
    );
    expect(first).toBe(
      phaseBWriteWorkerRunId("plan-write-plan-a-task-b-1", "task-b"),
    );
    expect(first).toMatch(/^write-[0-9a-f]{32}$/);
    expect(
      new Set([
        first,
        phaseBWriteWorkerRunId("plan-write-plan-a-task-b-2", "task-b"),
        phaseBWriteWorkerRunId("plan-write-plan-c-task-b-1", "task-b"),
        phaseBWriteWorkerRunId("plan-write-plan-a-task-b-1", "task-c"),
      ]).size,
    ).toBe(4);
  });

  it("rejects malformed or oversized identities", () => {
    expect(() => phaseBWriteWorkerRunId("../escape", "task-1")).toThrow(
      /parent dispatch id is invalid/,
    );
    expect(() => phaseBWriteWorkerRunId("dispatch-1", "../task")).toThrow(
      /task id is invalid/,
    );
    expect(() => phaseBWriteWorkerRunId("x".repeat(129), "task-1")).toThrow(
      /parent dispatch id is invalid/,
    );
  });
});
