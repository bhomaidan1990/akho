import { describe, expect, it } from "vitest";
import { LLMConfigurationStatuses } from "@continuedev/shared/llm/constants";

import { parseDelegateTasks } from "./delegateResearch";

describe("parseDelegateTasks", () => {
  it("accepts a native tasks array", () => {
    expect(
      parseDelegateTasks({ tasks: [{ title: "A", prompt: "find a" }] }),
    ).toEqual([{ title: "A", prompt: "find a" }]);
  });

  it("accepts a JSON string tasks value from small local models", () => {
    expect(
      parseDelegateTasks({
        tasks: '[{"title":"A","prompt":"find a"}]',
      }),
    ).toEqual([{ title: "A", prompt: "find a" }]);
  });

  it("accepts a system-message arg_1 string with surrounding prose", () => {
    expect(
      parseDelegateTasks({
        arg_1: 'tasks: [{"title":"B","prompt":"find b"}] done',
      }),
    ).toEqual([{ title: "B", prompt: "find b" }]);
  });

  it("preserves an application-provided worker id for exact Plan task mapping", () => {
    expect(
      parseDelegateTasks({
        tasks: [{ workerId: "plan-task-7", title: "C", prompt: "find c" }],
      }),
    ).toEqual([
      { workerId: "plan-task-7", title: "C", prompt: "find c" },
    ]);
  });

  it("rejects duplicate or invalid stable worker ids instead of remapping them by position", () => {
    expect(
      parseDelegateTasks({
        tasks: [
          { workerId: "same", title: "A", prompt: "find a" },
          { workerId: "same", title: "B", prompt: "find b" },
        ],
      }),
    ).toEqual([]);
    expect(
      parseDelegateTasks({
        tasks: [{ workerId: "../escape", title: "C", prompt: "find c" }],
      }),
    ).toEqual([]);
  });

  it("accepts a single title and prompt pair", () => {
    expect(parseDelegateTasks({ title: "C", prompt: "find c" })).toEqual([
      { title: "C", prompt: "find c" },
    ]);
  });

  it("rejects empty and malformed input", () => {
    expect(parseDelegateTasks({})).toEqual([]);
    expect(parseDelegateTasks({ tasks: "not json" })).toEqual([]);
    expect(parseDelegateTasks({ tasks: [{ title: "x" }] })).toEqual([]);
    expect(parseDelegateTasks(undefined)).toEqual([]);
  });
});

