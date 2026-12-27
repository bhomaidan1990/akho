import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { WorkerResult } from "@continuedev/shared/subagents/workerResult";

import {
  buildSubtaskPrompt,
  createPhaseASubtaskRunner,
  executeSequentialPlan,
  SequentialPlanExecutor,
  SubtaskRunner,
} from "./sequentialExecutor";
import { validateDecompositionPlan } from "@continuedev/shared/subagents/decompositionPlan";

function planInput() {
  return {
    schemaVersion: 1,
    objective: "Trace routing and workers",
    subtasks: [
      {
        id: "a",
        objective: "Trace routing",
        acceptanceCriteria: ["evidence"],
        dependencies: [],
        requiredReadCapabilities: ["grep_search", "read_file"],
        risk: "low",
        budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
      },
      {
        id: "b",
        objective: "Trace workers",
        acceptanceCriteria: ["evidence"],
        dependencies: ["a"],
        requiredReadCapabilities: ["read_file"],
        risk: "low",
        budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
      },
      {
        id: "c",
        objective: "Trace UI rows",
        acceptanceCriteria: ["evidence"],
        dependencies: [],
        requiredReadCapabilities: ["read_file"],
        risk: "low",
        budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
      },
    ],
  };
}

function goodResult(pathName = "backend/a.ts"): WorkerResult {
  return {
    schemaVersion: 1,
    status: "completed",
    summary: "Found it",
    findings: [
      {
        claim: "Claim",
        evidence: [
          { path: pathName, line: 3, observation: "seen", verified: true },
        ],
      },
    ],
    filesRead: [pathName],
    blockers: [],
  };
}

const usage = { contextTokens: 500, toolCalls: 2, tokens: 300, wallMs: 40 };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("buildSubtaskPrompt", () => {
  it("includes the bounded task-specific context in the isolated worker packet", () => {
    const context =
      "Original constraints. Relevant files: src/a.ts, test/a.test.ts.";
    const plan = {
      schemaVersion: 1 as const,
      objective: "Investigate the regression",
      subtasks: [],
    };
    const subtask = {
      id: "research",
      objective: "Trace the affected call path",
      context,
      files: ["src/a.ts", "test/a.test.ts"],
      acceptanceCriteria: ["Return file and line evidence"],
      dependencies: [],
      requiredReadCapabilities: ["read_file"],
      kind: "read" as const,
      writeCapabilities: [],
      risk: "normal" as const,
      budget: { contextTokens: 4000, toolCalls: 8, timeSeconds: 180 },
      status: "pending" as const,
      mode: "read-only" as const,
    };
    const prompt = buildSubtaskPrompt(plan as any, subtask as any, new Map());
    expect(prompt).toContain(context);
    expect(prompt).toContain("Relevant files (required task scope)");
    expect(prompt).toContain("- src/a.ts");
    expect(prompt).toContain("- test/a.test.ts");
    expect(prompt).toContain("Allowed read tools only: read_file");
  });
});

