import { describe, expect, test } from "vitest";

import { classifyMcpToolFailure } from "../context/mcp/mcpErrorClassification";
import { pendingDiffCount } from "../subagents/worktree";

import {
  delegateWriteImpl,
  normalizeDelegateWriteTasks,
} from "./implementations/delegateWrite";

const one = { title: "Add file", prompt: "Create hello.txt" };

describe("normalizeDelegateWriteTasks", () => {
  test.each([
    ["tasks array", { tasks: [one] }],
    ["tasks single object", { tasks: one }],
    ["task object", { task: one }],
    ["task string", { task: "Create hello.txt" }],
    ["tasks string json", { tasks: JSON.stringify([one]) }],
    [
      "tasks escaped string",
      { tasks: '[{\\"title\\":\\"Add\\",\\"prompt\\":\\"Do it\\"}]' },
    ],
    ["top level title prompt", { title: "Add", prompt: "Create hello.txt" }],
    [
      "top level title description",
      { title: "Add", description: "Create hello.txt" },
    ],
    [
      "description alias in task",
      { tasks: [{ title: "Add", description: "Create hello.txt" }] },
    ],
  ])("accepts %s as exactly one task", (_name, args) => {
    expect(normalizeDelegateWriteTasks(args)).toHaveLength(1);
  });

  test("zero and two tasks stay zero and two, never dropped", () => {
    expect(normalizeDelegateWriteTasks({})).toHaveLength(0);
    expect(normalizeDelegateWriteTasks({ tasks: [] })).toHaveLength(0);
    expect(normalizeDelegateWriteTasks({ tasks: [one, one] })).toHaveLength(2);
  });
});

describe("delegate_write validation error", () => {
  const extras = {
    config: { experimental: { enableSubagentsPhaseB: true } },
    ide: { getWorkspaceDirs: async () => ["/tmp"] },
    llm: {},
  } as never;

  test("rejects 0 and 2 tasks before any state, with example and retry guidance", async () => {
    for (const args of [{}, { tasks: [one, one] }]) {
      await expect(delegateWriteImpl(args, extras)).rejects.toThrow(
        /Invalid arguments.*exactly one task.*No worker started and no files changed.*\{"tasks":\[\{"title":"\.\.\.","prompt":"\.\.\."\}\]\}.*later separate delegate_write call/s,
      );
    }
    expect(pendingDiffCount()).toBe(0);
  });

  test("classifies as VALIDATION_FAILED with state impact none", async () => {
    let message = "";
    try {
      await delegateWriteImpl({ tasks: [one, one] }, extras);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    const classification = classifyMcpToolFailure({
      serverId: "builtin",
      toolName: "delegate_write",
      label: "Tool",
      effect: "side-effecting",
      message,
    });
    expect(classification.code).toBe("VALIDATION_FAILED");
    expect(classification.stateImpact).toBe("none");
    expect(classification.guidance).toContain("Correct the arguments");
    expect(classification.guidance).not.toContain("UNKNOWN_FAILURE");
  });
});

describe("addendum 2 shapes and classification", () => {
  test.each([
    ["double encoded", { tasks: JSON.stringify(JSON.stringify([one])) }],
    ["code fenced", { tasks: "```json\n" + JSON.stringify([one]) + "\n```" }],
    ["prompt only", { prompt: "Create hello.txt" }],
    ["description only", { description: "Create hello.txt" }],
    ["instruction only", { instruction: "Create hello.txt" }],
    ["string item", { tasks: ["Create hello.txt"] }],
    ["description no title", { tasks: [{ description: "Create hello.txt" }] }],
    ["prompt no title", { tasks: [{ prompt: "Create hello.txt" }] }],
  ])("accepts %s", (_name, args) => {
    expect(normalizeDelegateWriteTasks(args)).toHaveLength(1);
  });

  test.each([
    "Invalid arguments: the arguments for delegate_write were not valid JSON, so it was not run and no state changed.",
    "`query` argument is required and must not be empty.",
    '"README.md" is not a supported image file. Use read_file for text files.',
  ])(
    "pre-execution validation classifies VALIDATION_FAILED none: %s",
    (message) => {
      const c = classifyMcpToolFailure({
        serverId: "builtin",
        toolName: "delegate_write",
        label: "Tool",
        effect: "side-effecting",
        message,
      });
      expect(c.code).toBe("VALIDATION_FAILED");
      expect(c.stateImpact).toBe("none");
    },
  );
});
