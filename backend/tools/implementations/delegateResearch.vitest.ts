import { describe, expect, it } from "vitest";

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
    return {
      config: {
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
      llm: {
        title: "Fake",
        model: "fake",
        providerName: "ollama",
        apiBase: "http://localhost:11434",
        contextLength: 32768,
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
      },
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

  it("waitForCompletion keeps Phase C research dispatch open until workers settle", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const items = await delegateResearchImpl(
      {
        waitForCompletion: true,
        tasks: [{ title: "Trace a", prompt: "Find evidence." }],
      },
      extras(false, [], "Deny", false, true, "-phase-c-wait"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.async).toBeUndefined();
    expect(parsed.workers).toHaveLength(1);
    expect(parsed.workers[0].status).toBe("blocked");
    expect(parsed.workers[0].result.status).toBe("blocked");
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
  it("parallel read-only is safe-default off with scheduling state visible", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const items = await delegateResearchImpl({ plan }, extras(true));
    const parsed = JSON.parse(items[0].content);
    expect(parsed.capacity.capacity).toBe(1);
    for (const worker of parsed.workers) {
      expect(worker.scheduling.parallelEnabled).toBe(false);
      expect(worker.scheduling.resourceLimit).toBe(1);
      expect(worker.scheduling.origin).toBe(parsed.capacity.origin);
      expect(worker.scheduling.poolKey).toBe(parsed.capacity.poolKey);
      expect(worker.scheduling.usage).toBeDefined();
    }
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
