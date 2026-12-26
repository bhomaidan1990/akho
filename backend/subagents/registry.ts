import { randomUUID } from "node:crypto";

import type { WorkerRunSnapshot } from "@continuedev/shared/subagents/workerResult";
import { TERMINAL_WORKER_STATUSES } from "@continuedev/shared/subagents/workerResult";

import type { ReconciledRun } from "./journal";

/**
 * Async first-class worker registry (issue #442, Phase C slice).
 *
 * Launch reserves the run and its idempotency key synchronously
 * BEFORE execution starts, then returns stable references
 * immediately; execution continues after the initiating tool call
 * returns and is independent of parent conversation state.
 * Duplicate launch with the same idempotency key reuses the
 * original execution and never starts a second orchestrator.
 * Cancel is per-worker and never touches siblings. Retry is only
 * permitted from a terminal, eligible attempt, relaunches only
 * the failed or interrupted workers (completed workers and their
 * results are preserved in the previous attempt, never repeated),
 * is atomic and idempotent, and creates a new attempt preserving
 * the previous one. Completed attempts are not retryable: the work is done,
 * launch a new run instead. Terminal snapshots are immutable.
 * Terminal runs are retained up to a bounded count; active runs
 * are never evicted. Restored runs (journal reconciliation after
 * restart) are inspectable only: they are never automatically
 * rerun and cannot be retried from the registry.
 */

export interface AsyncRunRef {
  runRef: string;
  runId?: string;
  attempt: number;
  parentRunRef?: string;
  /** Parent chat session that launched the run, when known. */
  parentSessionId?: string;
  workerIds: string[];
  duplicate: boolean;
  /** True when this entry was restored from the journal, not launched here. */
  restored?: boolean;
}

interface RegistryEntry {
  ref: AsyncRunRef;
  snapshot?: WorkerRunSnapshot;
  settled: boolean;
  settledAt?: number;
  error?: string;
  cancelWorker: (workerId: string) => boolean;
  /** Relaunch only the given retryable workers as a new attempt. */
  relaunch?: (retryWorkerIds: string[]) => AsyncRunRef;
  /** Set synchronously while a retry launch is in flight. */
  retryReserved?: boolean;
  promise: Promise<WorkerRunSnapshot>;
  idempotencyKey?: string;
  /** Reserved synchronously by the first retry; concurrent retries reuse it. */
  retryRef?: AsyncRunRef;
}

function cloneRef(ref: AsyncRunRef): AsyncRunRef {
  return { ...ref, workerIds: [...ref.workerIds] };
}

const RETRYABLE_STATUSES = new Set([
  "failed",
  "cancelled",
  "timed_out",
  "budget_exhausted",
  "blocked",
  "interrupted",
]);

export class AsyncRunRegistry {
  private readonly byKey = new Map<string, RegistryEntry>();
  private readonly byRef = new Map<string, RegistryEntry>();
  private readonly byRunId = new Map<string, RegistryEntry>();
  private readonly maxTerminalRuns: number;

  constructor(options?: { maxTerminalRuns?: number }) {
    this.maxTerminalRuns = Math.max(
      1,
      Math.floor(options?.maxTerminalRuns ?? 50) || 50,
    );
  }

  lookupByKey(
    idempotencyKey: string,
  ): { ref: AsyncRunRef; promise: Promise<WorkerRunSnapshot> } | undefined {
    const entry = this.byKey.get(idempotencyKey);
    return entry
      ? {
          ref: { ...cloneRef(entry.ref), duplicate: true },
          promise: entry.promise,
        }
      : undefined;
  }

