import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import type { CapacitySnapshot } from "@continuedev/shared/subagents/capacityTelemetry";

import { WorkerJournal } from "./journal";
import {
  cancelAllSubagents,
  cancelSubagentsForSession,
  isLocalModel,
  modelLocation,
  providerConcurrency,
  registerOrchestrator,
  SubagentOrchestrator,
  WorkerToolExecutor,
} from "./orchestrator";
import { resolveModelOrigin } from "@continuedev/shared/llm/modelOrigin";

type Turn =
  | { text: string }
  | { tool: string; args: Record<string, unknown> }
  | { hang: true };

function fakeLlm(turns: Turn[], providerName = "ollama") {
  let index = 0;
  return {
    title: "Fake Local",
    model: "fake-local",
    providerName,
    apiBase: "http://localhost:11434",
    contextLength: 32768,
    countTokens: (text: string) => Math.ceil(text.length / 4),
    async *streamChat(
      _messages: unknown,
      signal: AbortSignal,
    ): AsyncGenerator<unknown, unknown> {
      const turn = turns[Math.min(index++, turns.length - 1)];
      if ("hang" in turn) {
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { role: "assistant", content: "" };
      }
      if ("tool" in turn) {
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: `call-${index}`,
              type: "function",
              function: {
                name: turn.tool,
                arguments: JSON.stringify(turn.args),
              },
            },
          ],
        };
      } else {
        yield { role: "assistant", content: turn.text };
      }
      return { role: "assistant", content: "" };
    },
  } as never;
}

const submitTurn: Turn = {
  tool: "submit_result",
  args: {
    summary: "Found the dispatch",
    findings: [
      {
        claim: "callTool dispatches built-ins",
        evidence: [
          {
            path: "backend/tools/callTool.ts",
            line: 410,
            observation: "switch on function name",
          },
        ],
      },
    ],
    filesRead: ["backend/tools/callTool.ts"],
    blockers: [],
  },
};

const dirs: string[] = [];
function recordDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-runs-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeOrchestrator(
  turns: Turn[],
  options: {
    executeTool?: WorkerToolExecutor;
    providerName?: string;
    runTimeoutMs?: number;
    maxStepsPerWorker?: number;
    journal?: WorkerJournal;
  } = {},
) {
  const snapshots: unknown[] = [];
  const orchestrator = new SubagentOrchestrator({
    llm: fakeLlm(turns, options.providerName),
    tools: [],
    executeTool:
      options.executeTool ?? (async () => "tool output with evidence"),
    recordDir: recordDir(),
    runTimeoutMs: options.runTimeoutMs,
    maxStepsPerWorker: options.maxStepsPerWorker,
    journal: options.journal,
    onSnapshot: (snapshot) => snapshots.push(snapshot),
  });
  return { orchestrator, snapshots };
}

