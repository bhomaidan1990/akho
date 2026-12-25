import { describe, expect, it } from "vitest";

import { parseDelegateTasks } from "./delegateResearch";

describe("parseDelegateTasks", () => {
  it("accepts a native tasks array", () => {
    expect(
      parseDelegateTasks({ tasks: [{ title: "A", prompt: "find a" }] }),
    ).toEqual([{ title: "A", prompt: "find a" }]);
  });

  it("accepts a JSON string tasks value from small local models", () => {
    expect(
      parseDelegateTasks({
        tasks: '[{"title":"A","prompt":"find a"}]',
      }),
    ).toEqual([{ title: "A", prompt: "find a" }]);
  });

  it("accepts a system-message arg_1 string with surrounding prose", () => {
    expect(
      parseDelegateTasks({
        arg_1: 'tasks: [{"title":"B","prompt":"find b"}] done',
      }),
    ).toEqual([{ title: "B", prompt: "find b" }]);
  });

  it("accepts a single title and prompt pair", () => {
    expect(parseDelegateTasks({ title: "C", prompt: "find c" })).toEqual([
      { title: "C", prompt: "find c" },
    ]);
  });

  it("rejects empty and malformed input", () => {
    expect(parseDelegateTasks({})).toEqual([]);
    expect(parseDelegateTasks({ tasks: "not json" })).toEqual([]);
    expect(parseDelegateTasks({ tasks: [{ title: "x" }] })).toEqual([]);
    expect(parseDelegateTasks(undefined)).toEqual([]);
  });
});
