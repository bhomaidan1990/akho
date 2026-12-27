import { Tool } from "@continuedev/shared";
import { fetchUrlContentTool } from "@continuedev/shared/tools/definitions/fetchUrlContent";
import { readSkillTool } from "@continuedev/shared/tools/definitions/readSkill";
import { describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { createMockStore, getEmptyRootState } from "../test/mockStore";
import { buildPlanDocument, createPlanImpl, updatePlanImpl } from "./planImpl";

describe("buildPlanDocument", () => {
  it("creates a draft plan with task IDs and normalized file lists", () => {
    const plan = buildPlanDocument(
      {
        title: "Add plan workflow",
        objective: "Create a structured Plan → Review → Implement flow.",
        summary: "Persist a reviewable task list.",
        tasks: [
          {
            title: "Add types",
            description: "Define session plan data.",
            files: ["shared/index.ts", "backend/util/history.ts"],
          },
        ],
        risks: ["Preserve old session compatibility"],
        test_strategy: ["Run unit tests"],
      },
      123,
    );

    expect(plan).toMatchObject({
      title: "Add plan workflow",
      status: "draft",
      createdAt: 123,
      updatedAt: 123,
      tasks: [
        {
          title: "Add types",
          status: "pending",
          files: ["shared/index.ts", "backend/util/history.ts"],
        },
      ],
      risks: ["Preserve old session compatibility"],
      testStrategy: ["Run unit tests"],
    });
    expect(plan.id).toBeTruthy();
    expect(plan.tasks[0].id).toBeTruthy();
  });

  it("defaults plan tasks to Agent execution and preserves explicit research execution", () => {
    const plan = buildPlanDocument({
      title: "Investigate then implement",
      objective: "Investigate a defect and then fix it.",
      summary: "Separate read-only investigation from implementation.",
      tasks: [
        {
          title: "Trace the defect",
          description: "Find the cause.",
          execution: "research",
        },
        { title: "Fix the defect", description: "Implement the repair." },
      ],
    });
    expect(plan.tasks.map((task) => task.execution)).toEqual([
      "research",
      "agent",
    ]);
  });

  it("validates isolated write capabilities, budget and risk", () => {
    const plan = buildPlanDocument({
      title: "Add worker dispatch",
      objective: "Implement an approved isolated write task.",
      summary:
        "Plan intent remains separate from execution and Apply approvals.",
      tasks: [
        {
          title: "Implement feature",
          description: "Make the scoped change.",
          execution: "write",
          write_capabilities: ["edit_file", "write_file"],
          risk: "high",
          write_budget: {
            context_tokens: 12000,
            tool_calls: 20,
            time_seconds: 300,
            cost_usd: 0.5,
          },
        },
      ],
    });

    expect(plan.tasks[0]).toMatchObject({
      execution: "write",
      writeCapabilities: ["edit_file", "write_file"],
      risk: "high",
      writeBudget: {
        contextTokens: 12000,
        toolCalls: 20,
        timeSeconds: 300,
        costUsd: 0.5,
      },
    });
  });

  it.each([
    [{ write_capabilities: ["edit_file", "edit_file"] }, /duplicate-free/],
    [{ write_capabilities: ["run_terminal_command"] }, /write_capabilities/],
    [{ write_capabilities: ["edit_file"] }, /write_budget/],
    [
      {
        write_capabilities: ["edit_file"],
        write_budget: {
          context_tokens: 0,
          tool_calls: 1,
          time_seconds: 10,
        },
      },
      /context_tokens/,
    ],
    [
      {
        write_capabilities: ["edit_file"],
        write_budget: {
          context_tokens: 1000,
          tool_calls: 1,
          time_seconds: 10,
        },
        risk: "critical",
      },
      /risk/,
    ],
  ])("rejects malformed write metadata %#", (extra, message) => {
    expect(() =>
      buildPlanDocument({
        title: "Plan",
        objective: "Objective",
        summary: "Summary",
        tasks: [
          {
            title: "Write task",
            description: "Implement safely.",
            execution: "write",
            ...extra,
          },
        ],
      }),
    ).toThrow(message);
  });

  it("rejects write-only metadata on Agent and research tasks", () => {
    for (const execution of ["agent", "research"]) {
      expect(() =>
        buildPlanDocument({
          title: "Plan",
          objective: "Objective",
          summary: "Summary",
          tasks: [
            {
              title: "Task",
              description: "Do the task.",
              execution,
              write_capabilities: ["edit_file"],
            },
          ],
        }),
      ).toThrow(/only valid when .*execution is "write"/);
    }
  });

  it("rejects unknown task execution policies", () => {
    expect(() =>
      buildPlanDocument({
        title: "Plan",
        objective: "Objective",
        summary: "Summary",
        tasks: [
          { title: "Task", description: "Description", execution: "custom" },
        ],
      }),
    ).toThrow(/tasks\[0\]\.execution/);
  });

  it("trims and removes blank values from optional string arrays", () => {
    const plan = buildPlanDocument({
      title: "Plan",
      objective: "Objective",
      summary: "Summary",
      tasks: [
        {
          title: "Task",
          description: "Description",
          files: ["  src/a.ts  ", "", " src/b.ts "],
        },
      ],
      risks: [" risk one ", " "],
      test_strategy: [" run tests ", ""],
    });

    expect(plan.tasks[0].files).toEqual(["src/a.ts", "src/b.ts"]);
    expect(plan.risks).toEqual(["risk one"]);
    expect(plan.testStrategy).toEqual(["run tests"]);
  });

  it("accepts tasks sent as JSON text and explains text it cannot read", () => {
    const build = (tasks: string) =>
      buildPlanDocument({ title: "P", objective: "O", summary: "S", tasks });
    const task = '{"title": "Read", "description": "Read the file"}';
    expect(build(`[${task}]`).tasks[0].title).toBe("Read");
    expect(() => build(`[${task}], ${task}`)).toThrow(
      /"tasks" is not valid JSON/,
    );
  });

  it("reads an optional check and rejects an unusable one", () => {
    const build = (check: unknown) =>
      buildPlanDocument({
        title: "P",
        objective: "O",
        summary: "S",
        tasks: [{ title: "T", description: "D", check }],
      }).tasks[0].check;
    expect(build(undefined)).toBeUndefined();
    expect(build(null)).toBeUndefined();
    expect(build({})).toBeUndefined();
    expect(build({ command: "" })).toBeUndefined();
    expect(build({ command: "   " })).toBeUndefined();
    expect(build({ exit_code: 1 })).toBeUndefined();
    expect(build({ command: " npm test " })).toEqual({
      command: "npm test",
      exitCode: 0,
    });
    expect(build({ command: "grep old src", exit_code: 1 })?.exitCode).toBe(1);
    expect(() => build("npm test")).toThrow("tasks[0].check");
    expect(() => build({ command: 42 })).toThrow("tasks[0].check.command");
    expect(() => build({ command: "npm test", exit_code: "0" })).toThrow(
      "tasks[0].check.exit_code",
    );
  });

  it.each([undefined, "", "   ", null])(
    "derives the plan title when title is %s",
    (title) => {
      const plan = buildPlanDocument({
        title,
        objective: "Fix the login redirect loop for expired sessions.",
        summary: "Trace the redirect and guard it.",
        tasks: [{ title: "Trace redirect", description: "Find the loop" }],
      });
      expect(plan.title).toBe(
        "Fix the login redirect loop for expired sessions",
      );
    },
  );

  it("derives a bounded title from a markdown heading in the summary", () => {
    const plan = buildPlanDocument({
      objective: "Make Plan mode produce a checklist.",
      summary: "# Add structured plan support\nMore detail follows.",
      tasks: [{ title: "Add types", description: "Define data" }],
    });
    expect(plan.title).toBe("Add structured plan support");
  });

  it("preserves an explicit title unchanged", () => {
    const plan = buildPlanDocument({
      title: "My Exact Title",
      objective: "Something else entirely.",
      summary: "Summary.",
      tasks: [{ title: "Task", description: "Do it" }],
    });
    expect(plan.title).toBe("My Exact Title");
  });

  it.each([42, { text: "Title" }, ["Title"], true])(
    "rejects a wrong-type title %s without coercing it",
    (title) => {
      expect(() =>
        buildPlanDocument({
          title,
          objective: "Objective.",
          summary: "Summary.",
          tasks: [{ title: "Task", description: "Do it" }],
        } as any),
      ).toThrow(/"title" must be a non-empty string/);
    },
  );

  it("shows the corrected argument shape when no title can be derived", () => {
    expect(() =>
      buildPlanDocument({
        tasks: [{ description: "No titles anywhere" }],
      } as any),
    ).toThrow(/"title": "Fix login redirect"/);
  });

  it("rejects plans without actionable tasks", () => {
    expect(() =>
      buildPlanDocument({
        title: "Plan",
        objective: "Objective",
        summary: "Summary",
        tasks: [],
      }),
    ).toThrow("at least one task");
  });

  it("rejects incomplete task entries", () => {
    expect(() =>
      buildPlanDocument({
        title: "Plan",
        objective: "Objective",
        summary: "Summary",
        tasks: [{ title: "Missing description" }],
      }),
    ).toThrow("tasks[0].description");
  });
});

const existingPlan = {
  id: "plan-1",
  title: "Test plan",
  objective: "Test objective",
  summary: "Test summary",
  tasks: [
    {
      id: "task-1",
      title: "First task",
      description: "Do the first task",
      files: ["src/one.ts"],
      status: "pending" as const,
    },
    {
      id: "task-2",
      title: "Second task",
      description: "Do the second task",
      files: ["src/two.ts"],
      status: "pending" as const,
    },
  ],
  risks: [],
  testStrategy: [],
  status: "approved" as const,
  createdAt: 1,
  updatedAt: 1,
};

describe("updatePlanImpl", () => {
  it("moves an approved plan into progress when a task starts or completes", async () => {
    const dispatch = vi.fn();
    const result = await updatePlanImpl(
      { task_updates: [{ task_id: "task-1", status: "completed" }] },
      "tool-call",
      {
        getState: () => ({
          config: { config: {} },
          session: { plan: existingPlan },
        }),
        dispatch,
      } as any,
    );

    const updatedPlan = dispatch.mock.calls[0][0].payload;
    expect(updatedPlan.status).toBe("in_progress");
    expect(updatedPlan.tasks[0].status).toBe("completed");
    expect(updatedPlan.tasks[1].status).toBe("pending");
    expect(result.output?.[0]?.content).toContain("Updated 1 task");
  });

  it("rejects unknown task IDs instead of silently reporting success", async () => {
    await expect(
      updatePlanImpl(
        { task_updates: [{ task_id: "missing", status: "completed" }] },
        "tool-call",
        {
          getState: () => ({
            config: { config: {} },
            session: { plan: existingPlan },
          }),
          dispatch: vi.fn(),
        } as any,
      ),
    ).rejects.toThrow("Unknown plan task ID");
  });

  it("rejects duplicate task updates in one request", async () => {
    await expect(
      updatePlanImpl(
        {
          task_updates: [
            { task_id: "task-1", status: "completed" },
            { task_id: "task-1", status: "blocked" },
          ],
        },
        "tool-call",
        {
          getState: () => ({
            config: { config: {} },
            session: { plan: existingPlan },
          }),
          dispatch: vi.fn(),
        } as any,
      ),
    ).rejects.toThrow("only be updated once");
  });
});

describe("createPlanImpl with tools and skills", () => {
  const mcpTool: Tool = {
    ...fetchUrlContentTool,
    uri: "mcp://github/create_issue",
    group: "github",
    function: {
      ...fetchUrlContentTool.function,
      name: "github_create_issue",
      description: "x".repeat(20000),
    },
  };
  const create = async (
    names: { tools?: string[]; skills?: string[] },
    disabled?: string,
  ) => {
    const state = getEmptyRootState();
    state.session.mode = "plan";
    state.config.config.tools = [fetchUrlContentTool, readSkillTool(), mcpTool];
    if (disabled) state.ui.toolSettings[disabled] = "disabled";
    const ideMessenger = new MockIdeMessenger();
    ideMessenger.responseHandlers["tools/call"] = async ({ toolCall }) =>
      JSON.parse(toolCall.function.arguments).skillName === "review"
        ? { contextItems: [] }
        : { contextItems: [], errorMessage: "Skill was not found" };
    const store = createMockStore(state, ideMessenger);
    const request = vi.spyOn(ideMessenger, "request");
    const run = createPlanImpl(
      {
        title: "Plan",
        objective: "Objective",
        summary: "Summary",
        tasks: [{ title: "Task", description: "Description" }],
        ...names,
      },
      "call-1",
      {
        getState: () => store.getState() as typeof state,
        dispatch: store.dispatch,
        ideMessenger,
      },
    );
    const plan = () => (store.getState() as typeof state).session.plan;
    return { run, plan, request };
  };

  it("keeps known names once and reads nothing else", async () => {
    const { run, plan, request } = await create({
      tools: ["fetch_url_content", "fetch_url_content", "github_create_issue"],
      skills: ["review"],
    });
    await run;
    expect(plan()).toMatchObject({
      tools: ["fetch_url_content", "github_create_issue"],
      skills: ["review"],
    });
    expect(
      request.mock.calls.filter(([type]) => type === "tools/call"),
    ).toHaveLength(1);
  });

  it("adds no fields to a plan that names nothing", async () => {
    const { run, plan, request } = await create({ tools: [], skills: [] });
    await run;
    expect(plan()?.tools).toBeUndefined();
    expect(plan()?.skills).toBeUndefined();
    expect(request.mock.calls.some(([type]) => type === "tools/call")).toBe(
      false,
    );
  });

  it.each([
    [{ tools: ["delete_everything"] }, undefined, /delete_everything/],
    [{ tools: ["fetch_url_content"] }, "fetch_url_content", /disabled/],
    [{ tools: ["github_create_issue"] }, "github_create_issue", /disabled/],
    [{ skills: ["review", "made-up"] }, undefined, /not found/],
    [{ skills: ["review"] }, "read_skill", /Skills are disabled/],
  ])("rejects %j when %s is disabled", async (names, disabled, message) => {
    const { run, plan } = await create(names, disabled);
    await expect(run).rejects.toThrow(message);
    expect(plan()).toBeUndefined();
  });
});

describe("createPlanImpl opens PLAN.md in the center editor", () => {
  it("posts showFile for the written PLAN.md", async () => {
    const state = getEmptyRootState();
    state.session.mode = "plan";
    state.session.workspaceDirectory = "file:///ws";
    const ideMessenger = new MockIdeMessenger();
    ideMessenger.responseHandlers["writeFile"] = async () => undefined;
    const store = createMockStore(state, ideMessenger);
    const post = vi.spyOn(ideMessenger, "post");
    await createPlanImpl(
      {
        title: "Plan",
        objective: "Objective",
        summary: "Summary",
        tasks: [{ title: "Task", description: "Description" }],
      },
      "call-open",
      {
        getState: () => store.getState() as typeof state,
        dispatch: store.dispatch,
        ideMessenger,
      },
    );
    const openCalls = post.mock.calls.filter(([type]) => type === "showFile");
    expect(openCalls).toHaveLength(1);
    expect(JSON.stringify(openCalls[0][1])).toContain("PLAN.md");
  });
});

describe("createPlanImpl mode gate", () => {
  it("rejects create_plan in Act mode with a clear cause", async () => {
    const state = getEmptyRootState();
    state.session.mode = "agent";
    const ideMessenger = new MockIdeMessenger();
    const store = createMockStore(state, ideMessenger);
    await expect(
      createPlanImpl(
        {
          title: "Plan",
          objective: "Objective",
          summary: "Summary",
          tasks: [{ title: "Task", description: "Description" }],
        },
        "call-agent",
        {
          getState: () => store.getState() as typeof state,
          dispatch: store.dispatch,
          ideMessenger,
        },
      ),
    ).rejects.toThrow(/only available in Plan mode/);
  });
});
