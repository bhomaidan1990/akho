import {
  ChatHistoryItem,
  ModelDescription,
  PlanDocument,
  PlanTask,
  Session,
  Tool,
} from "@continuedev/shared";
import { modelSelectionKey } from "@continuedev/shared/llm/modelSelection";
import { DECOMPOSITION_CAPS } from "@continuedev/shared/subagents/decompositionPlan";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { phaseBWriteWorkerRunId } from "@continuedev/shared/subagents/writeRunIdentity";
import { fetchUrlContentTool } from "@continuedev/shared/tools/definitions/fetchUrlContent";
import { loadToolsTool } from "@continuedev/shared/tools/definitions/loadTools";
import { readSkillTool } from "@continuedev/shared/tools/definitions/readSkill";
import { searchSkillsTool } from "@continuedev/shared/tools/definitions/searchSkills";
import { delegateWriteTool } from "@continuedev/shared/tools/definitions/delegateWrite";
import { delegateResearchTool } from "@continuedev/shared/tools/definitions/delegateResearch";
import { describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { createMockStore, getEmptyRootState } from "../../util/test/mockStore";
import { updateConfig } from "../slices/configSlice";
import { addPermissionRule, setToolPolicy } from "../slices/uiSlice";
import {
  cancelToolCall,
  newSession,
  setPlan,
  updateHistoryItemAtIndex,
} from "../slices/sessionSlice";
import { loadSession } from "./session";
import {
  approveChangedPlan,
  findPlanRequest,
  buildResearchDispatchArguments,
  mapPlanResearchWorkerResults,
  researchSchedulingExplanation,
  researchWorkerDispatchFallbackReason,
  buildPlanWriteDispatchArguments,
  formatWriteTaskForWorker,
  planWriteDispatchId,
  formatResearchTaskForAgent,
  formatResearchTaskForWorker,
  formatTaskForImplementation,
  formatValidationForImplementation,
  measurePlanTaskContext,
  readyResearchBatch,
  startPlanImplementation,
} from "./startPlanImplementation";

const REQUEST = "Rename the port setting,\nbut keep the old name working.";
const plan: PlanDocument = {
  id: "plan-1",
  title: "Rename port",
  objective: "Rename port to listenPort",
  summary: "Read both names.",
  tasks: [
    {
      id: "task-1",
      title: "Update the reader",
      description: "Accept both names",
      files: ["src/settings.ts"],
      status: "pending",
    },
  ],
  risks: [],
  testStrategy: [],
  status: "draft",
  createdAt: 1,
  updatedAt: 1,
};

function user(content: string, mode?: "plan"): ChatHistoryItem {
  return {
    message: { role: "user", content },
    contextItems: [],
    editorState: {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: content }] },
      ],
    },
    mode,
  };
}

function assistant(content: string): ChatHistoryItem {
  return {
    message: { role: "assistant", content },
    contextItems: [],
  };
}

function setup(
  implementationModel?: string,
  completeTasks = true,
  workspaceDirectory = "/workspace",
  sessionId = "planning",
) {
  const state = getEmptyRootState();
  state.config.config.selectedModelByRole.chat = {
    title: "Model",
    model: "model",
    provider: "ollama",
    underlyingProviderName: "ollama",
  };
  const cloud: ModelDescription = {
    title: "Cloud",
    model: "cloud",
    provider: "gemini",
    underlyingProviderName: "gemini",
  };
  state.config.config.modelsByRole.chat = [
    state.config.config.selectedModelByRole.chat,
    cloud,
  ];
  state.config.config.ui = { implementationModel };
  state.profiles.profiles = [
    {
      id: "local",
      fullSlug: { ownerSlug: "", packageSlug: "", versionSlug: "" },
      title: "Local",
      iconUrl: "",
      errors: undefined,
      uri: "",
    },
  ];
  state.profiles.selectedProfileId = "local";
  state.session = {
    ...state.session,
    id: sessionId,
    title: "Planning",
    mode: "plan",
    plan,
    history: [
      user(REQUEST, "plan"),
      assistant("PLANNING NOTES"),
      user("LATER ANSWER", "plan"),
      assistant("PLAN SAVED"),
    ] as typeof state.session.history,
  };
  const messenger = new MockIdeMessenger();
  const files = new Map<string, string>();
  messenger.responseHandlers["fileExists"] = async ({ filepath }) =>
    files.has(filepath);
  messenger.responseHandlers["readFile"] = async ({ filepath }) =>
    files.get(filepath) ?? "";
  messenger.responseHandlers["writeFile"] = async ({ path, contents }) => {
    files.set(path, contents);
  };
  const saved = new Map<string, Session>();
  messenger.responseHandlers["history/save"] = async (session) => {
    saved.set(session.sessionId, structuredClone(session));
  };
  messenger.responseHandlers["history/load"] = async ({ id }) => saved.get(id)!;
  state.session.workspaceDirectory = workspaceDirectory;
  const store = createMockStore(state, messenger);
  if (completeTasks) {
    // Simulate the Act model finishing its scoped task via update_plan.
    messenger.llmStreamChat = async function* () {
      const session = (store.getState() as typeof state).session;
      if (
        session.plan &&
        !session.plan.currentTaskId &&
        session.plan.tasks.every((task) => task.status === "completed")
      ) {
        store.dispatch(setPlan({ ...session.plan, status: "completed" }));
      }
      if (session.plan?.currentTaskId) {
        store.dispatch(
          setPlan({
            ...session.plan,
            tasks: session.plan.tasks.map((task) =>
              task.id === session.plan!.currentTaskId
                ? { ...task, status: "completed" as const }
                : task,
            ),
          }),
        );
      }
      yield [{ role: "assistant", content: "task done" }] as any;
      return undefined;
    };
  }
  const request = vi.spyOn(messenger, "request");
  const start = () => store.dispatch(startPlanImplementation()).unwrap();
  const session = () => (store.getState() as typeof state).session;
  const chatModel = () =>
    (store.getState() as typeof state).config.config.selectedModelByRole.chat;
  return {
    chatModel,
    files,
    cloud,
    config: state.config.config,
    messenger,
    request,
    saved,
    session,
    start,
    store,
  };
}

