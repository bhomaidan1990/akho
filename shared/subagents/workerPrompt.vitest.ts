import { describe, expect, it } from "vitest";

import { buildReadOnlyWorkerPrompt } from "./workerPrompt";

const base = {
  overallObjective: "Trace the routing path",
  taskId: "task-1",
  taskObjective: "Find where model routing chooses a worker",
  relevantFiles: ["frontend/chat/src/redux/thunks/startPlanImplementation.ts"],
  acceptanceCriteria: ["Return verified file and line evidence."],
  requiredReadCapabilities: ["read_file", "grep_search"],
};

describe("buildReadOnlyWorkerPrompt", () => {
  it("uses the same assembled prompt budget the worker receives", () => {
    const result = buildReadOnlyWorkerPrompt({
      ...base,
      context: "Original user constraints and plan decisions.",
      maxChars: 12000,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.promptChars).toBe(result.prompt.length);
    expect(result.prompt.length).toBeLessThanOrEqual(12000);
    expect(result.prompt).toContain("Relevant files (required task scope)");
    expect(result.prompt).toContain("Acceptance criteria");
    expect(result.context).toContain("Original user constraints");
  });

  it("never truncates the task objective, files, or acceptance criteria", () => {
    const result = buildReadOnlyWorkerPrompt({
      ...base,
      taskObjective: "A".repeat(900),
      maxChars: 400,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("required task instructions");
    expect(result.error).toContain("will not be truncated");
  });

  it("marks optional context truncation inside the prompt and returned context", () => {
    const result = buildReadOnlyWorkerPrompt({
      ...base,
      context: "Important user constraint. ".repeat(100),
      maxChars: 700,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.truncatedSections).toContain(
      "Plan context and user constraints",
    );
    expect(result.context).toContain("TRUNCATED");
    expect(result.prompt).toContain("TRUNCATED");
    expect(result.prompt.length).toBeLessThanOrEqual(700);
  });

  it("prioritizes dependency evidence over optional plan context", () => {
    const result = buildReadOnlyWorkerPrompt({
      ...base,
      dependencyResults: ["Verified dependency claim and evidence."],
      context: "General plan context. ".repeat(100),
      maxChars: 820,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.prompt).toContain("Verified dependency claim");
    expect(result.truncatedSections).toContain(
      "Plan context and user constraints",
    );
    expect(result.prompt.length).toBeLessThanOrEqual(820);
  });

  it("fails visibly when even the truncation notice cannot fit", () => {
    const result = buildReadOnlyWorkerPrompt({
      ...base,
      context: "A very long optional section ".repeat(100),
      maxChars: 500,
    });
    expect(result.ok).toBe(false);
  });
});
