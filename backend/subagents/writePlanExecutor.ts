import type {
  DecompositionPlan,
  DecompositionSubtask,
} from "@continuedev/shared/subagents/decompositionPlan";
import type {
  WorkerResult,
  WorkerSnapshot,
} from "@continuedev/shared/subagents/workerResult";
import { emptyWorkerResult } from "@continuedev/shared/subagents/workerResult";

/**
 * Sequential write-plan execution (issue #25, M5.S2).
 *
 * Subtasks dispatch strictly one at a time in validated dependency
 * order. Write subtasks go through the hardened Phase B runner
 * (own worktree, allowlisted tools, human Apply). A pending diff
 * stops the sequence: no dependent or later write starts on an
 * unapplied base, and the pending diff blocks a conflicting writer
 * until the human applies or rejects it. Failed, blocked, or
 * cancelled subtasks stop the sequence with explicit blockers.
 * Approvals are checked by the caller before this runs; this
 * executor never grants approval and never applies a diff.
 */

export type WritePlanSubtaskStatus =
  "completed" | "failed" | "blocked" | "cancelled" | "pending-diff" | "waiting";

export interface WritePlanSubtaskRecord {
  id: string;
  kind: "read" | "write";
  objective: string;
  status: WritePlanSubtaskStatus;
  attempt: number;
  waitingReason?: string;
  blocker?: string;
  result?: WorkerResult;
  worker?: WorkerSnapshot;
}

export interface WritePlanRunOutcome {
  result: WorkerResult;
  worker?: WorkerSnapshot;
  /** True when the worker left a diff awaiting human Apply/Reject. */
  pendingDiff?: boolean;
}

export type WritePlanSubtaskRunner = (args: {
  subtask: DecompositionSubtask;
  attempt: number;
  signal: AbortSignal;
}) => Promise<WritePlanRunOutcome>;

export interface WritePlanExecutionResult {
  status: "completed" | "blocked" | "failed" | "cancelled" | "pending-diff";
  notice: string;
  workersStarted: number;
  records: WritePlanSubtaskRecord[];
}