describe("Plan research dispatch", () => {
  const researchPlan: PlanDocument = {
    ...plan,
    originalRequest: REQUEST,
    tasks: [
      {
        ...plan.tasks[0],
        execution: "research",
        acceptanceCriteria: [
          "Identify the caller",
          "Cite file and line evidence",
        ],
      },
      {
        id: "task-2",
        title: "Trace tests",
        description: "Find regression coverage.",
        files: ["src/settings.test.ts"],
        status: "pending",
        execution: "research",
      },
    ],
  };

  it("caps a grouped Plan research dispatch at three, independently of the generic decomposition cap", () => {
    const tasks = Array.from({ length: 6 }, (_, index) => ({
      ...researchPlan.tasks[0],
      id: `task-${index + 1}`,
      title: `Research task ${index + 1}`,
    }));
    const planWithManyResearchTasks = { ...researchPlan, tasks };

    expect(DECOMPOSITION_CAPS.maxTasks).toBe(8);
    expect(
      readyResearchBatch(
        planWithManyResearchTasks,
        0,
        DECOMPOSITION_CAPS.maxTasks,
      ).map((task) => task.id),
    ).toEqual(["task-1", "task-2", "task-3"]);
  });

  it("builds a validated read-only decomposition for multiple independent research tasks", () => {
    const args = buildResearchDispatchArguments(
      researchPlan,
      researchPlan.tasks,
    ) as any;
    expect(args).not.toHaveProperty("waitForCompletion");
    expect(args.plan.schemaVersion).toBe(1);
    expect(args.plan.subtasks).toHaveLength(2);
    expect(args.plan.subtasks.map((task: any) => task.id)).toEqual([
      "task-1",
      "task-2",
    ]);
    expect(args.plan.subtasks[0].context).toContain(REQUEST);
    expect(args.plan.subtasks[0].context).not.toContain(
      "Task: Update the reader",
    );
    expect(args.plan.subtasks[0].context).not.toContain("Acceptance criteria:");
    expect(args.plan.subtasks[0].files).toEqual(["src/settings.ts"]);
    const firstPrompt = formatResearchTaskForWorker(
      researchPlan,
      researchPlan.tasks[0],
      0,
    );
    expect(firstPrompt.length).toBeLessThanOrEqual(
      DECOMPOSITION_CAPS.maxTaskContextChars,
    );
    expect(args.plan.subtasks[0].budget.contextTokens).toBeGreaterThanOrEqual(
      Math.ceil(firstPrompt.length / 4) + 600,
    );
    for (const task of args.plan.subtasks) {
      expect(task.kind).toBe("read");
      expect(task.mode).toBe("read-only");
      expect(task.writeCapabilities).toEqual([]);
      expect(task.requiredReadCapabilities).toContain("read_file");
      expect(task.budget.toolCalls).toBe(8);
    }
  });

  it("prioritizes typed dependency evidence when long historical context reaches the packet budget", () => {
    const dependencyResult = {
      schemaVersion: 1 as const,
      status: "completed" as const,
      summary: "Verified dependency outcome.",
      findings: [
        {
          claim: "Dependency claim.",
          evidence: [
            {
              path: "src/dep.ts",
              line: 19,
              observation: "The dependency path was read and verified.",
              verified: true,
            },
          ],
        },
      ],
      filesRead: ["src/dep.ts"],
      blockers: [],
    };
    const planWithDependency: PlanDocument = {
      ...researchPlan,
      originalRequest: `Original request context. ${"historical details ".repeat(600)}`,
      tasks: [
        {
          ...researchPlan.tasks[0],
          status: "completed",
          result: "Dependency complete.",
          researchResult: dependencyResult,
        },
        {
          ...researchPlan.tasks[1],
          dependencies: [researchPlan.tasks[0].id],
        },
      ],
    };

    const prompt = formatResearchTaskForWorker(
      planWithDependency,
      planWithDependency.tasks[1],
      1,
    );
    expect(prompt).toContain("Dependency task task-1");
    expect(prompt).toContain("Dependency claim.");
    expect(prompt).toContain("src/dep.ts:19");
    expect(prompt).toContain("verified in originating run");
    expect(prompt).toContain("TRUNCATED");
    expect(prompt.length).toBeLessThanOrEqual(
      DECOMPOSITION_CAPS.maxTaskContextChars,
    );
  });

  it("fails visibly instead of clipping required task acceptance criteria", () => {
    const oversizedTask: PlanTask = {
      ...researchPlan.tasks[0],
      acceptanceCriteria: ["Required criterion ".repeat(25)],
    };
    expect(() =>
      buildResearchDispatchArguments(researchPlan, [oversizedTask]),
    ).toThrow(/acceptance criteria/);
  });

  it("uses the direct Phase A task shape for a single research task", () => {
    const args = buildResearchDispatchArguments(researchPlan, [
      researchPlan.tasks[0],
    ]) as any;
    expect(args).not.toHaveProperty("waitForCompletion");
    expect(args.tasks).toHaveLength(1);
    expect(args.tasks[0].workerId).toBe("task-1");
    expect(args.tasks[0].title).toBe("Update the reader");
    expect(args.tasks[0].prompt.length).toBeLessThanOrEqual(
      DECOMPOSITION_CAPS.maxTaskContextChars,
    );
    expect(args.tasks[0].prompt).toContain("Original user request");
    expect(args.tasks[0].prompt).toContain("Acceptance criteria");
    expect(args.tasks[0].prompt).toContain(
      "writes, and nested delegation are unavailable",
    );
    expect(args.tasks[0].prompt).toContain("nested delegation");
  });

  it("explains serial, capacity-limited, parallel, and queued Plan research dispatch", () => {
    const base = {
      workerId: "task-1",
      subtaskId: "task-1",
      title: "Trace routing",
      status: "completed" as const,
      modelTitle: "Selected chat model",
      modelLocation: "Local",
      elapsedMs: 1,
      tokensUsed: 1,
      contextTokens: 1,
      toolsAllowed: ["read_file"],
      toolsCalled: ["read_file"],
      validationFailures: 0,
    };
    const flagSerial = researchSchedulingExplanation({
      ...base,
      scheduling: {
        parallelEnabled: false,
        origin: "local",
        resourceLimit: 3,
        poolKey: "pool-local",
        capacityStatus: "trusted",
        usage: { contextTokens: 1, toolCalls: 1, tokens: 1 },
      },
    } as any);
    expect(flagSerial).toContain(
      "serial because parallel research-plan subtasks are disabled",
    );

    const capacitySerial = researchSchedulingExplanation({
      ...base,
      scheduling: {
        parallelEnabled: true,
        origin: "ssh",
        resourceLimit: 1,
        poolKey: "pool-ssh",
        capacityStatus: "trusted",
        usage: { contextTokens: 1, toolCalls: 1, tokens: 1 },
      },
    } as any);
    expect(capacitySerial).toContain(
      "trusted ssh model-host capacity currently permits only 1",
    );

    const parallel = researchSchedulingExplanation({
      ...base,
      routing: { reason: "Selected by automatic task capability routing" },
      scheduling: {
        parallelEnabled: true,
        origin: "remote",
        resourceLimit: 3,
        poolKey: "pool-remote",
        capacityStatus: "trusted",
        usage: { contextTokens: 1, toolCalls: 1, tokens: 1 },
      },
    } as any);
    expect(parallel).toContain("parallel scheduling enabled");
    expect(parallel).toContain("effective limit of 3");
    expect(parallel).toContain("Model routing: Selected by automatic");

    const queued = researchSchedulingExplanation({
      ...base,
      status: "queued",
      waitingReason: "Waiting for a dependency and an available slot.",
      scheduling: {
        parallelEnabled: true,
        origin: "local",
        resourceLimit: 2,
        poolKey: "pool-local",
        capacityStatus: "trusted",
        usage: { contextTokens: 1, toolCalls: 1, tokens: 1 },
      },
    } as any);
    expect(queued).toContain("Queued: Waiting for a dependency");
  });

  it("explains backend single-agent fallbacks and unsettled asynchronous worker runs", () => {
    const fallback = researchWorkerDispatchFallbackReason({
      output: [
        {
          content: JSON.stringify({
            mode: "single-agent",
            notice: "Decomposition is disabled. No workers started.",
            workersStarted: 0,
          }),
        },
      ],
    } as any);
    expect(fallback).toContain("Research workers were not dispatched");
    expect(fallback).toContain("Decomposition is disabled");

    const unsettled = researchWorkerDispatchFallbackReason({
      output: [{ content: JSON.stringify({ async: true, ref: "run-ref" }) }],
    } as any);
    expect(unsettled).toContain("instead of returning settled results");
  });

  it("maps out-of-order workers by stable Plan task id and preserves full typed evidence", () => {
    const evidence = {
      path: "src/settings.ts",
      line: 42,
      observation: "The active model is selected here.",
      verified: true,
    };
    const worker = (workerId: string) => ({
      workerId,
      subtaskId: workerId,
      title: workerId,
      status: "completed",
      modelTitle: "Model",
      modelLocation: "Local",
      elapsedMs: 1,
      tokensUsed: 1,
      contextTokens: 1,
      toolsAllowed: ["read_file", "submit_result"],
      toolsCalled: ["read_file", "submit_result"],
      validationFailures: 0,
      result: {
        schemaVersion: 1,
        status: "completed",
        summary: `Evidence for ${workerId}`,
        findings: [{ claim: `Claim for ${workerId}`, evidence: [evidence] }],
        filesRead: ["src/settings.ts"],
        blockers: [],
      },
    });
    const mapped = mapPlanResearchWorkerResults(researchPlan.tasks, {
      runId: "run-1",
      createdAt: 1,
      workers: [worker("task-2"), worker("task-1")],
    } as any);

    expect(mapped.get("task-1")?.status).toBe("completed");
    expect(mapped.get("task-2")?.status).toBe("completed");
    expect(
      mapped.get("task-1")?.researchResult?.findings[0].evidence[0],
    ).toEqual(evidence);
  });

  it("blocks missing or duplicate worker identities instead of falling back to array position", () => {
    const worker = (workerId: string) => ({
      workerId,
      status: "completed",
      modelTitle: "Model",
      modelLocation: "Local",
      elapsedMs: 1,
      tokensUsed: 1,
      contextTokens: 1,
      toolsAllowed: [],
      toolsCalled: [],
      validationFailures: 0,
      result: {
        schemaVersion: 1,
        status: "completed",
        summary: "done",
        findings: [
          {
            claim: "Claim",
            evidence: [
              {
                path: "src/settings.ts",
                line: 42,
                observation: "Verified evidence.",
                verified: true,
              },
            ],
          },
        ],
        filesRead: ["src/settings.ts"],
        blockers: [],
      },
    });
    const snapshot = {
      runId: "run-2",
      createdAt: 1,
      workers: [worker("task-2"), worker("task-2")],
    } as any;
    const mapped = mapPlanResearchWorkerResults(researchPlan.tasks, snapshot);
    expect(mapped.get("task-1")?.status).toBe("blocked");
    expect(mapped.get("task-1")?.result).toContain("No worker result");
    expect(mapped.get("task-2")?.status).toBe("blocked");
    expect(mapped.get("task-2")?.result).toContain("duplicate entries");
  });

  it("preserves independently verified tasks when another task fails aggregate verification", () => {
    const makeWorker = (workerId: string, verified: boolean) => ({
      workerId,
      subtaskId: workerId,
      title: workerId,
      status: "completed",
      modelTitle: "Model",
      modelLocation: "Local",
      elapsedMs: 1,
      tokensUsed: 1,
      contextTokens: 1,
      toolsAllowed: [],
      toolsCalled: [],
      validationFailures: 0,
      result: {
        schemaVersion: 1,
        status: "completed",
        summary: workerId,
        findings: [
          {
            claim: workerId,
            evidence: [
              {
                path: `src/${workerId}.ts`,
                line: 12,
                observation: "Evidence from the worker run.",
                verified,
              },
            ],
          },
        ],
        filesRead: [`src/${workerId}.ts`],
        blockers: [],
      },
    });
    const partial = mapPlanResearchWorkerResults(researchPlan.tasks, {
      runId: "run-partial",
      createdAt: 1,
      verificationOutcome: "FAIL",
      workers: [makeWorker("task-2", false), makeWorker("task-1", true)],
    } as any);

    expect(partial.get("task-1")?.status).toBe("completed");
    expect(
      partial.get("task-1")?.researchResult?.findings[0].evidence[0].verified,
    ).toBe(true);
    expect(partial.get("task-2")?.status).toBe("blocked");
    expect(partial.get("task-2")?.result).toContain("independently verified");
  });

  it("does not accept completed claims without verified evidence or after run verification blocks", () => {
    const worker = {
      workerId: "task-1",
      status: "completed",
      modelTitle: "Model",
      modelLocation: "Local",
      elapsedMs: 1,
      tokensUsed: 1,
      contextTokens: 1,
      toolsAllowed: [],
      toolsCalled: [],
      validationFailures: 0,
      result: {
        schemaVersion: 1,
        status: "completed",
        summary: "Model claimed completion.",
        findings: [
          {
            claim: "Unverified claim",
            evidence: [
              {
                path: "src/settings.ts",
                line: 42,
                observation: "Model-reported only.",
                verified: false,
              },
            ],
          },
        ],
        filesRead: [],
        blockers: [],
      },
    };
    const noVerifiedEvidence = mapPlanResearchWorkerResults(
      [researchPlan.tasks[0]],
      { runId: "run-3", createdAt: 1, workers: [worker] } as any,
    );
    expect(noVerifiedEvidence.get("task-1")?.status).toBe("blocked");
    expect(noVerifiedEvidence.get("task-1")?.result).toContain(
      "independently verified",
    );

    const failedVerification = mapPlanResearchWorkerResults(
      [researchPlan.tasks[0]],
      {
        runId: "run-4",
        createdAt: 1,
        verificationOutcome: "NOT RUN",
        workers: [
          {
            ...worker,
            result: {
              ...worker.result,
              findings: [
                {
                  claim: "Verified claim",
                  evidence: [
                    {
                      path: "src/settings.ts",
                      line: 42,
                      observation: "Verified.",
                      verified: true,
                    },
                  ],
                },
              ],
            },
          },
        ],
      } as any,
    );
    expect(failedVerification.get("task-1")?.status).toBe("blocked");
    expect(failedVerification.get("task-1")?.result).toContain(
      "verification is NOT RUN",
    );
  });

  it("gives the single-agent fallback an explicit PLAN update completion contract", () => {
    const packet = formatResearchTaskForAgent(
      researchPlan,
      researchPlan.tasks[0],
      0,
    );
    expect(packet).toContain("read-only worker fleet is unavailable");
    expect(packet).toContain("call update_plan");
    expect(packet).toContain("mark only task_id task-1 completed");
    expect(
      formatResearchTaskForWorker(researchPlan, researchPlan.tasks[0], 0),
    ).not.toContain("call update_plan");
  });
});