describe("SubagentOrchestrator", () => {
  it("runs one worker to a typed result and persists the run record", async () => {
    const { orchestrator } = makeOrchestrator([
      { tool: "grep_search", args: { query: "callTool" } },
      submitTurn,
    ]);
    const snapshot = await orchestrator.startRun(
      [{ title: "Trace", prompt: "Find callTool dispatch" }],
      { sessionId: "s1", toolCallId: "t1" },
    );
    expect(snapshot.workers).toHaveLength(1);
    const worker = snapshot.workers[0];
    expect(worker.status).toBe("completed");
    expect(worker.result?.status).toBe("completed");
    expect(worker.result?.findings[0].evidence[0].line).toBe(410);
    expect(worker.toolsCalled).toContain("grep_search");
    expect(worker.toolsAllowed.length).toBeLessThanOrEqual(8);
  });

  it("forces a submit-only phase after 6 tool steps", async () => {
    const offered: string[][] = [];
    let index = 0;
    const llm = {
      title: "Fake Local",
      model: "fake-local",
      providerName: "ollama",
      apiBase: "http://localhost:11434",
      contextLength: 32768,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat(
        _messages: unknown,
        _signal: AbortSignal,
        options: { tools: { function: { name: string } }[] },
      ): AsyncGenerator<unknown, unknown> {
        const names = options.tools.map((tool) => tool.function.name);
        offered.push(names);
        index++;
        const submitOnly = names.length === 1 && names[0] === "submit_result";
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: `call-${index}`,
              type: "function",
              function: submitOnly
                ? {
                    name: "submit_result",
                    arguments: JSON.stringify(
                      (submitTurn as { args: unknown }).args,
                    ),
                  }
                : {
                    name: "grep_search",
                    arguments: JSON.stringify({ query: "x" }),
                  },
            },
          ],
        };
        return { role: "assistant", content: "" };
      },
    } as never;
    const orchestrator = new SubagentOrchestrator({
      llm,
      tools: [
        {
          type: "function",
          function: { name: "grep_search", parameters: {} },
        } as never,
      ],
      executeTool: async () => "evidence line",
      recordDir: recordDir(),
    });
    const snapshot = await orchestrator.startRun([
      { title: "Loop", prompt: "keep searching" },
    ]);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(offered[offered.length - 1]).toEqual(["submit_result"]);
    expect(
      snapshot.workers[0].toolsCalled.filter((n) => n === "grep_search"),
    ).toHaveLength(6);
  });

  it("repairs a provider-truncated submit instead of failing", async () => {
    let index = 0;
    const llm = {
      title: "Fake Local",
      model: "fake-local",
      providerName: "ollama",
      apiBase: "http://localhost:11434",
      contextLength: 32768,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat(): AsyncGenerator<unknown, unknown> {
        index++;
        if (index === 1) {
          throw new Error(
            'HTTP 500: llama-server returned invalid tool call arguments for "submit_result": unexpected end of JSON input',
          );
        }
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "call-2",
              type: "function",
              function: {
                name: "submit_result",
                arguments: JSON.stringify(
                  (submitTurn as { args: unknown }).args,
                ),
              },
            },
          ],
        };
        return { role: "assistant", content: "" };
      },
    } as never;
    const orchestrator = new SubagentOrchestrator({
      llm,
      tools: [],
      executeTool: async () => "evidence",
      recordDir: recordDir(),
    });
    const snapshot = await orchestrator.startRun([
      { title: "Truncated", prompt: "submit" },
    ]);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(snapshot.workers[0].validationFailures).toBe(1);
  });

  it("queues local workers serially and shows queued state first", async () => {
    const { orchestrator, snapshots } = makeOrchestrator([
      submitTurn,
      submitTurn,
    ]);
    const snapshot = await orchestrator.startRun([
      { title: "A", prompt: "a" },
      { title: "B", prompt: "b" },
    ]);
    expect(snapshot.workers.map((w) => w.status)).toEqual([
      "completed",
      "completed",
    ]);
    const first = snapshots[0] as typeof snapshot;
    expect(first.workers.map((w) => w.status)).toEqual(["queued", "queued"]);
    expect(providerConcurrency({ providerName: "ollama" }, 3)).toBe(1);
    // Missing telemetry is capacity one for cloud too (issue #21).
    expect(providerConcurrency({ providerName: "openai" }, 3)).toBe(1);
    const trusted = {
      schemaVersion: 1 as const,
      kind: "model-host" as const,
      poolKey: "model-host:cloud:openai",
      origin: "cloud" as const,
      capacity: 3,
      status: "trusted" as const,
      reasons: [],
      source: "config:test",
      explanation: "Capacity 3",
    };
    expect(
      providerConcurrency(
        { providerName: "openai", apiBase: "https://api.openai.com/v1" },
        3,
        trusted,
      ),
    ).toBe(3);
    expect(
      providerConcurrency(
        { providerName: "ollama", apiBase: "http://localhost:11434" },
        3,
        {
          ...trusted,
          poolKey: "model-host:local:local-host",
          origin: "local" as const,
        },
      ),
    ).toBe(1);

    // Ollama reached through an SSH forward is remote worker capacity,
    // even though the forwarded API endpoint is loopback on this machine.
    const sshModel = {
      providerName: "ollama",
      apiBase: "http://127.0.0.1:11435",
      origin: "ssh" as const,
    };
    expect(isLocalModel(sshModel)).toBe(false);
    expect(
      providerConcurrency(sshModel, 3, {
        ...trusted,
        poolKey: "model-host:ssh:ai-pc",
        origin: "ssh" as const,
      }),
    ).toBe(3);
  });

  it("uses endpoint origin before provider fallback for locality", () => {
    expect(
      isLocalModel({
        providerName: "ollama",
        apiBase: "https://self-hosted.example.test/v1",
      }),
    ).toBe(false);
    expect(
      isLocalModel({
        providerName: "custom-openai-compatible",
        apiBase: "http://localhost:11434/v1",
      }),
    ).toBe(true);
    // Provider metadata remains a fallback only when no endpoint is
    // configured; the shared model-kind classifier owns this mapping.
    expect(isLocalModel({ providerName: "ollama" })).toBe(true);
  });

  it("blocks non-allowlisted tools with a typed blocker path, no dialog", async () => {
    const seen: string[] = [];
    const { orchestrator } = makeOrchestrator(
      [
        { tool: "run_terminal_command", args: { command: "rm -rf /" } },
        { tool: "delegate_research", args: { tasks: [] } },
        submitTurn,
      ],
      {
        executeTool: async (name) => {
          seen.push(name);
          return "should not run";
        },
      },
    );
    const snapshot = await orchestrator.startRun([
      { title: "Escape", prompt: "try to escape" },
    ]);
    expect(seen).toEqual([]);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(snapshot.workers[0].toolsCalled).toContain("run_terminal_command");
  });

  it("repairs invalid JSON once, then fails clearly", async () => {
    const { orchestrator } = makeOrchestrator([
      { text: "I looked around and it seems fine." },
      { text: "Still prose, no typed result." },
    ]);
    const snapshot = await orchestrator.startRun([
      { title: "Prose", prompt: "answer in prose" },
    ]);
    const worker = snapshot.workers[0];
    expect(worker.status).toBe("failed");
    expect(worker.validationFailures).toBe(2);
    expect(worker.result?.status).toBe("failed");
    expect(worker.error).toContain("not a JSON object");
  });

  it("accepts fenced JSON with trailing tokens as the result", async () => {
    const { orchestrator } = makeOrchestrator([
      {
        text: '```json\n{"summary":"ok","findings":[],"filesRead":[],"blockers":[]}\n```\ndone }',
      },
    ]);
    const snapshot = await orchestrator.startRun([
      { title: "Fenced", prompt: "answer" },
    ]);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(snapshot.workers[0].result?.summary).toBe("ok");
  });

  it("cancels a running worker mid-stream, sibling unaffected", async () => {
    let orchestratorRef: SubagentOrchestrator | undefined;
    const snapshots: {
      runId: string;
      workers: { workerId: string; status: string }[];
    }[] = [];
    const orchestrator = new SubagentOrchestrator({
      llm: fakeLlm([{ hang: true }, submitTurn], "openai"),
      tools: [],
      executeTool: async () => "out",
      recordDir: recordDir(),
      onSnapshot: (snapshot) => {
        snapshots.push(snapshot as never);
        const running = snapshot.workers.find(
          (worker) => worker.workerId === "w1" && worker.status === "running",
        );
        if (running && orchestratorRef) {
          const ref = orchestratorRef;
          setTimeout(
            () => ref.cancelWorker(snapshot.runId, running.workerId),
            20,
          );
        }
      },
    });
    orchestratorRef = orchestrator;
    const snapshot = await orchestrator.startRun([
      { title: "Hang", prompt: "hang" },
      { title: "Fast", prompt: "fast" },
    ]);
    const statuses = snapshot.workers.map((worker) => worker.status);
    expect(statuses).toContain("cancelled");
    expect(statuses).toContain("completed");
    const cancelled = snapshot.workers.find(
      (worker) => worker.status === "cancelled",
    );
    expect(cancelled?.result?.status).toBe("cancelled");
  });

  it("times out a hanging worker with a typed outcome", async () => {
    const { orchestrator } = makeOrchestrator([{ hang: true }], {
      runTimeoutMs: 50,
    });
    const snapshot = await orchestrator.startRun([
      { title: "Hang", prompt: "hang" },
    ]);
    expect(snapshot.workers[0].status).toBe("timed_out");
    expect(snapshot.workers[0].result?.status).toBe("timed_out");
  });

  it("exhausts the step budget instead of looping forever", async () => {
    const { orchestrator } = makeOrchestrator(
      [{ tool: "grep_search", args: { query: "x" } }],
      { maxStepsPerWorker: 3 },
    );
    const snapshot = await orchestrator.startRun([
      { title: "Loop", prompt: "loop" },
    ]);
    expect(snapshot.workers[0].status).toBe("budget_exhausted");
    expect(snapshot.workers[0].toolsCalled).toHaveLength(3);
  });

  it("deduplicates a repeated launch for the same tool call", async () => {
    const { orchestrator } = makeOrchestrator([submitTurn]);
    const first = orchestrator.startRun([{ title: "A", prompt: "a" }], {
      sessionId: "s",
      toolCallId: "t",
    });
    const second = orchestrator.startRun([{ title: "A", prompt: "a" }], {
      sessionId: "s",
      toolCallId: "t",
    });
    expect(second).toBe(first);
    await first;
  });

  it("marks stale records interrupted on the next launch", async () => {
    const dir = recordDir();
    fs.writeFileSync(
      path.join(dir, "stale.json"),
      JSON.stringify({
        runId: "stale",
        createdAt: 1,
        workers: [
          {
            workerId: "w1",
            title: "Old",
            status: "running",
            modelTitle: "Fake",
            modelLocation: "Local",
            elapsedMs: 0,
            tokensUsed: 0,
            contextTokens: 0,
            toolsAllowed: [],
            toolsCalled: [],
            validationFailures: 0,
          },
        ],
      }),
    );
    const orchestrator = new SubagentOrchestrator({
      llm: fakeLlm([submitTurn]),
      tools: [],
      executeTool: async () => "out",
      recordDir: dir,
    });
    await orchestrator.startRun([{ title: "New", prompt: "new" }]);
    const stale = JSON.parse(
      fs.readFileSync(path.join(dir, "stale.json"), "utf8"),
    );
    expect(stale.workers[0].status).toBe("interrupted");
  });

  it("caps tasks at the configured maximum of 3", async () => {
    const { orchestrator } = makeOrchestrator([submitTurn]);
    const snapshot = await orchestrator.startRun([
      { title: "1", prompt: "1" },
      { title: "2", prompt: "2" },
      { title: "3", prompt: "3" },
      { title: "4", prompt: "4" },
    ]);
    expect(snapshot.workers).toHaveLength(3);
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function llmWith(
  handler: (
    call: number,
    signal: AbortSignal,
  ) => AsyncGenerator<unknown, unknown>,
  providerName = "ollama",
) {
  let calls = 0;
  const llm = {
    title: "Fake",
    model: "fake",
    providerName,
    apiBase: providerName === "ollama" ? "http://localhost:11434" : undefined,
    contextLength: 32768,
    countTokens: (text: string) => Math.ceil(text.length / 4),
    streamChat: (_messages: unknown, signal: AbortSignal) =>
      handler(++calls, signal),
    get calls() {
      return calls;
    },
  };
  return llm;
}

function toolChunk(name: string, args: Record<string, unknown>, id = "c1") {
  return {
    role: "assistant",
    content: "",
    toolCalls: [
      {
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  };
}

const submitArgs = (submitTurn as { args: Record<string, unknown> }).args;

function orch(
  llm: unknown,
  options: {
    executeTool?: WorkerToolExecutor;
    runTimeoutMs?: number;
    verifyEvidenceFile?: (path: string) => Promise<number | undefined>;
    onSnapshot?: (snapshot: never) => void;
  } = {},
) {
  return new SubagentOrchestrator({
    llm: llm as never,
    tools: [],
    executeTool: options.executeTool ?? (async () => "tool output"),
    recordDir: recordDir(),
    runTimeoutMs: options.runTimeoutMs,
    verifyEvidenceFile: options.verifyEvidenceFile,
    onSnapshot: options.onSnapshot as never,
  });
}

describe("cancellation and timeout during tool execution", () => {
  it("1. cancels a queued worker so it never starts", async () => {
    const llm = llmWith(async function* (_call, signal) {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield { role: "assistant", content: "" };
    });
    const o = orch(llm);
    let runId = "";
    const promise = o.startRun(
      [
        { title: "A", prompt: "a" },
        { title: "B", prompt: "b" },
      ],
      { sessionId: "s" },
    );
    await sleep(20);
    // Capture runId from a second snapshot-free path: cancel via session
    // would hit both, so use the persisted record directory listing is
    // overkill; instead cancel queued through cancelSession after
    // checking only one model call happened.
    expect(llm.calls).toBe(1);
    o.cancelSession("s");
    const snapshot = await promise;
    runId = snapshot.runId;
    expect(runId).toBeTruthy();
    expect(snapshot.workers.map((w) => w.status)).toEqual([
      "cancelled",
      "cancelled",
    ]);
    expect(llm.calls).toBe(1); // queued worker never reached the model
    expect(o.activeWorkerCount).toBe(0);
  });

  it("2. cancels during model generation that ignores the signal", async () => {
    const llm = llmWith(async function* () {
      await new Promise(() => undefined); // never yields, ignores abort
      yield { role: "assistant", content: "" };
    });
    const o = orch(llm);
    const promise = o.startRun([{ title: "A", prompt: "a" }], {
      sessionId: "s2",
    });
    await sleep(20);
    o.cancelSession("s2");
    const snapshot = await promise;
    expect(snapshot.workers[0].status).toBe("cancelled");
    expect(snapshot.workers[0].result?.status).toBe("cancelled");
  });

  it("3. cancels during cooperative tool execution", async () => {
    let toolAborted = false;
    const llm = llmWith(async function* (call) {
      yield call === 1
        ? toolChunk("grep_search", { query: "x" })
        : toolChunk("submit_result", submitArgs, "c2");
    });
    const o = orch(llm, {
      executeTool: async (_name, _args, signal) => {
        await new Promise<void>((resolve) =>
          signal.addEventListener(
            "abort",
            () => {
              toolAborted = true;
              resolve();
            },
            { once: true },
          ),
        );
        throw new Error("aborted");
      },
    });
    const promise = o.startRun([{ title: "A", prompt: "a" }], {
      sessionId: "s3",
    });
    await sleep(20);
    o.cancelSession("s3");
    const snapshot = await promise;
    expect(toolAborted).toBe(true);
    expect(snapshot.workers[0].status).toBe("cancelled");
    expect(llm.calls).toBe(1);
  });

  it("4+5. non-cooperative tool cannot block cancel; late resolve discarded", async () => {
    let resolveTool: (value: string) => void = () => undefined;
    const llm = llmWith(async function* (call) {
      yield call === 1
        ? toolChunk("read_file", { filepath: "backend/tools/callTool.ts" })
        : toolChunk("submit_result", submitArgs, "c2");
    });
    const o = orch(llm, {
      executeTool: () =>
        new Promise<string>((resolve) => {
          resolveTool = resolve;
        }),
    });
    const promise = o.startRun([{ title: "A", prompt: "a" }], {
      sessionId: "s4",
    });
    await sleep(20);
    o.cancelSession("s4");
    const snapshot = await promise; // resolves without waiting for tool
    expect(snapshot.workers[0].status).toBe("cancelled");
    resolveTool("late evidence");
    await sleep(20);
    expect(snapshot.workers[0].status).toBe("cancelled");
    expect(llm.calls).toBe(1); // late result never re-entered the model
    expect(o.activeWorkerCount).toBe(0);
  });

  it("5b. late tool rejection after cancel is handled, not unhandled", async () => {
    let rejectTool: (error: Error) => void = () => undefined;
    const llm = llmWith(async function* () {
      yield toolChunk("grep_search", { query: "x" });
    });
    const o = orch(llm, {
      executeTool: () =>
        new Promise<string>((_resolve, reject) => {
          rejectTool = reject;
        }),
    });
    const promise = o.startRun([{ title: "A", prompt: "a" }], {
      sessionId: "s5",
    });
    await sleep(20);
    o.cancelSession("s5");
    const snapshot = await promise;
    rejectTool(new Error("late failure"));
    await sleep(20);
    expect(snapshot.workers[0].status).toBe("cancelled");
  });

  it("6+11. repeated cancel is idempotent, no further dispatch", async () => {
    const llm = llmWith(async function* (_call, signal) {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield { role: "assistant", content: "" };
    });
    let runId = "";
    const o = orch(llm, {
      onSnapshot: (snapshot: { runId: string }) => {
        runId = snapshot.runId;
      },
    });
    const promise = o.startRun([{ title: "A", prompt: "a" }]);
    await sleep(20);
    expect(o.cancelWorker(runId, "w1")).toBe(true);
    expect(o.cancelWorker(runId, "w1")).toBe(true);
    expect(o.cancelWorker(runId, "w1")).toBe(true);
    const snapshot = await promise;
    expect(snapshot.workers[0].status).toBe("cancelled");
    expect(o.cancelWorker(runId, "w1")).toBe(false); // terminal
    expect(llm.calls).toBe(1);
  });

  it("7. parent cancellation propagates to all children", async () => {
    const parent = new AbortController();
    const llm = llmWith(async function* (_call, signal) {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield { role: "assistant", content: "" };
    }, "openai");
    const o = orch(llm);
    const promise = o.startRun(
      [
        { title: "A", prompt: "a" },
        { title: "B", prompt: "b" },
      ],
      { parentSignal: parent.signal },
    );
    await sleep(20);
    parent.abort();
    const snapshot = await promise;
    expect(snapshot.workers.map((w) => w.status)).toEqual([
      "cancelled",
      "cancelled",
    ]);
    expect(o.activeWorkerCount).toBe(0);
  });

  it("8. independent child cancel leaves sibling and parent intact", async () => {
    const llm = llmWith(async function* (call, signal) {
      if (call === 1) {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        yield { role: "assistant", content: "" };
      } else {
        yield toolChunk("submit_result", submitArgs, "c2");
      }
    }, "openai");
    let runId = "";
    const o = orch(llm, {
      onSnapshot: (snapshot: { runId: string }) => {
        runId = snapshot.runId;
      },
    });
    const promise = o.startRun([
      { title: "Hang", prompt: "hang" },
      { title: "Fast", prompt: "fast" },
    ]);
    await sleep(30);
    expect(o.cancelWorker(runId, "w1")).toBe(true);
    const snapshot = await promise;
    expect(snapshot.workers[0].status).toBe("cancelled");
    expect(snapshot.workers[1].status).toBe("completed");
  });

  it("9. timeout during tool execution is timed_out, not cancelled", async () => {
    const llm = llmWith(async function* () {
      yield toolChunk("grep_search", { query: "x" });
    });
    const o = orch(llm, {
      runTimeoutMs: 50,
      executeTool: () => new Promise<string>(() => undefined),
    });
    const snapshot = await o.startRun([{ title: "A", prompt: "a" }]);
    expect(snapshot.workers[0].status).toBe("timed_out");
    expect(snapshot.workers[0].result?.status).toBe("timed_out");
    expect(o.activeWorkerCount).toBe(0);
  });

  it("10. cancel racing completion commits exactly one terminal outcome", async () => {
    let resolveTool: (value: string) => void = () => undefined;
    const llm = llmWith(async function* (call) {
      yield call === 1
        ? toolChunk("read_file", { filepath: "backend/tools/callTool.ts" })
        : toolChunk("submit_result", submitArgs, "c2");
    });
    const o = orch(llm, {
      executeTool: () =>
        new Promise<string>((resolve) => {
          resolveTool = resolve;
        }),
    });
    const promise = o.startRun([{ title: "A", prompt: "a" }], {
      sessionId: "s10",
    });
    await sleep(20);
    o.cancelSession("s10");
    resolveTool("evidence");
    const snapshot = await promise;
    expect(snapshot.workers[0].status).toBe("cancelled");
    expect(snapshot.workers[0].result?.status).toBe("cancelled");
  });

  it("12. session disposal and shutdown cancel and reject new runs", async () => {
    const llm = llmWith(async function* (_call, signal) {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield { role: "assistant", content: "" };
    });
    const o = orch(llm);
    const first = o.startRun(
      [
        { title: "A", prompt: "a" },
        { title: "B", prompt: "b" },
      ],
      { sessionId: "gone" },
    );
    await sleep(20);
    expect(o.cancelSession("gone")).toBe(2);
    const snapshot = await first;
    expect(snapshot.workers.every((w) => w.status === "cancelled")).toBe(true);
    expect(o.activeWorkerCount).toBe(0);

    const second = o.startRun([{ title: "C", prompt: "c" }], {
      sessionId: "live",
    });
    await sleep(20);
    o.shutdown();
    const shutdownSnapshot = await second;
    expect(shutdownSnapshot.workers[0].status).toBe("cancelled");
    await expect(o.startRun([{ title: "D", prompt: "d" }])).rejects.toThrow(
      /shut down/,
    );
    expect(o.activeWorkerCount).toBe(0);
  });
});

describe("evidence validation", () => {
  function evidenceOrch(
    verify: (path: string) => Promise<number | undefined>,
    toolTurn: Turn,
  ) {
    const llm = llmWith(async function* (call) {
      if (call === 1 && "tool" in toolTurn) {
        yield toolChunk(toolTurn.tool, toolTurn.args);
      } else {
        yield toolChunk("submit_result", submitArgs, "c2");
      }
    });
    return orch(llm, { verifyEvidenceFile: verify });
  }

  it("marks evidence verified when file was accessed and line exists", async () => {
    const o = evidenceOrch(async () => 900, {
      tool: "read_file",
      args: { filepath: "backend/tools/callTool.ts" },
    });
    const snapshot = await o.startRun([{ title: "A", prompt: "a" }]);
    const evidence = snapshot.workers[0].result?.findings[0].evidence[0];
    expect(evidence?.verified).toBe(true);
    expect(snapshot.workers[0].result?.filesRead).toEqual([
      "backend/tools/callTool.ts",
    ]);
  });

  it("marks wrong-path evidence unverified with a blocker note", async () => {
    const o = evidenceOrch(async () => 900, {
      tool: "read_file",
      args: { filepath: "backend/tools/index.ts" },
    });
    const snapshot = await o.startRun([{ title: "A", prompt: "a" }]);
    const result = snapshot.workers[0].result;
    expect(result?.findings[0].evidence[0].verified).toBe(false);
    expect(result?.blockers.join(" ")).toContain("Unverified evidence");
    expect(result?.filesRead).toEqual(["backend/tools/index.ts"]);
  });

  it("marks invalid line numbers unverified", async () => {
    const o = evidenceOrch(async () => 100, {
      tool: "read_file",
      args: { filepath: "backend/tools/callTool.ts" },
    });
    const snapshot = await o.startRun([{ title: "A", prompt: "a" }]);
    expect(snapshot.workers[0].result?.findings[0].evidence[0].verified).toBe(
      false,
    );
  });

  it("marks unsupported evidence unverified when nothing was accessed", async () => {
    const llm = llmWith(async function* () {
      yield toolChunk("submit_result", submitArgs);
    });
    const o = orch(llm, { verifyEvidenceFile: async () => 900 });
    const snapshot = await o.startRun([{ title: "A", prompt: "a" }]);
    expect(snapshot.workers[0].result?.findings[0].evidence[0].verified).toBe(
      false,
    );
    expect(snapshot.workers[0].result?.filesRead).toEqual([]);
  });
});

describe("lifecycle and concurrency cleanup", () => {
  it("multiple sessions run concurrently, cancelling one spares the other", async () => {
    const llm = llmWith(async function* (call, signal) {
      if (call === 1) {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        yield { role: "assistant", content: "" };
      } else {
        yield toolChunk("submit_result", submitArgs, "c2");
      }
    }, "openai");
    const o = orch(llm);
    const first = o.startRun([{ title: "A", prompt: "a" }], {
      sessionId: "one",
      toolCallId: "t1",
    });
    const second = o.startRun([{ title: "B", prompt: "b" }], {
      sessionId: "two",
      toolCallId: "t2",
    });
    await sleep(30);
    o.cancelSession("one");
    const [a, b] = await Promise.all([first, second]);
    expect(a.workers[0].status).toBe("cancelled");
    expect(b.workers[0].status).toBe("completed");
    expect(o.activeWorkerCount).toBe(0);
  });

  it("multiple delegations in one session clean up registry after failure", async () => {
    const llm = llmWith(async function* () {
      yield { role: "assistant", content: "prose, no typed result" };
    });
    const o = orch(llm);
    for (let i = 0; i < 3; i++) {
      const snapshot = await o.startRun([{ title: "A", prompt: "a" }], {
        sessionId: "same",
        toolCallId: `t${i}`,
      });
      expect(snapshot.workers[0].status).toBe("failed");
      expect(o.activeWorkerCount).toBe(0);
    }
  });
});

describe("Phase A tool cap regression (review item 9)", () => {
  const manyTools = Array.from({ length: 12 }, (_, i) => ({
    type: "function",
    function: { name: `tool_${i}`, parameters: { type: "object" } },
  })) as never[];

  function capturingLlm(offered: number[]) {
    const base = fakeLlm([submitTurn]) as unknown as Record<string, unknown>;
    const original = base.streamChat as (
      ...args: unknown[]
    ) => AsyncGenerator<unknown, unknown>;
    base.streamChat = (
      messages: unknown,
      signal: AbortSignal,
      options: { tools: unknown[] },
    ) => {
      offered.push(options.tools.length);
      return original(messages, signal);
    };
    return base as never;
  }

  it("Phase A default caps advertised tools at 8 including submit", async () => {
    const offered: number[] = [];
    const orchestrator = new SubagentOrchestrator({
      llm: capturingLlm(offered),
      tools: manyTools,
      executeTool: async () => "ok",
      recordDir: recordDir(),
    });
    const snapshot = await orchestrator.startRun([{ title: "t", prompt: "p" }]);
    expect(snapshot.workers[0].toolsAllowed).toHaveLength(8);
    expect(Math.max(...offered)).toBeLessThanOrEqual(8);
  });

  it("Phase B explicit cap is honored independently", async () => {
    const offered: number[] = [];
    const orchestrator = new SubagentOrchestrator({
      llm: capturingLlm(offered),
      tools: manyTools,
      executeTool: async () => "ok",
      recordDir: recordDir(),
      mode: "write",
      maxToolsPerWorker: 4,
    });
    const snapshot = await orchestrator.startRun([{ title: "t", prompt: "p" }]);
    expect(snapshot.workers[0].toolsAllowed).toHaveLength(4);
    expect(Math.max(...offered)).toBeLessThanOrEqual(4);
  });
});

describe("journal write-ahead (review round 2)", () => {
  it("never executes a tool when journaling the operation fails", async () => {
    const journalDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "worker-journal-orch-"),
    );
    dirs.push(journalDir);
    const journal = new WorkerJournal(journalDir);
    journal.append({ runId: "seed", type: "run_created" });
    fs.chmodSync(path.join(journalDir, "events.jsonl"), 0o400);
    let executions = 0;
    try {
      const { orchestrator } = makeOrchestrator(
        [{ tool: "grep_search", args: { query: "callTool" } }, submitTurn],
        {
          journal,
          executeTool: async () => {
            executions++;
            return "evidence";
          },
        },
      );
      const snapshot = await orchestrator.startRun([
        { title: "Trace", prompt: "Find callTool dispatch" },
      ]);
      expect(executions).toBe(0);
      expect(snapshot.workers[0].toolsCalled).toContain("grep_search");
      expect(snapshot.persistence?.degraded).toBe(true);
      expect(snapshot.persistence?.durable).toBe(false);
    } finally {
      fs.chmodSync(path.join(journalDir, "events.jsonl"), 0o600);
    }
  });

  it("executes tools normally when the journal append succeeds", async () => {
    const journalDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "worker-journal-orch-"),
    );
    dirs.push(journalDir);
    const journal = new WorkerJournal(journalDir);
    let executions = 0;
    const { orchestrator } = makeOrchestrator(
      [{ tool: "grep_search", args: { query: "callTool" } }, submitTurn],
      {
        journal,
        executeTool: async () => {
          executions++;
          return "evidence";
        },
      },
    );
    const snapshot = await orchestrator.startRun([
      { title: "Trace", prompt: "Find callTool dispatch" },
    ]);
    expect(executions).toBe(1);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(journal.unresolvedOperations()).toEqual([]);
  });
});