  launch(input: {
    idempotencyKey?: string;
    workerIds: string[];
    attempt?: number;
    parentRunRef?: string;
    parentSessionId?: string;
    start: (ref: AsyncRunRef) => Promise<WorkerRunSnapshot>;
    cancelWorker: (workerId: string) => boolean;
    relaunch?: (retryWorkerIds: string[]) => AsyncRunRef;
  }): AsyncRunRef {
    if (input.idempotencyKey) {
      const existing = this.byKey.get(input.idempotencyKey);
      if (existing) {
        return { ...cloneRef(existing.ref), duplicate: true };
      }
    }
    const ref: AsyncRunRef = {
      runRef: randomUUID(),
      attempt: input.attempt ?? 1,
      parentRunRef: input.parentRunRef,
      parentSessionId: input.parentSessionId,
      workerIds: [...input.workerIds],
      duplicate: false,
    };
    // Reserve atomically before any execution starts. JavaScript
    // runs this block to completion, so a concurrent duplicate
    // launch (same tick or later) always sees the reservation.
    let resolvePromise: (snapshot: WorkerRunSnapshot) => void = () => undefined;
    let rejectPromise: (error: unknown) => void = () => undefined;
    const promise = new Promise<WorkerRunSnapshot>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    // A rejected run that nobody awaits (async mode) must not become
    // an unhandled rejection; awaiters still see the rejection.
    promise.catch(() => undefined);
    const entry: RegistryEntry = {
      ref,
      settled: false,
      cancelWorker: input.cancelWorker,
      relaunch: input.relaunch,
      promise,
      idempotencyKey: input.idempotencyKey,
    };
    this.byRef.set(ref.runRef, entry);
    if (input.idempotencyKey) {
      this.byKey.set(input.idempotencyKey, entry);
    }
    let started: Promise<WorkerRunSnapshot>;
    try {
      started = input.start(cloneRef(ref));
    } catch (error) {
      // Startup failed before execution began: remove the
      // reservation so no stale or invalid entry remains, and a
      // later launch with the same key can try again.
      this.removeEntry(entry);
      throw error;
    }
    started.then(
      (snapshot) => {
        this.update(ref.runRef, snapshot);
        entry.settled = true;
        entry.settledAt = Date.now();
        resolvePromise(snapshot);
        this.pruneTerminal();
      },
      (error: unknown) => {
        entry.settled = true;
        entry.settledAt = Date.now();
        entry.error = error instanceof Error ? error.message : String(error);
        rejectPromise(error);
        this.pruneTerminal();
      },
    );
    return cloneRef(ref);
  }

  private removeEntry(entry: RegistryEntry): void {
    if (this.byRef.get(entry.ref.runRef) === entry) {
      this.byRef.delete(entry.ref.runRef);
    }
    if (
      entry.idempotencyKey &&
      this.byKey.get(entry.idempotencyKey) === entry
    ) {
      this.byKey.delete(entry.idempotencyKey);
    }
    if (entry.ref.runId && this.byRunId.get(entry.ref.runId) === entry) {
      this.byRunId.delete(entry.ref.runId);
    }
  }

  /**
   * Bounded retention: evict oldest terminal runs beyond the cap.
   * Active runs are never evicted. An attempt that is the parent
   * of a retained attempt is kept so retry history stays
   * inspectable; the journal remains the durable history beyond
   * the in-memory retention window.
   */
  private pruneTerminal(): void {
    const terminal = [...this.byRef.values()]
      .filter((entry) => entry.settled)
      .sort((a, b) => (a.settledAt ?? 0) - (b.settledAt ?? 0));
    let excess = terminal.length - this.maxTerminalRuns;
    if (excess <= 0) {
      return;
    }
    const parentRefs = new Set(
      [...this.byRef.values()]
        .map((entry) => entry.ref.parentRunRef)
        .filter((value): value is string => Boolean(value)),
    );
    // Protect both ends of a retry chain: the parent attempt and
    // the attempt it was retried into.
    for (const entry of this.byRef.values()) {
      if (entry.retryRef) {
        parentRefs.add(entry.ref.runRef);
        parentRefs.add(entry.retryRef.runRef);
      }
      if (entry.ref.parentRunRef) {
        parentRefs.add(entry.ref.runRef);
      }
    }
    for (const entry of terminal) {
      if (excess <= 0) {
        break;
      }
      if (parentRefs.has(entry.ref.runRef)) {
        continue;
      }
      this.removeEntry(entry);
      excess--;
    }
  }

