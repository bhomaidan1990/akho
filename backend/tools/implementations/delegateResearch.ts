import { ContextItem } from "../..";
import { validateDecompositionPlan } from "@continuedev/shared/subagents/decompositionPlan";
import type { SubtaskExecutionRecord } from "@continuedev/shared/subagents/sequentialExecution";
import {
  VerificationReport,
  verifyDeterministically,
} from "@continuedev/shared/subagents/verification";
import {
  capTotalResults,
  clampMaxWorkers,
  emptyWorkerResult,
  WorkerRunSnapshot,
  WorkerSnapshot,
  WorkerStatus,
} from "@continuedev/shared/subagents/workerResult";

import {
  modelLocation,
  registerOrchestrator,
  SubagentOrchestrator,
  WorkerTask,
} from "../../subagents/orchestrator";
import {
  createPhaseASubtaskRunner,
  executeSequentialPlan,
} from "../../subagents/sequentialExecutor";
import { WorkerJournal } from "../../subagents/journal";
import { asyncRunRegistry, AsyncRunRef } from "../../subagents/registry";
import {
  createWorkerToolExecutor,
  workerToolDefinitions,
} from "../../subagents/toolExecutor";

import { ToolImpl } from ".";

/**
 * Phase A delegate_research tool (issue #418). The parent tool call
 * waits for the workers, like any other tool call, while workers run
 * in the background of the engine with inline status rows and
 * per-worker cancel. Results return as one typed JSON snapshot the
 * parent synthesizes from. Flag gating happens at tool advertisement
 * time in getConfigDependentToolDefinitions, and is rechecked here so
 * a stale tool list cannot start workers with the flag off.
 */
