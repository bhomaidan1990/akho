import { describe, expect, it } from "vitest";

import { classifyOperation } from "../tools/operations.js";

describe("classifyOperation", () => {
  it.each([
    [{ name: "read_file" }, "read-only"],
    [{ name: "ls" }, "read-only"],
    [{ name: "search_web" }, "repeatable"],
    [{ name: "create_new_file" }, "side-effecting"],
    [{ name: "run_terminal_command" }, "side-effecting"],
    [{ name: "call_mcp_tool" }, "side-effecting"],
    [{ name: "some_unknown_tool" }, "side-effecting"],
    [
      { name: "read_file", uri: "mcp://server/read_file", readonly: true },
      "side-effecting",
    ],
  ])("%o is %s", (tool, effect) => {
    expect(classifyOperation(tool)).toBe(effect);
  });
});
