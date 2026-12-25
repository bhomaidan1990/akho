import { describe, expect, it } from "vitest";
import {
  closestMcpToolName,
  formatMcpToolNameList,
} from "../tools/mcpToolName";

describe("closestMcpToolName (issue 439)", () => {
  it("finds the closest exact configured name", () => {
    expect(
      closestMcpToolName("create_diagram", [
        "start_session",
        "create_new_diagram",
        "get_diagram",
      ]),
    ).toBe("create_new_diagram");
    expect(closestMcpToolName("start_sesion", ["start_session"])).toBe(
      "start_session",
    );
  });

  it("suggests nothing for unrelated names", () => {
    expect(
      closestMcpToolName("deleted_tool", ["list_items", "get_item"]),
    ).toBeUndefined();
    expect(closestMcpToolName("", ["list_items"])).toBeUndefined();
  });
});

describe("formatMcpToolNameList (issue 439)", () => {
  it("lists all names when short and truncates explicitly when long", () => {
    expect(formatMcpToolNameList(["b_tool", "a_tool"])).toBe("a_tool, b_tool");
    const many = Array.from({ length: 30 }, (_, i) => `tool_${i}`);
    const list = formatMcpToolNameList(many);
    expect(list).toContain("first 8 of 30 (list truncated)");
    expect(list).not.toContain("tool_29");
    expect(formatMcpToolNameList([])).toBe("");
  });
});
