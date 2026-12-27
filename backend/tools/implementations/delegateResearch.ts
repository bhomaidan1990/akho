import { ContextItem, ILLM } from "../..";
import type {
  CloudApprovalRequest,
  RoutingRequirements,
} from "@continuedev/shared/llm/modelRouter";
import { modelSelectionKey } from "@continuedev/shared/llm/modelSelection";
import { validateDecompositionPlan } from "@continuedev/shared/subagents/decompositionPlan";
import { deriveOrchestrationAvailability } from "@continuedev/shared/subagents/orchestrationAvailability";
import {
  ApprovalState,
  assessVerificationFailure,
  decideApproval,
  RepairReplanState,
  replanApprovalPrompt,
  validateReplanProposal,
} from "@continuedev/shared/subagents/repairReplan";
import type { SubtaskExecutionRecord } from "@continuedev/shared/subagents/sequentialExecution";
import {
  parseCheckRecords,
  VerificationReport,
  verifyDeterministically,
} from "@continuedev/shared/subagents/verification";
import {
  capTotalResults,
  clampMaxWorkers,
  emptyWorkerResult,
  WorkerRunSnapshot,
  WorkerRoutingTrace,
  WorkerSchedulingState,
  WorkerSnapshot,
  WorkerStatus,
} from "@continuedev/shared/subagents/workerResult";

import {
  modelLocation,
  registerOrchestrator,
  SubagentOrchestrator,
  WORKER_MAX_OUTPUT_TOKENS,
  WorkerTask,
} from "../../subagents/orchestrator";
import {
  buildSubtaskPrompt,
  createPhaseASubtaskRunner,
  executeSequentialPlan,
  PhaseASubtaskModelAssignment,
} from "../../subagents/sequentialExecutor";
import { WorkerJournal } from "../../subagents/journal";
import {
  ReservationManager,
  requirementFromSnapshot,
} from "@continuedev/shared/subagents/admission";

import { capacitySnapshotForModel } from "../../config/capacityTelemetry";
import {
  cloudApprovalPrompt,
  modelOrigin,
  selectRoutedChatConfigWithApproval,
} from "../../config/chatModelRouting";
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
/**
 * Process-wide admission manager (issue #22): model pool and
 * global limits hold across concurrent plan runs, not just inside
 * one run. Reservations release on every terminal path in the
 * executor, so this never leaks capacity.
 */
const globalAdmissionManager = new ReservationManager();