export const delegateResearchImpl: ToolImpl = async (args, extras) => {
  if (extras.config.experimental?.enableSubagentsPhaseA !== true) {
    throw new Error(
      "Subagent Phase A is disabled. Enable experimental.enableSubagentsPhaseA to delegate research.",
    );
  }
  const planArg =
    args !== null && typeof args === "object"
      ? (args as Record<string, unknown>).plan
      : undefined;
  if (planArg !== undefined) {
    const planInput =
      typeof planArg === "string" ? safeParseJson(planArg) : planArg;
    return delegatePlanImpl(planInput, extras);
  }
  const tasks = parseDelegateTasks(args);
  if (tasks.length === 0) {
    throw new Error(
      "delegate_research requires at least one task with a title and a prompt.",
    );
  }
  const phaseC = extras.config.experimental?.enableSubagentsPhaseC === true;

  const launch = (
    attempt: number,
    parentRunRef?: string,
    onlyWorkerIds?: string[],
  ): { ref: AsyncRunRef; promise: Promise<unknown> } => {
    // Retry attempts relaunch only failed or interrupted workers,
    // preserving their original worker ids; completed workers and
    // their results stay in the previous attempt, never repeated.
    const attemptTasks = tasks
      .map((task, index) => ({ ...task, workerId: `w${index + 1}` }))
      .filter(
        (task) => !onlyWorkerIds || onlyWorkerIds.includes(task.workerId),
      );
    const idempotencyKey =
      attempt === 1 && extras.sessionId && extras.toolCallId
        ? `${extras.sessionId}:${extras.toolCallId}`
        : undefined;
    let runId = "";
    let orchestrator: SubagentOrchestrator | undefined;
    let launchedRef: AsyncRunRef | undefined;
    // The registry reserves the idempotency key synchronously
    // before start() runs, so concurrent duplicate launches reuse
    // this execution and never create a second orchestrator.
    const ref = asyncRunRegistry.launch({
      idempotencyKey,
      workerIds: attemptTasks.map((task) => task.workerId),
      attempt,
      parentRunRef,
      parentSessionId: extras.sessionId,
      start: (reservedRef) => {
        launchedRef = reservedRef;
        const journal = phaseC ? new WorkerJournal() : undefined;
        orchestrator = new SubagentOrchestrator({
          llm: extras.llm,
          tools: workerToolDefinitions(),
          executeTool: createWorkerToolExecutor(extras),
          maxWorkers: clampMaxWorkers(
            extras.config.experimental?.subagentsMaxWorkers,
          ),
          journal,
          attempt,
          verifyEvidenceFile: async (relativePath) => {
            try {
              const dirs = await extras.ide.getWorkspaceDirs();
              for (const dir of dirs) {
                try {
                  const uri = `${dir.replace(/\/$/, "")}/${relativePath}`;
                  const content = await extras.ide.readFile(uri);
                  return content.split("\n").length;
                } catch {
                  // Try the next workspace directory.
                }
              }
            } catch {
              return undefined;
            }
            return undefined;
          },
          onSnapshot: (snapshot) => {
            const firstSnapshot = !runId;
            runId = snapshot.runId;
            if (firstSnapshot && journal) {
              try {
                journal.append({
                  runId: snapshot.runId,
                  attempt,
                  type: "run_created",
                  payload: {
                    runRef: reservedRef.runRef,
                    titles: attemptTasks.map((task) => task.title),
                    workerIds: attemptTasks.map((task) => task.workerId),
                  },
                });
              } catch {
                // Degraded persistence is reported on the snapshot.
              }
            }
            asyncRunRegistry.update(reservedRef.runRef, snapshot);
            if (extras.toolCallId && extras.onPartialOutput) {
              extras.onPartialOutput({
                toolCallId: extras.toolCallId,
                contextItems: [snapshotItem(snapshot)],
              });
            }
          },
        });
        const unregister = registerOrchestrator(orchestrator);
        return orchestrator
          .startRun(attemptTasks, {
            sessionId: extras.sessionId,
            toolCallId: attempt === 1 ? extras.toolCallId : undefined,
            // Async workers are independent of the parent tool
            // call; blocking Phase A keeps parent cancellation.
            parentSignal: phaseC ? undefined : extras.abortSignal,
          })
          .finally(() => unregister());
      },
      cancelWorker: (workerId) =>
        runId && orchestrator
          ? orchestrator.cancelWorker(runId, workerId)
          : false,
      relaunch: (retryWorkerIds) =>
        launch(attempt + 1, launchedRef?.runRef, retryWorkerIds).ref,
    });
    const promise = asyncRunRegistry.promiseFor(ref.runRef);
    if (!promise) {
      throw new Error("Async run registration failed.");
    }
    return { ref, promise };
  };

  const { ref, promise } = launch(1);
  if (phaseC) {
    return [
      {
        name: "Delegate Research",
        description:
          "Workers launched asynchronously and continue independently. Call delegate_status with this runRef to inspect, cancel, or retry. Do not present running workers as completed.",
        content: JSON.stringify({ async: true, ref }),
      },
    ];
  }
  const snapshot = await promise;
  return [snapshotItem(snapshot)];
};

/**
 * Sequential decomposition plan path (issue #17, M2.S3). A plan
 * argument runs validated subtasks one at a time through the Phase
 * A loop. Planning flag off or an invalid plan starts zero workers
 * and returns a visible single-agent fallback notice, so ordinary
 * chat is never blocked. Inline rows show plan, worker, and
 * waiting or blocked dependency state through partial snapshots.
 */