describe("executeSequentialPlan", () => {
  it("flag disabled and invalid plan start zero workers", async () => {
    let calls = 0;
    const runner: SubtaskRunner = async () => {
      calls++;
      return { result: goodResult(), usage };
    };
    const off = await executeSequentialPlan({
      enabled: false,
      planInput: planInput(),
      runSubtask: runner,
    });
    expect(off.mode).toBe("single-agent");
    expect(off.workersStarted).toBe(0);
    const invalid = await executeSequentialPlan({
      enabled: true,
      planInput: { schemaVersion: 1, objective: "x", subtasks: [] },
      runSubtask: runner,
    });
    expect(invalid.mode).toBe("single-agent");
    expect(invalid.workersStarted).toBe(0);
    expect(calls).toBe(0);
  });

  it("executes sequentially in dependency order, never in parallel", async () => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const runner: SubtaskRunner = async ({ subtask, prompt }) => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(subtask.id);
      if (subtask.id === "b") {
        expect(prompt).toContain("Dependency a typed result (completed):");
        expect(prompt).toContain("Claim");
        expect(prompt).toContain("backend/a.ts:3");
        expect(prompt).toContain("(verified): seen");
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: planInput(),
      runSubtask: runner,
    });
    expect(result.mode).toBe("decomposed");
    expect(order).toEqual(["a", "b", "c"]);
    expect(maxActive).toBe(1);
    expect(result.synthesis?.status).toBe("completed");
    expect(result.workersStarted).toBe(3);
  });

  it("failed dependency blocks dependents, independent subtasks still run", async () => {
    const seen: string[] = [];
    const runner: SubtaskRunner = async ({ subtask }) => {
      seen.push(subtask.id);
      if (subtask.id === "a") {
        return {
          result: {
            schemaVersion: 1,
            status: "blocked",
            summary: "",
            findings: [],
            filesRead: [],
            blockers: ["grep tool unavailable"],
          },
          usage,
        };
      }
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: planInput(),
      runSubtask: runner,
    });
    expect(seen).toEqual(["a", "c"]);
    const b = result.records.find((r) => r.id === "b");
    expect(b?.status).toBe("blocked");
    expect(b?.waitingReason).toContain("dependency a ended as blocked");
    expect(result.synthesis?.status).toBe("partial");
    expect(result.synthesis?.text).toContain("grep tool unavailable");
  });

  it("invalid result gets two repairs, then BLOCKED with history", async () => {
    let calls = 0;
    const runner: SubtaskRunner = async ({ subtask }) => {
      calls++;
      if (subtask.id === "a") {
        return {
          result: { ...goodResult(), findings: [], filesRead: [] },
          usage,
        };
      }
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: planInput(),
      runSubtask: runner,
    });
    const a = result.records.find((r) => r.id === "a");
    expect(a?.status).toBe("blocked");
    expect(a?.repairTurns).toBe(2);
    expect(a?.repairHistory).toHaveLength(2);
    expect(a?.repairHistory?.[1].outcome).toBe("still-failing");
    expect(a?.decisionReason).toContain("BLOCKED");
    expect(a?.result?.blockers.join(" ")).toContain("unsupported");
    expect(a?.result?.blockers.join(" ")).toContain("Next action");
    // a three times (initial plus two repairs), c once, b never.
    expect(calls).toBe(4);
    expect(result.repairHistory).toHaveLength(2);
  });

  it("repair can succeed on the second bounded attempt", async () => {
    let aCalls = 0;
    const runner: SubtaskRunner = async ({ subtask, repair }) => {
      if (subtask.id === "a" && ++aCalls === 1) {
        expect(repair).toBeUndefined();
        return {
          result: {
            ...goodResult(),
            findings: [
              {
                claim: "x",
                evidence: [
                  { path: "/etc/passwd", observation: "y", verified: true },
                ],
              },
            ],
            filesRead: ["/etc/passwd"],
          },
          usage,
        };
      }
      if (subtask.id === "a") {
        expect(repair?.errors.join(" ")).toContain("out of scope");
      }
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: planInput(),
      runSubtask: runner,
    });
    expect(result.synthesis?.status).toBe("completed");
    expect(result.synthesis?.totals.repairTurns).toBe(1);
  });

  it("worker retries cannot loop past the repair cap", async () => {
    const validation = validateDecompositionPlan(planInput());
    if (!validation.ok) throw new Error("plan");
    let calls = 0;
    const executor = new SequentialPlanExecutor({
      plan: validation.plan,
      order: validation.order,
      runSubtask: async ({ subtask }) => {
        calls++;
        if (subtask.id === "a") {
          return {
            result: { ...goodResult(), findings: [], filesRead: [] },
            usage,
          };
        }
        return { result: goodResult(), usage };
      },
    });
    await executor.run();
    const callsAfterRun = calls;
    await executor.retrySubtask("a");
    await executor.retrySubtask("a");
    expect(calls).toBe(callsAfterRun);
    const a = executor.snapshotRecords().find((r) => r.id === "a");
    expect(a?.status).toBe("blocked");
    expect(a?.repairTurns).toBe(2);
  });

  it("per-worker and aggregate budgets are enforced", async () => {
    const runner: SubtaskRunner = async () => ({
      result: goodResult(),
      usage: { ...usage, toolCalls: 99 },
    });
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: planInput(),
      runSubtask: runner,
    });
    expect(result.records[0].status).toBe("budget_exhausted");
    expect(result.records[0].result?.blockers.join(" ")).toContain(
      "exceed subtask budget",
    );
  });

  it("cancel and retry are independent per subtask", async () => {
    const validation = validateDecompositionPlan(planInput());
    if (!validation.ok) throw new Error("plan");
    let aAttempts = 0;
    const executor = new SequentialPlanExecutor({
      plan: validation.plan,
      order: validation.order,
      runSubtask: async ({ subtask }) => {
        if (subtask.id === "a" && ++aAttempts === 1) {
          return {
            result: {
              schemaVersion: 1,
              status: "failed",
              summary: "boom",
              findings: [],
              filesRead: [],
              blockers: ["boom"],
            },
            usage,
          };
        }
        return { result: goodResult(), usage };
      },
    });
    expect(executor.cancelSubtask("c")).toBe(true);
    const first = await executor.run();
    expect(first.status).toBe("blocked");
    const retried = await executor.retrySubtask("a");
    const records = executor.snapshotRecords();
    expect(records.find((r) => r.id === "a")?.attempt).toBe(2);
    expect(records.find((r) => r.id === "a")?.status).toBe("completed");
    expect(records.find((r) => r.id === "b")?.status).toBe("completed");
    expect(records.find((r) => r.id === "c")?.status).toBe("cancelled");
    expect(retried.status).toBe("partial");
  });
});

