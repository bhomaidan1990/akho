import { describe, expect, it } from "vitest";
import {
  INITIAL_SESSION_STATE,
  newSession,
  sessionSlice,
  setPlan,
} from "./sessionSlice";

const plan = {
  id: "plan-1",
  title: "Test plan",
  objective: "Test objective",
  summary: "Test summary",
  tasks: [
    {
      id: "task-1",
      title: "Implement",
      description: "Implement the feature",
      files: ["src/index.ts"],
      status: "pending" as const,
    },
  ],
  risks: [],
  testStrategy: ["Run tests"],
  status: "draft" as const,
  createdAt: 1,
  updatedAt: 1,
};

describe("session plan state", () => {
  it("stores plans and restores them when a session is loaded", () => {
    const withPlan = sessionSlice.reducer(INITIAL_SESSION_STATE, setPlan(plan));
    expect(withPlan.plan).toEqual(plan);

    const loaded = sessionSlice.reducer(
      INITIAL_SESSION_STATE,
      newSession({
        sessionId: "session-1",
        title: "Session with plan",
        workspaceDirectory: "/workspace",
        history: [],
        plan,
      }),
    );
    expect(loaded.plan).toEqual(plan);
  });

  it("clears the previous plan when starting a new session", () => {
    const withPlan = { ...INITIAL_SESSION_STATE, plan };
    const next = sessionSlice.reducer(withPlan, newSession());
    expect(next.plan).toBeUndefined();
  });
});