  /**
   * Record a live snapshot. Terminal workers never change again,
   * a settled run is immutable as a whole, and a snapshot whose
   * run or session identity does not match the reserved ref is
   * ignored: late model or tool results can never overwrite a
   * terminal result or rebind the run identity. Unknown workers
   * are dropped and known workers missing from an update keep
   * their previous state.
   */
  update(runRef: string, snapshot: WorkerRunSnapshot): void {
    const entry = this.byRef.get(runRef);
    if (!entry || entry.settled) {
      return;
    }
    if (entry.ref.runId && snapshot.runId !== entry.ref.runId) {
      return;
    }
    if (
      entry.ref.parentSessionId &&
      snapshot.sessionId &&
      snapshot.sessionId !== entry.ref.parentSessionId
    ) {
      return;
    }
    const known = new Set(entry.ref.workerIds);
    const previous = new Map(
      (entry.snapshot?.workers ?? []).map((w) => [w.workerId, w]),
    );
    const workers = snapshot.workers
      .filter((worker) => known.size === 0 || known.has(worker.workerId))
      .map((worker) => {
        const before = previous.get(worker.workerId);
        return before && TERMINAL_WORKER_STATUSES.has(before.status)
          ? before
          : { ...worker, attempt: entry.ref.attempt };
      });
    for (const workerId of entry.ref.workerIds) {
      const before = previous.get(workerId);
      if (before && !workers.some((w) => w.workerId === workerId)) {
        workers.push(before);
      }
    }
    workers.sort(
      (a, b) =>
        entry.ref.workerIds.indexOf(a.workerId) -
        entry.ref.workerIds.indexOf(b.workerId),
    );
    entry.snapshot = structuredClone({ ...snapshot, workers });
    entry.ref.runId = snapshot.runId;
    this.byRunId.set(snapshot.runId, entry);
  }

  private find(id: string): RegistryEntry | undefined {
    return this.byRef.get(id) ?? this.byRunId.get(id);
  }

  inspect(id: string):
    | {
        ref: AsyncRunRef;
        settled: boolean;
        snapshot?: WorkerRunSnapshot;
        error?: string;
      }
    | undefined {
    const entry = this.find(id);
    if (!entry) {
      return undefined;
    }
    return {
      ref: cloneRef(entry.ref),
      settled: entry.settled,
      snapshot: entry.snapshot ? structuredClone(entry.snapshot) : undefined,
      error: entry.error,
    };
  }

  /** Execution promise for a registered run, if it exists. */
  promiseFor(runRef: string): Promise<WorkerRunSnapshot> | undefined {
    return this.find(runRef)?.promise;
  }

  list(): AsyncRunRef[] {
    return [...this.byRef.values()].map((entry) => cloneRef(entry.ref));
  }

  /** Cancel one worker; siblings are untouched by construction. */
  cancel(id: string, workerId: string): boolean {
    const entry = this.find(id);
    if (!entry || entry.settled) {
      return false;
    }
    return entry.cancelWorker(workerId);
  }

  /**
   * Retry eligibility: previous attempt must be settled (terminal)
   * and at least one worker ended in a retryable status, or the
   * run failed before producing a snapshot. Completed attempts
   * and restored runs are not retryable.
   */
  retryEligibility(id: string): {
    eligible: boolean;
    reason: string;
    /** Workers a retry would relaunch: failed or interrupted only. */
    retryWorkerIds: string[];
  } {
    const entry = this.find(id);
    if (!entry) {
      return { eligible: false, reason: "Unknown run.", retryWorkerIds: [] };
    }
    if (entry.ref.restored) {
      return {
        eligible: false,
        reason:
          "Restored run from a previous session cannot be retried automatically; launch a new run explicitly.",
        retryWorkerIds: [],
      };
    }
    if (!entry.settled) {
      return {
        eligible: false,
        reason: "Previous attempt is still running; retry is rejected.",
        retryWorkerIds: [],
      };
    }
    if (!entry.relaunch) {
      return {
        eligible: false,
        reason: "Run has no relaunch path.",
        retryWorkerIds: [],
      };
    }
    if (!entry.snapshot) {
      return {
        eligible: true,
        reason: "Run failed before a snapshot.",
        retryWorkerIds: [...entry.ref.workerIds],
      };
    }
    const retryWorkerIds = entry.snapshot.workers
      .filter((worker) => RETRYABLE_STATUSES.has(worker.status))
      .map((worker) => worker.workerId);
    if (retryWorkerIds.length > 0) {
      return {
        eligible: true,
        reason:
          "Terminal attempt with failures; only failed or interrupted workers relaunch, completed workers are preserved.",
        retryWorkerIds,
      };
    }
    return {
      eligible: false,
      reason:
        "Attempt completed; completed work is not retried. Launch a new run instead.",
      retryWorkerIds: [],
    };
  }