describe("createPhaseASubtaskRunner", () => {
  it("reuses Phase A loop, filters tools, blocked tool is a blocker", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seq-runs-"));
    dirs.push(dir);
    const offered: string[][] = [];
    let index = 0;
    const turns = [
      { tool: "terminal", args: { command: "ls" } },
      {
        tool: "submit_result",
        args: {
          summary: "Blocked tool recorded",
          findings: [
            {
              claim: "Terminal unavailable",
              evidence: [
                {
                  path: "backend/a.ts",
                  line: 1,
                  observation: "blocked message",
                },
              ],
            },
          ],
          filesRead: ["backend/a.ts"],
          blockers: [],
        },
      },
    ];
    const llm = {
      title: "Fake",
      model: "fake",
      providerName: "ollama",
      apiBase: "http://localhost:11434",
      contextLength: 32768,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat(
        _messages: unknown,
        _signal: AbortSignal,
        options?: { tools?: Array<{ function: { name: string } }> },
      ) {
        offered.push((options?.tools ?? []).map((tool) => tool.function.name));
        const turn = turns[Math.min(index++, turns.length - 1)];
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
        return { role: "assistant", content: "" };
      },
    } as never;
    const executed: string[] = [];
    const runner = createPhaseASubtaskRunner({
      llm,
      recordDir: dir,
      executeTool: async (name) => {
        executed.push(name);
        return "output";
      },
      verifyEvidenceFile: async () => 10,
    });
    const validation = validateDecompositionPlan(planInput());
    if (!validation.ok) throw new Error("plan");
    const outcome = await runner({
      subtask: validation.plan.subtasks[0],
      prompt: "trace",
      attempt: 1,
      signal: new AbortController().signal,
    });
    // Terminal never reaches the executor, evidence unverified
    // because no file was accessed, checker will reject success.
    expect(executed).toEqual([]);
    expect(outcome.result.findings[0].evidence[0].verified).toBe(false);
    expect(offered[0]).toContain("grep_search");
    expect(offered[0]).not.toContain("ls");
    expect(offered[0]).not.toContain("terminal");
  });
});

