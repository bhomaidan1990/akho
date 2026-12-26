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

  function extras(planning: boolean, partials: unknown[] = []) {
    return {
      config: {
        experimental: {
          enableSubagentsPhaseA: true,
          enableDecompositionPlanning: planning,
        },
      },
      sessionId: "s1",
      toolCallId: "t1",
      abortSignal: new AbortController().signal,
      onPartialOutput: (output: unknown) => partials.push(output),
      ide: {
        getWorkspaceDirs: async () => ["/tmp/ws"],
        readFile: async () => "line1\nline2",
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
});