export const delegateResearchImpl: ToolImpl = async (args, extras) => {
  const availability = deriveOrchestrationAvailability(
    extras.config.experimental ?? {},
  );
  if (!availability.researchWorkers.active) {
    throw new Error(
      `${availability.researchWorkers.explanation} No workers started.`,
    );
  }
  const waitForCompletion =
    args !== null &&
    typeof args === "object" &&
    (args as Record<string, unknown>).waitForCompletion === true;
  const replanArg =
    args !== null && typeof args === "object"
      ? (args as Record<string, unknown>).replan
      : undefined;
  if (replanArg !== undefined) {
    const replanInput =
      typeof replanArg === "string" ? safeParseJson(replanArg) : replanArg;
    return delegateReplanImpl(replanInput, extras);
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
          capacitySnapshot: capacitySnapshotForModel(
            extras.llm,
            extras.config,
            {
              explicitMaxWorkers:
                extras.config.experimental?.subagentsMaxWorkers,
            },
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
            parentSignal:
              phaseC && !waitForCompletion ? undefined : extras.abortSignal,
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
  if (phaseC && !waitForCompletion) {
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
interface DelegatePlanOptions {
  planVersion?: number;
  parentPlanVersion?: number;
  replanCount?: number;
  originatingCheckIds?: string[];
  approvalState?: ApprovalState;
  decisionReason?: string;
  approvalReasons?: ApprovalState["reasons"];
  runId?: string;
  journal?: WorkerJournal;
  journalError?: string;
  skipJournalSetup?: boolean;
}

async function delegatePlanImpl(
  planInput: unknown,
  extras: Parameters<ToolImpl>[1],
  options: DelegatePlanOptions = {},
): Promise<ContextItem[]> {
  const availability = deriveOrchestrationAvailability(
    extras.config.experimental ?? {},
  );
  const enabled = availability.researchPlanDecomposition.active;
  const validation = enabled ? validateDecompositionPlan(planInput) : undefined;
  if (!enabled || !validation?.ok) {
    const notice = !enabled
      ? `${availability.researchPlanDecomposition.explanation} No workers started.`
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

  const runId = options.runId ?? `plan-${extras.toolCallId ?? Date.now()}`;
  const planVersion = options.planVersion ?? 1;
  const createdAt = Date.now();
  // The feature flag controls concurrency; each worker is admitted
  // against the host pool of the model selected for that exact task.
  const parallelEnabled =
    extras.config.experimental?.enableParallelReadOnlyWorkers === true;
  // Keep the worker-count default separate from explicit capacity
  // evidence. clampMaxWorkers supplies a per-run ceiling, but an
  // implicit default must never turn missing host telemetry into
  // trusted parallel capacity.
  const explicitWorkerLimit = extras.config.experimental?.subagentsMaxWorkers;
  const configuredWorkerLimit = clampMaxWorkers(explicitWorkerLimit);
  const perRunWorkerLimit = parallelEnabled ? configuredWorkerLimit : 1;
  const taskAssignments = new Map<string, PhaseASubtaskModelAssignment>();

  // Serialize remote/cloud approval prompts and cache only the exact
  // model approved or denied. Approval for one candidate never
  // authorizes another model on the same provider or origin.
  const approvalResults = new Map<string, boolean>();
  let approvalQueue: Promise<void> = Promise.resolve();
  const requestCloudApproval = async (
    request: CloudApprovalRequest,
  ): Promise<boolean> => {
    const cached = approvalResults.get(request.modelId);
    if (cached !== undefined) {
      return cached;
    }
    const decision = approvalQueue.then(async () => {
      const queuedCache = approvalResults.get(request.modelId);
      if (queuedCache !== undefined) {
        return queuedCache;
      }
      let approved = false;
      try {
        approved =
          (await extras.ide.showToast(
            "warning",
            cloudApprovalPrompt(request),
            "Allow",
            "Deny",
          )) === "Allow";
      } catch {
        approved = false;
      }
      approvalResults.set(request.modelId, approved);
      return approved;
    });
    approvalQueue = decision.then(
      () => undefined,
      () => undefined,
    );
    return decision;
  };

  const resolveTaskAssignment = async (
    task: (typeof validation.plan.subtasks)[number],
    records: ReadonlyMap<string, SubtaskExecutionRecord>,
  ): Promise<PhaseASubtaskModelAssignment> => {
    const existing = taskAssignments.get(task.id);
    if (existing) {
      return existing;
    }
    if (extras.abortSignal?.aborted) {
      const error = new Error(
        "Cancelled before model selection; no worker started.",
      );
      error.name = "AbortError";
      throw error;
    }

    if (task.requiresVision) {
      throw new Error(
        `Subtask ${task.id} requires image input, but Phase A workers currently support text-only task and tool payloads. No worker started. Dispatch this vision step through a vision-capable Agent task until multimodal worker transport is available.`,
      );
    }

    // Use the canonical focused worker packet, including only
    // completed dependency findings. This keeps context eligibility
    // aligned with the actual prompt rather than a second estimator.
    const taskPrompt = buildSubtaskPrompt(validation.plan, task, records);
    const estimatedInputTokens = Math.max(1, Math.ceil(taskPrompt.length / 4));
    // Route against the exact output allowance used by the worker
    // stream. A smaller estimate could select a model that cannot fit
    // the real prompt plus the generation reserve in its context.
    const outputReserveTokens = WORKER_MAX_OUTPUT_TOKENS;
    const taskType =
      task.risk === "high"
        ? "complex"
        : task.risk === "low"
          ? "simple"
          : "standard";
    const requirements: RoutingRequirements = {
      requiresTools: true,
      requiresVision: task.requiresVision,
      estimatedInputTokens,
      outputReserveTokens,
      taskType,
      risk: task.risk,
      maxCost: task.budget.costUsd,
    };

    const selection = await selectRoutedChatConfigWithApproval(
      extras.config,
      extras.modelKey,
      requirements,
      requestCloudApproval,
    );
    if (extras.abortSignal?.aborted) {
      const error = new Error(
        "Cancelled before model selection completed; no worker started.",
      );
      error.name = "AbortError";
      throw error;
    }
    const llm = selection.config.selectedModelByRole.chat;
    if (!llm) {
      throw new Error(
        "Task model routing returned no selected model. No worker started.",
      );
    }

    const capacitySnapshot = capacitySnapshotForModel(llm, extras.config, {
      explicitMaxWorkers: explicitWorkerLimit,
    });
    // Match the exact pool requirement used by admission. Do not
    // reclassify the selected model by provider name: origin and trusted
    // capacity already describe the execution host.
    const resourceLimit =
      parallelEnabled && capacitySnapshot.status === "trusted"
        ? Math.min(configuredWorkerLimit, capacitySnapshot.capacity)
        : 1;
    const origin = modelOrigin(llm) ?? "unknown";
    const decision = selection.decision;
    const routing: WorkerRoutingTrace = {
      traceVersion: 1,
      policyVersion: 1,
      modelSetVersion: decision?.trace.modelSetVersion ?? "routing-disabled",
      modelId: (decision?.modelId ?? modelSelectionKey(llm)).slice(0, 200),
      source: decision?.source ?? (extras.modelKey ? "pinned" : "default"),
      origin,
      ...(decision?.trace.chosenTier
        ? { tier: decision.trace.chosenTier }
        : {}),
      ...(decision?.estimatedCost !== undefined
        ? { estimatedCost: decision.estimatedCost }
        : {}),
      reason: (
        decision?.reason ??
        (extras.modelKey
          ? "Kept the user's explicitly selected chat model; automatic task routing is disabled."
          : "Kept the parent chat model; automatic task routing is disabled.")
      ).slice(0, 240),
      excluded: (decision?.trace.excluded ?? []).slice(0, 2).map((entry) => ({
        modelId: entry.id.slice(0, 128),
        reasons: entry.reasons.slice(0, 2).map((reason) => reason.slice(0, 80)),
      })),
    };
    const scheduling: WorkerSchedulingState = {
      parallelEnabled,
      origin: capacitySnapshot.origin,
      resourceLimit,
      poolKey: capacitySnapshot.poolKey,
      capacityStatus: capacitySnapshot.status,
      usage: {
        contextTokens: 0,
        toolCalls: 0,
        tokens: 0,
      },
    };
    const assignment: PhaseASubtaskModelAssignment = {
      llm,
      capacitySnapshot,
      routing,
      scheduling,
    };
    taskAssignments.set(task.id, assignment);
    return assignment;
  };
  // Durable plan state (issue #18): with Phase C on, the plan
  // version and every worker state are journaled before the UI is
  // notified, so a disconnect or restart can reconstruct the plan
  // run from the journal alone. Journal failure is reported on the
  // snapshot persistence field, never silent.
  const journal =
    options.journal ??
    (extras.config.experimental?.enableSubagentsPhaseC === true
      ? new WorkerJournal()
      : undefined);
  let journalError: string | undefined = options.journalError;
  if (journal && !options.skipJournalSetup) {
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
        planVersion,
        planHash: validation.planHash,
        subtaskIds: validation.plan.subtasks.map((task) => task.id),
        parentPlanVersion: options.parentPlanVersion,
        originatingCheckIds: options.originatingCheckIds,
        decisionReason: options.decisionReason,
        approvalReasons: options.approvalReasons,
        plan: validation.plan,
      });
    } catch (error) {
      journalError = error instanceof Error ? error.message : String(error);
    }
  }
  const liveWorkers = new Map<string, WorkerSnapshot>();
  let verification: VerificationReport | undefined;
  const repairReplan: RepairReplanState = {
    schemaVersion: 1,
    repairAttempts: 0,
    replanCount: options.replanCount ?? 0,
    planVersion,
    decisionReason: options.decisionReason,
    approval: options.approvalState,
    history: [],
  };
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
      const assignment = taskAssignments.get(task.id);
      const workerLlm = assignment?.llm;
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
        modelTitle:
          live?.modelTitle ??
          workerLlm?.title ??
          workerLlm?.model ??
          "Not assigned",
        modelLocation:
          live?.modelLocation ??
          (workerLlm ? modelLocation(workerLlm) : "Not assigned"),
        elapsedMs: live?.elapsedMs ?? record?.usage.wallMs ?? 0,
        tokensUsed: live?.tokensUsed ?? record?.usage.tokens ?? 0,
        contextTokens: live?.contextTokens ?? record?.usage.contextTokens ?? 0,
        toolsAllowed: [...task.requiredReadCapabilities, "submit_result"],
        toolsCalled: live?.toolsCalled ?? [],
        validationFailures: live?.validationFailures ?? 0,
        waitingReason: record?.waitingReason,
        ...((live?.scheduling ?? assignment?.scheduling)
          ? {
              scheduling: {
                ...(live?.scheduling ?? assignment?.scheduling!),
                usage: {
                  contextTokens:
                    live?.contextTokens ?? record?.usage.contextTokens ?? 0,
                  toolCalls:
                    record?.usage.toolCalls ?? live?.toolsCalled.length ?? 0,
                  tokens: live?.tokensUsed ?? record?.usage.tokens ?? 0,
                  costUsd: record?.usage.costUsd,
                },
              },
            }
          : {}),
        ...((live?.routing ?? assignment?.routing)
          ? { routing: live?.routing ?? assignment?.routing }
          : {}),
        repairAttempts: record?.repairTurns ?? 0,
        decisionReason: record?.decisionReason,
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
      repairReplan: {
        ...repairReplan,
        history: [...repairReplan.history],
      },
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
              modelTitle: worker.modelTitle,
              modelLocation: worker.modelLocation,
              elapsedMs: worker.elapsedMs,
              tokensUsed: worker.tokensUsed,
              contextTokens: worker.contextTokens,
              scheduling: worker.scheduling,
              routing: worker.routing,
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
    modelForSubtask: (task) => taskAssignments.get(task.id),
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
      const workerId = worker.subtaskId ?? worker.workerId;
      const assignment = taskAssignments.get(workerId);
      if (assignment) {
        worker.routing = assignment.routing;
        worker.scheduling = assignment.scheduling;
      }
      liveWorkers.set(workerId, worker);
      emit();
    },
  });

  const result = await executeSequentialPlan({
    enabled: true,
    planInput,
    runSubtask: runner,
    // Every task resolves its model before admission and reserves
    // that model's own host/provider pool. When plan-parallel
    // execution is disabled, the per-run limit remains one while
    // the same per-task model selection and reservation path is used.
    admission: {
      pools: [],
      perRunLimit: perRunWorkerLimit,
      globalLimit:
        extras.config.experimental?.workerCapacity?.globalConcurrencyLimit,
      globalManager: globalAdmissionManager,
      prepareRequirementsFor: async (task, records) => {
        const assignment = await resolveTaskAssignment(task, records);
        if (!assignment.capacitySnapshot) {
          throw new Error(
            `No capacity snapshot for selected worker model ${assignment.llm.title ?? assignment.llm.model}.`,
          );
        }
        return [requirementFromSnapshot(assignment.capacitySnapshot)];
      },
    },
    parentSignal: extras.abortSignal,
    onRepairHistory: (entry) => {
      // Persist repair provenance before the UI is notified.
      if (journal && !journalError) {
        try {
          journal.recordRepairHistory({ runId, entry });
        } catch (error) {
          journalError = error instanceof Error ? error.message : String(error);
        }
      }
      if (!repairReplan.history.some((existing) => existing.id === entry.id)) {
        repairReplan.history.push(entry);
      }
      repairReplan.repairAttempts = repairReplan.history.length;
    },
    onState: (next) => {
      records = next;
      repairReplan.repairAttempts = next.reduce(
        (sum, record) => sum + record.repairTurns,
        0,
      );
      const blockedRecord = next.find(
        (record) => record.status === "blocked" && record.decisionReason,
      );
      if (blockedRecord?.decisionReason) {
        repairReplan.decisionReason = blockedRecord.decisionReason;
      }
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
    const assessment = assessVerificationFailure({
      checks: verification.checks,
      expected: {
        runId,
        attempt: verification.attempt,
        revision: validation.planHash,
      },
      repairHistory: repairReplan.history,
      budgetExhausted: records.some(
        (record) => record.status === "budget_exhausted",
      ),
    });
    if (assessment.action !== "none") {
      repairReplan.decisionReason = assessment.decisionReason;
      // The executor already used its in-run bounded repair path.
      // A remaining verification failure is visibly BLOCKED here,
      // never an implied unbounded auto-repair loop.
      repairReplan.blocked = {
        evidenceCheckIds: assessment.originatingCheckIds,
        nextAction:
          assessment.nextAction ??
          "Retry the failed subtask explicitly within the two-repair cap, or review the verification evidence and decide manually.",
      };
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
                repairTurns: subtask.repairTurns,
                decisionReason: subtask.decisionReason,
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
        repairReplan,
        notice: repairReplan.blocked
          ? `${result.notice} BLOCKED: ${repairReplan.decisionReason ?? ""} Next action: ${repairReplan.blocked.nextAction}`
          : result.notice,
        workersStarted: result.workersStarted,
      }),
    },
  ];
}