describe("delegate_research decomposition plan path", () => {
  const plan = {
    schemaVersion: 1,
    objective: "Trace areas",
    subtasks: [
      {
        id: "a",
        objective: "Trace a",
        acceptanceCriteria: ["evidence"],
        dependencies: [],
        requiredReadCapabilities: ["read_file"],
        risk: "low",
        budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
      },
      {
        id: "b",
        objective: "Trace b",
        acceptanceCriteria: ["evidence"],
        dependencies: ["a"],
        requiredReadCapabilities: ["read_file"],
        risk: "low",
        budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
      },
    ],
  };

  function extras(
    planning: boolean,
    partials: unknown[] = [],
    toast = "Deny",
    parallel?: boolean,
    phaseC = false,
    idSuffix = "",
  ) {
    const llm = {
      title: "Fake",
      model: "fake",
      providerName: "ollama",
      apiBase: "http://localhost:11434",
      contextLength: 32768,
      capabilities: { tools: true, uploadImage: false },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat() {
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "call-1",
              type: "function",
              function: {
                name: "submit_result",
                arguments: JSON.stringify({
                  status: "blocked",
                  summary: "",
                  findings: [],
                  filesRead: [],
                  blockers: ["evidence unavailable"],
                }),
              },
            },
          ],
        };
        return { role: "assistant", content: "" };
      },
    };
    return {
      config: {
        modelsByRole: { chat: [llm] },
        selectedModelByRole: { chat: llm },
        experimental: {
          enableSubagentsPhaseA: true,
          enableDecompositionPlanning: planning,
          enableParallelReadOnlyWorkers: parallel,
          enableSubagentsPhaseC: phaseC,
        },
      },
      sessionId: `s1${idSuffix}`,
      toolCallId: `t1${idSuffix}`,
      abortSignal: new AbortController().signal,
      onPartialOutput: (output: unknown) => partials.push(output),
      ide: {
        getWorkspaceDirs: async () => ["/tmp/ws"],
        readFile: async () => "line1\nline2",
        showToast: async () => toast,
      },
      llm,
    } as never;
  }

  it("planning flag off falls back single-agent with zero workers", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const items = await delegateResearchImpl({ plan }, extras(false));
    const parsed = JSON.parse(items[0].content);
    expect(parsed.mode).toBe("single-agent");
    expect(parsed.workersStarted).toBe(0);
    expect(parsed.notice).toContain("disabled");
  });

  it("trusted application metadata keeps Phase C research dispatch open until workers settle", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const trustedExtras = extras(
      false,
      [],
      "Deny",
      false,
      true,
      "-phase-c-wait",
    ) as any;
    trustedExtras.internalOptions = { waitForCompletion: true };
    const items = await delegateResearchImpl(
      {
        tasks: [{ title: "Trace a", prompt: "Find evidence." }],
      },
      trustedExtras,
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.async).toBeUndefined();
    expect(parsed.workers).toHaveLength(1);
    expect(parsed.workers[0].status).toBe("blocked");
    expect(parsed.workers[0].result.status).toBe("blocked");
  });

  it("ignores model-supplied waitForCompletion and keeps Phase C dispatch asynchronous", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const items = await delegateResearchImpl(
      {
        waitForCompletion: true,
        tasks: [{ title: "Trace a", prompt: "Find evidence." }],
      },
      extras(false, [], "Deny", false, true, "-phase-c-model-flag"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.async).toBe(true);
    expect(parsed.ref).toBeDefined();
  });

  it("invalid plan falls back with zero workers", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const items = await delegateResearchImpl(
      { plan: { schemaVersion: 1, objective: "x", subtasks: [] } },
      extras(true),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.mode).toBe("single-agent");
    expect(parsed.workersStarted).toBe(0);
  });

  it("enabled plan runs sequentially, blocker blocks dependent visibly", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const partials: unknown[] = [];
    const items = await delegateResearchImpl({ plan }, extras(true, partials));
    const parsed = JSON.parse(items[0].content);
    expect(parsed.synthesis.status).toBe("blocked");
    expect(parsed.workersStarted).toBe(1);
    const b = parsed.workers.find(
      (worker: { workerId: string }) => worker.workerId === "b",
    );
    expect(b.status).toBe("blocked");
    expect(b.waitingReason).toContain("dependency a ended as blocked");
    expect(JSON.stringify(partials)).toContain("Waiting for dependency a");
  });
  it("parallel read-only is safe-default off with per-worker scheduling state visible", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const items = await delegateResearchImpl({ plan }, extras(true));
    const parsed = JSON.parse(items[0].content);
    expect(parsed.capacity).toBeUndefined();
    const started = parsed.workers.find(
      (worker: { workerId: string }) => worker.workerId === "a",
    );
    expect(started.scheduling.parallelEnabled).toBe(false);
    expect(started.scheduling.resourceLimit).toBe(1);
    expect(started.scheduling.origin).toBe("local");
    expect(started.scheduling.poolKey).toBe("model-host:local:local-host");
    expect(started.scheduling.usage).toBeDefined();
    expect(started.routing.modelId).toBe("Fake");
    const blocked = parsed.workers.find(
      (worker: { workerId: string }) => worker.workerId === "b",
    );
    expect(blocked.status).toBe("blocked");
    expect(blocked.scheduling).toBeUndefined();
    expect(blocked.routing).toBeUndefined();
  });

  it("parallel flag on records parallel scheduling, local stays serial capacity", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const items = await delegateResearchImpl(
      { plan },
      extras(true, [], "Deny", true),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.workers[0].scheduling.parallelEnabled).toBe(true);
    expect(parsed.workers[0].scheduling.resourceLimit).toBe(1);
  });

  it("routes independent tasks to different eligible models and reserves each selected host", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const calls: string[] = [];
    const makeModel = (options: {
      title: string;
      model: string;
      apiBase: string;
      providerName: string;
      origin?: "ssh";
      originName?: string;
      tier: "fast" | "balanced" | "strong";
    }) => ({
      ...options,
      contextLength: 32768,
      capabilities: { tools: true, uploadImage: false },
      routing: { tier: options.tier },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat() {
        calls.push(options.title);
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: `call-${options.model}`,
              type: "function",
              function: {
                name: "submit_result",
                arguments: JSON.stringify({
                  status: "blocked",
                  summary: "Evidence unavailable in this test fixture.",
                  findings: [],
                  filesRead: [],
                  blockers: ["evidence unavailable"],
                }),
              },
            },
          ],
        };
        return { role: "assistant", content: "" };
      },
    });

    const fastLocal = makeModel({
      title: "Fast Local",
      model: "fast-local",
      apiBase: "http://localhost:11434",
      providerName: "ollama",
      tier: "fast",
    });
    const strongSsh = makeModel({
      title: "Strong SSH",
      model: "strong-remote",
      apiBase: "http://127.0.0.1:11435",
      providerName: "ollama",
      origin: "ssh",
      originName: "GPU Host",
      tier: "strong",
    });
    const parent = makeModel({
      title: "Parent Balanced",
      model: "parent-balanced",
      apiBase: "http://localhost:11434",
      providerName: "ollama",
      tier: "balanced",
    });
    const state = extras(true, [], "Deny", true) as any;
    state.config.modelsByRole.chat = [fastLocal, strongSsh, parent];
    state.config.selectedModelByRole.chat = parent;
    state.config.experimental.enableModelRouting = true;
    state.config.experimental.enableModelRoutingTrace = true;
    state.config.experimental.subagentsMaxWorkers = 3;
    state.config.experimental.workerCapacity = {
      providerConcurrencyLimit: 2,
      globalConcurrencyLimit: 3,
    };
    const mixedPlan = {
      schemaVersion: 1,
      objective: "Investigate two independent areas",
      subtasks: [
        {
          ...plan.subtasks[0],
          id: "fast-task",
          objective: "Inspect the small bounded issue",
          dependencies: [],
          risk: "low",
        },
        {
          ...plan.subtasks[1],
          id: "strong-task",
          objective: "Investigate the high-risk architectural issue",
          dependencies: [],
          risk: "high",
        },
      ],
    };

    const items = await delegateResearchImpl({ plan: mixedPlan }, state);
    const parsed = JSON.parse(items[0].content);
    const byId = new Map(
      parsed.workers.map((worker: any) => [worker.workerId, worker]),
    );

    expect(parsed.workersStarted).toBe(2);
    expect(new Set(calls)).toEqual(new Set(["Fast Local", "Strong SSH"]));
    expect((byId.get("fast-task") as any).modelTitle).toBe("Fast Local");
    expect((byId.get("fast-task") as any).routing.source).toBe("automatic");
    expect((byId.get("fast-task") as any).routing.origin).toBe("local");
    expect((byId.get("fast-task") as any).scheduling.poolKey).toBe(
      "model-host:local:local-host",
    );
    expect((byId.get("strong-task") as any).modelTitle).toBe("Strong SSH");
    expect((byId.get("strong-task") as any).routing.source).toBe("automatic");
    expect((byId.get("strong-task") as any).routing.origin).toBe("ssh");
    expect((byId.get("strong-task") as any).scheduling.poolKey).toBe(
      "model-host:ssh:GPU Host",
    );
    expect((byId.get("strong-task") as any).scheduling.capacityStatus).toBe(
      "trusted",
    );
  });

  it("excludes a model that cannot fit the actual worker output reserve", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const state = extras(true, [], "Deny", true) as any;
    const smallContext = {
      ...state.llm,
      title: "Small Context",
      model: "small-context",
      contextLength: 4096,
      routing: { tier: "fast" },
      async *streamChat() {
        throw new Error("An ineligible model must never execute");
      },
    };
    const parent = {
      ...state.llm,
      title: "Parent Balanced",
      model: "parent-balanced",
      contextLength: 32768,
      routing: { tier: "balanced" },
    };
    state.config.modelsByRole.chat = [smallContext, parent];
    state.config.selectedModelByRole.chat = parent;
    state.llm = parent;
    state.config.experimental.enableModelRouting = true;
    state.config.experimental.enableModelRoutingTrace = true;

    const items = await delegateResearchImpl(
      {
        plan: {
          ...plan,
          subtasks: [
            plan.subtasks[0],
            { ...plan.subtasks[1], dependencies: [] },
          ],
        },
      },
      state,
    );
    const parsed = JSON.parse(items[0].content);

    expect(parsed.workers).toHaveLength(2);
    expect(parsed.workers[0].modelTitle).toBe("Parent Balanced");
    expect(parsed.workers[0].routing.excluded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          modelId: "Small Context",
          reasons: expect.arrayContaining([
            expect.stringContaining("context too small"),
          ]),
        }),
      ]),
    );
  });

  it("blocks vision-required subtasks until Phase A transports image payloads", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const state = extras(true, [], "Deny", true) as any;
    let visionCalls = 0;
    const visionModel = {
      ...state.llm,
      title: "Vision capable",
      model: "vision-capable",
      capabilities: { tools: true, uploadImage: true },
      async *streamChat() {
        visionCalls += 1;
        yield { role: "assistant", content: "" };
        return { role: "assistant", content: "" };
      },
    };
    state.llm = visionModel;
    state.config.modelsByRole.chat = [visionModel];
    state.config.selectedModelByRole.chat = visionModel;

    const visionPlan = {
      schemaVersion: 1,
      objective: "Inspect one visual and one dependent text area",
      subtasks: [
        {
          ...plan.subtasks[0],
          id: "visual-inspection",
          objective: "Inspect the supplied image evidence",
          dependencies: [],
          requiresVision: true,
        },
        {
          ...plan.subtasks[1],
          id: "follow-up",
          objective: "Summarize the visual findings",
          dependencies: ["visual-inspection"],
        },
      ],
    };

    const items = await delegateResearchImpl({ plan: visionPlan }, state);
    const parsed = JSON.parse(items[0].content);
    const visual = parsed.workers.find(
      (worker: any) => worker.workerId === "visual-inspection",
    );
    const followUp = parsed.workers.find(
      (worker: any) => worker.workerId === "follow-up",
    );

    expect(parsed.workersStarted).toBe(0);
    expect(visionCalls).toBe(0);
    expect(visual.status).toBe("blocked");
    expect(visual.decisionReason).toContain(
      "Phase A workers currently support text-only",
    );
    expect(visual.decisionReason).toContain("No worker started");
    expect(followUp.status).toBe("blocked");
  });

  it("blocks a remote task over its own cost budget before launching that worker", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const state = extras(true, [], "Deny", true) as any;
    const local = state.llm;
    const remoteCalls: string[] = [];
    const remoteStrong = {
      title: "Remote Strong",
      model: "remote-strong",
      providerName: "openai",
      apiBase: "https://models.gpu-host.example/v1",
      contextLength: 32768,
      capabilities: { tools: true, uploadImage: false },
      routing: {
        tier: "strong",
        pricing: {
          inputPerMillion: 100,
          outputPerMillion: 100,
          source: "benchmark-config",
          asOf: "2026-12-01",
        },
      },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat() {
        remoteCalls.push("remote");
        yield { role: "assistant", content: "" };
        return { role: "assistant", content: "" };
      },
    };
    local.routing = {
      tier: "balanced",
      pricing: {
        inputPerMillion: 100,
        outputPerMillion: 100,
        source: "benchmark-config",
        asOf: "2026-12-01",
      },
    };
    state.config.modelsByRole.chat = [local, remoteStrong];
    state.config.selectedModelByRole.chat = local;
    state.config.experimental.enableModelRouting = true;
    state.config.experimental.enableModelRoutingTrace = true;

    const costBoundPlan = {
      schemaVersion: 1,
      objective: "Inspect a high-risk area and a separate text-only area",
      subtasks: [
        {
          ...plan.subtasks[0],
          id: "remote-over-budget",
          objective: "Inspect the high-risk evidence",
          dependencies: [],
          risk: "high",
          budget: {
            contextTokens: 8000,
            toolCalls: 8,
            timeSeconds: 180,
            costUsd: 0.0001,
          },
        },
        {
          ...plan.subtasks[1],
          id: "local-text",
          objective: "Inspect a separate text-only area",
          dependencies: [],
          risk: "low",
        },
      ],
    };

    const items = await delegateResearchImpl({ plan: costBoundPlan }, state);
    const parsed = JSON.parse(items[0].content);
    const byId = new Map(
      parsed.workers.map((worker: any) => [worker.workerId, worker]),
    );
    const rejected = byId.get("remote-over-budget") as any;

    expect(rejected.status).toBe("blocked");
    expect(rejected.decisionReason).toContain("no eligible model");
    expect(rejected.decisionReason).toContain("estimated cost exceeds cap");
    expect(rejected.modelTitle).toBe("Not assigned");
    expect(remoteCalls).toEqual([]);

    const localWorker = byId.get("local-text") as any;
    expect(localWorker.status).toBe("blocked");
    expect(localWorker.modelTitle).toBe("Fake");
    expect(parsed.workersStarted).toBe(1);
  });

  it("keeps an unconfigured remote host serial instead of treating the default worker cap as capacity", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const state = extras(true, [], "Deny", true) as any;
    let active = 0;
    let maxActive = 0;
    const remote = {
      ...state.llm,
      title: "Remote self-hosted",
      model: "remote-worker",
      providerName: "openai",
      apiBase: "https://research-host.example.test/v1",
      origin: undefined,
      originName: undefined,
      async *streamChat() {
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          await new Promise((resolve) => setTimeout(resolve, 5));
          yield {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "remote-submit",
                type: "function",
                function: {
                  name: "submit_result",
                  arguments: JSON.stringify({
                    status: "blocked",
                    summary: "",
                    findings: [],
                    filesRead: [],
                    blockers: ["evidence unavailable"],
                  }),
                },
              },
            ],
          };
          return { role: "assistant", content: "" };
        } finally {
          active -= 1;
        }
      },
    };
    state.config.modelsByRole.chat = [remote];
    state.config.selectedModelByRole.chat = remote;
    state.llm = remote;
    delete state.config.experimental.subagentsMaxWorkers;
    delete state.config.experimental.workerCapacity;

    const independentPlan = {
      schemaVersion: 1,
      objective: "Inspect two independent remote areas",
      subtasks: [
        { ...plan.subtasks[0], dependencies: [] },
        { ...plan.subtasks[1], dependencies: [] },
      ],
    };

    const items = await delegateResearchImpl({ plan: independentPlan }, state);
    const parsed = JSON.parse(items[0].content);

    expect(parsed.workersStarted).toBe(2);
    expect(maxActive).toBe(1);
    expect(
      parsed.workers.every(
        (worker: any) =>
          worker.scheduling.origin === "remote" &&
          worker.scheduling.capacityStatus === "unknown" &&
          worker.scheduling.resourceLimit === 1 &&
          worker.scheduling.poolKey ===
            "model-host:remote:research-host.example.test",
      ),
    ).toBe(true);
  });

  async function replanArg(requestedMode?: string) {
    const { validateDecompositionPlan } =
      await import("@continuedev/shared/subagents/decompositionPlan");
    const validation = validateDecompositionPlan(plan);
    if (!validation.ok) throw new Error("plan");
    const proposed = structuredClone(plan);
    proposed.subtasks[1].objective = "Trace b revised";
    return {
      previousPlan: plan,
      plan: proposed,
      previousPlanVersion: 1,
      requestedMode,
      originatingChecks: [
        {
          schemaVersion: 1,
          id: "evidence",
          type: "evidence",
          runId: "plan-t1",
          attempt: 1,
          revision: validation.planHash,
          cwd: "/tmp/ws",
          procedureKind: "procedure",
          procedure: "check evidence",
          startedAt: 1,
          endedAt: 2,
          exitStatus: null,
          outcome: "FAIL",
          evidenceKind: "executed",
          output: "missing evidence",
          outputTruncated: false,
          artifactRefs: [],
          reason: "Required evidence location is missing.",
          required: true,
        },
      ],
    };
  }

  it("replan denial blocks with zero workers and approval state", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const items = await delegateResearchImpl(
      { replan: await replanArg() },
      extras(true, [], "Deny"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.mode).toBe("blocked");
    expect(parsed.workersStarted).toBe(0);
    expect(parsed.repairReplan.approval.status).toBe("denied");
    expect(parsed.repairReplan.blocked.nextAction).toContain("no workers");
  });

  it("stale replan evidence is rejected before approval", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const arg = await replanArg();
    arg.originatingChecks[0].revision = "stale-hash";
    const items = await delegateResearchImpl(
      { replan: arg },
      extras(true, [], "Allow"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.mode).toBe("blocked");
    expect(parsed.workersStarted).toBe(0);
    expect(parsed.notice).toContain("not an executed failure");
  });

  it("approved read-to-write still routes only through M5, zero read workers", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const items = await delegateResearchImpl(
      { replan: await replanArg("write") },
      extras(true, [], "Allow"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.mode).toBe("blocked");
    expect(parsed.workersStarted).toBe(0);
    expect(parsed.repairReplan.approval.status).toBe("approved");
    expect(parsed.notice).toContain("M5 isolation boundary");
  });

  it("approved scope replan executes plan version 2 sequentially", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const partials: unknown[] = [];
    const items = await delegateResearchImpl(
      { replan: await replanArg() },
      extras(true, partials, "Allow"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.repairReplan.planVersion).toBe(2);
    expect(parsed.repairReplan.replanCount).toBe(1);
    expect(parsed.repairReplan.approval.status).toBe("approved");
    expect(parsed.workersStarted).toBe(1);
    expect(JSON.stringify(partials)).toContain("Waiting for replan approval");
  });
});