async function delegatePlanImpl(
  planInput: unknown,
  extras: Parameters<ToolImpl>[1],
): Promise<ContextItem[]> {
  const enabled =
    extras.config.experimental?.enableDecompositionPlanning === true;
  const validation = enabled ? validateDecompositionPlan(planInput) : undefined;
  if (!enabled || !validation?.ok) {
    const notice = !enabled
      ? "Decomposition is disabled, using the ordinary single-agent path. No workers started."
      : `Decomposition plan invalid (${validation && !validation.ok ? validation.errors.join("; ") : "unknown"}), falling back to the single-agent path. No workers started.`;
    return [
      {
        name: "Delegate Research",
        description:
          "Decomposition fallback. Continue as a single agent and tell the user why no workers started.",
        content: JSON.stringify({
          mode: "single-agent",
          notice,
          workersStarted: 0,
        }),
      },
    ];
  }

  const runId = `plan-${extras.toolCallId ?? Date.now()}`;
  const createdAt = Date.now();
  // Durable plan state (issue #18): with Phase C on, the plan
  // version and every worker state are journaled before the UI is
  // notified, so a disconnect or restart can reconstruct the plan
  // run from the journal alone. Journal failure is reported on the
  // snapshot persistence field, never silent.
  const journal =
    extras.config.experimental?.enableSubagentsPhaseC === true
      ? new WorkerJournal()
      : undefined;
  let journalError: string | undefined;
  if (journal) {
    try {
      journal.append({
        runId,
        type: "run_created",
        payload: {
          titles: validation.plan.subtasks.map((task) =>
            task.objective.slice(0, 80),
          ),
          workerIds: validation.plan.subtasks.map((task) => task.id),
        },
      });
      journal.recordPlanVersion({
        runId,
        planVersion: validation.plan.schemaVersion,
        planHash: validation.planHash,
        subtaskIds: validation.plan.subtasks.map((task) => task.id),
      });
    } catch (error) {
      journalError = error instanceof Error ? error.message : String(error);
    }
  }
  const liveWorkers = new Map<string, WorkerSnapshot>();
  let verification: VerificationReport | undefined;
  let records: SubtaskExecutionRecord[] = validation.plan.subtasks.map(
    (task) => ({
      id: task.id,
      objective: task.objective,
      status: task.dependencies.length > 0 ? "waiting" : "pending",
      attempt: 0,
      waitingReason:
        task.dependencies.length > 0
          ? `Waiting for dependency ${task.dependencies.join(", ")}.`
          : undefined,
      usage: { contextTokens: 0, toolCalls: 0, tokens: 0, wallMs: 0 },
      repairTurns: 0,
    }),
  );
  const buildSnapshot = (): WorkerRunSnapshot => {
    const workers = validation.plan.subtasks.map((task) => {
      const record = records.find((r) => r.id === task.id);
      const live = liveWorkers.get(task.id);
      const status: WorkerStatus =
        record?.status === "pending" || record?.status === "waiting"
          ? "queued"
          : ((record?.status ?? "queued") as WorkerStatus);
      return {
        workerId: task.id,
        subtaskId: task.id,
        attempt: Math.max(1, record?.attempt ?? 1),
        runId,
        title: task.objective.slice(0, 80),
        status: live && record?.status === "running" ? live.status : status,
        modelTitle: extras.llm.title ?? extras.llm.model,
        modelLocation: modelLocation(extras.llm),
        elapsedMs: live?.elapsedMs ?? record?.usage.wallMs ?? 0,
        tokensUsed: live?.tokensUsed ?? record?.usage.tokens ?? 0,
        contextTokens: live?.contextTokens ?? record?.usage.contextTokens ?? 0,
        toolsAllowed: [...task.requiredReadCapabilities, "submit_result"],
        toolsCalled: live?.toolsCalled ?? [],
        validationFailures: live?.validationFailures ?? 0,
        waitingReason: record?.waitingReason,
        result: record?.result ?? live?.result,
        mode: "read" as const,
      } satisfies WorkerSnapshot;
    });
    const capped = capTotalResults(
      workers.map(
        (worker) =>
          worker.result ?? emptyWorkerResult("blocked", "Not finished yet."),
      ),
    );
    workers.forEach((worker, index) => {
      if (worker.result) {
        worker.result = capped[index];
      }
    });
    return {
      runId,
      sessionId: extras.sessionId,
      toolCallId: extras.toolCallId,
      createdAt,
      workers,
      persistence: journal
        ? journalError
          ? { durable: false, degraded: true, error: journalError }
          : { durable: true, degraded: false }
        : undefined,
      checks: verification?.checks,
      verificationOutcome: verification?.outcome,
    };
  };
  const emit = () => {
    const snapshot = buildSnapshot();
    if (journal && !journalError) {
      try {
        journal.append({
          runId,
          type: "worker_state",
          payload: {
            workers: snapshot.workers.map((worker) => ({
              workerId: worker.workerId,
              title: worker.title,
              status: worker.status,
              waitingReason: worker.waitingReason,
            })),
          },
        });
      } catch (error) {
        journalError = error instanceof Error ? error.message : String(error);
        snapshot.persistence = {
          durable: false,
          degraded: true,
          error: journalError,
        };
      }
    }
    if (extras.toolCallId && extras.onPartialOutput) {
      extras.onPartialOutput({
        toolCallId: extras.toolCallId,
        contextItems: [snapshotItem(snapshot)],
      });
    }
  };
  emit();

  const runner = createPhaseASubtaskRunner({
    llm: extras.llm,
    executeTool: createWorkerToolExecutor(extras),
    sessionId: extras.sessionId,
    runId,
    verifyEvidenceFile: async (relativePath) => {
      try {
        const dirs = await extras.ide.getWorkspaceDirs();
        for (const dir of dirs) {
          try {
            const uri = `${dir.replace(/\/$/, "")}/${relativePath}`;
            const content = await extras.ide.readFile(uri);
            return content.split("\n").length;
          } catch {
            // Try the next workspace directory.
          }
        }
      } catch {
        return undefined;
      }
      return undefined;
    },
    onWorkerSnapshot: (worker) => {
      liveWorkers.set(worker.workerId, worker);
      emit();
    },
  });

  const result = await executeSequentialPlan({
    enabled: true,
    planInput,
    runSubtask: runner,
    parentSignal: extras.abortSignal,
    onState: (next) => {
      records = next;
      emit();
    },
  });
  records = result.records;
  // Deterministic verification (issue #19): evidence locations and
  // the completion claim are checked against the exact run,
  // attempt, and plan revision. No validation command is configured
  // for a read-only plan, so that check is NOT RUN, and repository
  // commands stay gated by the M5 isolation policy.
  {
    const requiredLocations: string[] = [];
    const presentLocations: string[] = [];
    for (const record of records) {
      for (const finding of record.result?.findings ?? []) {
        for (const evidence of finding.evidence) {
          const location = evidence.line
            ? `${evidence.path}:${evidence.line}`
            : evidence.path;
          requiredLocations.push(location);
          if (evidence.verified === true) {
            presentLocations.push(location);
          }
        }
      }
    }
    let cwd = ".";
    try {
      const dirs = await extras.ide.getWorkspaceDirs();
      cwd = dirs[0] ?? ".";
    } catch {
      cwd = ".";
    }
    verification = await verifyDeterministically({
      runId,
      attempt: Math.max(1, ...records.map((record) => record.attempt)),
      revision: validation.planHash,
      cwd,
      claim: {
        completed: result.synthesis?.status === "completed",
        summary: result.synthesis?.text.slice(0, 512),
      },
      diff: { expected: false, changedFiles: [], allowedScope: [] },
      evidence: { requiredLocations, presentLocations },
      commands: [
        {
          id: "validation-commands",
          command: "configured test, typecheck, and lint commands",
          required: false,
          configured: false,
        },
      ],
    });
    if (journal && !journalError) {
      try {
        for (const check of verification.checks) {
          journal.recordCheckProvenance({
            runId,
            attempt: check.attempt,
            checkId: check.id,
            provenanceRef: `check:${check.id}:${check.revision}`,
            status: check.outcome,
            record: check,
          });
        }
      } catch (error) {
        journalError = error instanceof Error ? error.message : String(error);
      }
    }
    emit();
  }
  const snapshot = buildSnapshot();
  return [
    {
      name: "Delegate Research",
      description:
        "Sequential read-only decomposition synthesis. Synthesize your answer only from the typed findings and evidence in this snapshot, cite file and line evidence, and report blockers, waiting reasons, and non-completed subtasks as partial, never as completed work. Evidence with verified=false is unconfirmed.",
      content: JSON.stringify({
        ...snapshot,
        synthesis: result.synthesis
          ? {
              status: result.synthesis.status,
              objective: result.synthesis.objective,
              totals: result.synthesis.totals,
              subtasks: result.synthesis.subtasks.map((subtask) => ({
                id: subtask.id,
                status: subtask.status,
                attempt: subtask.attempt,
                waitingReason: subtask.waitingReason,
                blockers: subtask.blockers,
              })),
            }
          : undefined,
        verification: verification
          ? {
              outcome: verification.outcome,
              checks: verification.checks.map((check) => ({
                id: check.id,
                outcome: check.outcome,
                evidenceKind: check.evidenceKind,
                reason: check.reason,
              })),
            }
          : undefined,
        notice: result.notice,
        workersStarted: result.workersStarted,
      }),
    },
  ];
}

function safeParseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function snapshotItem(snapshot: unknown): ContextItem {
  return {
    name: "Delegate Research",
    description:
      "Typed read-only worker results. Synthesize from findings and cite file and line evidence. Evidence with verified=false is model-reported and unconfirmed, do not present it as confirmed. Blockers and non-completed statuses are partial, not completed work.",
    content: JSON.stringify(snapshot),
  };
}

/**
 * Accept the task list in the shapes small local models actually emit:
 * a native array, a JSON string, a system-message arg_1 string, or a
 * single title and prompt pair. Anything else yields no tasks and the
 * caller fails with a clear message.
 */
export function parseDelegateTasks(args: unknown): WorkerTask[] {
  const record =
    args !== null && typeof args === "object"
      ? (args as Record<string, unknown>)
      : {};
  const candidates: unknown[] = [
    record.tasks,
    record.arg_1,
    record.task,
    record,
  ];
  for (const candidate of candidates) {
    const list = coerceTaskList(candidate);
    if (list.length > 0) {
      return list;
    }
  }
  return [];
}

function coerceTaskList(candidate: unknown): WorkerTask[] {
  let value = candidate;
  if (typeof value === "string") {
    const trimmed = value.trim();
    try {
      value = JSON.parse(trimmed);
    } catch {
      try {
        // Small models emit escaped quotes inside the arg string.
        value = JSON.parse(
          trimmed
            .split(String.fromCharCode(92, 34))
            .join(String.fromCharCode(34)),
        );
      } catch {
        // fall through to substring extraction
      }
    }
    if (typeof value === "string") {
      const start = Math.min(
        ...["[", "{"].map((c) => {
          const i = trimmed.indexOf(c);
          return i === -1 ? trimmed.length : i;
        }),
      );
      const end = Math.max(trimmed.lastIndexOf("]"), trimmed.lastIndexOf("}"));
      if (end <= start) {
        return [];
      }
      try {
        value = JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return [];
      }
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const nested = (value as Record<string, unknown>).tasks;
      if (nested !== undefined) {
        return coerceTaskList(nested);
      }
    }
  }
  if (!Array.isArray(value)) {
    value = [value];
  }
  return (value as unknown[])
    .filter(
      (task): task is { title: string; prompt: string } =>
        task !== null &&
        typeof task === "object" &&
        typeof (task as { title?: unknown }).title === "string" &&
        typeof (task as { prompt?: unknown }).prompt === "string" &&
        (task as { prompt: string }).prompt.trim().length > 0,
    )
    .map((task) => ({
      title: task.title.slice(0, 80),
      prompt: task.prompt.slice(0, 4000),
    }));
}