export async function executeWritePlanSequentially(args: {
  plan: DecompositionPlan;
  order: string[];
  attempt?: number;
  /** Subtask ids already completed in a prior attempt, verified by caller. */
  priorCompletedIds?: string[];
  /** Restrict a retry to these subtask ids. Others stay waiting. */
  onlySubtaskIds?: string[];
  runSubtask: WritePlanSubtaskRunner;
  parentSignal?: AbortSignal;
  onState?: (records: WritePlanSubtaskRecord[]) => void;
}): Promise<WritePlanExecutionResult> {
  const attempt = args.attempt ?? 1;
  const byId = new Map(args.plan.subtasks.map((task) => [task.id, task]));
  const priorCompleted = new Set(args.priorCompletedIds ?? []);
  const only = args.onlySubtaskIds ? new Set(args.onlySubtaskIds) : undefined;
  const records = new Map<string, WritePlanSubtaskRecord>();
  for (const id of args.order) {
    const task = byId.get(id) as DecompositionSubtask;
    records.set(id, {
      id,
      kind: task.kind,
      objective: task.objective,
      status: priorCompleted.has(id) ? "completed" : "waiting",
      attempt: priorCompleted.has(id) ? attempt - 1 : attempt,
      waitingReason: priorCompleted.has(id)
        ? undefined
        : "Waiting for its turn in the approved sequence.",
    });
  }
  const emit = () =>
    args.onState?.(
      args.order.map((id) => ({
        ...(records.get(id) as WritePlanSubtaskRecord),
      })),
    );
  emit();

  let workersStarted = 0;
  let stopStatus: WritePlanExecutionResult["status"] | undefined;
  let stopNotice = "";

  for (const id of args.order) {
    const task = byId.get(id) as DecompositionSubtask;
    const record = records.get(id) as WritePlanSubtaskRecord;
    if (record.status === "completed") {
      continue;
    }
    if (only && !only.has(id)) {
      record.waitingReason =
        "Not part of this retry. It was not rerun and no work was duplicated.";
      emit();
      continue;
    }
    if (args.parentSignal?.aborted) {
      record.status = "cancelled";
      record.waitingReason = undefined;
      record.blocker = "Cancelled by the user before it started.";
      record.result = emptyWorkerResult("cancelled", record.blocker);
      stopStatus = "cancelled";
      stopNotice = `Write plan cancelled before subtask ${id}. No further workers started.`;
      emit();
      break;
    }
    const unmet = task.dependencies.filter(
      (dep) => records.get(dep)?.status !== "completed",
    );
    if (unmet.length > 0) {
      record.status = "blocked";
      record.waitingReason = undefined;
      record.blocker = `Dependencies not completed: ${unmet.join(", ")}. Dependent writes never start on an unmet dependency.`;
      record.result = emptyWorkerResult("blocked", record.blocker, [
        record.blocker,
      ]);
      stopStatus = "blocked";
      stopNotice = `Write plan stopped at subtask ${id}: ${record.blocker}`;
      emit();
      break;
    }

    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    args.parentSignal?.addEventListener("abort", onParentAbort, {
      once: true,
    });
    record.waitingReason = undefined;
    emit();
    workersStarted++;
    let outcome: WritePlanRunOutcome;
    try {
      outcome = await args.runSubtask({
        subtask: task,
        attempt,
        signal: controller.signal,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      outcome = {
        result: emptyWorkerResult(
          controller.signal.aborted ? "cancelled" : "failed",
          controller.signal.aborted
            ? "Cancelled by the user."
            : "Worker failed.",
          [message.slice(0, 400)],
        ),
      };
    } finally {
      args.parentSignal?.removeEventListener("abort", onParentAbort);
    }
    record.result = outcome.result;
    record.worker = outcome.worker;

    if (controller.signal.aborted || outcome.result.status === "cancelled") {
      record.status = "cancelled";
      record.blocker = "Cancelled. No further workers started.";
      stopStatus = "cancelled";
      stopNotice = `Write plan cancelled at subtask ${id}. Completed work and any pending diff are preserved.`;
      emit();
      break;
    }
    if (outcome.pendingDiff) {
      record.status = "pending-diff";
      record.blocker =
        "Diff pending human Apply or Reject. The sequence stops here: no later writer starts while this diff is unresolved, and execution approval never implied Apply approval.";
      stopStatus = "pending-diff";
      stopNotice = `Write plan paused at subtask ${id}: diff pending human Apply or Reject. Apply or reject it, then retry the remaining subtasks explicitly.`;
      emit();
      break;
    }
    if (outcome.result.status !== "completed") {
      record.status =
        outcome.result.status === "blocked" ? "blocked" : "failed";
      record.blocker =
        outcome.result.blockers[0] ??
        `Subtask ${id} ended as ${outcome.result.status}. The sequence stops; dependent writes do not proceed.`;
      stopStatus = record.status === "blocked" ? "blocked" : "failed";
      stopNotice = `Write plan stopped at subtask ${id}: ${record.blocker}`;
      emit();
      break;
    }
    record.status = "completed";
    emit();
  }

  const finalRecords = args.order.map(
    (id) => records.get(id) as WritePlanSubtaskRecord,
  );
  if (!stopStatus) {
    const waiting = finalRecords.filter((r) => r.status === "waiting");
    if (waiting.length > 0) {
      return {
        status: "blocked",
        notice: `Write plan incomplete: ${waiting.map((r) => r.id).join(", ")} not run in this attempt. Retry them explicitly; completed subtasks are not duplicated.`,
        workersStarted,
        records: finalRecords,
      };
    }
    return {
      status: "completed",
      notice: `Approved write plan completed sequentially: ${args.order.join(", ")}. Any diff still needs separate human Apply.`,
      workersStarted,
      records: finalRecords,
    };
  }
  return {
    status: stopStatus,
    notice: stopNotice,
    workersStarted,
    records: finalRecords,
  };
}
