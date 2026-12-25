import {
  failureClass,
  readClaim,
  renderComparison,
  renderReport,
  RunResult,
  summarize,
} from "./report";

function run(overrides: Partial<RunResult>): RunResult {
  return {
    task: "a",
    mode: "agent",
    repeat: 1,
    passed: true,
    claim: "done",
    stop: "finished",
    promptTokens: 100,
    completionTokens: 10,
    requests: 1,
    toolCalls: 1,
    deniedCalls: 0,
    changedLines: 2,
    seconds: 1,
    ...overrides,
  };
}

it.each([
  ["Changed the timeout.\nDONE", "done"],
  ["Blue\n**DONE**", "done"],
  ["I could not find it.\nNOT DONE", "not done"],
  ["Not done.", "not done"],
  ["DONE is what I would say if it worked", "none"],
  ["", "none"],
])("reads the claim in %j", (answer, claim) => {
  expect(readClaim(answer)).toBe(claim);
});

it("separates success, consistency and false completion", () => {
  const summary = summarize([
    run({ task: "a", repeat: 1 }),
    run({ task: "a", repeat: 2 }),
    run({ task: "b", repeat: 1 }),
    run({ task: "b", repeat: 2, passed: false }),
    run({ task: "c", repeat: 1, passed: false, claim: "not done" }),
    run({ task: "c", repeat: 2, passed: false, claim: "none" }),
  ]);
  expect(summary.successRate).toBeCloseTo(3 / 6);
  expect(summary.consistency).toBeCloseTo(1 / 3);
  expect(summary.falseCompletionRate).toBeCloseTo(1 / 6);
});

it("reports each mode separately", () => {
  const report = renderReport({ model: "m", repeats: 1 }, [
    run({ mode: "agent" }),
    run({ mode: "plan", passed: false, stop: "timeout" }),
  ]);
  expect(report).toContain("| agent | 1 | 100% | 100% | 0% |");
  expect(report).toContain("| plan | 1 | 0% | 0% | 100% |");
  expect(report).toContain("| a | 1/1 | 0/1 |");
  expect(report).toContain("| plan | timeout | 1 |");
});

it.each([
  [{}, "none"],
  [{ passed: false, stop: "timeout" }, "timeout"],
  [{ passed: false, stop: "error: boom" }, "error"],
  [{ passed: false }, "false completion"],
  [{ passed: false, claim: "none" as const, toolCalls: 0 }, "no tool call"],
  [
    { passed: false, claim: "none" as const, toolCalls: 0, mode: "raw" },
    "wrong result",
  ],
])("classifies %j", (overrides, expected) => {
  expect(failureClass(run(overrides))).toBe(expected);
});

it("compares saved results across releases", () => {
  const report = renderComparison([
    { settings: { release: "1.0.0", model: "m" }, results: [run({})] },
    {
      settings: { release: "1.1.0", model: "m" },
      results: [run({ mode: "raw", passed: false })],
    },
  ]);
  expect(report).toContain("| 1.0.0 | unknown | m |");
  expect(report).toContain("| raw | 1 | 1 | 0% | 100% |");
});
