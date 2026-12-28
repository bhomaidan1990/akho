import { describe, expect, it } from "vitest";
import type { PlanDocument } from "../index";
import type { WorkerResult } from "../subagents/workerResult";
import {
  parsePlanMarkdown,
  planMarkdownPath,
  renderPlanMarkdown,
} from "../plan/planMarkdown";

const plan: PlanDocument = {
  id: "plan-1",
  title: "Rename port",
  objective: "Rename port to listenPort",
  summary: "Read both names.\nKeep the old name working.",
  tasks: [
    {
      id: "task-1",
      title: "Update the reader",
      description: "Accept both names",
      files: ["src/settings.ts"],
      status: "completed",
      check: { command: "npm test -- settings", exitCode: 0 },
    },
    {
      id: "task-2",
      title: "Update docs",
      description: "Document listenPort",
      files: ["README.md"],
      status: "in_progress",
    },
    {
      id: "task-3",
      title: "Ship it",
      description: "Open the PR",
      files: [],
      status: "pending",
    },
  ],
  risks: ["Old configs break"],
  testStrategy: ["Run settings tests"],
  tools: ["fetch_url_content"],
  skills: ["review"],
  status: "approved",
  createdAt: 1,
  updatedAt: 1,
};

describe("PLAN.md markdown handoff", () => {
  it("renders checkboxes and round-trips through the parser", () => {
    const markdown = renderPlanMarkdown(plan);
    expect(markdown).toContain("# Rename port");
    expect(markdown).toContain("- [x] Update the reader");
    expect(markdown).toContain("- [ ] Update docs (in progress)");
    expect(markdown).toContain("- [ ] Ship it");

    const parsed = parsePlanMarkdown(markdown, plan);
    expect(parsed.title).toBe(plan.title);
    expect(parsed.objective).toBe(plan.objective);
    expect(parsed.summary).toBe(plan.summary);
    expect(parsed.risks).toEqual(plan.risks);
    expect(parsed.testStrategy).toEqual(plan.testStrategy);
    expect(parsed.tools).toEqual(plan.tools);
    expect(parsed.skills).toEqual(plan.skills);
    expect(
      parsed.tasks.map(({ id, title, description, files, status, check }) => ({
        id,
        title,
        description,
        files,
        status,
        check,
      })),
    ).toEqual(
      plan.tasks.map(({ id, title, description, files, status, check }) => ({
        id,
        title,
        description,
        files,
        status,
        check,
      })),
    );
  });

  it("round-trips full typed research evidence but distrusts verified flags loaded from editable PLAN.md", () => {
    const researchResult: WorkerResult = {
      schemaVersion: 1,
      status: "completed",
      summary: "Located the model selection path.",
      findings: [
        {
          claim: "The router uses the selected model.",
          evidence: [
            {
              path: "src/settings.ts",
              line: 42,
              observation: "Selected model is read here.",
              verified: true,
            },
          ],
        },
      ],
      filesRead: ["src/settings.ts"],
      blockers: [],
    };
    const researchPlan: PlanDocument = {
      ...plan,
      tasks: [
        {
          ...plan.tasks[0],
          execution: "research",
          researchResult,
          context: "Keep this task-specific context separate.",
          contextBudget: {
            sessionId: "research-session",
            packetChars: 12000,
            estimatedTokens: 3600,
            dependencyResults: 1,
            truncatedSections: ["Plan context and user constraints"],
            sources: {
              originalRequest: 100,
              objective: 40,
              decisions: 20,
              dependencies: 500,
              task: 200,
            },
          },
        },
        ...plan.tasks.slice(1),
      ],
    };

    const markdown = renderPlanMarkdown(researchPlan);
    expect(markdown).toContain('"researchResult"');
    const parsed = parsePlanMarkdown(markdown, researchPlan);
    expect(parsed.tasks[0].researchResult?.summary).toBe(
      researchResult.summary,
    );
    expect(parsed.tasks[0].context).toBe(
      "Keep this task-specific context separate.",
    );
    expect(
      parsed.tasks[0].researchResult?.findings[0].evidence[0],
    ).toMatchObject({
      path: "src/settings.ts",
      line: 42,
      verified: false,
    });
    expect(parsed.tasks[0].researchResult?.blockers.join(" ")).toContain(
      "historical",
    );
    expect(parsed.tasks[0].contextBudget?.truncatedSections).toEqual([
      "Plan context and user constraints",
    ]);
  });

  it("round-trips explicit research execution and preserves it when metadata is stripped", () => {
    const researchPlan: PlanDocument = {
      ...plan,
      tasks: [{ ...plan.tasks[0], execution: "research" }, plan.tasks[1]],
    };
    const markdown = renderPlanMarkdown(researchPlan);
    expect(markdown).toContain('"execution":"research"');
    expect(parsePlanMarkdown(markdown, researchPlan).tasks[0].execution).toBe(
      "research",
    );

    const explicitlyChangedToAgent = markdown.replace(
      '"execution":"research"',
      '"execution":"agent"',
    );
    expect(
      parsePlanMarkdown(explicitlyChangedToAgent, researchPlan).tasks[0]
        .execution,
    ).toBe("agent");

    const stripped = markdown.replace(/<!-- continue-task: .*? -->/g, "");
    const restored = parsePlanMarkdown(stripped, researchPlan);
    expect(restored.tasks[0].execution).toBe("research");
    expect(restored.markdownWarnings?.join(" ")).toMatch(/metadata/i);
  });

  it("round-trips Phase B write intent, bounds, dispatch identity and Apply state", () => {
    const writePlan: PlanDocument = {
      ...plan,
      tasks: [
        {
          ...plan.tasks[0],
          status: "in_progress",
          execution: "write",
          writeCapabilities: ["edit_file", "write_file"],
          risk: "high",
          writeBudget: {
            contextTokens: 12000,
            toolCalls: 18,
            timeSeconds: 240,
            costUsd: 0.75,
          },
          writeDispatchId: "plan-write-plan-1-task-1-1",
          writeWorkerRunId: "write-0123456789abcdef0123456789abcdef",
          writeApplyState: "pending",
          attempts: 1,
        },
      ],
    };
    const markdown = renderPlanMarkdown(writePlan);
    expect(markdown).toContain('"execution":"write"');
    expect(markdown).toContain(
      '"writeCapabilities":["edit_file","write_file"]',
    );
    expect(markdown).toContain(
      '"writeDispatchId":"plan-write-plan-1-task-1-1"',
    );
    const parsed = parsePlanMarkdown(markdown, writePlan);

    expect(parsed.tasks[0]).toMatchObject({
      execution: "write",
      writeCapabilities: ["edit_file", "write_file"],
      risk: "high",
      writeBudget: {
        contextTokens: 12000,
        toolCalls: 18,
        timeSeconds: 240,
        costUsd: 0.75,
      },
      writeDispatchId: "plan-write-plan-1-task-1-1",
      writeWorkerRunId: "write-0123456789abcdef0123456789abcdef",
      writeApplyState: "pending",
    });

    const stripped = markdown.replace(/<!-- continue-task: .*? -->/g, "");
    const restored = parsePlanMarkdown(stripped, writePlan);
    expect(restored.tasks[0]).toMatchObject({
      execution: "write",
      writeCapabilities: ["edit_file", "write_file"],
      writeDispatchId: "plan-write-plan-1-task-1-1",
      writeApplyState: "pending",
    });
    expect(restored.markdownWarnings?.join(" ")).toMatch(/metadata/i);
  });

  it("rejects malformed Phase B write metadata", () => {
    const writePlan: PlanDocument = {
      ...plan,
      tasks: [
        {
          ...plan.tasks[0],
          execution: "write",
          writeCapabilities: ["edit_file"],
          writeBudget: {
            contextTokens: 1000,
            toolCalls: 5,
            timeSeconds: 60,
          },
          writeDispatchId: "plan-write-plan-1-task-1-1",
          writeWorkerRunId: "write-0123456789abcdef0123456789abcdef",
          writeApplyState: "pending",
        },
      ],
    };
    const markdown = renderPlanMarkdown(writePlan);
    const metadata = markdown.match(/<!-- continue-task: (\{.*?\}) -->/);
    if (!metadata) throw new Error("Expected task metadata comment");
    const base = JSON.parse(metadata[1]);
    const cases = [
      {
        field: "writeCapabilities",
        value: ["run_terminal_command"],
        expected: /invalid writeCapabilities/,
      },
      {
        field: "writeBudget",
        value: { contextTokens: 0, toolCalls: 1, timeSeconds: 10 },
        expected: /"writeBudget" is malformed/,
      },
      {
        field: "writeDispatchId",
        value: "../escape",
        expected: /malformed writeDispatchId/,
      },
      {
        field: "writeWorkerRunId",
        value: "../escape",
        expected: /malformed writeWorkerRunId/,
      },
      {
        field: "writeApplyState",
        value: "completed",
        expected: /"writeApplyState" is malformed/,
      },
    ];
    for (const testCase of cases) {
      const replacement = `<!-- continue-task: ${JSON.stringify({
        ...base,
        [testCase.field]: testCase.value,
      })} -->`;
      const broken = markdown.replace(metadata[0], replacement);
      expect(() => parsePlanMarkdown(broken, writePlan)).toThrow(
        testCase.expected,
      );
    }
  });

  it("honors user edits in the file over the stored plan", () => {
    const edited = renderPlanMarkdown(plan)
      .replace("# Rename port", "# Rename port safely")
      .replace("- [ ] Ship it", "- [x] Ship it")
      .replace("Document listenPort", "Document listenPort with an example");
    const parsed = parsePlanMarkdown(edited, plan);
    expect(parsed.title).toBe("Rename port safely");
    expect(parsed.tasks[1].description).toBe(
      "Document listenPort with an example",
    );
    expect(parsed.tasks[2].status).toBe("completed");
  });

  it("rejects malformed plans instead of starting Act from them", () => {
    expect(() => parsePlanMarkdown("no heading", plan)).toThrow(/Title/);
    expect(() =>
      parsePlanMarkdown("# T\n\n## Objective\n\nx\n\n## Summary\n\ny\n", plan),
    ).toThrow(/no checkbox tasks/);
    const duplicate = renderPlanMarkdown(plan).replace(
      '"id":"task-2"',
      '"id":"task-1"',
    );
    expect(() => parsePlanMarkdown(duplicate, plan)).toThrow(/duplicate/);
  });

  it("round-trips description metadata-looking lines, code, and nested lists", () => {
    const tricky = {
      ...plan,
      tasks: [
        {
          ...plan.tasks[0],
          description:
            "Files: not metadata\nCheck: not a check\n\n```ts\nconst x = 1;\n```\n  - nested",
        },
      ],
    };
    const parsed = parsePlanMarkdown(renderPlanMarkdown(tricky), tricky);
    expect(parsed.tasks[0].description).toBe(tricky.tasks[0].description);
    expect(parsed.tasks[0].files).toEqual(["src/settings.ts"]);
  });

  it("gives manually added tasks stable ids across reordering", () => {
    const markdown = renderPlanMarkdown(plan).replace(
      "## Risks and constraints",
      "- [ ] Manual task\n  Manual description\n\n## Risks and constraints",
    );
    const first = parsePlanMarkdown(markdown, plan);
    const manual = first.tasks.at(-1)!;
    expect(manual.id).toMatch(/^task-manual-/);
    const reordered = parsePlanMarkdown(
      renderPlanMarkdown({
        ...first,
        tasks: [manual, ...first.tasks.slice(0, -1)],
      }),
      plan,
    );
    expect(reordered.tasks[0].id).toBe(manual.id);
  });

  it("rejects conflicting task metadata", () => {
    const conflict = renderPlanMarkdown(plan).replace(
      '"id":"task-1"',
      '"id":"someone-else"',
    );
    expect(() => parsePlanMarkdown(conflict, plan)).toThrow(/conflicts/);
  });

  it("places the artifact under .continue/plans/<id>/PLAN.md", () => {
    expect(planMarkdownPath("/home/belal/project/", "plan-1")).toBe(
      "/home/belal/project/.continue/plans/plan-1/PLAN.md",
    );
    expect(planMarkdownPath("file:///home/belal/project", "plan-1")).toBe(
      "file:///home/belal/project/.continue/plans/plan-1/PLAN.md",
    );
  });
});