describe("shared orchestrator registry issue 15", () => {
  it("session disposal cancels only that session, cancel-all releases the rest", async () => {
    const hanging = () =>
      llmWith(async function* (_call, signal) {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        yield { role: "assistant", content: "" };
      });
    const a = orch(hanging());
    const b = orch(hanging());
    const unregisterA = registerOrchestrator(a);
    const unregisterB = registerOrchestrator(b);
    try {
      const runA = a.startRun([{ title: "A", prompt: "a" }], {
        sessionId: "session-a",
      });
      const runB = b.startRun([{ title: "B", prompt: "b" }], {
        sessionId: "session-b",
      });
      await sleep(20);
      expect(cancelSubagentsForSession("session-a")).toBe(1);
      const snapshotA = await runA;
      expect(snapshotA.workers[0].status).toBe("cancelled");
      expect(b.activeWorkerCount).toBe(1);
      expect(cancelAllSubagents()).toBe(1);
      const snapshotB = await runB;
      expect(snapshotB.workers[0].status).toBe("cancelled");
      expect(a.activeWorkerCount).toBe(0);
      expect(b.activeWorkerCount).toBe(0);
    } finally {
      unregisterA();
      unregisterB();
    }
  });
});

describe("canonical worker origin and capacity contract", () => {
  const capacity = (
    origin: "local" | "ssh" | "remote" | "cloud" | "unknown",
    overrides: Partial<CapacitySnapshot> = {},
  ): CapacitySnapshot => ({
    schemaVersion: 1 as const,
    kind: "model-host" as const,
    poolKey: `model-host:${origin}:test-host`,
    origin,
    capacity: 3,
    status: "trusted" as const,
    reasons: [],
    source: "test",
    explanation: "trusted test capacity",
    ...overrides,
  });

  it("uses explicit SSH origin before a forwarded loopback endpoint", () => {
    const model = {
      providerName: "ollama",
      apiBase: "http://127.0.0.1:11435",
      origin: "ssh",
    };
    expect(resolveModelOrigin(model)).toBe("ssh");
    expect(isLocalModel(model)).toBe(false);
    expect(modelLocation(model)).toBe("SSH");
    expect(providerConcurrency(model, 4, capacity("ssh"))).toBe(3);
  });

  it("normalizes local IPv4 and IPv6 loopback through one classifier", () => {
    for (const apiBase of [
      "http://localhost:11434",
      "http://127.0.0.1:11434",
      "http://[::1]:11434",
    ]) {
      const model = { apiBase };
      expect(resolveModelOrigin(model)).toBe("local");
      expect(isLocalModel(model)).toBe(true);
      expect(modelLocation(model)).toBe("Local");
      expect(providerConcurrency(model, 4, capacity("local"))).toBe(1);
    }
    const measuredLocal = capacity("local", {
      overrideMeasurementRef: "measurement:local-gpu",
    });
    expect(
      providerConcurrency({ apiBase: "http://[::1]:11434" }, 4, measuredLocal),
    ).toBe(3);
  });

  it("preserves remote endpoint classification without provider-name inference", () => {
    const remote = {
      providerName: "ollama",
      apiBase: "https://self-hosted.example.test:11434",
    };
    expect(resolveModelOrigin(remote)).toBe("remote");
    expect(isLocalModel(remote)).toBe(false);
    expect(providerConcurrency(remote, 4, capacity("remote"))).toBe(3);
  });

  it.each([
    ["missing endpoint", {}],
    ["malformed endpoint", { apiBase: "not a URL" }],
  ])("keeps %s serial and unknown", (_label, model) => {
    expect(resolveModelOrigin(model)).toBe("unknown");
    expect(modelLocation(model)).toBe("Unknown");
    expect(providerConcurrency(model, 4, capacity("unknown"))).toBe(1);
  });

  it.each(["unknown", "stale", "inconsistent", "unsupported"] as const)(
    "fails closed for %s telemetry",
    (status) => {
      expect(
        providerConcurrency(
          { apiBase: "https://api.example.test" },
          4,
          capacity("cloud", { status }),
        ),
      ).toBe(1);
    },
  );

  it("rejects origin and resource-kind mismatches", () => {
    expect(
      providerConcurrency(
        { apiBase: "http://127.0.0.1:11434", origin: "ssh" },
        4,
        capacity("cloud"),
      ),
    ).toBe(1);
    expect(
      providerConcurrency(
        { apiBase: "https://api.example.test" },
        4,
        capacity("cloud", { kind: "mcp-tool-server" }),
      ),
    ).toBe(1);
    expect(
      providerConcurrency(
        { apiBase: "https://api.example.test" },
        4,
        capacity("cloud", { capacity: Number.NaN }),
      ),
    ).toBe(1);
  });

  it("keeps SSH telemetry untrusted or stale at serial capacity", () => {
    const model = {
      apiBase: "http://127.0.0.1:11435",
      origin: "ssh",
    };
    expect(
      providerConcurrency(model, 4, capacity("ssh", { status: "stale" })),
    ).toBe(1);
    expect(
      providerConcurrency(model, 4, {
        ...capacity("ssh"),
        status: "unknown",
      }),
    ).toBe(1);
  });
});
