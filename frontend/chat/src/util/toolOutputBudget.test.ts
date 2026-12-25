import { describe, expect, it } from "vitest";

import {
  budgetToolOutputForModel,
  CLIENT_TOOL_ERROR_CHAR_CAP,
} from "./toolOutputBudget";

describe("budgetToolOutputForModel", () => {
  it("caps frontend-created output model view, preserves original", () => {
    const content = `HEAD${"x".repeat(20_000)}TAIL`;
    const [item] = budgetToolOutputForModel(
      [{ name: "Tool Call Error", description: "", content }],
      CLIENT_TOOL_ERROR_CHAR_CAP,
      true,
    )!;
    expect(item.content).toBe(content);
    expect(item.modelContent!.length).toBeLessThanOrEqual(8_000);
    expect(item.modelContent).toContain("HEAD");
    expect(item.modelContent).toContain("TAIL");
    expect(item.modelContent).toContain("No expand ref");
  });

  it("explicit opt-out and backend budgeted views are untouched", () => {
    const content = "x".repeat(20_000);
    const items = [{ name: "E", description: "", content }];
    expect(budgetToolOutputForModel(items, 8_000, false)).toBe(items);
    const budgeted = [
      {
        name: "Terminal",
        description: "",
        content,
        modelContent:
          '[Result budgeted: showing 10 of 20000 chars] call expand_tool_output with ref "abc"',
      },
    ];
    expect(budgetToolOutputForModel(budgeted, 8_000, true)).toBe(budgeted);
  });
});