describe("startPlanImplementation", () => {
  it("blocks research when Delegate Research is configured but disabled by tool policy", async () => {
    const { config, files, request, session, start, store } = setup(
      undefined,
      false,
    );
    const researchTask: PlanTask = {
      ...plan.tasks[0],
      execution: "research",
    };
    store.dispatch(
      updateConfig({
        ...config,
        experimental: {
          ...config.experimental,
          enableSubagentsPhaseA: true,
        },
        tools: [delegateResearchTool],
      }),
    );
    store.dispatch(
      setToolPolicy({
        toolName: BuiltInToolNames.DelegateResearch,
        policy: "disabled",
      }),
    );
    store.dispatch(setPlan({ ...plan, tasks: [researchTask] }));

    await start();

    expect(session().plan?.tasks[0]).toMatchObject({
      status: "blocked",
      result: expect.stringContaining("disabled by the active tool"),
    });
    expect(session().plan?.status).toBe("in_progress");
    expect(
      request.mock.calls.some(([type]) => type === "llm/compileChat"),
    ).toBe(false);
    expect(request.mock.calls.some(([type]) => type === "tools/call")).toBe(
      false,
    );
    const markdown = [...files.values()].at(-1) ?? "";
    expect(markdown).toContain('"status":"blocked"');
    expect(session().userNotice?.message).toContain("No single-agent fallback");
  });

  it("blocks a policy-denied research dispatch without continuing the parent model", async () => {
    const { config, files, messenger, request, session, start, store } =
      setup();
    const researchTask: PlanTask = {
      ...plan.tasks[0],
      execution: "research",
    };
    store.dispatch(
      updateConfig({
        ...config,
        experimental: {
          ...config.experimental,
          enableSubagentsPhaseA: true,
        },
        tools: [delegateResearchTool],
      }),
    );
    store.dispatch(setPlan({ ...plan, tasks: [researchTask] }));
    messenger.responseHandlers["tools/evaluatePolicy"] = async () =>
      ({ policy: "disabled", displayValue: "research dispatch denied" }) as any;

    await start();

    expect(session().plan?.tasks[0]).toMatchObject({
      status: "blocked",
      result: expect.stringContaining("research dispatch denied"),
    });
    expect(
      request.mock.calls.filter(([type]) => type === "llm/compileChat"),
    ).toHaveLength(1);
    expect(request.mock.calls.some(([type]) => type === "tools/call")).toBe(
      false,
    );
    expect([...files.values()].at(-1)).toContain('"status":"blocked"');
    expect(session().userNotice?.kind).toBe("plan-failure");
  });

  it("blocks research and settles the pending call when policy evaluation throws", async () => {
    const { config, files, messenger, request, session, start, store } = setup(
      undefined,
      false,
    );
    const researchTask: PlanTask = {
      ...plan.tasks[0],
      execution: "research",
    };
    store.dispatch(
      updateConfig({
        ...config,
        experimental: {
          ...config.experimental,
          enableSubagentsPhaseA: true,
        },
        tools: [delegateResearchTool],
      }),
    );
    store.dispatch(setPlan({ ...plan, tasks: [researchTask] }));
    messenger.responseHandlers["tools/evaluatePolicy"] = async () => {
      throw new Error("policy transport unavailable");
    };

    await start();

    const dispatchCall = session()
      .history.flatMap((item) => item.toolCallStates ?? [])
      .find(
        (call) =>
          call.toolCall.function.name === BuiltInToolNames.DelegateResearch,
      );
    expect(dispatchCall?.status).toBe("errored");
    expect(session().plan?.tasks[0]).toMatchObject({
      status: "blocked",
      result: expect.stringContaining("policy transport unavailable"),
    });
    expect(
      request.mock.calls.filter(([type]) => type === "llm/compileChat"),
    ).toHaveLength(1);
    expect([...files.values()].at(-1)).toContain('"status":"blocked"');
  });

  it("settles an explicitly denied research approval as blocked in PLAN.md", async () => {
    const { config, files, messenger, request, session, start, store } =
      setup();
    const researchTask: PlanTask = {
      ...plan.tasks[0],
      execution: "research",
    };
    store.dispatch(
      updateConfig({
        ...config,
        experimental: {
          ...config.experimental,
          enableSubagentsPhaseA: true,
        },
        tools: [delegateResearchTool],
      }),
    );
    store.dispatch(setPlan({ ...plan, tasks: [researchTask] }));
    messenger.responseHandlers["tools/evaluatePolicy"] = async () =>
      ({ policy: "allowedWithPermission" }) as any;

    const run = start();
    const deadline = Date.now() + 5000;
    let pendingCall: { toolCallId: string } | undefined;
    while (Date.now() < deadline && !pendingCall) {
      const current = session();
      pendingCall = current.history
        .flatMap((item) => item.toolCallStates ?? [])
        .find(
          (call) =>
            call.toolCall.function.name === BuiltInToolNames.DelegateResearch &&
            call.status === "generated" &&
            call.awaitingApproval,
        );
      if (!pendingCall) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    expect(pendingCall).toBeDefined();
    store.dispatch(cancelToolCall({ toolCallId: pendingCall!.toolCallId }));
    await run;

    expect(session().plan?.tasks[0]).toMatchObject({
      status: "blocked",
      result: expect.stringContaining("denied or cancelled"),
    });
    expect(
      request.mock.calls.filter(([type]) => type === "llm/compileChat"),
    ).toHaveLength(1);
    expect(request.mock.calls.some(([type]) => type === "tools/call")).toBe(
      false,
    );
    expect([...files.values()].at(-1)).toContain('"status":"blocked"');
    expect(session().userNotice?.kind).toBe("plan-failure");
  });

  function researchWorker(
    workerId: string,
    status: "completed" | "blocked" = "completed",
  ) {
    return {
      workerId,
      subtaskId: workerId,
      title: workerId,
      status,
      modelTitle: "Model",
      modelLocation: "Local",
      elapsedMs: 12,
      tokensUsed: 120,
      contextTokens: 300,
      toolsAllowed: ["read_file", "grep_search", "submit_result"],
      toolsCalled: ["read_file", "submit_result"],
      validationFailures: 0,
      result: {
        schemaVersion: 1,
        status,
        summary: status === "completed" ? `Verified ${workerId}` : "",
        findings:
          status === "completed"
            ? [
                {
                  claim: `Finding for ${workerId}`,
                  evidence: [
                    {
                      path: "src/settings.ts",
                      line: 42,
                      observation:
                        "The worker read and checked this source line.",
                      verified: true,
                    },
                  ],
                },
              ]
            : [],
        filesRead: status === "completed" ? ["src/settings.ts"] : [],
        blockers:
          status === "blocked" ? ["Required source was unavailable."] : [],
      },
    };
  }

  function enableResearchWorkers(config: any, store: any, parallel = true) {
    store.dispatch(
      updateConfig({
        ...config,
        experimental: {
          ...config.experimental,
          enableSubagentsPhaseA: true,
          enableDecompositionPlanning: true,
          enableParallelReadOnlyWorkers: parallel,
          enableSubagentsPhaseC: true,
        },
        tools: [delegateResearchTool],
      }),
    );
  }

  it("settles grouped Phase C research through the internal wait option and does not continue the parent model", async () => {
    const { config, files, messenger, session, start, store } = setup(
      undefined,
      false,
    );
    const tasks: PlanTask[] = [
      { ...plan.tasks[0], execution: "research" },
      {
        id: "task-2",
        title: "Trace related tests",
        description: "Find the regression coverage.",
        files: ["src/settings.test.ts"],
        status: "pending",
        execution: "research",
      },
    ];
    enableResearchWorkers(config, store);
    store.dispatch(setPlan({ ...plan, tasks }));

    let modelTurns = 0;
    messenger.llmStreamChat = async function* () {
      modelTurns++;
      const current = session();
      if (
        current.plan &&
        !current.plan.currentTaskId &&
        current.plan.tasks.every((task) => task.status === "completed")
      ) {
        store.dispatch(setPlan({ ...current.plan, status: "completed" }));
      }
      yield [{ role: "assistant", content: "Plan dispatch turn" }] as any;
      return undefined;
    };

    const dispatches: any[] = [];
    messenger.responseHandlers["tools/call"] = async (data) => {
      dispatches.push(data);
      return {
        contextItems: [
          {
            name: "Delegate Research",
            description: "Settled Phase C worker snapshot",
            content: JSON.stringify({
              runId: "run-plan-research-1",
              createdAt: 1,
              verificationOutcome: "PASS",
              workers: [researchWorker("task-1"), researchWorker("task-2")],
            }),
          },
        ],
      } as any;
    };

    await start();

    expect(dispatches).toHaveLength(1);
    expect(dispatches[0].internalOptions).toEqual({ waitForCompletion: true });
    const args = JSON.parse(dispatches[0].toolCall.function.arguments);
    expect(args).not.toHaveProperty("waitForCompletion");
    expect(args.plan.subtasks.map((task: any) => task.id)).toEqual([
      "task-1",
      "task-2",
    ]);
    expect(session().plan?.tasks.map((task) => task.status)).toEqual([
      "completed",
      "completed",
    ]);
    expect(session().plan?.status).toBe("completed");
    expect([...files.values()].at(-1)).toContain("- [x] Update the reader");
    expect([...files.values()].at(-1)).toContain("- [x] Trace related tests");
    // Direct dispatch uses no model turn; only Plan validation runs.
    // There is no parent-model continuation after the worker result.
    expect(modelTurns).toBe(1);
  });

  it("persists partial research failure and never starts dependent or later tasks", async () => {
    const { config, files, messenger, session, start, store } = setup(
      undefined,
      false,
    );
    const tasks: PlanTask[] = [
      { ...plan.tasks[0], execution: "research" },
      {
        id: "task-2",
        title: "Trace unavailable tests",
        description: "Inspect test infrastructure.",
        files: ["test/"],
        status: "pending",
        execution: "research",
      },
      {
        id: "task-3",
        title: "Summarize findings",
        description: "Synthesize completed research.",
        files: [],
        status: "pending",
        execution: "agent",
        dependencies: ["task-1", "task-2"],
      },
    ];
    enableResearchWorkers(config, store);
    store.dispatch(setPlan({ ...plan, tasks }));

    const dispatches: any[] = [];
    messenger.responseHandlers["tools/call"] = async (data) => {
      dispatches.push(data);
      return {
        contextItems: [
          {
            name: "Delegate Research",
            description: "Partial worker snapshot",
            content: JSON.stringify({
              runId: "run-plan-research-partial",
              createdAt: 1,
              workers: [
                researchWorker("task-1"),
                researchWorker("task-2", "blocked"),
              ],
            }),
          },
        ],
      } as any;
    };

    await start();

    expect(dispatches).toHaveLength(1);
    expect(session().plan?.tasks.map((task) => task.status)).toEqual([
      "completed",
      "blocked",
      "pending",
    ]);
    expect(session().plan?.tasks[1].result).toContain(
      "Required source was unavailable",
    );
    expect(session().userNotice?.kind).toBe("plan-failure");
    const markdown = [...files.values()].at(-1) ?? "";
    expect(markdown).toContain("- [x] Update the reader");
    expect(markdown).toContain("- [ ] Trace unavailable tests (blocked)");
    expect(markdown).toContain("- [ ] Summarize findings");
  });

  it("blocks a backend single-agent fallback result instead of claiming workers completed", async () => {
    const { config, files, messenger, session, start, store } = setup(
      undefined,
      false,
    );
    const tasks: PlanTask[] = [
      { ...plan.tasks[0], execution: "research" },
      {
        id: "task-2",
        title: "Trace related tests",
        description: "Find the regression coverage.",
        files: ["src/settings.test.ts"],
        status: "pending",
        execution: "research",
      },
    ];
    enableResearchWorkers(config, store);
    store.dispatch(setPlan({ ...plan, tasks }));

    const dispatches: any[] = [];
    messenger.responseHandlers["tools/call"] = async (data) => {
      dispatches.push(data);
      return {
        contextItems: [
          {
            name: "Delegate Research",
            description: "Backend single-agent fallback",
            content: JSON.stringify({
              mode: "single-agent",
              notice: "Backend decomposition capability is unavailable.",
              workersStarted: 0,
            }),
          },
        ],
      } as any;
    };

    await start();

    expect(dispatches).toHaveLength(1);
    expect(session().plan?.tasks.map((task) => task.status)).toEqual([
      "blocked",
      "blocked",
    ]);
    expect(session().plan?.tasks[0].result).toContain(
      "Backend decomposition capability is unavailable",
    );
    expect(session().userNotice?.kind).toBe("plan-failure");
    expect([...files.values()].at(-1)).toContain(
      "- [ ] Update the reader (blocked)",
    );
  });

  it("keeps research tasks incomplete when the settled result cannot be persisted to PLAN.md", async () => {
    const { config, files, messenger, session, start, store } = setup(
      undefined,
      false,
    );
    enableResearchWorkers(config, store, false);
    store.dispatch(
      setPlan({
        ...plan,
        tasks: [{ ...plan.tasks[0], execution: "research" }],
      }),
    );

    let workerSettled = false;
    messenger.responseHandlers["tools/call"] = async () => {
      workerSettled = true;
      return {
        contextItems: [
          {
            name: "Delegate Research",
            description: "Settled worker result",
            content: JSON.stringify({
              runId: "run-plan-research-write-failure",
              createdAt: 1,
              workers: [researchWorker("task-1")],
            }),
          },
        ],
      } as any;
    };
    messenger.responseHandlers["writeFile"] = async ({ path, contents }) => {
      if (workerSettled) {
        throw new Error("PLAN.md disk full");
      }
      files.set(path, contents);
    };

    await start();

    expect(session().plan?.tasks[0].status).toBe("in_progress");
    expect(session().plan?.tasks[0].status).not.toBe("completed");
    expect(session().userNotice?.message).toContain("could not be saved");
    expect(session().userNotice?.details).toContain("PLAN.md disk full");
    expect([...files.values()].at(-1)).not.toContain("- [x] Update the reader");
  });

  it("resumes a research Plan without redispatching completed tasks", async () => {
    const { config, messenger, session, start, store } = setup(
      undefined,
      false,
    );
    const tasks: PlanTask[] = [
      {
        ...plan.tasks[0],
        execution: "research",
        status: "completed",
        result: "Already completed and persisted.",
      },
      {
        id: "task-2",
        title: "Trace tests",
        description: "Find regression coverage.",
        files: ["src/settings.test.ts"],
        status: "pending",
        execution: "research",
      },
    ];
    enableResearchWorkers(config, store, false);
    store.dispatch(
      setPlan({
        ...plan,
        status: "in_progress",
        planningSessionId: "planning",
        tasks,
      }),
    );
    messenger.llmStreamChat = async function* () {
      const current = session();
      if (
        current.plan &&
        !current.plan.currentTaskId &&
        current.plan.tasks.every((task) => task.status === "completed")
      ) {
        store.dispatch(setPlan({ ...current.plan, status: "completed" }));
      }
      yield [{ role: "assistant", content: "Plan validation" }] as any;
      return undefined;
    };

    const dispatches: any[] = [];
    messenger.responseHandlers["tools/call"] = async (data) => {
      dispatches.push(data);
      return {
        contextItems: [
          {
            name: "Delegate Research",
            description: "Settled single worker snapshot",
            content: JSON.stringify({
              runId: "run-plan-research-resume",
              createdAt: 1,
              workers: [researchWorker("task-2")],
            }),
          },
        ],
      } as any;
    };

    await start();

    expect(dispatches).toHaveLength(1);
    expect(dispatches[0].internalOptions).toEqual({ waitForCompletion: true });
    const args = JSON.parse(dispatches[0].toolCall.function.arguments);
    expect(args.tasks).toHaveLength(1);
    expect(args.tasks[0].workerId).toBe("task-2");
    expect(args.tasks.some((task: any) => task.workerId === "task-1")).toBe(
      false,
    );
    expect(session().plan?.tasks.map((task) => task.status)).toEqual([
      "completed",
      "completed",
    ]);
  });

  it("dispatches a Plan write task once and completes only after its child Apply event", async () => {
    const { config, files, messenger, request, session, start, store } = setup(
      undefined,
      true,
    );
    const writeTask: PlanTask = {
      ...plan.tasks[0],
      execution: "write",
      writeCapabilities: ["edit_file"],
      risk: "normal",
      writeBudget: {
        contextTokens: 10000,
        toolCalls: 10,
        timeSeconds: 180,
      },
    };
    const dispatchId = "plan-write-plan-1-task-1-1";
    const childRunId = phaseBWriteWorkerRunId(dispatchId, "task-1");
    store.dispatch(
      updateConfig({
        ...config,
        experimental: {
          ...config.experimental,
          enableSubagentsPhaseB: true,
          enableDecompositionPlanning: true,
        },
        tools: [delegateWriteTool],
      }),
    );
    store.dispatch(setPlan({ ...plan, tasks: [writeTask] }));
    store.dispatch(
      addPermissionRule({
        id: "allow-delegate-write",
        toolName: BuiltInToolNames.DelegateWrite,
        decision: "allow",
        createdAt: 1,
      }),
    );

    let applied = false;
    const toolCalls: any[] = [];
    messenger.responseHandlers["subagents/workerEvents"] = async () => {
      const events = applied
        ? [
            {
              eventId: "apply-event-1",
              seq: 1,
              runId: childRunId,
              workerId: "task-1",
              attempt: 1,
              type: "apply_outcome",
              ts: Date.now(),
              payload: { outcome: "applied" },
            },
          ]
        : [];
      return {
        events,
        headSeq: events.length,
        snapshotNeeded: false,
        snapshot: { headSeq: events.length, runs: [] },
        journalHealth: { healthy: true },
      } as any;
    };
    messenger.responseHandlers["subagents/recoveredWriteRuns"] = async () =>
      ({ runs: [] }) as any;
    messenger.responseHandlers["tools/call"] = async ({ toolCall }) => {
      toolCalls.push(toolCall);
      expect(toolCall.function.name).toBe(BuiltInToolNames.DelegateWrite);
      expect(JSON.parse(toolCall.function.arguments)).toMatchObject({
        runId: dispatchId,
        attempt: 1,
        plan: {
          subtasks: [
            {
              id: "task-1",
              kind: "write",
              mode: "write",
              writeCapabilities: ["edit_file"],
            },
          ],
        },
      });
      applied = true;
      return {
        contextItems: [
          {
            name: "Delegate Write",
            description: "Write plan result",
            content: JSON.stringify({
              mode: "write-plan",
              status: "pending-diff",
              runId: dispatchId,
              records: [
                {
                  id: "task-1",
                  status: "pending-diff",
                  diffRunId: childRunId,
                  applyState: "pending",
                },
              ],
            }),
          },
        ],
      } as any;
    };

    await start();

    expect(toolCalls).toHaveLength(1);
    expect(session().plan?.tasks[0]).toMatchObject({
      status: "completed",
      execution: "write",
      writeDispatchId: dispatchId,
      writeWorkerRunId: childRunId,
      writeApplyState: "applied",
    });
    expect(session().plan?.status).toBe("completed");
    const finalPlanMarkdown = [...files.values()].at(-1) ?? "";
    expect(finalPlanMarkdown).toContain('"writeApplyState":"applied"');
    expect(finalPlanMarkdown).toContain("- [x] Update the reader");
    expect(
      request.mock.calls.filter(([type]) => type === "tools/call"),
    ).toHaveLength(1);
    // Dispatch precompile plus the separate final integration check.
    expect(
      request.mock.calls.filter(([type]) => type === "llm/compileChat"),
    ).toHaveLength(2);
  });

  it("blocks write tasks when Phase B is disabled and never falls back to Agent", async () => {
    const { request, session, start, store, messenger } = setup(
      undefined,
      false,
    );
    const writeTask: PlanTask = {
      ...plan.tasks[0],
      execution: "write",
      writeCapabilities: ["edit_file"],
      risk: "normal",
      writeBudget: {
        contextTokens: 10000,
        toolCalls: 10,
        timeSeconds: 180,
      },
    };
    messenger.responseHandlers["subagents/workerEvents"] = async () =>
      ({
        events: [],
        headSeq: 0,
        snapshotNeeded: false,
        snapshot: { headSeq: 0, runs: [] },
        journalHealth: { healthy: true },
      }) as any;
    messenger.responseHandlers["subagents/recoveredWriteRuns"] = async () =>
      ({ runs: [] }) as any;
    store.dispatch(setPlan({ ...plan, tasks: [writeTask] }));

    await start();

    expect(session().plan?.tasks[0].status).toBe("blocked");
    expect(session().plan?.tasks[0].writeApplyState).toBe("pending");
    expect(request.mock.calls.some(([type]) => type === "tools/call")).toBe(
      false,
    );
    expect(
      request.mock.calls.some(([type]) => type === "llm/compileChat"),
    ).toBe(false);
    expect(session().userNotice?.message).toContain(
      "normal Agent path was not used",
    );
  });

  it("does not trust a checked write checkbox without a durable Apply event", async () => {
    const { request, session, start, messenger, store } = setup(
      undefined,
      false,
    );
    const writeTask: PlanTask = {
      ...plan.tasks[0],
      status: "completed",
      execution: "write",
      writeCapabilities: ["edit_file"],
      risk: "normal",
      writeBudget: {
        contextTokens: 10000,
        toolCalls: 10,
        timeSeconds: 180,
      },
      writeDispatchId: "plan-write-plan-1-task-1-1",
      writeWorkerRunId: phaseBWriteWorkerRunId(
        "plan-write-plan-1-task-1-1",
        "task-1",
      ),
      writeApplyState: "pending",
    };
    messenger.responseHandlers["subagents/workerEvents"] = async () =>
      ({
        events: [],
        headSeq: 0,
        snapshotNeeded: false,
        snapshot: { headSeq: 0, runs: [] },
        journalHealth: { healthy: true },
      }) as any;
    messenger.responseHandlers["subagents/recoveredWriteRuns"] = async () =>
      ({ runs: [] }) as any;
    store.dispatch(setPlan({ ...plan, tasks: [writeTask] }));

    await start();

    expect(session().plan?.status).toBe("in_progress");
    expect(session().plan?.tasks[0].status).toBe("blocked");
    expect(session().userNotice?.message).toContain(
      "No durable Apply outcome exists",
    );
    expect(
      request.mock.calls.some(([type]) => type === "llm/compileChat"),
    ).toBe(false);
  });

  it("sends a task packet with the original request but without planning messages", async () => {
    const { request, session, start } = setup();
    await start();

    const compile = request.mock.calls.find(
      ([type]) => type === "llm/compileChat",
    )![1] as { messages: { role: string; content: unknown }[] };
    const sent = JSON.stringify(
      compile.messages.filter((message) => message.role !== "system"),
    );
    expect(sent).toContain(JSON.stringify(REQUEST).slice(1, -1));
    expect(sent).toContain("Original user request");
    expect(sent).toContain("historical context");
    expect(sent).toContain("planning-only instructions");
    expect(sent).toContain("Do not call create_plan");
    expect(sent).toContain("Task: Update the reader");
    expect(sent).toContain("Fresh context for plan task 1 of 1 only");
    expect(sent).toContain("src/settings.ts");
    expect(sent).not.toContain("PLANNING NOTES");
    expect(sent).not.toContain("LATER ANSWER");
    expect(sent).not.toContain("PLAN SAVED");
    expect(
      request.mock.calls.some(
        ([type]) => (type as string) === "context/getContextItems",
      ),
    ).toBe(false);
    expect(session().mode).toBe("agent");
    expect(session().title).toBe("Planning");
    expect(session().history[0]).toMatchObject({ displayOnly: true });
    expect(session().history.some((item) => item.hiddenFromDisplay)).toBe(true);
  });

  it("implements with the chosen model and returns to the planning model", async () => {
    const { chatModel, cloud, saved, session, start, store } = setup("Cloud");
    await start();

    expect(session().runModelKey).toBe(modelSelectionKey(cloud));
    expect(chatModel()?.title).toBe("Cloud");
    expect(saved.get("planning")!.chatModelTitle).toBe("Model");

    await store.dispatch(
      loadSession({ sessionId: "planning", saveCurrentSession: true }) as any,
    );
    expect(chatModel()?.title).toBe("Model");
  });

  it("selects plan tools without repeating tools and skills in the task packet", async () => {
    const { config, request, start, store } = setup();
    store.dispatch(
      updateConfig({
        ...config,
        selectedModelByRole: {
          ...config.selectedModelByRole,
          chat: {
            ...config.selectedModelByRole.chat!,
            capabilities: { tools: true },
          },
        },
        tools: [
          fetchUrlContentTool,
          readSkillTool(),
          searchSkillsTool,
          loadToolsTool,
        ],
      }),
    );
    store.dispatch(
      setPlan({ ...plan, tools: ["fetch_url_content"], skills: ["review"] }),
    );
    await start();

    const compile = request.mock.calls.find(
      ([type]) => type === "llm/compileChat",
    )![1] as { messages: unknown; options: { tools: Tool[] } };
    const sent = JSON.stringify(compile.messages);
    expect(sent).not.toContain("Skills: review");
    expect(sent).not.toContain("Tools the plan expects to use");
    expect(compile.options.tools.map((tool) => tool.function.name)).toEqual([
      "fetch_url_content",
      "read_skill",
      "load_tools",
    ]);
  });

  it.each([undefined, "Removed model"])(
    "keeps the planning model when the choice is %s",
    async (choice) => {
      const { chatModel, session, start } = setup(choice);
      await start();
      expect(chatModel()?.title).toBe("Model");
      expect(session().runModelKey).toBe(modelSelectionKey(chatModel()!));
    },
  );

  it("links both chats and keeps the link after the planning chat is restored", async () => {
    const { saved, session, start, store } = setup();
    await start();

    const implementationId = session().id;
    expect(implementationId).not.toBe("planning");
    expect(session().plan).toMatchObject({
      status: "completed",
      planningSessionId: "planning",
      checkBaseline: "a".repeat(40),
    });
    expect(saved.get("planning")!.history).toHaveLength(4);

    await store.dispatch(
      loadSession({ sessionId: "planning", saveCurrentSession: true }) as any,
    );
    expect(session().id).toBe("planning");
    expect(session().mode).toBe("plan");
    expect(session().plan?.implementationSessionId).not.toBe(implementationId);
    expect(saved.get(implementationId)!.plan?.planningSessionId).toBe(
      "planning",
    );
  });

  it("runs each task in its own fresh session in sequence and rewrites PLAN.md checkboxes", async () => {
    const { files, saved, session, start, store } = setup();
    store.dispatch(
      setPlan({
        ...plan,
        tasks: [
          plan.tasks[0],
          {
            id: "task-2",
            title: "Update docs",
            description: "Document listenPort",
            files: ["README.md"],
            status: "pending",
          },
        ],
      }),
    );
    await start();
    const taskSessions = [...saved.values()].filter(
      (entry) => entry.plan?.planningSessionId === "planning",
    );
    expect(taskSessions).toHaveLength(3); // 2 tasks plus validation
    expect(new Set(taskSessions.map((entry) => entry.sessionId)).size).toBe(3);
    expect(session().plan?.status).toBe("completed");
    const markdown = [...files.values()].at(-1)!;
    expect(markdown).toContain("- [x] Update the reader");
    expect(markdown).toContain("- [x] Update docs");
  });

  it("stops the sequence when a task is not completed", async () => {
    const { saved, session, start, store } = setup(undefined, false);
    store.dispatch(
      setPlan({
        ...plan,
        tasks: [
          plan.tasks[0],
          {
            id: "task-2",
            title: "Update docs",
            description: "Document listenPort",
            files: [],
            status: "pending",
          },
        ],
      }),
    );
    await start();
    const taskSessions = [...saved.values()].filter(
      (entry) => entry.plan?.planningSessionId === "planning",
    );
    expect(taskSessions).toHaveLength(1);
    expect(session().plan?.tasks[1].status).toBe("pending");
    expect(session().userNotice?.title).toContain("Plan stopped at task 1");
    expect(session().userNotice?.details).toContain("Cause:");
  });

  it("waits through a tool approval pause instead of stopping the task", async () => {
    const { messenger, session, start, store } = setup(undefined, false);
    let calls = 0;
    messenger.llmStreamChat = async function* () {
      calls++;
      const current = session();
      if (!current.plan?.currentTaskId) {
        if (current.plan) {
          store.dispatch(setPlan({ ...current.plan, status: "completed" }));
        }
        yield [{ role: "assistant", content: "validated" }] as any;
        return undefined;
      }
      yield [{ role: "assistant", content: "working" }] as any;
      // Stream dispatch returns with the tool call still generated,
      // waiting for approval, exactly like the real approval pause.
      // Attach to the hidden packet item so stream processing does not
      // rewrite the pending state before the runner observes it.
      const index = session().history.length - 2;
      const toolCallState = {
        toolCallId: "call-ls",
        toolCall: {
          id: "call-ls",
          type: "function" as const,
          function: { name: "ls", arguments: "{}" },
        },
        status: "generated" as const,
        parsedArgs: {},
      };
      store.dispatch(
        updateHistoryItemAtIndex({
          index,
          updates: { toolCallStates: [toolCallState] },
        }),
      );
      setTimeout(() => {
        const latest = session();
        store.dispatch(
          updateHistoryItemAtIndex({
            index,
            updates: {
              toolCallStates: [{ ...toolCallState, status: "done" as const }],
            },
          }),
        );
        if (latest.plan) {
          store.dispatch(
            setPlan({
              ...latest.plan,
              tasks: latest.plan.tasks.map((task) => ({
                ...task,
                status: "completed" as const,
              })),
            }),
          );
        }
      }, 600);
      return undefined;
    };
    await start();
    expect(session().plan?.status).toBe("completed");
    expect(session().userNotice?.title).toContain("Plan completed");
    // Task turn plus validation only: no bounded continuation was needed.
    expect(calls).toBe(2);
  });

  it("parses user edits from PLAN.md before starting Act", async () => {
    const { files, session, start } = setup();
    files.set(
      "/workspace/.continue/plans/plan-1/PLAN.md",
      [
        "# Edited title",
        "",
        "## Objective",
        "",
        "Edited objective",
        "",
        "## Summary",
        "",
        "Edited summary",
        "",
        "## Tasks",
        "",
        '- [ ] Edited task <!-- continue-task: {"id":"task-1","status":"pending"} -->',
        "  Edited description",
        "",
      ].join("\n"),
    );
    await start();
    expect(session().plan?.title).toBe("Edited title");
    expect(session().plan?.tasks[0].title).toBe("Edited task");
    expect(session().plan?.status).toBe("completed");
  });

  it("refuses to start Act from a malformed PLAN.md", async () => {
    const { files, session, start } = setup();
    files.set("/workspace/.continue/plans/plan-1/PLAN.md", "not a plan");
    await expect(start()).rejects.toThrow(/PLAN\.md/);
    expect(session().id).toBe("planning");
    expect(session().mode).toBe("plan");
  });

  it("does not overwrite another tab switched to during a task", async () => {
    const { messenger, saved, session, start, store } = setup(undefined, false);
    messenger.llmStreamChat = async function* () {
      const { newSession } = await import("../slices/sessionSlice");
      store.dispatch(
        newSession({
          sessionId: "other-tab",
          title: "Other",
          workspaceDirectory: "/workspace",
          history: [],
          mode: "agent",
        } as any),
      );
      yield [{ role: "assistant", content: "done" }] as any;
      return undefined;
    };
    await start();
    expect(session().id).toBe("other-tab");
    expect(session().plan).toBeUndefined();
    expect(saved.has("other-tab")).toBe(false);
  });

  it("stops when PLAN.md persistence fails after a task", async () => {
    const { files, messenger, session, start, store } = setup();
    store.dispatch(
      setPlan({
        ...plan,
        tasks: [
          plan.tasks[0],
          {
            id: "task-2",
            title: "Docs",
            description: "Docs",
            files: [],
            status: "pending",
          },
        ],
      }),
    );
    let writes = 0;
    messenger.responseHandlers["writeFile"] = async ({ path, contents }) => {
      writes++;
      if (writes >= 3) throw new Error("disk full");
      files.set(path, contents);
    };
    await start();
    expect(session().plan?.tasks[0].status).toBe("in_progress");
    expect(session().plan?.tasks[1].status).toBe("pending");
    expect(session().userNotice?.message).toContain("could not be saved");
  });

  it("aborts on PLAN.md read errors instead of stale fallback", async () => {
    const { messenger, session, start } = setup();
    messenger.responseHandlers["fileExists"] = async () => {
      throw new Error("permission denied");
    };
    await expect(start()).rejects.toThrow(/permission denied|PLAN/);
    expect(session().id).toBe("planning");
  });

  it("resumes skipping completed tasks", async () => {
    const { session, start, store } = setup();
    store.dispatch(
      setPlan({
        ...plan,
        status: "in_progress",
        planningSessionId: "planning",
        tasks: [
          { ...plan.tasks[0], status: "completed", result: "reader done" },
          {
            id: "task-2",
            title: "Docs",
            description: "Docs",
            files: [],
            status: "pending",
          },
        ],
      }),
    );
    await start();
    expect(session().plan?.status).toBe("completed");
    expect(session().title).toBe("Planning");
  });

  it("rejects concurrent execution of the same plan", async () => {
    const { start } = setup();
    const first = start();
    await expect(start()).rejects.toThrow();
    await first;
  });

  it("stays in the planning chat with a draft plan when saving fails", async () => {
    const { messenger, request, session, start } = setup();
    messenger.responseHandlers["history/save"] = async () => {
      throw new Error("disk full");
    };
    await expect(start()).rejects.toThrow("disk full");
    expect(session().id).toBe("planning");
    expect(session().plan).toEqual(plan);
    expect(
      request.mock.calls.some(([type]) => type === "llm/compileChat"),
    ).toBe(false);
  });
});

describe("PR 467 review bug regressions", () => {
  it("does not start a validation session when every task is already completed", async () => {
    const { request, saved, session, start, store } = setup();
    store.dispatch(
      setPlan({
        ...plan,
        status: "in_progress",
        tasks: [{ ...plan.tasks[0], status: "completed", result: "done" }],
      }),
    );
    await start();
    expect(
      request.mock.calls.some(([type]) => type === "llm/compileChat"),
    ).toBe(false);
    expect(session().id).toBe("planning");
    expect(session().title).toBe("Planning");
    expect(session().plan?.status).toBe("completed");
    expect(session().userNotice?.message).toContain("already completed");
    expect(session().userNotice?.message).toContain(
      "no task or validation session",
    );
    expect(saved.has("planning")).toBe(true);
  });

  it("allows the same plan id in independent workspaces to run concurrently", async () => {
    const first = setup(undefined, true, "/workspace-a");
    const second = setup(undefined, true, "/workspace-b");
    const firstRun = first.start();
    const secondRun = second.start();
    await Promise.all([firstRun, secondRun]);
    expect(first.session().plan?.status).toBe("completed");
    expect(second.session().plan?.status).toBe("completed");
  });

  it("blocks a duplicate run of the same plan in the same workspace from another session", async () => {
    const first = setup(undefined, true, "/workspace", "planning");
    const second = setup(undefined, true, "/workspace", "planning-2");
    const firstRun = first.start();
    await expect(second.start()).rejects.toThrow();
    await firstRun;
    expect(first.session().plan?.status).toBe("completed");
  });

  it("releases the concurrency guard after an error so a retry can run", async () => {
    const { files, session, start } = setup();
    files.set("/workspace/.continue/plans/plan-1/PLAN.md", "not a plan");
    await expect(start()).rejects.toThrow(/PLAN\.md/);
    files.delete("/workspace/.continue/plans/plan-1/PLAN.md");
    await start();
    expect(session().plan?.status).toBe("completed");
  });

  it("warns visibly and keeps task identity when PLAN.md metadata was stripped", async () => {
    const { files, session, start } = setup();
    files.set(
      "/workspace/.continue/plans/plan-1/PLAN.md",
      [
        "# Rename port",
        "",
        "## Objective",
        "",
        "Rename port to listenPort",
        "",
        "## Summary",
        "",
        "Read both names.",
        "",
        "## Tasks",
        "",
        "- [ ] Update the reader",
        "  Accept both names",
        "  Continue files: src/settings.ts",
        "",
      ].join("\n"),
    );
    await start();
    expect(session().plan?.tasks[0].id).toBe("task-1");
    expect(session().plan?.status).toBe("completed");
    const notice = `${session().userNotice?.message ?? ""} ${session().userNotice?.details ?? ""}`;
    expect(notice).toMatch(/metadata/i);
  });
});

describe("findPlanRequest", () => {
  it("starts at the latest Plan mode stretch and falls back to the first message", () => {
    const request = user("plan this", "plan");
    expect(
      findPlanRequest([
        user("other topic"),
        assistant("a"),
        request,
        assistant("question"),
        user("answer", "plan"),
      ]),
    ).toBe(request);
    const first = user("old chat");
    expect(findPlanRequest([first, user("more")])).toBe(first);
    expect(findPlanRequest([])).toBeUndefined();
  });
});

describe("Plan to Act review regressions", () => {
  const richPlan: PlanDocument = {
    ...plan,
    summary: "Keep old name working. Constraint: no config migration.",
    originalRequest:
      "Original constraint only in the prompt: never migrate config files.",
    risks: ["Old configs break"],
    decisions: ["Reader accepts both names, writer emits listenPort"],
    testStrategy: ["Run settings integration tests"],
    tools: ["fetch_url_content"],
    skills: ["review"],
    tasks: [
      {
        id: "task-1",
        title: "Update the reader",
        description: "Accept both names",
        files: ["src/settings.ts"],
        status: "completed",
        result: "reader accepts both names",
        acceptanceCriteria: ["old port still loads"],
        check: { command: "npm test -- settings", exitCode: 0 },
      },
      {
        id: "task-2",
        title: "Unrelated docs",
        description: "Docs",
        files: ["README.md"],
        status: "completed",
        result: "docs-only secret result",
      },
      {
        id: "task-3",
        title: "Update writer",
        description: "Emit listenPort",
        files: ["src/writer.ts"],
        status: "pending",
        dependencies: ["task-1"],
        acceptanceCriteria: ["writer emits listenPort only"],
      },
    ],
  };

  it("packet contains only dependency results and decisions, no transcript or irrelevant plan fields", () => {
    const packet = formatTaskForImplementation(richPlan, richPlan.tasks[2], 2);
    expect(packet).toContain("reader accepts both names");
    expect(packet).toContain(
      "Original constraint only in the prompt: never migrate config files.",
    );
    expect(packet).not.toContain("docs-only secret result");
    expect(packet).toContain("Architectural decisions:");
    expect(packet).toContain("writer emits listenPort");
    expect(packet).toContain("Acceptance criteria:");
    expect(packet).not.toContain("Old configs break");
    expect(packet).not.toContain("Run settings integration tests");
    expect(packet).not.toContain("fetch_url_content");
    expect(packet).not.toContain("Skills: review");
    expect(packet).not.toContain("PLANNING NOTES");
  });

  it("measures packet budget with session, dependency count and source breakdown", () => {
    const packet = formatTaskForImplementation(richPlan, richPlan.tasks[2], 2);
    const budget = measurePlanTaskContext(
      richPlan,
      richPlan.tasks[2],
      2,
      "fresh-session-3",
      packet,
    );
    expect(budget.sessionId).toBe("fresh-session-3");
    expect(budget.packetChars).toBe(packet.length);
    expect(budget.estimatedTokens).toBe(Math.ceil(packet.length / 4) + 600);
    expect(budget.dependencyResults).toBe(1);
    expect(budget.sources.originalRequest).toBeGreaterThan(0);
    expect(budget.sources.dependencies).toBeGreaterThan(0);
    expect(budget.sources.task).toBeGreaterThan(0);
    expect(
      Object.values(budget.sources).reduce((a, b) => a + b, 0),
    ).toBeLessThanOrEqual(packet.length);
  });

  it("builds a bounded one-task Phase B dispatch from the reviewed Plan packet", () => {
    const task: PlanTask = {
      ...richPlan.tasks[2],
      execution: "write",
      writeCapabilities: ["edit_file", "write_file"],
      risk: "high",
      writeBudget: {
        contextTokens: 12000,
        toolCalls: 18,
        timeSeconds: 240,
        costUsd: 0.75,
      },
    };
    const writePlan = {
      ...richPlan,
      tasks: [...richPlan.tasks.slice(0, 2), task],
    };
    const packet = formatWriteTaskForWorker(writePlan, task, 2);
    expect(packet).toContain("Original user request");
    expect(packet).toContain("reader accepts both names");
    expect(packet).not.toContain("docs-only secret result");
    expect(packet).toContain(
      "Allowed write capabilities: edit_file, write_file",
    );
    expect(packet).toContain("Do not apply, commit, push or merge changes.");

    const dispatchId = planWriteDispatchId(writePlan, task, 1);
    expect(dispatchId).toBe("plan-write-plan-1-task-3-1");
    expect(planWriteDispatchId(writePlan, task, 1)).toBe(dispatchId);
    expect(planWriteDispatchId(writePlan, task, 2)).not.toBe(dispatchId);

    const args = buildPlanWriteDispatchArguments(
      writePlan,
      task,
      2,
      dispatchId,
      1,
    ) as any;
    expect(args.runId).toBe(dispatchId);
    expect(args.attempt).toBe(1);
    expect(args.plan.subtasks).toHaveLength(1);
    expect(args.plan.subtasks[0]).toMatchObject({
      id: "task-3",
      kind: "write",
      mode: "write",
      writeCapabilities: ["edit_file", "write_file"],
      risk: "high",
      budget: {
        contextTokens: 12000,
        toolCalls: 18,
        timeSeconds: 240,
        costUsd: 0.75,
      },
    });
    expect(args.plan.subtasks[0].context).toBe(packet);
  });

  it("rejects a write task without an explicit allowlist or bounded budget", () => {
    const task: PlanTask = {
      ...richPlan.tasks[2],
      execution: "write",
    };
    expect(() =>
      formatWriteTaskForWorker({ ...richPlan, tasks: [task] }, task, 0),
    ).toThrow(/explicit write capabilities and a bounded write budget/);
  });

  it("validation packet carries original plan, acceptance, decisions, files, checks and diff instruction", () => {
    const packet = formatValidationForImplementation({
      ...richPlan,
      tasks: richPlan.tasks.map((task) => ({ ...task, status: "completed" })),
    });
    for (const text of [
      "Rename port to listenPort",
      "never migrate config files",
      "no config migration",
      "Old configs break",
      "Reader accepts both names",
      "old port still loads",
      "writer emits listenPort only",
      "reader accepts both names",
      "src/settings.ts",
      "npm test -- settings",
      "git status",
      "git diff",
      "aggregate",
    ]) {
      expect(packet).toContain(text);
    }
    expect(packet).not.toContain("PLANNING NOTES");
  });

  it.each(["read", "write", "snapshot"] as const)(
    "tab switch during PLAN.md %s never mutates or saves the other tab",
    async (phase) => {
      const { files, messenger, request, saved, session, start, store } =
        setup();
      files.set(
        "/workspace/.continue/plans/plan-1/PLAN.md",
        '# T\n\n## Objective\n\nx\n\n## Summary\n\ny\n\n## Tasks\n\n- [ ] Edited task <!-- continue-task: {"id":"task-1","status":"pending"} -->\n  Edited description\n',
      );
      const switchTab = () =>
        store.dispatch(
          newSession({
            sessionId: "other-tab",
            title: "Other",
            workspaceDirectory: "/workspace",
            history: [],
            mode: "agent",
          } as any),
        );
      if (phase === "read") {
        const read = messenger.responseHandlers["readFile"];
        messenger.responseHandlers["readFile"] = async (args: any) => {
          const result = await read!(args);
          switchTab();
          return result;
        };
      } else if (phase === "write") {
        const write = messenger.responseHandlers["writeFile"];
        let switched = false;
        messenger.responseHandlers["writeFile"] = async (args: any) => {
          await write!(args);
          if (!switched) {
            switched = true;
            switchTab();
          }
        };
      } else {
        messenger.responseHandlers["plan/snapshot"] = async () => {
          switchTab();
          return { snapshot: "a".repeat(40), diff: "", state: "state" };
        };
      }
      await start();
      expect(session().id).toBe("other-tab");
      expect(session().plan).toBeUndefined();
      expect(saved.has("other-tab")).toBe(false);
      expect(
        request.mock.calls.some(([type]) => type === "llm/compileChat"),
      ).toBe(false);
    },
  );

  it("approving an edited plan persists it and runs unfinished tasks in fresh sessions only", async () => {
    const { files, request, saved, session, store } = setup();
    store.dispatch(
      setPlan({
        ...richPlan,
        status: "draft",
        planningSessionId: "planning",
        tasks: richPlan.tasks.map((task) => ({
          ...task,
          status: task.id === "task-1" ? "completed" : "pending",
        })),
      }),
    );
    await store.dispatch(approveChangedPlan() as any);
    const markdown = [...files.values()].at(-1)!;
    expect(markdown).toContain("- [x] Update the reader");
    expect(markdown).toContain("- [x] Update writer");
    const fresh = [...saved.values()].filter(
      (entry) =>
        entry.sessionId !== "planning" &&
        entry.plan?.planningSessionId === "planning",
    );
    expect(fresh).toHaveLength(3);
    expect(new Set(fresh.map((entry) => entry.sessionId)).size).toBe(3);
    expect(saved.get("planning")!.history).toHaveLength(4);
    const compiles = request.mock.calls.filter(
      ([type]) => type === "llm/compileChat",
    );
    expect(compiles).toHaveLength(3);
    const sent = JSON.stringify(compiles.map(([, args]) => args));
    expect(sent).not.toContain("PLANNING NOTES");
    expect(sent).not.toContain("The user changed the plan and approved it");
    expect(session().title).toBe("Planning");
    expect(session().plan?.tasks[2].contextBudget?.sessionId).toBeTruthy();
    expect(session().plan?.tasks[2].contextBudget?.dependencyResults).toBe(1);
  });

  it("tab switch during plan approval write never applies plan to other tab", async () => {
    const { messenger, request, saved, session, store } = setup();
    store.dispatch(
      setPlan({ ...plan, status: "draft", planningSessionId: "planning" }),
    );
    const write = messenger.responseHandlers["writeFile"];
    messenger.responseHandlers["writeFile"] = async (args: any) => {
      await write!(args);
      store.dispatch(
        newSession({
          sessionId: "other-tab",
          title: "Other",
          workspaceDirectory: "/workspace",
          history: [],
          mode: "agent",
        } as any),
      );
    };
    await store.dispatch(approveChangedPlan() as any);
    expect(session().id).toBe("other-tab");
    expect(session().plan).toBeUndefined();
    expect(saved.has("other-tab")).toBe(false);
    expect(
      request.mock.calls.some(([type]) => type === "llm/compileChat"),
    ).toBe(false);
  });
});
