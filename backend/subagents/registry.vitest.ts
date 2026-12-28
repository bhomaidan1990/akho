import type { WorkerRunSnapshot } from "@continuedev/shared/subagents/workerResult";
import { describe, expect, test } from "vitest";

import { AsyncRunRegistry } from "./registry";

function snapshot(status: string): WorkerRunSnapshot {
  return {
    runId: "run-1",
    createdAt: 1,
    workers: [
      {
        workerId: "w1",
        title: "t",
        status: status as never,
        modelTitle: "m",
        modelLocation: "Local",
        elapsedMs: 0,
        tokensUsed: 0,
        contextTokens: 0,
        toolsAllowed: [],
        toolsCalled: [],
        validationFailures: 0,
      },
    ],
  };
}

describe("AsyncRunRegistry (issue 442)", () => {
  test("launch returns refs immediately without waiting for workers", async () => {
    const registry = new AsyncRunRegistry();
    let resolveRun: (s: WorkerRunSnapshot) => void = () => undefined;
    const ref = registry.launch({
      workerIds: ["w1"],
      start: () =>
        new Promise<WorkerRunSnapshot>((resolve) => {
          resolveRun = resolve;
        }),
      cancelWorker: () => true,
    });
    expect(ref.runRef).toBeTruthy();
    expect(ref.workerIds).toEqual(["w1"]);
    expect(registry.inspect(ref.runRef)?.settled).toBe(false);
    resolveRun(snapshot("completed"));
    await Promise.resolve();
    await Promise.resolve();
    expect(registry.inspect(ref.runRef)?.settled).toBe(true);
    expect(registry.inspect("run-1")?.snapshot?.workers[0].attempt).toBe(1);
  });

  test("duplicate launch with same key does not start twice", () => {
    const registry = new AsyncRunRegistry();
    let starts = 0;
    const start = () => {
      starts++;
      return new Promise<WorkerRunSnapshot>(() => undefined);
    };
    const first = registry.launch({
      idempotencyKey: "s1:t1",
      workerIds: ["w1"],
      start,
      cancelWorker: () => true,
    });
    const second = registry.launch({
      idempotencyKey: "s1:t1",
      workerIds: ["w1"],
      start,
      cancelWorker: () => true,
    });
    expect(starts).toBe(1);
    expect(second.duplicate).toBe(true);
    expect(second.runRef).toBe(first.runRef);
  });

  test("two independent runs coexist and cancel touches only its worker", () => {
    const registry = new AsyncRunRegistry();
    const cancelled: string[] = [];
    const make = (name: string) =>
      registry.launch({
        workerIds: ["w1", "w2"],
        start: () => new Promise<WorkerRunSnapshot>(() => undefined),
        cancelWorker: (workerId) => {
          cancelled.push(`${name}:${workerId}`);
          return true;
        },
      });
    const a = make("a");
    const b = make("b");
    expect(registry.size).toBe(2);
    expect(registry.cancel(a.runRef, "w2")).toBe(true);
    expect(cancelled).toEqual(["a:w2"]);
    expect(registry.inspect(b.runRef)?.settled).toBe(false);
  });

  test("retry creates a distinct attempt and preserves the previous one", async () => {
    const registry = new AsyncRunRegistry();
    let attempt = 1;
    const launchAttempt = (): ReturnType<AsyncRunRegistry["launch"]> =>
      registry.launch({
        workerIds: ["w1"],
        attempt,
        start: () => Promise.resolve(snapshot("failed")),
        cancelWorker: () => false,
        relaunch: () => {
          attempt++;
          return launchAttempt();
        },
      });
    const first = launchAttempt();
    await Promise.resolve();
    const second = registry.retry(first.runRef);
    expect(second?.attempt).toBe(2);
    expect(second?.runRef).not.toBe(first.runRef);
    expect(registry.inspect(first.runRef)?.ref.attempt).toBe(1);
  });

  test("terminal worker snapshot is immutable against late updates", () => {
    const registry = new AsyncRunRegistry();
    const ref = registry.launch({
      workerIds: ["w1"],
      start: () => new Promise<WorkerRunSnapshot>(() => undefined),
      cancelWorker: () => true,
    });
    registry.update(ref.runRef, snapshot("completed"));
    registry.update(ref.runRef, snapshot("running"));
    expect(registry.inspect(ref.runRef)?.snapshot?.workers[0].status).toBe(
      "completed",
    );
  });
});