// Admission and reservations (issue #22, M4.S2).
import { ReservationManager } from "@continuedev/shared/subagents/admission";
import { resolveCapacity } from "@continuedev/shared/subagents/capacityTelemetry";

function cloudPool(capacity: number) {
  return resolveCapacity({
    kind: "model-host",
    origin: "cloud",
    providerId: "p",
    observedAt: new Date().toISOString(),
    providerLimit: capacity,
  });
}

function independentPlan(count: number) {
  return {
    schemaVersion: 1,
    objective: "Parallel read-only",
    subtasks: Array.from({ length: count }, (_, index) => ({
      id: `t${index}`,
      objective: `Trace area ${index}`,
      acceptanceCriteria: ["evidence"],
      dependencies: [],
      requiredReadCapabilities: ["read_file"],
      risk: "low",
      budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
    })),
  };
}

describe("admission scheduling", () => {
  it("known independent cloud capacity runs in parallel within the pool", async () => {
    let active = 0;
    let maxActive = 0;
    const runner: SubtaskRunner = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(6),
      runSubtask: runner,
      admission: { pools: [cloudPool(3)] },
    });
    expect(result.synthesis?.status).toBe("completed");
    expect(maxActive).toBe(3);
  });

  it("unknown capacity stays serial and queued work shows a wait reason", async () => {
    let active = 0;
    let maxActive = 0;
    const waitReasons: string[] = [];
    const runner: SubtaskRunner = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(3),
      runSubtask: runner,
      admission: { pools: [resolveCapacity(undefined)] },
      onState: (records) => {
        for (const record of records) {
          if (record.waitingReason?.includes("Waiting for capacity")) {
            waitReasons.push(record.waitingReason);
          }
        }
      },
    });
    expect(result.synthesis?.status).toBe("completed");
    expect(maxActive).toBe(1);
    expect(waitReasons.length).toBeGreaterThan(0);
    expect(waitReasons[0]).toContain("Queued, not started");
  });

  it("MCP pool constrains admission even when model capacity remains", async () => {
    let active = 0;
    let maxActive = 0;
    const runner: SubtaskRunner = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(4),
      runSubtask: runner,
      admission: {
        pools: [cloudPool(4)],
        requirementsFor: () => [
          { poolKey: "mcp-tool-server:shared", capacity: 1 },
        ],
      },
    });
    expect(result.synthesis?.status).toBe("completed");
    expect(maxActive).toBe(1);
  });

  it("per-run and global limits hold across concurrent plan runs", async () => {
    const globalManager = new ReservationManager();
    let active = 0;
    let maxActive = 0;
    const runner: SubtaskRunner = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return { result: goodResult(), usage };
    };
    const admission = {
      pools: [cloudPool(8)],
      perRunLimit: 2,
      globalLimit: 3,
      globalManager,
    };
    const [one, two] = await Promise.all([
      executeSequentialPlan({
        enabled: true,
        planInput: independentPlan(4),
        runSubtask: runner,
        admission,
      }),
      executeSequentialPlan({
        enabled: true,
        planInput: independentPlan(4),
        runSubtask: runner,
        admission,
      }),
    ]);
    expect(one.synthesis?.status).toBe("completed");
    expect(two.synthesis?.status).toBe("completed");
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(globalManager.activeCount()).toBe(0);
  });

  it("failed dependencies prevent downstream, siblings still complete", async () => {
    const started: string[] = [];
    const runner: SubtaskRunner = async ({ subtask }) => {
      started.push(subtask.id);
      if (subtask.id === "a") {
        return {
          result: {
            schemaVersion: 1,
            status: "failed",
            summary: "boom",
            findings: [],
            filesRead: [],
            blockers: ["boom"],
          } as WorkerResult,
          usage,
        };
      }
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: planInput(),
      runSubtask: runner,
      admission: { pools: [cloudPool(3)] },
    });
    expect(started).not.toContain("b");
    expect(started).toContain("c");
    const byId = new Map(result.records.map((r) => [r.id, r.status]));
    expect(byId.get("b")).toBe("blocked");
    expect(byId.get("c")).toBe("completed");
  });

  it("reservations release on failure, timeout, exception, and cancel", async () => {
    const globalManager = new ReservationManager();
    const runner: SubtaskRunner = async ({ subtask, signal }) => {
      if (subtask.id === "t0") {
        throw new Error("startup exploded");
      }
      if (subtask.id === "t1") {
        return {
          result: {
            schemaVersion: 1,
            status: "timed_out",
            summary: "timed out",
            findings: [],
            filesRead: [],
            blockers: ["timeout"],
          } as WorkerResult,
          usage,
        };
      }
      if (subtask.id === "t2") {
        await new Promise((resolve) => {
          signal.addEventListener("abort", resolve, { once: true });
          setTimeout(resolve, 200);
        });
        return { result: goodResult(), usage };
      }
      return { result: goodResult(), usage };
    };
    let executor: SequentialPlanExecutor | undefined;
    const running = executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(4),
      runSubtask: runner,
      admission: {
        pools: [cloudPool(4)],
        globalManager,
      },
      onExecutor: (created) => {
        executor = created;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(executor?.cancelSubtask("t2")).toBe(true);
    const result = await running;
    const byId = new Map(result.records.map((r) => [r.id, r.status]));
    expect(byId.get("t0")).toBe("failed");
    expect(byId.get("t1")).toBe("timed_out");
    expect(byId.get("t2")).toBe("cancelled");
    expect(byId.get("t3")).toBe("completed");
    expect(globalManager.activeCount()).toBe(0);
  });

  it("cancelling a queued subtask never starts it and frees the queue", async () => {
    const started: string[] = [];
    const runner: SubtaskRunner = async ({ subtask }) => {
      started.push(subtask.id);
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { result: goodResult(), usage };
    };
    let executor: SequentialPlanExecutor | undefined;
    const running = executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(3),
      runSubtask: runner,
      admission: { pools: [cloudPool(1)] },
      onExecutor: (created) => {
        executor = created;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(executor?.cancelSubtask("t1")).toBe(true);
    const result = await running;
    expect(started).toEqual(["t0", "t2"]);
    const byId = new Map(result.records.map((r) => [r.id, r.status]));
    expect(byId.get("t1")).toBe("cancelled");
    expect(byId.get("t2")).toBe("completed");
  });

  it("retry goes through admission and releases afterwards", async () => {
    const globalManager = new ReservationManager();
    let calls = 0;
    const runner: SubtaskRunner = async () => {
      calls++;
      if (calls === 1) {
        return {
          result: {
            schemaVersion: 1,
            status: "failed",
            summary: "first attempt failed",
            findings: [],
            filesRead: [],
            blockers: ["transient"],
          } as WorkerResult,
          usage,
        };
      }
      return { result: goodResult(), usage };
    };
    let executor: SequentialPlanExecutor | undefined;
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(2),
      runSubtask: runner,
      admission: { pools: [cloudPool(1)], globalManager },
      onExecutor: (created) => {
        executor = created;
      },
    });
    expect(result.records[0].status).toBe("failed");
    expect(globalManager.activeCount()).toBe(0);
    const synthesis = await executor?.retrySubtask("t0");
    expect(synthesis?.status).toBe("completed");
    expect(globalManager.activeCount()).toBe(0);
  });

  it("stress: races across many launches never oversubscribe", async () => {
    const globalManager = new ReservationManager();
    let active = 0;
    let maxActive = 0;
    const runner: SubtaskRunner = async ({ subtask }) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) =>
        setTimeout(resolve, (subtask.id.charCodeAt(1) % 3) + 1),
      );
      active--;
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(6),
      runSubtask: runner,
      admission: {
        pools: [cloudPool(2)],
        perRunLimit: 2,
        globalLimit: 2,
        globalManager,
        requirementsFor: () => [
          { poolKey: "mcp-tool-server:shared", capacity: 2 },
        ],
      },
    });
    expect(result.synthesis?.status).toBe("completed");
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(globalManager.activeCount()).toBe(0);
  });
});