/**
 * Evidence-linked replan path (issue #20, M3.S3). A replan argument
 * carries the previous plan, the proposed plan, and the originating
 * verifier checks. Stale or inferred evidence is rejected before
 * any prompt. Scope, cost, paid or cloud origin, capability, and
 * write changes prompt Allow or Deny through the existing toast
 * seam, with pending approval journaled before the prompt so a
 * restart reconciles as pending-approval, never auto-approved.
 * Denial blocks with zero replan workers. An approved read-to-write
 * transition still never executes here: writes route only through
 * the M5 isolation boundary.
 */
async function delegateReplanImpl(
  replanInput: unknown,
  extras: Parameters<ToolImpl>[1],
): Promise<ContextItem[]> {
  const availability = deriveOrchestrationAvailability(
    extras.config.experimental ?? {},
  );
  const enabled = availability.researchPlanDecomposition.active;
  const input =
    replanInput !== null && typeof replanInput === "object"
      ? (replanInput as Record<string, unknown>)
      : {};
  const previousPlan = input.previousPlan ?? input.currentPlan;
  const proposedPlan = input.plan ?? input.proposedPlan;
  const checks = parseCheckRecords(
    input.originatingChecks ?? input.checks ?? [],
  );
  const originatingCheckIds = Array.isArray(input.originatingCheckIds)
    ? input.originatingCheckIds.filter(
        (id): id is string => typeof id === "string",
      )
    : checks.map((check) => check.id);
  const currentPlanVersion =
    typeof input.previousPlanVersion === "number"
      ? input.previousPlanVersion
      : typeof input.currentPlanVersion === "number"
        ? input.currentPlanVersion
        : 1;
  const runId = `plan-${extras.toolCallId ?? Date.now()}`;
  const journal =
    extras.config.experimental?.enableSubagentsPhaseC === true
      ? new WorkerJournal()
      : undefined;
  let journalError: string | undefined;
  const state: RepairReplanState = {
    schemaVersion: 1,
    repairAttempts: 0,
    replanCount: 1,
    planVersion: currentPlanVersion + 1,
    history: [],
  };
  const blockedItem = (notice: string): ContextItem[] => [
    {
      name: "Delegate Research",
      description:
        "Replan blocked. No replan workers started. Report the blocker, decision reason, and next action to the user, never present the replan as executed.",
      content: JSON.stringify({
        mode: "blocked",
        notice,
        workersStarted: 0,
        repairReplan: state,
        checks: checks.map((check) => ({
          id: check.id,
          outcome: check.outcome,
          evidenceKind: check.evidenceKind,
          reason: check.reason,
        })),
      }),
    },
  ];
  if (!enabled) {
    state.decisionReason = availability.researchPlanDecomposition.explanation;
    state.blocked = {
      evidenceCheckIds: originatingCheckIds,
      nextAction:
        "Enable the required research-plan capabilities in Settings > Experimental, or continue as a single agent.",
    };
    return blockedItem(state.decisionReason);
  }
  const currentValidation = validateDecompositionPlan(previousPlan);
  const expectedRaw =
    input.expected !== null && typeof input.expected === "object"
      ? (input.expected as Record<string, unknown>)
      : {};
  const expected = {
    runId:
      typeof expectedRaw.runId === "string"
        ? expectedRaw.runId
        : (checks[0]?.runId ?? runId),
    attempt:
      typeof expectedRaw.attempt === "number"
        ? expectedRaw.attempt
        : (checks[0]?.attempt ?? 1),
    revision:
      typeof expectedRaw.revision === "string"
        ? expectedRaw.revision
        : currentValidation.ok
          ? currentValidation.planHash
          : (checks[0]?.revision ?? ""),
  };
  const proposal = validateReplanProposal({
    currentPlan: previousPlan,
    proposedPlan,
    checks,
    expected,
    originatingCheckIds,
    currentPlanVersion,
    currentOrigin:
      typeof input.currentOrigin === "string" ? input.currentOrigin : undefined,
    proposedOrigin:
      typeof input.proposedOrigin === "string"
        ? input.proposedOrigin
        : undefined,
    requestedMode:
      input.requestedMode === "write" || input.mode === "write"
        ? "write"
        : "read-only",
    remainingBudget:
      input.remainingBudget !== null &&
      typeof input.remainingBudget === "object"
        ? (input.remainingBudget as {
            contextTokens: number;
            toolCalls: number;
            timeSeconds: number;
            costUsd?: number;
          })
        : undefined,
  });
  if (!proposal.ok) {
    state.decisionReason = `Replan rejected: ${proposal.errors.join("; ")}`;
    state.approval = {
      schemaVersion: 1,
      id: `approval-${runId}`,
      kind: "replan",
      status: "blocked",
      reasons: [],
      decisionReason: state.decisionReason,
      originatingCheckIds,
      planVersion: state.planVersion,
      requestedAt: Date.now(),
      nextAction:
        "Supply executed verifier evidence for the exact run, attempt, and revision proving an assumption or dependency was wrong.",
    };
    state.blocked = {
      evidenceCheckIds: originatingCheckIds,
      nextAction: state.approval.nextAction as string,
    };
    if (journal) {
      try {
        journal.recordApprovalState({ runId, approval: state.approval });
      } catch (error) {
        journalError = error instanceof Error ? error.message : String(error);
      }
    }
    return blockedItem(
      `${state.decisionReason}${journalError ? ` Journal degraded: ${journalError}` : ""}`,
    );
  }

  state.planVersion = proposal.planVersion;
  state.decisionReason = proposal.decisionReason;
  let approval: ApprovalState | undefined;
  if (proposal.requiresApproval) {
    approval = {
      schemaVersion: 1,
      id: `approval-${runId}`,
      kind: proposal.writeTransition ? "read-to-write" : "replan",
      status: "pending",
      reasons: proposal.approvalReasons,
      decisionReason: proposal.decisionReason,
      originatingCheckIds: proposal.originatingCheckIds,
      planVersion: proposal.planVersion,
      proposedPlanHash: proposal.planHash,
      requestedAt: Date.now(),
      nextAction: "Waiting for explicit approval.",
    };
    state.approval = approval;
  }
  if (journal) {
    try {
      journal.append({
        runId,
        type: "run_created",
        payload: {
          titles: proposal.plan.subtasks.map((task) =>
            task.objective.slice(0, 80),
          ),
          workerIds: proposal.plan.subtasks.map((task) => task.id),
        },
      });
      for (const check of checks) {
        journal.recordCheckProvenance({
          runId,
          attempt: check.attempt,
          checkId: check.id,
          provenanceRef: `check:${check.id}:${check.revision}`,
          status: check.outcome,
          record: check,
        });
      }
      journal.recordPlanVersion({
        runId,
        planVersion: proposal.planVersion,
        planHash: proposal.planHash,
        subtaskIds: proposal.plan.subtasks.map((task) => task.id),
        parentPlanVersion: currentPlanVersion,
        originatingCheckIds: proposal.originatingCheckIds,
        decisionReason: proposal.decisionReason,
        approvalReasons: proposal.approvalReasons,
        plan: proposal.plan,
      });
      if (approval) {
        // Pending approval is durable before the prompt is shown.
        journal.recordApprovalState({ runId, approval });
      }
    } catch (error) {
      journalError = error instanceof Error ? error.message : String(error);
    }
  }
  const emitApprovalSnapshot = () => {
    if (!extras.toolCallId || !extras.onPartialOutput) {
      return;
    }
    const snapshot: WorkerRunSnapshot = {
      runId,
      sessionId: extras.sessionId,
      toolCallId: extras.toolCallId,
      createdAt: Date.now(),
      workers: proposal.plan.subtasks.map((task) => ({
        workerId: task.id,
        subtaskId: task.id,
        attempt: 1,
        runId,
        title: task.objective.slice(0, 80),
        status: "queued" as const,
        modelTitle: extras.llm.title ?? extras.llm.model,
        modelLocation: modelLocation(extras.llm),
        elapsedMs: 0,
        tokensUsed: 0,
        contextTokens: 0,
        toolsAllowed: [...task.requiredReadCapabilities, "submit_result"],
        toolsCalled: [],
        validationFailures: 0,
        waitingReason:
          state.approval?.status === "pending"
            ? "Waiting for replan approval."
            : state.blocked?.nextAction,
        repairAttempts: 0,
        decisionReason: state.decisionReason,
        mode: "read" as const,
      })),
      persistence: journal
        ? journalError
          ? { durable: false, degraded: true, error: journalError }
          : { durable: true, degraded: false }
        : undefined,
      checks,
      repairReplan: { ...state, history: [...state.history] },
    };
    extras.onPartialOutput({
      toolCallId: extras.toolCallId,
      contextItems: [snapshotItem(snapshot)],
    });
  };
  emitApprovalSnapshot();

  if (approval) {
    let approved = false;
    try {
      approved =
        (await extras.ide.showToast(
          "warning",
          replanApprovalPrompt(approval),
          "Allow",
          "Deny",
        )) === "Allow";
    } catch {
      approved = false;
    }
    approval = decideApproval(approval, approved);
    state.approval = approval;
    if (journal && !journalError) {
      try {
        journal.recordApprovalState({ runId, approval });
      } catch (error) {
        journalError = error instanceof Error ? error.message : String(error);
      }
    }
    if (!approved) {
      state.blocked = {
        evidenceCheckIds: proposal.originatingCheckIds,
        nextAction: approval.nextAction as string,
      };
      emitApprovalSnapshot();
      return blockedItem(
        `Replan denied by the user. No replan workers started. ${approval.nextAction}`,
      );
    }
  }
  if (proposal.writeTransition) {
    state.blocked = {
      evidenceCheckIds: proposal.originatingCheckIds,
      nextAction:
        "Route the approved write only through the M5 isolation boundary (delegate_write after M5.S1 isolation). The read-only plan path started no write workers.",
    };
    emitApprovalSnapshot();
    return blockedItem(
      `Read-to-write transition approved, but write execution is gated by the M5 isolation boundary. No workers started in the read-only plan path. Next action: ${state.blocked.nextAction}`,
    );
  }
  return delegatePlanImpl(proposedPlan, extras, {
    planVersion: proposal.planVersion,
    parentPlanVersion: currentPlanVersion,
    replanCount: 1,
    originatingCheckIds: proposal.originatingCheckIds,
    approvalState: approval,
    decisionReason: proposal.decisionReason,
    approvalReasons: proposal.approvalReasons,
    runId,
    journal,
    journalError,
    skipJournalSetup: journal !== undefined,
  });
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