describe("task identity and markdown robustness", () => {
  it("keeps identities across deletion, rename and reorder once metadata exists", () => {
    const parsed = parsePlanMarkdown(renderPlanMarkdown(plan), plan);
    const edited = renderPlanMarkdown({
      ...parsed,
      tasks: [{ ...parsed.tasks[2], title: "Ship renamed" }, parsed.tasks[0]],
    });
    const reparsed = parsePlanMarkdown(edited, plan);
    expect(reparsed.tasks.map((task) => task.id)).toEqual(["task-3", "task-1"]);
    expect(reparsed.tasks[0].title).toBe("Ship renamed");
  });

  it("rejects copied, duplicate, malformed and conflicting metadata without mutating base", () => {
    const markdown = renderPlanMarkdown(plan);
    const copied = markdown.replace(
      "## Risks and constraints",
      '- [ ] Update the reader <!-- continue-task: {"id":"task-1","status":"pending"} -->\n  Accept both names\n\n## Risks and constraints',
    );
    expect(() => parsePlanMarkdown(copied, plan)).toThrow(
      /duplicate|conflicts/,
    );
    for (const bad of [
      '{\"id\":123,\"status\":\"pending\"}',
      '{\"id\":\"\",\"status\":\"pending\"}',
      '{\"id\":\"task-1\",\"status\":\"bogus\"}',
      '{\"id\":\"task-1\",\"status\":\"pending\",\"files\":\"x\"}',
      '{\"id\":\"task-1\",\"status\":\"pending\",\"attempts\":-1}',
      '{\"id\":\"task-1\",\"status\":\"pending\",\"dependencies\":[\"task-1\"]}',
      '{\"id\":\"task-1\",\"status\":\"pending\",\"dependencies\":[\"missing\"]}',
      "not-json",
    ]) {
      const broken = markdown.replace(
        /<!-- continue-task: \{[^}]*\} -->/,
        `<!-- continue-task: ${bad} -->`,
      );
      expect(() => parsePlanMarkdown(broken, plan)).toThrow(
        /metadata|duplicate|conflicts|dependencies/,
      );
    }
    expect(plan.tasks.map((task) => task.id)).toEqual([
      "task-1",
      "task-2",
      "task-3",
    ]);
  });

  it("round-trips fences, nested checkboxes, headings and reserved-looking text in descriptions", () => {
    const description = [
      "## Not a section",
      "Continue files: not metadata",
      "Continue result: not a result",
      "Continue check: `false` (expected exit code 9)",
      '<!-- continue-task: {"id":"fake"} -->',
      "```md",
      "- [ ] fenced checkbox",
      "## Fenced heading",
      '<!-- continue-plan: {"id":"fake"} -->',
      "```",
      "- nested item",
      "  - [ ] nested checkbox",
      'Braces {a} and {"b":1} stay text',
    ].join("\n");
    const tricky: PlanDocument = {
      ...plan,
      decisions: ["Keep {braces} in decisions"],
      tasks: [
        {
          ...plan.tasks[0],
          description,
          result: "fixed {a} --> still result",
          dependencies: [],
          acceptanceCriteria: ["accept {this}"],
        },
        {
          ...plan.tasks[1],
          dependencies: ["task-1"],
          acceptanceCriteria: ["docs mention listenPort"],
        },
      ],
    };
    const parsed = parsePlanMarkdown(renderPlanMarkdown(tricky), tricky);
    expect(parsed.tasks).toHaveLength(2);
    expect(parsed.tasks[0].description).toBe(description);
    expect(parsed.tasks[0].result).toBe("fixed {a} --> still result");
    expect(parsed.tasks[0].acceptanceCriteria).toEqual(["accept {this}"]);
    expect(parsed.tasks[1].dependencies).toEqual(["task-1"]);
    expect(parsed.decisions).toEqual(["Keep {braces} in decisions"]);
  });

  it("round-trips the original user request verbatim, including headings", () => {
    const withRequest: PlanDocument = {
      ...plan,
      originalRequest:
        "Rename the port setting.\n## Not a section\nConstraint: keep the old name working.",
    };
    const markdown = renderPlanMarkdown(withRequest);
    expect(markdown).toContain("keep the old name working");
    const parsed = parsePlanMarkdown(markdown, plan);
    expect(parsed.originalRequest).toBe(withRequest.originalRequest);
    expect(parsed.tasks.map((task) => task.id)).toEqual([
      "task-1",
      "task-2",
      "task-3",
    ]);
  });

  it("reattaches identity and warns when editors strip every metadata comment", () => {
    const stripped = renderPlanMarkdown(plan).replace(
      /<!-- continue-(?:plan|task): .*? -->/g,
      "",
    );
    expect(stripped).not.toContain("continue-task");
    const parsed = parsePlanMarkdown(stripped, plan);
    expect(parsed.id).toBe("plan-1");
    expect(parsed.tasks.map((task) => task.id)).toEqual([
      "task-1",
      "task-2",
      "task-3",
    ]);
    expect(parsed.tasks.map((task) => task.status)).toEqual([
      "completed",
      "in_progress",
      "pending",
    ]);
    expect(parsed.tasks[0].files).toEqual(["src/settings.ts"]);
    expect(parsed.tasks[0].check).toEqual({
      command: "npm test -- settings",
      exitCode: 0,
    });
    expect(parsed.tools).toEqual(["fetch_url_content"]);
    expect(parsed.markdownWarnings?.join(" ")).toMatch(/metadata/i);
  });

  it("preserves a human title and status edit when metadata is stripped", () => {
    const stripped = renderPlanMarkdown(plan)
      .replace(/<!-- continue-(?:plan|task): .*? -->/g, "")
      .replace("- [ ] Ship it", "- [x] Ship it after review");
    const parsed = parsePlanMarkdown(stripped, plan);
    expect(parsed.tasks[2]).toMatchObject({
      id: "task-3",
      title: "Ship it after review",
      status: "completed",
    });
    expect(parsed.markdownWarnings?.join(" ")).toMatch(/metadata/i);
  });

  it("human title and status edits win and stay silent when metadata is present", () => {
    const edited = renderPlanMarkdown(plan).replace(
      "- [ ] Ship it",
      "- [x] Ship it renamed",
    );
    const parsed = parsePlanMarkdown(edited, plan);
    expect(parsed.tasks[2]).toMatchObject({
      id: "task-3",
      title: "Ship it renamed",
      status: "completed",
    });
    expect(parsed.markdownWarnings).toBeUndefined();
  });

  it("blocks stripped metadata when duplicate titles make identity ambiguous", () => {
    const duplicate: PlanDocument = {
      ...plan,
      tasks: [
        { ...plan.tasks[0], title: "Update docs", status: "pending" },
        { ...plan.tasks[1], title: "Update docs", status: "pending" },
      ],
    };
    const stripped = renderPlanMarkdown(duplicate).replace(
      /<!-- continue-(?:plan|task): .*? -->/g,
      "",
    );
    expect(() => parsePlanMarkdown(stripped, duplicate)).toThrow(
      /ambiguous.*Update docs|Update docs.*ambiguous/i,
    );
    expect(() => parsePlanMarkdown(stripped, duplicate)).toThrow(
      /restore.*continue-task/i,
    );
  });

  it("manual task gets an id, then rename and reorder preserve it through rendered metadata", () => {
    const markdown = renderPlanMarkdown(plan).replace(
      "## Risks and constraints",
      "- [ ] Manual task\n  Manual description\n\n## Risks and constraints",
    );
    const first = parsePlanMarkdown(markdown, plan);
    const manual = first.tasks.at(-1)!;
    const second = parsePlanMarkdown(
      renderPlanMarkdown({
        ...first,
        tasks: [
          { ...manual, title: "Manual renamed" },
          ...first.tasks.slice(0, -1),
        ],
      }),
      plan,
    );
    expect(second.tasks[0].id).toBe(manual.id);
    const deleted = parsePlanMarkdown(
      renderPlanMarkdown({ ...first, tasks: first.tasks.slice(0, -1) }),
      plan,
    );
    expect(deleted.tasks.map((task) => task.id)).toEqual([
      "task-1",
      "task-2",
      "task-3",
    ]);
  });
});
