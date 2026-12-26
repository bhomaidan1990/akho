import { ContextItem } from "../..";
import { clampMaxWorkers } from "@continuedev/shared/subagents/workerResult";

import {
  registerOrchestrator,
  SubagentOrchestrator,
  WorkerTask,
} from "../../subagents/orchestrator";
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