  /**
   * Retry as a new attempt. Only failed or interrupted workers
   * relaunch; completed workers keep their results in the
   * previous attempt and are never repeated. Atomic and
   * idempotent: the retry is reserved synchronously before
   * relaunch runs, concurrent or reentrant retries cannot launch
   * a second attempt, and repeated retries return the same new
   * attempt. If relaunch startup fails, the reservation is
   * rolled back and any partially registered entry created
   * during the failed launch is removed, leaving the registry
   * exactly as it was so a later retry can try again. The
   * previous attempt stays inspectable; its identity is never
   * reused, and retried workers keep their worker ids under the
   * new attempt number.
   */
  retry(id: string): AsyncRunRef | undefined {
    const entry = this.find(id);
    if (!entry) {
      return undefined;
    }
    if (entry.retryRef) {
      return { ...cloneRef(entry.retryRef), duplicate: true };
    }
    if (entry.retryReserved) {
      // A retry launch is already in flight (reentrant call from
      // inside relaunch); never start a second one.
      return undefined;
    }
    const eligibility = this.retryEligibility(id);
    if (!eligibility.eligible || !entry.relaunch) {
      return undefined;
    }
    entry.retryReserved = true;
    const refsBefore = new Set(this.byRef.keys());
    try {
      const ref = entry.relaunch([...eligibility.retryWorkerIds]);
      entry.retryRef = cloneRef(ref);
      return cloneRef(ref);
    } catch (error) {
      // Roll back: drop any entry the failed launch registered
      // and clear the reservation. The previous attempt and its
      // snapshot are untouched.
      for (const [runRef, created] of [...this.byRef.entries()]) {
        if (!refsBefore.has(runRef)) {
          this.removeEntry(created);
        }
      }
      entry.retryRef = undefined;
      throw error;
    } finally {
      entry.retryReserved = false;
    }
  }

  /**
   * Restore an inspectable run from journal reconciliation after a
   * restart. Restored entries are settled, cannot be cancelled or
   * retried, and are never automatically rerun. Existing live
   * entries win; restoring the same run twice is a no-op.
   */
  restore(input: {
    runRef?: string;
    runId: string;
    attempt: number;
    snapshot: WorkerRunSnapshot;
  }): AsyncRunRef {
    const existing =
      (input.runRef ? this.byRef.get(input.runRef) : undefined) ??
      this.byRunId.get(input.runId);
    if (existing) {
      return { ...cloneRef(existing.ref), duplicate: true };
    }
    const ref: AsyncRunRef = {
      runRef: input.runRef ?? randomUUID(),
      runId: input.runId,
      attempt: input.attempt,
      workerIds: input.snapshot.workers.map((worker) => worker.workerId),
      duplicate: false,
      restored: true,
    };
    const entry: RegistryEntry = {
      ref,
      snapshot: structuredClone(input.snapshot),
      settled: true,
      settledAt: Date.now(),
      cancelWorker: () => false,
      promise: Promise.resolve(structuredClone(input.snapshot)),
    };
    this.byRef.set(ref.runRef, entry);
    this.byRunId.set(input.runId, entry);
    this.pruneTerminal();
    return cloneRef(ref);
  }

  /**
   * Restore reconciled journal runs as inspectable settled
   * entries. Non-terminal workers become explicitly interrupted.
   * Nothing is rerun; restored entries reject cancel and retry.
   */
  restoreReconciled(runs: ReconciledRun[]): number {
    let restored = 0;
    for (const run of runs) {
      const before = this.size;
      this.restore({
        runRef: run.runRef,
        runId: run.runId,
        attempt: run.attempt,
        snapshot: {
          runId: run.runId,
          createdAt: run.createdAt,
          workers: run.workers.map((worker) => ({
            workerId: worker.workerId,
            attempt: run.attempt,
            title: worker.title,
            status: (TERMINAL_WORKER_STATUSES.has(worker.status as never)
              ? worker.status
              : "interrupted") as never,
            modelTitle: "unknown (restored)",
            modelLocation: "unknown",
            elapsedMs: 0,
            tokensUsed: 0,
            contextTokens: 0,
            toolsAllowed: [],
            toolsCalled: [],
            validationFailures: 0,
            error: run.settled
              ? undefined
              : `Interrupted: restored from journal after restart. ${run.reason}`,
          })),
        },
      });
      if (this.size > before) {
        restored++;
      }
    }
    return restored;
  }

  get size(): number {
    return this.byRef.size;
  }
}

/** Process-wide registry for delegate tools. */
export const asyncRunRegistry = new AsyncRunRegistry();