describe("AsyncRunRegistry review fixes", () => {
  test("concurrent duplicate launch starts exactly one orchestrator, same ref", async () => {
    const registry = new AsyncRunRegistry();
    let starts = 0;
    const launch = () =>
      registry.launch({
        idempotencyKey: "s:t",
        workerIds: ["w1"],
        start: () => {
          starts++;
          return new Promise<WorkerRunSnapshot>(() => undefined);
        },
        cancelWorker: () => true,
      });
    const refs = await Promise.all([
      Promise.resolve().then(launch),
      Promise.resolve().then(launch),
      Promise.resolve().then(launch),
    ]);
    expect(starts).toBe(1);
    expect(new Set(refs.map((r) => r.runRef)).size).toBe(1);
    expect(refs.filter((r) => r.duplicate)).toHaveLength(2);
  });

  test("reservation exists before start runs, duplicate inside start reuses it", () => {
    const registry = new AsyncRunRegistry();
    let innerDuplicate: boolean | undefined;
    const ref = registry.launch({
      idempotencyKey: "k",
      workerIds: ["w1"],
      start: (reserved) => {
        const again = registry.launch({
          idempotencyKey: "k",
          workerIds: ["w1"],
          start: () => Promise.resolve(snapshot("completed")),
          cancelWorker: () => true,
        });
        innerDuplicate = again.duplicate && again.runRef === reserved.runRef;
        return new Promise<WorkerRunSnapshot>(() => undefined);
      },
      cancelWorker: () => true,
    });
    expect(innerDuplicate).toBe(true);
    expect(registry.size).toBe(1);
    expect(ref.duplicate).toBe(false);
  });

  test("failed startup leaves no stale entry and key can launch again", () => {
    const registry = new AsyncRunRegistry();
    expect(() =>
      registry.launch({
        idempotencyKey: "k",
        workerIds: ["w1"],
        start: () => {
          throw new Error("boom");
        },
        cancelWorker: () => true,
      }),
    ).toThrow("boom");
    expect(registry.size).toBe(0);
    expect(registry.lookupByKey("k")).toBeUndefined();
    const ref = registry.launch({
      idempotencyKey: "k",
      workerIds: ["w1"],
      start: () => Promise.resolve(snapshot("completed")),
      cancelWorker: () => true,
    });
    expect(ref.duplicate).toBe(false);
  });

  test("retry while running rejected, concurrent retries one attempt, completed not retryable", async () => {
    const registry = new AsyncRunRegistry();
    let attempt = 1;
    let resolveRun: (s: WorkerRunSnapshot) => void = () => undefined;
    const launchAttempt = (): ReturnType<AsyncRunRegistry["launch"]> =>
      registry.launch({
        workerIds: ["w1"],
        attempt,
        start: () =>
          attempt === 1
            ? new Promise<WorkerRunSnapshot>((resolve) => {
                resolveRun = resolve;
              })
            : Promise.resolve(snapshot("completed")),
        cancelWorker: () => false,
        relaunch: () => {
          attempt++;
          return launchAttempt();
        },
      });
    const first = launchAttempt();
    expect(registry.retry(first.runRef)).toBeUndefined();
    expect(registry.retryEligibility(first.runRef).eligible).toBe(false);
    resolveRun(snapshot("failed"));
    await Promise.resolve();
    await Promise.resolve();
    const retries = [
      registry.retry(first.runRef),
      registry.retry(first.runRef),
    ];
    expect(retries[0]?.runRef).toBeTruthy();
    expect(retries[1]?.runRef).toBe(retries[0]?.runRef);
    expect(attempt).toBe(2);
    await Promise.resolve();
    await Promise.resolve();
    // Attempt 2 completed: explicitly not retryable.
    expect(registry.retry(retries[0]!.runRef)).toBeUndefined();
    expect(registry.retryEligibility(retries[0]!.runRef).reason).toMatch(
      /completed/,
    );
    // Previous attempt remains inspectable.
    expect(registry.inspect(first.runRef)?.snapshot?.workers[0].status).toBe(
      "failed",
    );
  });

  test("retention bounds terminal runs, never evicts active, preserves retry parent", async () => {
    const registry = new AsyncRunRegistry({ maxTerminalRuns: 3 });
    const active = registry.launch({
      workerIds: ["w1"],
      start: () => new Promise<WorkerRunSnapshot>(() => undefined),
      cancelWorker: () => true,
    });
    let attempt = 1;
    const launchAttempt = (): ReturnType<AsyncRunRegistry["launch"]> =>
      registry.launch({
        workerIds: ["w1"],
        attempt,
        start: () => Promise.resolve(snapshot("failed")),
        cancelWorker: () => false,
        relaunch: () => {
          attempt++;
          return launchAttempt();
        },
      });
    const parent = launchAttempt();
    await Promise.resolve();
    await Promise.resolve();
    const child = registry.retry(parent.runRef)!;
    for (let i = 0; i < 10; i++) {
      registry.launch({
        workerIds: ["w1"],
        start: () => Promise.resolve(snapshot("completed")),
        cancelWorker: () => false,
      });
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(registry.inspect(active.runRef)).toBeTruthy();
    expect(registry.inspect(parent.runRef)).toBeTruthy();
    expect(registry.inspect(child.runRef)).toBeTruthy();
    // Bounded: active + at most cap terminal + preserved parent.
    expect(registry.size).toBeLessThanOrEqual(5);
  });

  test("restored runs are inspectable, settled, and reject cancel and retry", () => {
    const registry = new AsyncRunRegistry();
    registry.restoreReconciled([
      {
        runId: "run-restored",
        runRef: "ref-restored",
        attempt: 1,
        createdAt: 1,
        workers: [{ workerId: "w1", title: "t", status: "running" }],
        settled: false,
        classification: "unrecoverable",
        reason: "No valid checkpoint.",
        unresolvedOperations: [],
        planVersions: [],
        checkProvenanceRefs: [],
        checkRecords: [],
        repairHistory: [],
        replanCount: 0,
        pendingApproval: false,
        unresolvedDiffIds: [],
      },
    ]);
    const found = registry.inspect("ref-restored");
    expect(found?.settled).toBe(true);
    expect(found?.snapshot?.workers[0].status).toBe("interrupted");
    expect(registry.cancel("ref-restored", "w1")).toBe(false);
    expect(registry.retry("ref-restored")).toBeUndefined();
  });
});

describe("AsyncRunRegistry review round 2", () => {
  function mixedSnapshot(): WorkerRunSnapshot {
    const base = snapshot("completed");
    return {
      ...base,
      workers: [
        { ...base.workers[0], workerId: "w1", status: "completed" as never },
        { ...base.workers[0], workerId: "w2", status: "failed" as never },
        { ...base.workers[0], workerId: "w3", status: "interrupted" as never },
      ],
    };
  }

  test("retry relaunches only failed or interrupted workers, completed preserved", async () => {
    const registry = new AsyncRunRegistry();
    const relaunchedWith: string[][] = [];
    const first = registry.launch({
      workerIds: ["w1", "w2", "w3"],
      start: () => Promise.resolve(mixedSnapshot()),
      cancelWorker: () => false,
      relaunch: (retryWorkerIds) => {
        relaunchedWith.push(retryWorkerIds);
        return registry.launch({
          workerIds: retryWorkerIds,
          attempt: 2,
          parentRunRef: first.runRef,
          start: () =>
            Promise.resolve({
              ...mixedSnapshot(),
              workers: mixedSnapshot().workers.filter((w) =>
                retryWorkerIds.includes(w.workerId),
              ),
            }),
          cancelWorker: () => false,
        });
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(registry.retryEligibility(first.runRef).retryWorkerIds).toEqual([
      "w2",
      "w3",
    ]);
    const second = registry.retry(first.runRef);
    expect(relaunchedWith).toEqual([["w2", "w3"]]);
    expect(second?.workerIds).toEqual(["w2", "w3"]);
    expect(second?.attempt).toBe(2);
    // Completed worker result preserved in the previous attempt.
    const previous = registry.inspect(first.runRef)?.snapshot;
    expect(previous?.workers.find((w) => w.workerId === "w1")?.status).toBe(
      "completed",
    );
    // Repeated retry returns the same attempt, launches nothing new.
    const again = registry.retry(first.runRef);
    expect(again?.runRef).toBe(second?.runRef);
    expect(again?.duplicate).toBe(true);
    expect(relaunchedWith).toHaveLength(1);
  });

  test("retry startup failure rolls back reservation and partial entries", async () => {
    const registry = new AsyncRunRegistry();
    let shouldFail = true;
    const first = registry.launch({
      workerIds: ["w1"],
      start: () => Promise.resolve(snapshot("failed")),
      cancelWorker: () => false,
      relaunch: (retryWorkerIds) => {
        // Partially register a new attempt, then fail startup.
        const ref = registry.launch({
          workerIds: retryWorkerIds,
          attempt: 2,
          parentRunRef: first.runRef,
          start: () => {
            if (shouldFail) {
              throw new Error("startup boom");
            }
            return Promise.resolve(snapshot("completed"));
          },
          cancelWorker: () => false,
        });
        return ref;
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    const sizeBefore = registry.size;
    expect(() => registry.retry(first.runRef)).toThrow(/startup boom/);
    expect(registry.size).toBe(sizeBefore);
    expect(registry.inspect(first.runRef)?.snapshot?.workers[0].status).toBe(
      "failed",
    );
    // Reservation rolled back: a later retry can succeed.
    shouldFail = false;
    const second = registry.retry(first.runRef);
    expect(second?.attempt).toBe(2);
    expect(registry.size).toBe(sizeBefore + 1);
  });

  test("reentrant retry during relaunch cannot launch a second attempt", async () => {
    const registry = new AsyncRunRegistry();
    let inner: unknown = "not called";
    let relaunches = 0;
    const first = registry.launch({
      workerIds: ["w1"],
      start: () => Promise.resolve(snapshot("failed")),
      cancelWorker: () => false,
      relaunch: (retryWorkerIds) => {
        relaunches++;
        inner = registry.retry(first.runRef);
        return registry.launch({
          workerIds: retryWorkerIds,
          attempt: 2,
          start: () => Promise.resolve(snapshot("completed")),
          cancelWorker: () => false,
        });
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    const second = registry.retry(first.runRef);
    expect(second).toBeTruthy();
    expect(inner).toBeUndefined();
    expect(relaunches).toBe(1);
  });
});

describe("AsyncRunRegistry issue 15 lifecycle gaps", () => {
  test("parent session identity is on the stable ref before completion", async () => {
    const registry = new AsyncRunRegistry();
    let resolveRun: (s: WorkerRunSnapshot) => void = () => undefined;
    const ref = registry.launch({
      workerIds: ["w1"],
      parentSessionId: "session-1",
      start: () =>
        new Promise<WorkerRunSnapshot>((resolve) => {
          resolveRun = resolve;
        }),
      cancelWorker: () => true,
    });
    expect(ref.parentSessionId).toBe("session-1");
    expect(registry.inspect(ref.runRef)?.settled).toBe(false);
    expect(registry.inspect(ref.runRef)?.ref.parentSessionId).toBe("session-1");
    resolveRun({ ...snapshot("completed"), sessionId: "session-1" });
    await Promise.resolve();
    await Promise.resolve();
    expect(registry.inspect(ref.runRef)?.snapshot?.sessionId).toBe("session-1");
  });

  test("settled run snapshot is immutable against late updates", async () => {
    const registry = new AsyncRunRegistry();
    const ref = registry.launch({
      workerIds: ["w1"],
      start: () => Promise.resolve(snapshot("cancelled")),
      cancelWorker: () => false,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(registry.inspect(ref.runRef)?.settled).toBe(true);
    registry.update(ref.runRef, snapshot("completed"));
    expect(registry.inspect(ref.runRef)?.snapshot?.workers[0].status).toBe(
      "cancelled",
    );
  });

  test("late update after rejection cannot invent a snapshot", async () => {
    const registry = new AsyncRunRegistry();
    const ref = registry.launch({
      workerIds: ["w1"],
      start: () => Promise.reject(new Error("boom")),
      cancelWorker: () => false,
    });
    await Promise.resolve();
    await Promise.resolve();
    registry.update(ref.runRef, snapshot("completed"));
    expect(registry.inspect(ref.runRef)?.snapshot).toBeUndefined();
    expect(registry.inspect(ref.runRef)?.error).toBe("boom");
  });

  test("update with a different run identity is ignored", () => {
    const registry = new AsyncRunRegistry();
    const ref = registry.launch({
      workerIds: ["w1"],
      start: () => new Promise<WorkerRunSnapshot>(() => undefined),
      cancelWorker: () => true,
    });
    registry.update(ref.runRef, snapshot("running"));
    registry.update(ref.runRef, {
      ...snapshot("completed"),
      runId: "run-2",
    });
    const found = registry.inspect(ref.runRef);
    expect(found?.ref.runId).toBe("run-1");
    expect(found?.snapshot?.workers[0].status).toBe("running");
    expect(registry.inspect("run-2")).toBeUndefined();
  });

  test("update cannot add unknown workers or drop known ones", () => {
    const registry = new AsyncRunRegistry();
    const ref = registry.launch({
      workerIds: ["w1", "w2"],
      start: () => new Promise<WorkerRunSnapshot>(() => undefined),
      cancelWorker: () => true,
    });
    const first = snapshot("running");
    first.workers.push({ ...first.workers[0], workerId: "w2" });
    registry.update(ref.runRef, first);
    const second = snapshot("completed");
    second.workers.push({ ...second.workers[0], workerId: "w9" });
    registry.update(ref.runRef, second);
    const workers = registry.inspect(ref.runRef)?.snapshot?.workers ?? [];
    expect(workers.map((w) => w.workerId)).toEqual(["w1", "w2"]);
    expect(workers[0].status).toBe("completed");
    expect(workers[1].status).toBe("running");
  });

  test("returned refs are copies, caller mutation cannot corrupt identity", () => {
    const registry = new AsyncRunRegistry();
    const ref = registry.launch({
      workerIds: ["w1"],
      start: () => new Promise<WorkerRunSnapshot>(() => undefined),
      cancelWorker: () => true,
    });
    ref.workerIds.push("evil");
    const listed = registry.list();
    listed[0].workerIds.push("evil2");
    expect(registry.inspect(ref.runRef)?.ref.workerIds).toEqual(["w1"]);
  });
});
