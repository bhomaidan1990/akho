import { ChatHistoryItem, PlanDocument, Usage } from "@continuedev/shared";
import { expect, it } from "vitest";
import { buildRunReport } from "./runReport";

const plan: PlanDocument = {
  id: "plan-1",
  title: "Rename port",
  objective: "Use password=hunter2 for the test server",
  summary: "Edit the file",
  tasks: [
    {
      id: "task-1",
      title: "Rename",
      description: "Rename it",
      files: ["config.ts"],
      status: "in_progress",
      check: { command: "npm test", exitCode: 0 },
      checkResult: {
        passed: true,
        failedAttempts: 0,
        review: { diff: "-expect(port)", snapshot: "abc" },
      },
    },
    {
      id: "task-2",
      title: "Document",
      description: "Describe it",
      files: [],
      status: "pending",
    },
  ],
  risks: [],
  testStrategy: [],
  status: "in_progress",
  createdAt: 1,
  updatedAt: 1,
  planningSessionId: "planning",
};

function request(
  model: string,
  usage?: Usage,
  calls: [name: string, args: unknown, checkStatus?: string][] = [],
): ChatHistoryItem {
  return {
    message: { role: "assistant", content: "" },
    contextItems: [],
    promptLogs: [
      {
        modelTitle: model,
        modelProvider: "ollama",
        prompt: "the full prompt",
        completion: "",
        usage,
      },
    ],
    toolCallStates: calls.map(([name, parsedArgs, status], index) => ({
      toolCallId: `call-${index}`,
      toolCall: {
        id: `call-${index}`,
        type: "function",
        function: { name, arguments: JSON.stringify(parsedArgs) },
      },
      status: "done",
      parsedArgs,
      startedAt: 1000,
      endedAt: 1500,
      output: [
        {
          name: "Terminal",
          description: status ? "Plan check" : "",
          content: "raw output",
          status,
        },
      ],
    })),
  };
}

const complete = { task_updates: [{ task_id: "task-1", status: "completed" }] };

it("reports every check attempt, tool call and token count of a run", () => {
  const report = JSON.parse(
    buildRunReport(
      plan,
      [
        request("Small", { promptTokens: 100, completionTokens: 10 }, [
          ["update_plan", complete, "Check failed: exit code 1, expected 0"],
        ]),
        request("Small", { promptTokens: 200, completionTokens: 20 }, [
          ["update_plan", complete, "Check passed: exit code 0, expected 0"],
        ]),
        request("Small"),
      ],
      [request("Large", { promptTokens: 5000, completionTokens: 400 })],
    ),
  );

  expect(report.plan.tasks[0].checkRuns).toEqual([
    { startedAt: 1000, result: "Check failed: exit code 1, expected 0" },
    { startedAt: 1000, result: "Check passed: exit code 0, expected 0" },
  ]);
  expect(report.plan.tasks[0].checkResult).toEqual({
    passed: true,
    failedAttempts: 0,
    waitsForReview: true,
  });
  expect(report.plan.tasks[1]).not.toHaveProperty("checkRuns");
  expect(report.tools[0]).toEqual({
    name: "update_plan",
    status: "done",
    args: "args: task_updates",
    startedAt: 1000,
    durationMs: 500,
  });
  expect(report.tokens).toEqual({
    planning: [
      {
        model: "Large",
        requests: 1,
        requestsWithoutUsage: 0,
        promptTokens: 5000,
        completionTokens: 400,
      },
    ],
    implementation: [
      {
        model: "Small",
        requests: 3,
        requestsWithoutUsage: 1,
        promptTokens: 300,
        completionTokens: 30,
      },
    ],
  });
});

it("leaves out secrets, prompts, outputs, file contents and missing planning costs", () => {
  const text = buildRunReport(
    plan,
    [
      request("Small", undefined, [
        ["run_terminal_command", { command: "deploy --token abc123" }],
        ["create_new_file", { filepath: "a.ts", contents: "const a = 1" }],
      ]),
    ],
    [],
  );

  for (const hidden of [
    "hunter2",
    "abc123",
    "const a = 1",
    "raw output",
    "the full prompt",
    "-expect(port)",
  ]) {
    expect(text).not.toContain(hidden);
  }
  expect(text).toContain("deploy --");
  expect(JSON.parse(text).tokens.planning).toBe("not available");
});