describe("per-task model resource admission", () => {
  it("reserves each task against its selected model host, not the parent host", async () => {
    const hostByTask: Record<string, string> = {
      t0: "ssh:host-a",
      t1: "ssh:host-a",
      t2: "remote:host-b",
      t3: "remote:host-b",
    };
    const activeByHost = new Map<string, number>();
    const maxByHost = new Map<string, number>();
    let totalActive = 0;
    let maxTotal = 0;

    const result = await executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(4),
      runSubtask: async ({ subtask }) => {
        const host = hostByTask[subtask.id];
        const active = (activeByHost.get(host) ?? 0) + 1;
        activeByHost.set(host, active);
        maxByHost.set(host, Math.max(maxByHost.get(host) ?? 0, active));
        totalActive++;
        maxTotal = Math.max(maxTotal, totalActive);
        await new Promise((resolve) => setTimeout(resolve, 20));
        totalActive--;
        activeByHost.set(host, (activeByHost.get(host) ?? 1) - 1);
        return { result: goodResult(), usage };
      },
      admission: {
        pools: [],
        perRunLimit: 4,
        prepareRequirementsFor: async (subtask) => [
          {
            poolKey: `model-host:${hostByTask[subtask.id]}`,
            capacity: 1,
          },
        ],
      },
    });

    expect(result.synthesis?.status).toBe("completed");
    expect(maxByHost.get("ssh:host-a")).toBe(1);
    expect(maxByHost.get("remote:host-b")).toBe(1);
    // Different selected hosts can execute concurrently.
    expect(maxTotal).toBe(2);
  });

  it("blocks a subtask when model selection cannot produce an eligible worker", async () => {
    let workerCalls = 0;
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(2),
      runSubtask: async () => {
        workerCalls++;
        return { result: goodResult(), usage };
      },
      admission: {
        pools: [],
        perRunLimit: 2,
        prepareRequirementsFor: async (subtask) => {
          if (subtask.id === "t0") {
            throw new Error(
              "Model routing found no eligible model: tool-use capability missing or unknown.",
            );
          }
          return [{ poolKey: "model-host:eligible", capacity: 1 }];
        },
      },
    });

    expect(workerCalls).toBe(1);
    expect(result.records.find((record) => record.id === "t0")?.status).toBe(
      "blocked",
    );
    expect(
      result.records.find((record) => record.id === "t0")?.decisionReason,
    ).toContain("no eligible model");
    expect(result.records.find((record) => record.id === "t1")?.status).toBe(
      "completed",
    );
  });

  it("caches a worker model assignment across repair retries", async () => {
    let preparationCalls = 0;
    let executionCalls = 0;
    let executor: SequentialPlanExecutor | undefined;
    const running = executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(2),
      runSubtask: async () => {
        executionCalls++;
        if (executionCalls === 1) {
          return {
            result: {
              schemaVersion: 1,
              status: "failed",
              summary: "transient",
              findings: [],
              filesRead: [],
              blockers: ["transient"],
            } as WorkerResult,
            usage,
          };
        }
        return { result: goodResult(), usage };
      },
      admission: {
        pools: [],
        perRunLimit: 1,
        prepareRequirementsFor: async () => {
          preparationCalls++;
          return [{ poolKey: "model-host:pinned-worker", capacity: 1 }];
        },
      },
      onExecutor: (created) => {
        executor = created;
      },
    });
    const first = await running;
    expect(first.records.find((record) => record.id === "t0")?.status).toBe(
      "failed",
    );
    expect(preparationCalls).toBe(2);
    await executor?.retrySubtask("t0");
    // t1 was prepared once by the first run; t0 reuses its cached
    // assignment on retry and does not ask the router to reselect.
    expect(preparationCalls).toBe(2);
  });
});
