import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isSecurityConcern } from "../../../backend/indexing/ignore";
import { gradeTask, Outcome, tasks, writeFiles } from "./tasks";
import { assessmentPrompt, planOffered } from "../src/util/planAssessment";

describe.each(tasks)("benchmark task $id", (task) => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "continue-benchmark-"));
    writeFiles(dir, task.files);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const grade = (outcome: Outcome) => {
    writeFiles(dir, outcome.files ?? {});
    return gradeTask(task, dir, outcome.answer ?? "");
  };

  it("uses only files the agent may open", () => {
    const paths = [task.files, task.reference.files ?? {}].flatMap(Object.keys);
    expect(paths.filter(isSecurityConcern)).toEqual([]);
  });

  it("passes the reference solution", () => {
    expect(grade(task.reference)).toEqual({ passed: true });
  });

  it("fails the starting files", () => {
    expect(grade({}).passed).toBe(false);
  });

  it("fails a believable wrong solution", () => {
    expect(grade(task.wrong).passed).toBe(false);
  });
});

it("rejects a fix that edits the failing test", () => {
  const task = tasks.find(({ id }) => id === "fix-failing-test")!;
  const dir = mkdtempSync(join(tmpdir(), "continue-benchmark-"));
  try {
    writeFiles(dir, {
      ...task.files,
      ...task.reference.files,
      "test/slug.test.js": null,
    });
    expect(gradeTask(task, dir, "").passed).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("uses unique task ids", () => {
  expect(new Set(tasks.map(({ id }) => id)).size).toBe(tasks.length);
});

it.each(tasks.map(({ id, prompt }) => [id, prompt]))(
  "assessment prompt carries %s and single-step policy offers no plan",
  (_id, text) => {
    expect(assessmentPrompt(text)).toContain(text.slice(0, 80));
    expect(
      planOffered({
        schemaVersion: 1,
        band: "single_step",
        estimatedSteps: 2,
        independentSubtasks: 0,
        dependencyDepth: 1,
        ambiguity: "low",
        risk: "low",
        contextPressure: "low",
        needsInvestigation: false,
        splitRecommended: false,
        planRecommended: false,
        explicitPlanRequest: false,
        confidence: 0.9,
        rationale: "Single benchmark task.",
        subtaskOutline: [],
      }),
    ).toBe(false);
  },
);
