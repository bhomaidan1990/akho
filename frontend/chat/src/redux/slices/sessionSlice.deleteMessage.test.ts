import { describe, expect, it } from "vitest";
import { deleteMessage, sessionSlice } from "./sessionSlice";

const item = (id: string, role: string) => ({
  message: { id, role, content: id },
  contextItems: [],
});

const remaining = (roles: string[], index: number) => {
  const state = {
    ...sessionSlice.getInitialState(),
    history: roles.map((role, i) => item(String(i), role)),
  } as any;
  return sessionSlice
    .reducer(state, deleteMessage(index))
    .history.map((entry) => entry.message.id);
};

describe("deleteMessage", () => {
  it("removes a plain prompt and response pair", () => {
    expect(remaining(["user", "assistant", "user", "assistant"], 1)).toEqual([
      "2",
      "3",
    ]);
  });

  it("removes the whole turn including thinking and tool results", () => {
    const roles = [
      "user",
      "assistant",
      "user",
      "thinking",
      "assistant",
      "tool",
      "assistant",
      "user",
      "assistant",
    ];
    expect(remaining(roles, 6)).toEqual(["0", "1", "7", "8"]);
  });

  it("does not wrap around when there is no earlier prompt", () => {
    expect(remaining(["assistant", "user", "assistant"], 0)).toEqual([
      "1",
      "2",
    ]);
  });

  it("ignores an index outside the history", () => {
    expect(remaining(["user", "assistant"], 5)).toEqual(["0", "1"]);
  });
});
