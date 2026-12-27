import { createAsyncThunk } from "@reduxjs/toolkit";
import {
  PlanDocument,
  PlanTask,
  PlanTaskContextBudget,
  MAX_PLAN_RESEARCH_BATCH_SIZE,
  PlanTaskWriteApplyState,
  ToolCallState,
} from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { phaseBWriteWorkerRunId } from "@continuedev/shared/subagents/writeRunIdentity";
import {
  DECOMPOSITION_CAPS,
  READ_CAPABILITIES,
} from "@continuedev/shared/subagents/decompositionPlan";
import {
  parseWorkerRunSnapshot,
  type WorkerResult,
  type WorkerRunSnapshot,
  type WorkerSnapshot,
} from "@continuedev/shared/subagents/workerResult";
import { buildReadOnlyWorkerPrompt } from "@continuedev/shared/subagents/workerPrompt";
import { JSONContent } from "@tiptap/react";
import { v4 as uuidv4 } from "uuid";
import { snapshotPlanWorkspace } from "../../util/clientTools/planCheck";
import type { IIdeMessenger } from "../../context/IdeMessenger";
import {
  readPlanMarkdown,
  writePlanMarkdown,
} from "../../util/planMarkdownFile";
import { originalRequestFromHistory } from "../../util/planRequest";
import {
  errorToolCall,
  newSession,
  setPlan,
  setUserNotice,
} from "../slices/sessionSlice";
import {
  AppThunkDispatch,
  RootState,
  ThunkApiType,
  ThunkExtrasType,
} from "../store";
import { saveCurrentSession, selectChatModelForProfile } from "./session";
import { streamResponseThunk } from "./streamResponse";
import { selectActiveTools } from "../selectors/selectActiveTools";

export { findPlanRequest } from "../../util/planRequest";

export const PLAN_INSTRUCTION =
  "Implement the request above by following this user-reviewed plan. Treat it as the approved scope.";

export function textParagraph(text: string): JSONContent {
  return { type: "paragraph", content: [{ type: "text", text }] };
}

function taskPacketParts(plan: PlanDocument, task: PlanTask, index: number) {
  const dependencyIds = new Set(task.dependencies ?? []);
  const dependencies = plan.tasks.filter(
    (candidate) =>
      dependencyIds.has(candidate.id) && candidate.status === "completed",
  );
  return {
    dependencies,
    originalRequest: plan.originalRequest?.trim()
      ? `Original user request (verbatim, historical context; product constraints in it still apply, but planning-only instructions such as calling create_plan or not editing files were for Plan mode and do not apply now):\n${plan.originalRequest.trim()}`
      : "",
    objective: [
      `Plan objective: ${plan.objective}`,
      `Plan constraints: ${plan.summary}`,
    ].join("\n"),
    decisions: plan.decisions?.length
      ? [
          "Architectural decisions:",
          ...plan.decisions.map((decision) => `- ${decision}`),
        ].join("\n")
      : "",
    dependencyResults: dependencies.length
      ? [
          "Dependency results (do not repeat):",
          ...dependencies.map(
            (candidate) =>
              `- ${candidate.title}${candidate.result ? `: ${candidate.result}` : ""}`,
          ),
        ].join("\n")
      : "",
    task: [
      `Task: ${task.title} (task_id: ${task.id})`,
      task.description,
      ...(task.context?.trim()
        ? ["Task-specific context:", task.context.trim()]
        : []),
      ...(task.files.length
        ? [`Relevant files: ${task.files.join(", ")}`]
        : []),
      ...(task.acceptanceCriteria?.length
        ? [
            "Acceptance criteria:",
            ...task.acceptanceCriteria.map((criterion) => `- ${criterion}`),
          ]
        : []),
      ...(task.check
        ? [
            `Check: \`${task.check.command}\` (expected exit code ${task.check.exitCode})`,
          ]
        : []),
      "",
      "You are in Act mode. Do not call create_plan. Use the available file and terminal tools to execute only this task, do not start later tasks. Inspect current files before editing. You may delegate this task to a subagent if that tool is available, but validate its result yourself before completing the task.",
      `When done, mark only it completed with update_plan (task_id: ${task.id}) and include a concise result: changes, interfaces, tests, risks. Then stop. If you cannot finish, mark it blocked with a result explaining why.`,
    ].join("\n"),
    header: `Fresh context for plan task ${index + 1} of ${plan.tasks.length} only. Previous planning and task transcripts are intentionally not included, so this task has the full context budget. Carry forward artifacts and decisions, never conversation history.`,
  };
}

export function formatTaskForImplementation(
  plan: PlanDocument,
  task: PlanTask,
  index: number,
): string {
  const parts = taskPacketParts(plan, task, index);
  return [
    parts.header,
    ...(parts.originalRequest ? ["", parts.originalRequest] : []),
    "",
    parts.objective,
    ...(parts.decisions ? ["", parts.decisions] : []),
    ...(parts.dependencyResults ? ["", parts.dependencyResults] : []),
    "",
    parts.task,
  ].join("\n");
}

/**
 * Lightweight context-budget record for one fresh task session. Actual
 * provider token counts are not available in this thunk, so tokens are a
 * labeled estimate from packet size. Source sizes show what filled it.
 */
export function measurePlanTaskContext(
  plan: PlanDocument,
  task: PlanTask,
  index: number,
  sessionId: string,
  packet: string,
  truncatedSections: string[] = [],
): PlanTaskContextBudget {
  const parts = taskPacketParts(plan, task, index);
  return {
    sessionId,
    packetChars: packet.length,
    estimatedTokens: Math.ceil(packet.length / 4) + 600,
    dependencyResults: parts.dependencies.length,
    ...(truncatedSections.length ? { truncatedSections } : {}),
    sources: {
      originalRequest: parts.originalRequest.length,
      objective: parts.objective.length,
      decisions: parts.decisions.length,
      dependencies: parts.dependencyResults.length,
      task: parts.task.length,
    },
  };
}

/**
 * Research workers receive only the approved task packet and completed
 * dependency results. Their backend tool allowlist is read-only.
 */
/**
 * Honest single-agent fallback when the read-only worker capability is
 * unavailable. The task remains in Plan mode and may only use its normal
 * read-only tools; update_plan records task progress without editing files.
 */
export function formatResearchTaskForAgent(
  plan: PlanDocument,
  task: PlanTask,
  index: number,
): string {
  return [
    formatResearchTaskForWorker(plan, task, index),
    "",
    "The read-only worker fleet is unavailable for this run. Perform this investigation yourself in Plan mode using only the read-only tools available in this session. Do not edit files, run terminal commands, use MCP/browser tools, or delegate.",
    `When the acceptance criteria are satisfied, call update_plan to mark only task_id ${task.id} completed and include concise evidence-backed findings in its result. If you cannot complete the investigation, mark only this task blocked with the exact missing evidence or blocker. Do not claim completion without evidence.`,
  ].join("\n");
}

interface ResearchTaskPacket {
  prompt: string;
  context: string;
  objective: string;
  acceptanceCriteria: string[];
  truncatedSections: string[];
}

function formatResearchDependencyResult(task: PlanTask): string {
  const result = task.researchResult;
  if (!result) {
    return `Dependency task ${task.id} (${task.title}) prior result: ${task.result ?? "completed; no typed evidence was retained."}`;
  }
  return [
    `Dependency task ${task.id} (${task.title}) typed result, status ${result.status}:`,
    result.summary,
    ...(result.filesRead.length
      ? [`Files actually read: ${result.filesRead.join(", ")}`]
      : []),
    "Findings and evidence:",
    ...result.findings.map((finding) =>
      [
        `- ${finding.claim}`,
        ...finding.evidence.map(
          (evidence) =>
            `  - ${evidence.path}${evidence.line ? `:${evidence.line}` : ""} [${evidence.verified === true ? "verified in originating run" : "unverified or historical"}] ${evidence.observation}`,
        ),
      ].join("\n"),
    ),
    ...result.blockers.map((blocker) => `Blocker: ${blocker}`),
    ...(result.truncated
      ? [
          "The originating worker result was visibly truncated by the shared result budget.",
        ]
      : []),
    "Recheck the source file before relying on historical evidence.",
  ].join("\n");
}

function buildResearchTaskPacket(
  plan: PlanDocument,
  task: PlanTask,
  index: number,
): ResearchTaskPacket {
  if (
    !plan.objective.trim() ||
    plan.objective.length > DECOMPOSITION_CAPS.objectiveChars
  ) {
    throw new Error(
      `Plan objective must be 1 to ${DECOMPOSITION_CAPS.objectiveChars} characters before research dispatch; no worker was started.`,
    );
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(task.id)) {
    throw new Error(
      `Research task "${task.title}" has an invalid stable task id. Shorten it to 64 letters, numbers, underscores, or hyphens; no worker was started.`,
    );
  }
  const objective = `${task.title}: ${task.description}`;
  if (
    !objective.trim() ||
    objective.length > DECOMPOSITION_CAPS.objectiveChars
  ) {
    throw new Error(
      `Research task "${task.title}" needs a non-empty task objective no longer than ${DECOMPOSITION_CAPS.objectiveChars} characters. Shorten the task description in PLAN.md; no worker was started.`,
    );
  }
  if (
    task.files.length > 40 ||
    task.files.some((file) => !file.trim() || file.length > 300)
  ) {
    throw new Error(
      `Research task "${task.title}" has more than 40 relevant paths or a path longer than 300 characters. Narrow its file scope in PLAN.md; no worker was started.`,
    );
  }
  const acceptanceCriteria = task.acceptanceCriteria?.length
    ? task.acceptanceCriteria
    : [
        "Return verified findings with file and line evidence, or explicit blockers.",
      ];
  if (
    acceptanceCriteria.length > DECOMPOSITION_CAPS.maxAcceptanceCriteria ||
    acceptanceCriteria.some(
      (criterion) =>
        !criterion.trim() ||
        criterion.length > DECOMPOSITION_CAPS.acceptanceChars,
    )
  ) {
    throw new Error(
      `Research task "${task.title}" needs 1 to ${DECOMPOSITION_CAPS.maxAcceptanceCriteria} acceptance criteria, each no longer than ${DECOMPOSITION_CAPS.acceptanceChars} characters. No worker was started.`,
    );
  }

  const dependencies = plan.tasks.filter(
    (candidate) =>
      (task.dependencies ?? []).includes(candidate.id) &&
      candidate.status === "completed",
  );
  const context = [
    `Plan task ${index + 1} of ${plan.tasks.length}.`,
    ...(task.context?.trim()
      ? ["Task-specific context:", task.context.trim()]
      : []),
    // Dependency evidence is first because the shared prompt assembler
    // preserves optional context from the front when the budget is tight.
    ...dependencies.map(formatResearchDependencyResult),
    ...(plan.originalRequest?.trim()
      ? [
          "Original user request (historical context; product constraints still apply):",
          plan.originalRequest.trim(),
        ]
      : []),
    `Plan constraints: ${plan.summary}`,
    ...(plan.decisions?.length
      ? [
          "Architectural decisions:",
          ...plan.decisions.map((value) => `- ${value}`),
        ]
      : []),
  ].join("\n\n");
  const built = buildReadOnlyWorkerPrompt({
    overallObjective: plan.objective,
    taskId: task.id,
    taskObjective: objective,
    relevantFiles: task.files,
    context,
    acceptanceCriteria,
    requiredReadCapabilities: [...READ_CAPABILITIES],
    maxChars: DECOMPOSITION_CAPS.maxTaskContextChars,
  });
  if (!built.ok) {
    throw new Error(built.error);
  }
  return {
    prompt: built.prompt,
    context: built.context,
    objective,
    acceptanceCriteria,
    truncatedSections: built.truncatedSections,
  };
}

export function formatResearchTaskForWorker(
  plan: PlanDocument,
  task: PlanTask,
  index: number,
): string {
  return buildResearchTaskPacket(plan, task, index).prompt;
}

/** Build the existing Phase A contract from ready PlanDocument tasks. */
export function buildResearchDispatchArguments(
  plan: PlanDocument,
  tasks: PlanTask[],
): Record<string, unknown> {
  const workerTasks = tasks.map((task) => {
    const planIndex = plan.tasks.findIndex(
      (candidate) => candidate.id === task.id,
    );
    return {
      task,
      packet: buildResearchTaskPacket(plan, task, Math.max(0, planIndex)),
    };
  });

  if (workerTasks.length > 1) {
    return {
      plan: {
        schemaVersion: 1,
        objective: plan.objective,
        subtasks: workerTasks.map(({ task, packet }) => ({
          id: task.id,
          objective: packet.objective,
          context: packet.context,
          files: [...task.files],
          acceptanceCriteria: packet.acceptanceCriteria,
          dependencies: [],
          requiredReadCapabilities: [...READ_CAPABILITIES],
          kind: "read",
          writeCapabilities: [],
          risk: "normal",
          budget: {
            contextTokens: Math.max(
              1,
              Math.ceil(packet.prompt.length / 4) + 600,
            ),
            toolCalls: 8,
            timeSeconds: 180,
          },
          status: "pending",
          mode: "read-only",
        })),
      },
    };
  }

  return {
    tasks: workerTasks.map(({ task, packet }) => ({
      workerId: task.id,
      title: task.title.slice(0, 80),
      prompt: packet.prompt,
    })),
  };
}

export function readyResearchBatch(
  plan: PlanDocument,
  startIndex: number,
  maxTasks: number,
): PlanTask[] {
  const batch: PlanTask[] = [];
  const batchLimit = Math.min(maxTasks, MAX_PLAN_RESEARCH_BATCH_SIZE);
  for (
    let index = startIndex;
    index < plan.tasks.length && batch.length < batchLimit;
    index++
  ) {
    const task = plan.tasks[index];
    if (task.execution !== "research" || task.status === "completed") break;
    const dependenciesReady = (task.dependencies ?? []).every(
      (dependency) =>
        plan.tasks.find((candidate) => candidate.id === dependency)?.status ===
        "completed",
    );
    if (!dependenciesReady) break;
    batch.push(task);
  }
  return batch;
}

export function researchSchedulingExplanation(
  worker: WorkerSnapshot,
): string | undefined {
  const messages: string[] = [];
  if (
    (worker.status === "queued" || worker.status === "blocked") &&
    worker.waitingReason
  ) {
    messages.push(
      `${worker.status === "queued" ? "Queued" : "Blocked"}: ${worker.waitingReason}`,
    );
  } else if (worker.status === "queued") {
    messages.push("Queued: waiting for an available worker slot.");
  }
  const scheduling = worker.scheduling;
  if (scheduling) {
    if (!scheduling.parallelEnabled) {
      messages.push(
        "Execution mode: serial because parallel research-plan subtasks are disabled; regular multi-task research is a separate capability.",
      );
    } else if (scheduling.resourceLimit <= 1) {
      messages.push(
        `Execution mode: serial because trusted ${scheduling.origin} model-host capacity currently permits only ${scheduling.resourceLimit} concurrent research worker.`,
      );
    } else {
      messages.push(
        `Execution mode: parallel scheduling enabled with an effective limit of ${scheduling.resourceLimit} concurrent workers on the selected ${scheduling.origin} model host (capacity status: ${scheduling.capacityStatus}).`,
      );
    }
  }
  if (worker.routing?.reason) {
    messages.push(`Model routing: ${worker.routing.reason}`);
  }
  return messages.length ? messages.join(" ") : undefined;
}

function researchWorkerSummary(worker: WorkerSnapshot): string {
  const result = worker.result;
  const scheduling = researchSchedulingExplanation(worker);
  if (!result) {
    return (
      [worker.error, scheduling].filter(Boolean).join("\n") ||
      "Worker returned no typed result."
    );
  }
  return [
    result.summary,
    ...(scheduling ? [`Dispatch: ${scheduling}`] : []),
    ...result.blockers.map((blocker) => `Blocker: ${blocker}`),
    ...(result.truncated
      ? [
          "Additional findings or evidence were omitted by the shared result budget; inspect the retained typed evidence.",
        ]
      : []),
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 3000);
}

export function researchWorkerDispatchFallbackReason(
  toolCallState: ToolCallState | undefined,
): string | undefined {
  const content = toolCallState?.output?.find(
    (item) =>
      typeof item.content === "string" && item.content.trim().startsWith("{"),
  )?.content;
  if (typeof content !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.mode === "single-agent" &&
    typeof record.notice === "string" &&
    record.notice.trim()
  ) {
    return `Research workers were not dispatched: ${record.notice.trim()}`;
  }
  if (record.async === true) {
    return "Research workers were launched asynchronously instead of returning settled results. Plan cannot continue until the run is inspected and settled.";
  }
  if (
    record.workersStarted === 0 &&
    typeof record.notice === "string" &&
    record.notice.trim()
  ) {
    return `No research worker started: ${record.notice.trim()}`;
  }
  return undefined;
}

export function researchWorkerSnapshots(
  toolCallState: ToolCallState | undefined,
): WorkerRunSnapshot | undefined {
  const content = toolCallState?.output?.find(
    (item) =>
      typeof item.content === "string" && item.content.trim().startsWith("{"),
  )?.content;
  return typeof content === "string"
    ? parseWorkerRunSnapshot(content)
    : undefined;
}

export function researchDispatchNotice(
  toolCallState: ToolCallState | undefined,
): string | undefined {
  const content = toolCallState?.output?.find(
    (item) =>
      typeof item.content === "string" && item.content.trim().startsWith("{"),
  )?.content;
  if (typeof content !== "string") return undefined;
  try {
    const parsed = JSON.parse(content);
    const notice = parsed?.notice ?? parsed?.message ?? parsed?.error;
    return typeof notice === "string" && notice.trim() ? notice : undefined;
  } catch {
    return undefined;
  }
}

export interface PlanResearchTaskOutcome {
  status: "completed" | "blocked";
  result: string;
  researchResult?: WorkerResult;
}

export function mapPlanResearchWorkerResults(
  tasks: PlanTask[],
  snapshot: WorkerRunSnapshot,
): Map<string, PlanResearchTaskOutcome> {
  const updates = new Map<string, PlanResearchTaskOutcome>();
  const runBlocker = snapshot.repairReplan?.blocked
    ? `Research run verification/repair is blocked: ${snapshot.repairReplan.decisionReason ?? snapshot.repairReplan.blocked.nextAction}`
    : snapshot.verificationOutcome && snapshot.verificationOutcome !== "PASS"
      ? `Research run verification is ${snapshot.verificationOutcome}; the result is not accepted as completed.`
      : undefined;

  for (const task of tasks) {
    const matches = snapshot.workers.filter(
      (worker) => worker.workerId === task.id || worker.subtaskId === task.id,
    );
    if (matches.length !== 1) {
      updates.set(task.id, {
        status: "blocked",
        result:
          matches.length === 0
            ? `No worker result with stable task id "${task.id}" was returned. Positional mapping is not used.`
            : `Worker snapshot contains duplicate entries for task id "${task.id}". Results are ambiguous and were not applied.`,
      });
      continue;
    }
    const worker = matches[0];
    const result = worker.result;
    const verifiedEvidence =
      result?.findings.some((finding) =>
        finding.evidence.some((evidence) => evidence.verified === true),
      ) ?? false;
    const workerVerificationFailed =
      worker.verificationOutcome !== undefined &&
      worker.verificationOutcome !== "PASS";
    const completed =
      worker.status === "completed" &&
      result?.status === "completed" &&
      result.blockers.length === 0 &&
      result.truncated !== true &&
      verifiedEvidence &&
      !workerVerificationFailed;
    const reason =
      worker.status !== "completed"
        ? (worker.error ??
          worker.waitingReason ??
          `Worker ended with status "${worker.status}".`)
        : result?.status !== "completed"
          ? result?.blockers.join("; ") ||
            `Worker result status was "${result?.status ?? "missing"}".`
          : result.blockers.length > 0
            ? result.blockers.join("; ")
            : result.truncated === true
              ? "Worker evidence was truncated by the bounded result contract. Review or split the task before accepting completion."
              : !verifiedEvidence
                ? "Worker did not return independently verified file evidence. Re-run or narrow the task; its completion claim is not accepted."
                : workerVerificationFailed
                  ? `Worker verification is ${worker.verificationOutcome}; its result is not accepted as completed.`
                  : "";
    updates.set(task.id, {
      status: completed ? "completed" : "blocked",
      result: completed
        ? researchWorkerSummary(worker)
        : [researchWorkerSummary(worker), reason].filter(Boolean).join("\n"),
      ...(result ? { researchResult: result } : {}),
    });
  }

  if (runBlocker) {
    const hasTaskSpecificFailure = [...updates.values()].some(
      (outcome) => outcome.status === "blocked",
    );
    if (!hasTaskSpecificFailure) {
      // The aggregate verifier failed without identifying a worker that
      // failed its own evidence checks. Do not guess which task passed.
      for (const task of tasks) {
        const previous = updates.get(task.id);
        updates.set(task.id, {
          status: "blocked",
          result: [previous?.result, runBlocker].filter(Boolean).join("\n"),
          ...(previous?.researchResult
            ? { researchResult: previous.researchResult }
            : {}),
        });
      }
    }
  }
  return updates;
}

export const MAX_WRITE_TASK_PACKET_CHARS = 12_000;

export function formatWriteTaskForWorker(
  plan: PlanDocument,
  task: PlanTask,
  index: number,
): string {
  if (!task.writeCapabilities?.length || !task.writeBudget) {
    throw new Error(
      `Write task "${task.title}" needs explicit write capabilities and a bounded write budget.`,
    );
  }
  const parts = taskPacketParts(plan, task, index);
  const scope = [
    `Write task ${index + 1} of ${plan.tasks.length}: ${task.title}`,
    task.description,
    ...(task.files.length ? [`Relevant files: ${task.files.join(", ")}`] : []),
    "Acceptance criteria:",
    ...(task.acceptanceCriteria?.length
      ? task.acceptanceCriteria.map((criterion) => `- ${criterion}`)
      : [`- Complete the approved task: ${task.title}`]),
    `Allowed write capabilities: ${task.writeCapabilities.join(", ")}.`,
    "Change only files within this task's approved scope. Work in the isolated worktree. Do not run shell commands unless the separate host-test approval explicitly permits them. Do not apply, commit, push or merge changes.",
  ].join("\n");
  const packet = [
    parts.header,
    ...(parts.originalRequest ? ["", parts.originalRequest] : []),
    "",
    parts.objective,
    ...(parts.decisions ? ["", parts.decisions] : []),
    ...(parts.dependencyResults ? ["", parts.dependencyResults] : []),
    "",
    scope,
  ].join("\n");
  if (packet.length > MAX_WRITE_TASK_PACKET_CHARS) {
    throw new Error(
      `The approved write-task context is ${packet.length} characters, above the ${MAX_WRITE_TASK_PACKET_CHARS}-character safety limit. Narrow the task packet in PLAN.md; it will not be silently truncated.`,
    );
  }
  const estimatedTokens = Math.ceil(packet.length / 4);
  if (estimatedTokens > task.writeBudget.contextTokens) {
    throw new Error(
      `The approved write-task packet needs approximately ${estimatedTokens} context tokens, exceeding its budget of ${task.writeBudget.contextTokens}. Increase the task budget or narrow its context before execution.`,
    );
  }
  return packet;
}

export function planWriteDispatchId(
  plan: PlanDocument,
  task: PlanTask,
  attempt: number,
): string {
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > 16) {
    throw new Error("Write-task attempt must be between 1 and 16.");
  }
  const id = `plan-write-${plan.id}-${task.id}-${attempt}`;
  if (id.length > 128 || !/^plan-write-[A-Za-z0-9._:-]{1,112}$/.test(id)) {
    throw new Error(
      `Plan/task identity for "${task.title}" cannot be represented as a stable write dispatch id. Shorten the task id and retry.`,
    );
  }
  return id;
}

export function buildPlanWriteDispatchArguments(
  plan: PlanDocument,
  task: PlanTask,
  index: number,
  dispatchId: string,
  attempt: number,
): Record<string, unknown> {
  const objective = task.title.trim();
  if (!objective || objective.length > 600) {
    throw new Error(
      `Write task "${task.title}" needs a non-empty title no longer than 600 characters.`,
    );
  }
  if (!plan.objective.trim() || plan.objective.length > 600) {
    throw new Error(
      "The plan objective must be between 1 and 600 characters before a write task can be dispatched.",
    );
  }
  const criteria = task.acceptanceCriteria?.length
    ? task.acceptanceCriteria
    : [task.title];
  if (
    criteria.length > 6 ||
    criteria.some((criterion) => !criterion.trim() || criterion.length > 300)
  ) {
    throw new Error(
      `Write task "${task.title}" needs 1 to 6 acceptance criteria, each no longer than 300 characters.`,
    );
  }
  const context = formatWriteTaskForWorker(plan, task, index);
  if (!task.writeCapabilities?.length || !task.writeBudget) {
    throw new Error(
      `Write task "${task.title}" has no explicit capabilities or budget. No worker was started.`,
    );
  }
  return {
    runId: dispatchId,
    attempt,
    plan: {
      schemaVersion: 1,
      objective: plan.objective,
      subtasks: [
        {
          id: task.id,
          objective,
          context,
          acceptanceCriteria: criteria,
          dependencies: [],
          requiredReadCapabilities: [...READ_CAPABILITIES],
          kind: "write",
          writeCapabilities: [...task.writeCapabilities],
          risk: task.risk ?? "normal",
          budget: {
            contextTokens: task.writeBudget.contextTokens,
            toolCalls: task.writeBudget.toolCalls,
            timeSeconds: task.writeBudget.timeSeconds,
            ...(task.writeBudget.costUsd !== undefined
              ? { costUsd: task.writeBudget.costUsd }
              : {}),
          },
          status: "pending",
          mode: "write",
        },
      ],
    },
  };
}

export interface PlanWriteDispatchState {
  parentFound: boolean;
  parentWorkerFound: boolean;
  parentWorkerStatus?: string;
  parentWorkerRunId?: string;
  childRunStarted: boolean;
  childWorkerStatus?: string;
  childApplyState?: string;
  recoveredWorktree?: {
    state: string;
    applyApplicable: boolean;
    applyBlockedReason?: string;
  };
  applyOutcome?: PlanTaskWriteApplyState;
  snapshotNeeded: boolean;
}

export async function inspectPlanWriteDispatch(
  ideMessenger: IIdeMessenger,
  dispatchId: string,
  taskId: string,
  childRunId: string,
): Promise<PlanWriteDispatchState> {
  const [response, recoveredResponse] = await Promise.all([
    ideMessenger.request("subagents/workerEvents", { afterSeq: 0 }),
    ideMessenger.request("subagents/recoveredWriteRuns", {}),
  ]);
  if (response.status !== "success") {
    throw new Error(
      response.status === "error"
        ? response.error
        : "Unable to inspect the worker journal.",
    );
  }
  if (recoveredResponse.status !== "success") {
    throw new Error(
      recoveredResponse.status === "error"
        ? recoveredResponse.error
        : "Unable to inspect recovered write worktrees.",
    );
  }
  const content = response.content;
  const parentRun = content.snapshot?.runs.find(
    (run) => run.runId === dispatchId,
  );
  const parentWorker = parentRun?.workers.find(
    (worker) => worker.workerId === taskId,
  );
  const childRun = content.snapshot?.runs.find(
    (run) => run.runId === childRunId,
  );
  const childWorker = childRun?.workers[0];
  const recovered = recoveredResponse.content.runs.find(
    (run) => run.runId === childRunId,
  );
  const parentStateEvents = content.events
    .filter(
      (event) =>
        event.runId === dispatchId &&
        event.type === "worker_state" &&
        Array.isArray(event.payload.workers),
    )
    .sort((a, b) => a.seq - b.seq);
  const latestParentWorkers = parentStateEvents.at(-1)?.payload.workers as
    { workerId?: string; runId?: string }[] | undefined;
  const parentWorkerRunId = latestParentWorkers?.find(
    (worker) => worker.workerId === taskId,
  )?.runId;
  const childEvents = content.events.filter(
    (event) => event.runId === childRunId,
  );
  const outcomes = childEvents
    .filter((event) => event.type === "apply_outcome")
    .sort((a, b) => a.seq - b.seq);
  const outcome = outcomes[outcomes.length - 1]?.payload.outcome;
  const validOutcome =
    outcome === "applied" ||
    outcome === "rejected" ||
    outcome === "abandoned" ||
    outcome === "conflict"
      ? outcome
      : undefined;
  return {
    parentFound: !!parentRun,
    parentWorkerFound: !!parentWorker,
    parentWorkerStatus: parentWorker?.status,
    parentWorkerRunId,
    childRunStarted:
      !!childRun ||
      !!recovered ||
      childEvents.length > 0 ||
      !!parentWorkerRunId,
    childWorkerStatus: childWorker?.status,
    childApplyState: childWorker?.applyState,
    recoveredWorktree: recovered
      ? {
          state: recovered.state,
          applyApplicable: recovered.applyApplicable,
          applyBlockedReason: recovered.applyBlockedReason,
        }
      : undefined,
    applyOutcome: validOutcome,
    snapshotNeeded: content.snapshotNeeded,
  };
}

export type PlanWriteApplyWaitResult =
  | { kind: "applied"; state: PlanWriteDispatchState }
  | { kind: "rejected" | "abandoned"; state: PlanWriteDispatchState }
  | { kind: "blocked"; reason: string; state?: PlanWriteDispatchState }
  | { kind: "stopped" };

export async function waitForPlanWriteApplyOutcome(
  ideMessenger: IIdeMessenger,
  dispatchId: string,
  taskId: string,
  childRunId: string,
  isCurrent: () => boolean,
  onConflict?: (state: PlanWriteDispatchState) => void,
): Promise<PlanWriteApplyWaitResult> {
  let consecutiveErrors = 0;
  let conflictNotified = false;
  while (isCurrent()) {
    let state: PlanWriteDispatchState;
    try {
      state = await inspectPlanWriteDispatch(
        ideMessenger,
        dispatchId,
        taskId,
        childRunId,
      );
      consecutiveErrors = 0;
    } catch (error) {
      consecutiveErrors++;
      if (consecutiveErrors >= 5) {
        return {
          kind: "blocked",
          reason:
            "The worker journal could not be read after five attempts. Apply state is unknown, so this Plan task remains incomplete and no later tasks will start.",
        };
      }
      await sleep(1000);
      continue;
    }
    if (state.applyOutcome === "applied") {
      return { kind: "applied", state };
    }
    if (
      state.applyOutcome === "rejected" ||
      state.applyOutcome === "abandoned"
    ) {
      return { kind: state.applyOutcome, state };
    }
    if (state.applyOutcome === "conflict" && !conflictNotified) {
      conflictNotified = true;
      onConflict?.(state);
    }
    if (state.snapshotNeeded && !state.applyOutcome) {
      return {
        kind: "blocked",
        state,
        reason:
          "The worker journal was compacted before an Apply outcome could be verified. Inspect the recovered write run manually; no dependent Plan task was started.",
      };
    }
    if (
      state.childWorkerStatus === "completed" &&
      state.childApplyState === "none" &&
      !state.recoveredWorktree
    ) {
      return {
        kind: "blocked",
        state,
        reason:
          "The Phase B worker finished without a reviewable diff. A completed worker without an Apply event is not treated as an applied Plan task.",
      };
    }
    if (
      (state.childWorkerStatus === "failed" ||
        state.childWorkerStatus === "cancelled" ||
        state.childWorkerStatus === "interrupted") &&
      !state.recoveredWorktree
    ) {
      return {
        kind: "blocked",
        state,
        reason:
          "The Phase B child worker failed or was interrupted without a recoverable worktree diff.",
      };
    }
    await sleep(1000);
  }
  return { kind: "stopped" };
}

export interface PlanWriteToolResult {
  runId?: string;
  status?: string;
  notice?: string;
  result?: string;
}

export function parsePlanWriteToolResult(
  output: Array<{ content?: string }> | undefined,
): PlanWriteToolResult | undefined {
  for (const item of output ?? []) {
    if (typeof item.content !== "string") continue;
    try {
      const parsed = JSON.parse(item.content);
      if (
        parsed &&
        typeof parsed === "object" &&
        parsed.mode === "write-plan"
      ) {
        return {
          runId: typeof parsed.runId === "string" ? parsed.runId : undefined,
          status: typeof parsed.status === "string" ? parsed.status : undefined,
          notice: typeof parsed.notice === "string" ? parsed.notice : undefined,
          result:
            typeof parsed.records?.[0]?.blocker === "string"
              ? parsed.records[0].blocker
              : undefined,
        };
      }
    } catch {
      // Ignore unrelated tool output items.
    }
  }
  return undefined;
}

export function formatValidationForImplementation(plan: PlanDocument): string {
  const changedFiles = [...new Set(plan.tasks.flatMap((task) => task.files))];
  return [
    "Fresh context for final plan validation only. Planning and task transcripts are intentionally not included. Validate the original plan against the actual integrated implementation, not against summaries.",
    ...(plan.originalRequest?.trim()
      ? [
          "",
          `Original user request (verbatim, historical context; product constraints still apply, planning-only instructions do not):\n${plan.originalRequest.trim()}`,
        ]
      : []),
    "",
    `Original plan objective: ${plan.objective}`,
    `Original plan constraints: ${plan.summary}`,
    ...(plan.risks.length
      ? ["", "Risks and constraints:", ...plan.risks.map((risk) => `- ${risk}`)]
      : []),
    ...(plan.decisions?.length
      ? [
          "",
          "Architectural decisions:",
          ...plan.decisions.map((decision) => `- ${decision}`),
        ]
      : []),
    "",
    "Tasks, acceptance criteria and concise results:",
    ...plan.tasks.flatMap((task) => [
      `- ${task.title} (${task.id}): ${task.status}${task.result ? `, result: ${task.result}` : ""}`,
      ...(task.acceptanceCriteria?.length
        ? task.acceptanceCriteria.map(
            (criterion) => `  Acceptance: ${criterion}`,
          )
        : ["  Acceptance: no explicit criteria recorded"]),
      ...(task.files.length
        ? [`  Files and interfaces: ${task.files.join(", ")}`]
        : []),
      ...(task.check
        ? [
            `  Verification check: \`${task.check.command}\` (expected exit code ${task.check.exitCode})${task.checkResult ? `, passed: ${task.checkResult.passed}` : ""}`,
          ]
        : []),
      ...(task.dependencies?.length
        ? [`  Dependencies: ${task.dependencies.join(", ")}`]
        : []),
    ]),
    ...(changedFiles.length
      ? ["", `Changed files to inspect: ${changedFiles.join(", ")}`]
      : []),
    ...(plan.testStrategy.length
      ? [
          "",
          "Validation strategy:",
          ...plan.testStrategy.map((test) => `- ${test}`),
        ]
      : []),
    "",
    "Inspect the actual aggregate repository diff before judging: run `git status --short` and `git diff` (plus `git diff --cached` when staged changes exist), read the changed files and cross-task interfaces, and check for regressions and integration gaps between tasks. Do not trust task summaries alone and do not ask for previous transcripts.",
    "Run appropriate integration tests, typechecks, and builds, and report verification results per acceptance criterion.",
    "Only if the whole original plan is fulfilled, call update_plan with plan_status completed. Otherwise leave it in progress and report the defect as a focused follow-up task.",
  ].join("\n");
}

/**
 * Concurrency guard scoped to the PLAN.md artifact: workspace plus plan
 * id. The same plan id in an independent workspace has its own PLAN.md
 * and must not block, while sessions in the same workspace share that
 * file, so a duplicate run there is still blocked. Without a workspace
 * there is no shared file, so the scope falls back to the session.
 */
const runningPlans = new Set<string>();

function runningPlanKey(session: {
  id: string;
  workspaceDirectory: string;
  plan?: PlanDocument;
}): string | undefined {
  if (!session.plan) return undefined;
  const scope = session.workspaceDirectory || `session:${session.id}`;
  return `${scope}\n${session.plan.id}`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function pendingToolCalls(history: RootState["session"]["history"]) {
  return history
    .filter((item) => !item.displayOnly)
    .flatMap((item) => item.toolCallStates ?? [])
    .filter((call) =>
      ["generating", "generated", "calling"].includes(call.status),
    );
}

async function waitThroughApprovalPause(
  ownsSession: () => boolean,
  getState: () => RootState,
): Promise<void> {
  // A tool approval pause ends the stream dispatch while the run is
  // still alive: isStreaming clears but the tool call stays generated.
  // Only enter the wait when such a pending call exists, then wait for
  // approval, the tool, and its continuation stream to settle.
  if (pendingToolCalls(getState().session.history).length === 0) return;
  for (;;) {
    while (
      ownsSession() &&
      (getState().session.isStreaming ||
        pendingToolCalls(getState().session.history).length > 0)
    ) {
      await sleep(250);
    }
    if (!ownsSession()) return;
    await sleep(500);
    if (
      !getState().session.isStreaming &&
      pendingToolCalls(getState().session.history).length === 0
    ) {
      return;
    }
  }
}

function taskStopCause(
  history: RootState["session"]["history"],
  outcome: PlanTask | undefined,
  streamError: unknown,
): string {
  if (streamError) {
    return `model or stream error: ${streamError instanceof Error ? streamError.message : String(streamError)}`;
  }
  if (outcome?.status === "blocked") {
    return `task marked blocked${outcome.result ? `: ${outcome.result}` : ""}`;
  }
  if (outcome?.checkResult && !outcome.checkResult.passed) {
    return `verification check failed ${outcome.checkResult.failedAttempts} time(s)`;
  }
  const calls = history
    .filter((item) => !item.displayOnly)
    .flatMap((item) => item.toolCallStates ?? []);
  const denied = calls.filter((call) => call.status === "canceled");
  if (denied.length) {
    return `tool approval denied or canceled: ${denied.map((call) => call.toolCall.function.name).join(", ")}`;
  }
  const errored = calls.filter((call) => call.status === "errored");
  if (errored.length) {
    return `tool call failed: ${errored.map((call) => call.toolCall.function.name).join(", ")}`;
  }
  if (!calls.length)
    return "model made no tool call and did not mark the task completed";
  return "model ended the turn without marking the task completed with update_plan";
}

/**
 * Plan to Act handoff, per task: PLAN.md is parsed back from disk so user
 * edits win, each unfinished task runs in its own fresh session in the
 * same tab with only its task packet in context, checkboxes are
 * rewritten after each task, and a task that is not completed stops the
 * sequence.
 *
 * Session ownership: the initiating session id is verified after every
 * asynchronous operation and before every Redux mutation or session
 * save. If the user switched tabs, this run stops without applying one
 * session's plan or state into another session.
 */
async function runPlanImplementation(
  dispatch: AppThunkDispatch,
  getState: () => RootState,
  extra: ThunkExtrasType,
) {
  const planning = getState().session;
  if (!planning.plan) return;
  const owns = (sessionId: string) => getState().session.id === sessionId;
  const fromFile = await readPlanMarkdown(
    extra.ideMessenger,
    planning.plan,
    planning.workspaceDirectory,
  );
  if (!owns(planning.id)) return;
  const reviewed = fromFile ?? planning.plan;
  const markdownWarnings = reviewed.markdownWarnings ?? [];
  const warningDetails = markdownWarnings.length
    ? markdownWarnings.join("\n")
    : undefined;
  if (warningDetails) {
    dispatch(
      setUserNotice({
        message:
          "PLAN.md metadata was missing and was restored from the structured plan.",
        details: warningDetails,
        level: "warning",
      }),
    );
  }
  const allAlreadyCompleted =
    reviewed.tasks.length > 0 &&
    reviewed.tasks.every(
      (task) => task.status === "completed" && task.execution !== "write",
    );
  const now = Date.now();
  let plan: PlanDocument = {
    ...reviewed,
    // Plans created before the request was captured on the plan, or
    // whose PLAN.md predates the Original request section, recover it
    // from the planning history here. A task packet on resume is never
    // mistaken for the request (see originalRequestFromHistory).
    originalRequest:
      reviewed.originalRequest ??
      originalRequestFromHistory(planning.history, planning.mode === "plan"),
    status: allAlreadyCompleted ? "completed" : "approved",
    approvedAt: now,
    updatedAt: now,
  };
  const markdownPath = await writePlanMarkdown(
    extra.ideMessenger,
    plan,
    planning.workspaceDirectory,
  );
  if (!owns(planning.id)) return;
  plan = { ...plan, markdownPath };
  const baseline = allAlreadyCompleted
    ? undefined
    : await snapshotPlanWorkspace(extra.ideMessenger, plan.tasks);
  if (!owns(planning.id)) return;
  const firstTaskSessionId = uuidv4();
  if (!allAlreadyCompleted) {
    plan = { ...plan, implementationSessionId: firstTaskSessionId };
  }
  if (!owns(planning.id)) return;
  dispatch(setPlan(plan));
  if (!owns(planning.id)) return;
  try {
    await dispatch(
      saveCurrentSession({ openNewSession: false, generateTitle: true }),
    ).unwrap();
  } catch (error) {
    if (owns(planning.id)) {
      dispatch(setPlan(planning.plan));
    }
    throw error;
  }
  if (!owns(planning.id)) return;
  if (allAlreadyCompleted) {
    dispatch(
      setUserNotice({
        message: `Plan already completed: all ${plan.tasks.length} task(s) were already completed, so no task or validation session was started. PLAN.md holds the final checkboxes.`,
        details: warningDetails,
      }),
    );
    return;
  }
  const implementationModel = getState().config.config.ui?.implementationModel;

  let visibleHistory = planning.history.map((item) => ({
    ...item,
    displayOnly: true,
  }));
  let firstTask = true;
  let lastTaskSessionId = planning.id;
  let expectedSessionId = planning.id;
  const persistTaskState = async (
    taskId: string,
    status: PlanTask["status"],
    result: string,
    applyState: PlanTaskWriteApplyState,
  ): Promise<boolean> => {
    if (!owns(expectedSessionId)) return false;
    const currentPlan = getState().session.plan ?? plan;
    plan = {
      ...currentPlan,
      status: "in_progress",
      updatedAt: Date.now(),
      tasks: currentPlan.tasks.map((candidate) =>
        candidate.id === taskId
          ? {
              ...candidate,
              status,
              result,
              ...(candidate.execution === "write"
                ? { writeApplyState: applyState }
                : {}),
            }
          : candidate,
      ),
    };
    await writePlanMarkdown(
      extra.ideMessenger,
      plan,
      planning.workspaceDirectory,
    );
    if (!owns(expectedSessionId)) return false;
    dispatch(setPlan(plan));
    await dispatch(
      saveCurrentSession({ openNewSession: false, generateTitle: false }),
    ).unwrap();
    return owns(expectedSessionId);
  };

  for (let index = 0; index < plan.tasks.length; index++) {
    const task = plan.tasks[index];
    if (!owns(expectedSessionId)) return;
    if (task.execution === "write" && task.status === "completed") {
      const expectedDispatchId = task.writeDispatchId;
      if (!expectedDispatchId) {
        const reason = `Write task "${task.title}" is checked completed in PLAN.md but has no Phase B dispatch identity. It remains unverified; no later task was started.`;
        await persistTaskState(
          task.id,
          "blocked",
          reason,
          task.writeApplyState ?? "pending",
        );
        dispatch(
          setUserNotice({
            level: "error",
            message: reason,
          }),
        );
        return;
      }
      const expectedChildRunId = phaseBWriteWorkerRunId(
        expectedDispatchId,
        task.id,
      );
      try {
        const evidence = await inspectPlanWriteDispatch(
          extra.ideMessenger,
          expectedDispatchId,
          task.id,
          expectedChildRunId,
        );
        if (evidence.applyOutcome !== "applied") {
          const reason =
            evidence.applyOutcome === "rejected" ||
            evidence.applyOutcome === "abandoned"
              ? `The existing Phase B diff was ${evidence.applyOutcome}; it was not applied.`
              : evidence.applyOutcome === "conflict"
                ? "The Phase B Apply attempt has an unresolved conflict."
                : "No durable Apply outcome exists for this write task.";
          const message = `Write task "${task.title}" cannot be marked completed. ${reason} No later task was started.`;
          await persistTaskState(
            task.id,
            "blocked",
            message,
            evidence.applyOutcome ?? task.writeApplyState ?? "pending",
          );
          dispatch(
            setUserNotice({
              level: "error",
              message,
              details: `Dispatch: ${expectedDispatchId}\nChild run: ${expectedChildRunId}`,
            }),
          );
          return;
        }
      } catch (error) {
        const message = `Unable to verify the Apply outcome for write task "${task.title}". It remains incomplete and no later task was started.`;
        await persistTaskState(
          task.id,
          "blocked",
          message,
          task.writeApplyState ?? "pending",
        );
        dispatch(
          setUserNotice({
            level: "error",
            message,
            details: error instanceof Error ? error.message : String(error),
          }),
        );
        return;
      }
    }
    if (task.status === "completed") continue;
    if (!owns(expectedSessionId)) return;
    const unmet = (task.dependencies ?? []).filter(
      (dependency) =>
        plan.tasks.find((candidate) => candidate.id === dependency)?.status !==
        "completed",
    );
    if (unmet.length) {
      dispatch(
        setUserNotice({
          message: `Plan stopped at task ${index + 1} of ${plan.tasks.length}: "${task.title}" waits for unfinished dependencies. Later tasks were not started.`,
          details: [
            `Unfinished dependencies: ${unmet.join(", ")}`,
            warningDetails,
          ]
            .filter(Boolean)
            .join("\n"),
        }),
      );
      return;
    }
    if (task.execution === "research") {
      const phaseAEnabled =
        getState().config.config.experimental?.enableSubagentsPhaseA === true;
      const researchToolConfigured = (
        getState().config.config.tools ?? []
      ).some(
        (tool) => tool.function.name === BuiltInToolNames.DelegateResearch,
      );
      const researchToolActive = selectActiveTools(getState()).some(
        (tool) => tool.function.name === BuiltInToolNames.DelegateResearch,
      );
      const workerToolAvailable =
        phaseAEnabled && researchToolConfigured && researchToolActive;
      if (!workerToolAvailable) {
        const reason = !phaseAEnabled
          ? "Read-only research workers are disabled in orchestration settings."
          : !researchToolConfigured
            ? "The Delegate Research tool is not configured."
            : "Delegate Research is disabled by the active tool or tool-group policy.";
        const message = `Plan stopped at research task ${index + 1} of ${plan.tasks.length}: "${task.title}" was not dispatched. ${reason} Enable the required capability and resume the Plan. No single-agent fallback was started because its tool surface cannot be guaranteed to match the worker allowlist.`;
        const persisted = await persistTaskState(
          task.id,
          "blocked",
          message,
          "pending",
        );
        if (!persisted) return;
        dispatch(
          setUserNotice({
            kind: "plan-failure",
            title: `Plan stopped at research task ${index + 1} of ${plan.tasks.length}`,
            progressDone: plan.tasks.filter(
              (entry) => entry.status === "completed",
            ).length,
            progressTotal: plan.tasks.length,
            message,
            details: "No research worker or single-agent fallback was started.",
            level: "error",
          }),
        );
        return;
      }
      const parallelResearchEnabled =
        workerToolAvailable &&
        getState().config.config.experimental?.enableDecompositionPlanning ===
          true &&
        getState().config.config.experimental?.enableParallelReadOnlyWorkers ===
          true;
      const batch = readyResearchBatch(
        plan,
        index,
        parallelResearchEnabled ? DECOMPOSITION_CAPS.maxTasks : 1,
      );
      const tasksToRun = batch.length ? batch : [task];
      const taskSessionId = firstTask ? firstTaskSessionId : uuidv4();
      firstTask = false;
      lastTaskSessionId = taskSessionId;

      const researchPackets = tasksToRun.map((candidate) => {
        const candidateIndex = plan.tasks.findIndex(
          (entry) => entry.id === candidate.id,
        );
        const packet = buildResearchTaskPacket(
          plan,
          candidate,
          Math.max(0, candidateIndex),
        );
        return {
          candidate,
          packet,
          contextBudget: measurePlanTaskContext(
            plan,
            candidate,
            Math.max(0, candidateIndex),
            taskSessionId,
            packet.prompt,
            packet.truncatedSections,
          ),
        };
      });
      plan = {
        ...plan,
        tasks: plan.tasks.map((candidate) => {
          const dispatch = researchPackets.find(
            (entry) => entry.candidate.id === candidate.id,
          );
          return dispatch
            ? {
                ...candidate,
                status: "in_progress" as const,
                attempts: (candidate.attempts ?? 0) + 1,
                contextBudget: dispatch.contextBudget,
              }
            : candidate;
        }),
      };
      if (!owns(expectedSessionId)) return;
      await writePlanMarkdown(
        extra.ideMessenger,
        plan,
        planning.workspaceDirectory,
      );
      if (!owns(expectedSessionId)) return;

      const taskPlan: PlanDocument = {
        ...plan,
        status: "in_progress",
        planningSessionId: planning.id,
        implementationSessionId: taskSessionId,
        currentTaskId: tasksToRun[0].id,
        checkBaseline: baseline?.snapshot,
      };
      dispatch(
        newSession({
          sessionId: taskSessionId,
          title: planning.title,
          workspaceDirectory: planning.workspaceDirectory,
          history: visibleHistory,
          mode: "plan",
          workspaceState: baseline?.state,
          plan: taskPlan,
        }),
      );
      if (!owns(taskSessionId)) return;
      if (implementationModel) {
        await dispatch(selectChatModelForProfile(implementationModel)).unwrap();
        if (!owns(taskSessionId)) return;
      }

      let streamError: unknown;
      try {
        const directToolCall = {
          name: BuiltInToolNames.DelegateResearch,
          arguments: JSON.stringify(
            buildResearchDispatchArguments(plan, tasksToRun),
          ),
          internalOptions: { waitForCompletion: true },
        };
        await dispatch(
          streamResponseThunk({
            editorState: {
              type: "doc",
              content: [
                textParagraph(
                  `Dispatching ${tasksToRun.length} approved read-only research task(s) through the worker fleet.`,
                ),
              ],
            },
            modifiers: {},
            hiddenFromDisplay: true,
            directToolCall,
            suppressToolContinuation: true,
          }),
        ).unwrap();
      } catch (error) {
        streamError = error;
        const reason = `The research dispatch did not settle: ${error instanceof Error ? error.message : String(error)}. No worker result will be treated as complete.`;
        const unfinishedCalls = getState()
          .session.history.filter((item) => !item.displayOnly)
          .flatMap((item) => item.toolCallStates ?? [])
          .filter(
            (call) =>
              call.toolCall.function.name ===
                BuiltInToolNames.DelegateResearch &&
              ["generating", "generated", "calling"].includes(call.status),
          );
        for (const call of unfinishedCalls) {
          dispatch(
            errorToolCall({
              toolCallId: call.toolCallId,
              output: [
                {
                  icon: "problems",
                  name: "Research dispatch failed",
                  description: "Worker result unavailable",
                  content: reason,
                  hidden: false,
                },
              ],
            }),
          );
        }
      }
      await waitThroughApprovalPause(() => owns(taskSessionId), getState);
      if (!owns(taskSessionId)) return;

      const after = getState().session;
      let researchFailed = !!streamError;
      let failureReason = streamError
        ? `research dispatch error: ${streamError instanceof Error ? streamError.message : String(streamError)}`
        : "";
      const updates = new Map<string, PlanResearchTaskOutcome>();

      if (workerToolAvailable && !streamError) {
        const calls = after.history
          .filter((item) => !item.displayOnly)
          .flatMap((item) => item.toolCallStates ?? []);
        const delegateCall = calls.findLast(
          (call) =>
            call.toolCall.function.name === BuiltInToolNames.DelegateResearch,
        );
        const snapshot = researchWorkerSnapshots(delegateCall);
        if (!delegateCall || delegateCall.status !== "done" || !snapshot) {
          researchFailed = true;
          failureReason = !delegateCall
            ? "The Delegate Research call was not created. No worker result is available."
            : delegateCall.status === "canceled"
              ? "The research dispatch was denied or cancelled. No worker result was accepted."
              : delegateCall.status === "errored"
                ? (delegateCall.output?.[0]?.content ??
                  "The research dispatch was denied or failed before producing worker results.")
                : delegateCall.status !== "done"
                  ? `The research dispatch ended with status "${delegateCall.status}" before workers settled.`
                  : (researchWorkerDispatchFallbackReason(delegateCall) ??
                    researchDispatchNotice(delegateCall) ??
                    "The research tool did not return a valid typed worker snapshot. No task was marked completed.");
        } else {
          if (
            snapshot.repairReplan?.blocked ||
            (snapshot.verificationOutcome !== undefined &&
              snapshot.verificationOutcome !== "PASS")
          ) {
            researchFailed = true;
            failureReason =
              snapshot.repairReplan?.decisionReason ??
              snapshot.repairReplan?.blocked?.nextAction ??
              `Research run verification is ${snapshot.verificationOutcome}.`;
          }
          for (const [taskId, outcome] of mapPlanResearchWorkerResults(
            tasksToRun,
            snapshot,
          )) {
            updates.set(taskId, outcome);
            if (outcome.status !== "completed") {
              researchFailed = true;
              failureReason ||= outcome.result;
            }
          }
        }
      }

      if (researchFailed) {
        for (const candidate of tasksToRun) {
          if (!updates.has(candidate.id)) {
            updates.set(candidate.id, {
              status: "blocked",
              result:
                failureReason ||
                "The research dispatch did not settle with a verifiable worker result.",
            });
          }
        }
      }

      plan = {
        ...(after.plan ?? taskPlan),
        tasks: (after.plan ?? taskPlan).tasks.map((candidate) => {
          const update = updates.get(candidate.id);
          return update
            ? {
                ...candidate,
                status: update.status,
                result: update.result,
                ...(update.researchResult
                  ? { researchResult: update.researchResult }
                  : {}),
              }
            : candidate;
        }),
        status: "in_progress",
        currentTaskId: undefined,
        updatedAt: Date.now(),
      };
      try {
        if (!owns(taskSessionId)) return;
        await writePlanMarkdown(
          extra.ideMessenger,
          plan,
          planning.workspaceDirectory,
        );
      } catch (error) {
        dispatch(
          setPlan({
            ...plan,
            status: "in_progress",
            tasks: plan.tasks.map((candidate) =>
              tasksToRun.some((entry) => entry.id === candidate.id)
                ? { ...candidate, status: "in_progress" as const }
                : candidate,
            ),
          }),
        );
        dispatch(
          setUserNotice({
            message:
              "Research finished but PLAN.md progress could not be saved. The tasks remain in progress and will not be reported as completed.",
            details: error instanceof Error ? error.message : String(error),
            level: "error",
          }),
        );
        return;
      }
      if (!owns(taskSessionId)) return;
      dispatch(setPlan(plan));
      await dispatch(
        saveCurrentSession({ openNewSession: false, generateTitle: false }),
      ).unwrap();
      if (!owns(taskSessionId)) return;
      expectedSessionId = taskSessionId;
      visibleHistory = getState().session.history.map((item) => ({
        ...item,
        displayOnly: true,
      }));

      if (researchFailed) {
        dispatch(
          setUserNotice({
            kind: "plan-failure",
            title: `Plan stopped at research task ${index + 1} of ${plan.tasks.length}`,
            progressDone: plan.tasks.filter(
              (entry) => entry.status === "completed",
            ).length,
            progressTotal: plan.tasks.length,
            message:
              "At least one research task was blocked or failed. Later tasks were not started.",
            details: failureReason || warningDetails,
          }),
        );
        return;
      }
      index += tasksToRun.length - 1;
      continue;
    }

    if (task.execution === "write") {
      const proposedDispatchId =
        task.writeDispatchId ??
        planWriteDispatchId(plan, task, Math.max(1, (task.attempts ?? 0) + 1));
      const childRunId = phaseBWriteWorkerRunId(proposedDispatchId, task.id);
      const explicitReset =
        !!task.writeDispatchId &&
        !!task.writeWorkerRunId &&
        task.writeWorkerRunId !== childRunId;
      const attempt = explicitReset
        ? Math.max(1, (task.attempts ?? 0) + 1)
        : task.writeDispatchId
          ? Math.max(1, task.attempts ?? 1)
          : Math.max(1, (task.attempts ?? 0) + 1);
      const dispatchId = proposedDispatchId;

      const persistWritePlan = async (
        nextPlan: PlanDocument,
      ): Promise<boolean> => {
        if (!owns(expectedSessionId)) return false;
        plan = {
          ...nextPlan,
          status: "in_progress",
          currentTaskId: task.id,
          updatedAt: Date.now(),
        };
        await writePlanMarkdown(
          extra.ideMessenger,
          plan,
          planning.workspaceDirectory,
        );
        if (!owns(expectedSessionId)) return false;
        dispatch(setPlan(plan));
        await dispatch(
          saveCurrentSession({ openNewSession: false, generateTitle: false }),
        ).unwrap();
        if (!owns(expectedSessionId)) return false;
        visibleHistory = getState().session.history.map((item) => ({
          ...item,
          displayOnly: true,
        }));
        return true;
      };

      const updateWriteTask = async (update: {
        status: PlanTask["status"];
        result: string;
        applyState: PlanTaskWriteApplyState;
      }): Promise<boolean> => {
        const currentPlan = getState().session.plan ?? plan;
        return persistWritePlan({
          ...currentPlan,
          tasks: currentPlan.tasks.map((candidate) =>
            candidate.id === task.id
              ? {
                  ...candidate,
                  status: update.status,
                  result: update.result,
                  writeDispatchId: dispatchId,
                  writeWorkerRunId: childRunId,
                  writeApplyState: update.applyState,
                }
              : candidate,
          ),
        });
      };

      let evidence: PlanWriteDispatchState;
      try {
        evidence = await inspectPlanWriteDispatch(
          extra.ideMessenger,
          dispatchId,
          task.id,
          childRunId,
        );
      } catch (error) {
        await updateWriteTask({
          status: "in_progress",
          result:
            "The write dispatch identity is saved in PLAN.md, but the worker journal and recovered-worktree registry could not be inspected. No new writer was started because an existing child could not be ruled out.",
          applyState: task.writeApplyState ?? "pending",
        });
        dispatch(
          setUserNotice({
            kind: "plan-failure",
            title: `Plan paused at write task ${index + 1} of ${plan.tasks.length}`,
            progressDone: plan.tasks.filter(
              (entry) => entry.status === "completed",
            ).length,
            progressTotal: plan.tasks.length,
            message:
              "The Phase B journal is unavailable. The task remains resumable and later tasks were not started.",
            details: error instanceof Error ? error.message : String(error),
          }),
        );
        return;
      }

      if (
        evidence.parentWorkerRunId &&
        evidence.parentWorkerRunId !== childRunId
      ) {
        const reason = `The parent journal points to child run ${evidence.parentWorkerRunId}, but this Plan task expects ${childRunId}. No worker was started because the existing identity does not match.`;
        await updateWriteTask({
          status: "blocked",
          result: reason,
          applyState: task.writeApplyState ?? "pending",
        });
        dispatch(
          setUserNotice({
            kind: "plan-failure",
            title: `Plan stopped at write task ${index + 1} of ${plan.tasks.length}`,
            progressDone: plan.tasks.filter(
              (entry) => entry.status === "completed",
            ).length,
            progressTotal: plan.tasks.length,
            message: reason,
            details:
              "Resolve the existing journal/worktree identity before editing writeDispatchId for a new attempt.",
          }),
        );
        return;
      }

      if (evidence.applyOutcome === "applied") {
        await updateWriteTask({
          status: "completed",
          result: `The isolated Phase B diff for "${task.title}" was explicitly applied by the user. Child run ${childRunId} has a durable applied outcome.`,
          applyState: "applied",
        });
        if (!owns(expectedSessionId)) return;
        continue;
      }
      if (
        evidence.applyOutcome === "rejected" ||
        evidence.applyOutcome === "abandoned"
      ) {
        await updateWriteTask({
          status: "blocked",
          result:
            evidence.applyOutcome === "rejected"
              ? "The user rejected the isolated Phase B diff. No changes were applied to the main workspace."
              : "The user abandoned the isolated Phase B write run. No changes were applied to the main workspace.",
          applyState: evidence.applyOutcome,
        });
        dispatch(
          setUserNotice({
            kind: "plan-failure",
            title: `Plan stopped at write task ${index + 1} of ${plan.tasks.length}`,
            progressDone: plan.tasks.filter(
              (entry) => entry.status === "completed",
            ).length,
            progressTotal: plan.tasks.length,
            message:
              "The write diff was not applied. Dependent and later tasks were not started.",
            details: `Child worktree run: ${childRunId}`,
          }),
        );
        return;
      }

      if (evidence.snapshotNeeded && !evidence.applyOutcome) {
        await updateWriteTask({
          status: "in_progress",
          result:
            "The worker journal was compacted before the Apply outcome could be verified. The Plan task remains incomplete; inspect the recovered worktree manually.",
          applyState: "pending",
        });
        dispatch(
          setUserNotice({
            kind: "plan-failure",
            title: `Plan paused at write task ${index + 1} of ${plan.tasks.length}`,
            progressDone: plan.tasks.filter(
              (entry) => entry.status === "completed",
            ).length,
            progressTotal: plan.tasks.length,
            message:
              "The existing write run cannot be safely reconciled from the compacted journal. No replacement writer was started.",
            details: childRunId,
          }),
        );
        return;
      }

      if (evidence.parentFound && !evidence.childRunStarted) {
        await updateWriteTask({
          status: "blocked",
          result:
            "The existing parent write dispatch is recorded but has no recoverable child worktree. No duplicate writer was started. Edit writeDispatchId in PLAN.md to create a new explicit attempt.",
          applyState: "pending",
        });
        dispatch(
          setUserNotice({
            kind: "plan-failure",
            title: `Plan stopped at write task ${index + 1} of ${plan.tasks.length}`,
            progressDone: plan.tasks.filter(
              (entry) => entry.status === "completed",
            ).length,
            progressTotal: plan.tasks.length,
            message:
              "The previous Phase B dispatch did not leave a recoverable child worktree. No normal Agent fallback was used.",
            details:
              "Resolve any previous approval or worker state, then edit writeDispatchId in PLAN.md to authorize a new attempt.",
          }),
        );
        return;
      }

      const taskSessionId = firstTask ? firstTaskSessionId : uuidv4();
      firstTask = false;
      lastTaskSessionId = taskSessionId;
      const packet = formatWriteTaskForWorker(plan, task, index);
      const contextBudget = measurePlanTaskContext(
        plan,
        task,
        index,
        taskSessionId,
        packet,
      );
      plan = {
        ...plan,
        status: "in_progress",
        tasks: plan.tasks.map((candidate) =>
          candidate.id === task.id
            ? {
                ...candidate,
                status: "in_progress" as const,
                attempts: attempt,
                contextBudget,
                writeDispatchId: dispatchId,
                writeWorkerRunId: childRunId,
                writeApplyState: "pending" as const,
              }
            : candidate,
        ),
      };
      if (!owns(expectedSessionId)) return;
      await writePlanMarkdown(
        extra.ideMessenger,
        plan,
        planning.workspaceDirectory,
      );
      if (!owns(expectedSessionId)) return;

      const taskPlan: PlanDocument = {
        ...plan,
        status: "in_progress",
        planningSessionId: planning.id,
        implementationSessionId: taskSessionId,
        currentTaskId: task.id,
        checkBaseline: baseline?.snapshot,
      };
      dispatch(
        newSession({
          sessionId: taskSessionId,
          title: planning.title,
          workspaceDirectory: planning.workspaceDirectory,
          history: visibleHistory,
          mode: "agent",
          workspaceState: baseline?.state,
          plan: taskPlan,
        }),
      );
      if (!owns(taskSessionId)) return;
      dispatch(setPlan(taskPlan));
      expectedSessionId = taskSessionId;
      if (implementationModel) {
        await dispatch(selectChatModelForProfile(implementationModel)).unwrap();
        if (!owns(taskSessionId)) return;
      }

      const phaseBEnabled =
        getState().config.config.experimental?.enableSubagentsPhaseB === true;
      const decompositionEnabled =
        getState().config.config.experimental?.enableDecompositionPlanning ===
        true;
      const writeToolAvailable = (getState().config.config.tools ?? []).some(
        (tool) => tool.function.name === BuiltInToolNames.DelegateWrite,
      );
      if (
        !evidence.childRunStarted &&
        (!phaseBEnabled || !decompositionEnabled || !writeToolAvailable)
      ) {
        await updateWriteTask({
          status: "blocked",
          result:
            "Isolated Phase B write workers are disabled or unavailable. The task was not executed by the normal Agent path.",
          applyState: "pending",
        });
        dispatch(
          setUserNotice({
            kind: "plan-failure",
            title: `Plan stopped at write task ${index + 1} of ${plan.tasks.length}`,
            progressDone: plan.tasks.filter(
              (entry) => entry.status === "completed",
            ).length,
            progressTotal: plan.tasks.length,
            message:
              "This task requires isolated write-worker capability. Enable Phase B and task decomposition, then edit writeDispatchId in PLAN.md to retry. The normal Agent path was not used.",
            details:
              "Enable isolated write workers and task decomposition in Settings > Experimental.",
          }),
        );
        return;
      }

      if (!evidence.childRunStarted) {
        let dispatchError: unknown;
        try {
          await dispatch(
            streamResponseThunk({
              editorState: {
                type: "doc",
                content: [
                  textParagraph(
                    `Dispatching "${task.title}" to an isolated Phase B worktree. Plan execution pauses until you explicitly Apply or Reject its diff.`,
                  ),
                ],
              },
              modifiers: {},
              hiddenFromDisplay: true,
              directToolCall: {
                name: BuiltInToolNames.DelegateWrite,
                arguments: JSON.stringify(
                  buildPlanWriteDispatchArguments(
                    plan,
                    task,
                    index,
                    dispatchId,
                    attempt,
                  ),
                ),
              },
              suppressToolContinuation: true,
            }),
          ).unwrap();
        } catch (error) {
          dispatchError = error;
        }
        await waitThroughApprovalPause(() => owns(taskSessionId), getState);
        if (!owns(taskSessionId)) return;

        const calls = getState()
          .session.history.filter((item) => !item.displayOnly)
          .flatMap((item) => item.toolCallStates ?? []);
        const latestCall = calls.findLast(
          (call) =>
            call.toolCall.function.name === BuiltInToolNames.DelegateWrite,
        );
        const toolResult = parsePlanWriteToolResult(latestCall?.output);
        try {
          evidence = await inspectPlanWriteDispatch(
            extra.ideMessenger,
            dispatchId,
            task.id,
            childRunId,
          );
        } catch (error) {
          await updateWriteTask({
            status: "in_progress",
            result:
              "delegate_write returned but the worker journal could not be read. The deterministic child id is persisted, so resume will inspect the same worktree and will not start a duplicate.",
            applyState: "pending",
          });
          dispatch(
            setUserNotice({
              kind: "plan-failure",
              title: `Plan paused at write task ${index + 1} of ${plan.tasks.length}`,
              progressDone: plan.tasks.filter(
                (entry) => entry.status === "completed",
              ).length,
              progressTotal: plan.tasks.length,
              message:
                "The write worker may have started, but its Apply state is unknown. The task remains incomplete.",
              details:
                toolResult?.notice ??
                toolResult?.result ??
                (dispatchError instanceof Error
                  ? dispatchError.message
                  : error instanceof Error
                    ? error.message
                    : "Unknown journal error."),
            }),
          );
          return;
        }

        if (!evidence.childRunStarted && !evidence.applyOutcome) {
          const reason =
            toolResult?.notice ??
            toolResult?.result ??
            (dispatchError instanceof Error
              ? dispatchError.message
              : "delegate_write did not return a child worker or recovered worktree.");
          await updateWriteTask({
            status: "blocked",
            result: `No Phase B child worktree was started. ${reason} No normal Agent fallback was used.`,
            applyState: "pending",
          });
          dispatch(
            setUserNotice({
              kind: "plan-failure",
              title: `Plan stopped at write task ${index + 1} of ${plan.tasks.length}`,
              progressDone: plan.tasks.filter(
                (entry) => entry.status === "completed",
              ).length,
              progressTotal: plan.tasks.length,
              message:
                "The isolated write worker did not start or return a recoverable worktree. Later tasks were not started.",
              details: reason,
            }),
          );
          return;
        }
      }

      const waitResult = await waitForPlanWriteApplyOutcome(
        extra.ideMessenger,
        dispatchId,
        task.id,
        childRunId,
        () => owns(taskSessionId),
        async (state) => {
          await updateWriteTask({
            status: "in_progress",
            result:
              "The Phase B Apply attempt reported a conflict. The Plan is paused while the existing worktree is resolved or rejected.",
            applyState: "conflict",
          });
          dispatch(
            setUserNotice({
              level: "warning",
              message: `Write task "${task.title}" has an Apply conflict. Resolve or reject the existing worktree; later tasks will not start until an applied outcome is journaled.`,
              details: state.recoveredWorktree?.applyBlockedReason,
            }),
          );
        },
      );
      if (waitResult.kind === "stopped") return;
      if (waitResult.kind === "applied") {
        await updateWriteTask({
          status: "completed",
          result: `The isolated Phase B diff was explicitly applied by the user. Child run ${childRunId} has a durable applied outcome.`,
          applyState: "applied",
        });
        if (!owns(taskSessionId)) return;
        expectedSessionId = taskSessionId;
        visibleHistory = getState().session.history.map((item) => ({
          ...item,
          displayOnly: true,
        }));
        continue;
      }
      if (waitResult.kind === "rejected" || waitResult.kind === "abandoned") {
        await updateWriteTask({
          status: "blocked",
          result:
            waitResult.kind === "rejected"
              ? "The user rejected the isolated Phase B diff. No changes were applied to the main workspace."
              : "The user abandoned the isolated Phase B write run. No changes were applied to the main workspace.",
          applyState: waitResult.kind,
        });
        dispatch(
          setUserNotice({
            kind: "plan-failure",
            title: `Plan stopped at write task ${index + 1} of ${plan.tasks.length}`,
            progressDone: plan.tasks.filter(
              (entry) => entry.status === "completed",
            ).length,
            progressTotal: plan.tasks.length,
            message:
              "The write diff was not applied. Dependent and later tasks were not started.",
            details: `Child worktree run: ${childRunId}`,
          }),
        );
        return;
      }

      if (waitResult.kind !== "blocked") return;
      await updateWriteTask({
        status: "in_progress",
        result: waitResult.reason,
        applyState: "pending",
      });
      dispatch(
        setUserNotice({
          kind: "plan-failure",
          title: `Plan paused at write task ${index + 1} of ${plan.tasks.length}`,
          progressDone: plan.tasks.filter(
            (entry) => entry.status === "completed",
          ).length,
          progressTotal: plan.tasks.length,
          message:
            "The write task cannot be marked complete because its Apply outcome is not verifiable. No later tasks were started.",
          details: waitResult.reason,
        }),
      );
      return;
    }

    const taskSessionId = firstTask ? firstTaskSessionId : uuidv4();
    firstTask = false;
    lastTaskSessionId = taskSessionId;
    const packet = formatTaskForImplementation(plan, task, index);
    const contextBudget = measurePlanTaskContext(
      plan,
      task,
      index,
      taskSessionId,
      packet,
    );
    plan = {
      ...plan,
      tasks: plan.tasks.map((candidate) =>
        candidate.id === task.id
          ? {
              ...candidate,
              attempts: (candidate.attempts ?? 0) + 1,
              contextBudget,
            }
          : candidate,
      ),
    };
    if (!owns(expectedSessionId)) return;
    await writePlanMarkdown(
      extra.ideMessenger,
      plan,
      planning.workspaceDirectory,
    );
    if (!owns(expectedSessionId)) return;
    const taskPlan: PlanDocument = {
      ...plan,
      status: "in_progress",
      planningSessionId: planning.id,
      implementationSessionId: taskSessionId,
      currentTaskId: task.id,
      checkBaseline: baseline?.snapshot,
    };
    dispatch(
      newSession({
        sessionId: taskSessionId,
        title: planning.title,
        workspaceDirectory: planning.workspaceDirectory,
        history: visibleHistory,
        mode: "agent",
        workspaceState: baseline?.state,
        plan: taskPlan,
      }),
    );
    if (!owns(taskSessionId)) return;
    if (implementationModel) {
      await dispatch(selectChatModelForProfile(implementationModel)).unwrap();
      if (!owns(taskSessionId)) return;
    }
    let streamError: unknown;
    const runTaskTurn = async (text: string) => {
      try {
        await dispatch(
          streamResponseThunk({
            editorState: {
              type: "doc",
              content: [textParagraph(text)],
            },
            modifiers: {},
            hiddenFromDisplay: true,
          }),
        ).unwrap();
      } catch (error) {
        streamError = error;
      }
      await waitThroughApprovalPause(() => owns(taskSessionId), getState);
    };
    await runTaskTurn(packet);
    if (!owns(taskSessionId)) return;
    const firstOutcome = getState().session.plan?.tasks.find(
      (candidate) => candidate.id === task.id,
    );
    if (
      !streamError &&
      firstOutcome?.status !== "completed" &&
      firstOutcome?.status !== "blocked"
    ) {
      const cause = taskStopCause(
        getState().session.history,
        firstOutcome,
        streamError,
      );
      await runTaskTurn(
        `Continue this same task now. It is not completed yet: ${cause}. Do not call create_plan. Use tools to finish exactly this task, verify the result, then mark only task_id ${task.id} completed with update_plan and a concise result. If truly impossible, mark it blocked with the exact reason.`,
      );
      if (!owns(taskSessionId)) return;
    }
    const after = getState().session;
    const outcomePlan = after.plan ?? taskPlan;
    const outcome = outcomePlan.tasks.find(
      (candidate) => candidate.id === task.id,
    );
    const allCompleted = outcomePlan.tasks.every(
      (candidate) => candidate.status === "completed",
    );
    plan = {
      ...outcomePlan,
      status: allCompleted ? "completed" : "in_progress",
      currentTaskId: undefined,
      updatedAt: Date.now(),
    };
    try {
      if (!owns(taskSessionId)) return;
      await writePlanMarkdown(
        extra.ideMessenger,
        plan,
        planning.workspaceDirectory,
      );
    } catch (error) {
      if (owns(taskSessionId)) {
        dispatch(
          setPlan({
            ...plan,
            status: "in_progress",
            tasks: plan.tasks.map((candidate) =>
              candidate.id === task.id
                ? { ...candidate, status: "in_progress" as const }
                : candidate,
            ),
          }),
        );
        dispatch(
          setUserNotice({
            message: `Plan stopped: task "${task.title}" progress could not be saved to PLAN.md, so it is not durably completed. Later tasks were not started.`,
            details: error instanceof Error ? error.message : String(error),
          }),
        );
      }
      return;
    }
    if (!owns(taskSessionId)) return;
    dispatch(setPlan(plan));
    if (!owns(taskSessionId)) return;
    await dispatch(
      saveCurrentSession({ openNewSession: false, generateTitle: false }),
    ).unwrap();
    if (!owns(taskSessionId)) return;
    expectedSessionId = taskSessionId;
    visibleHistory = getState().session.history.map((item) => ({
      ...item,
      displayOnly: true,
    }));
    if (streamError || outcome?.status !== "completed") {
      dispatch(
        setUserNotice({
          kind: "plan-failure",
          title: `Plan stopped at task ${index + 1} of ${plan.tasks.length}`,
          progressDone: plan.tasks.filter((t) => t.status === "completed")
            .length,
          progressTotal: plan.tasks.length,
          message: `"${task.title}" was not completed. Later tasks were not started.`,
          details: [
            `Cause: ${taskStopCause(getState().session.history, outcome, streamError)}. Fix the cause, then start implementation again to resume from PLAN.md. Completed tasks stay completed.`,
            warningDetails,
          ]
            .filter(Boolean)
            .join("\n"),
        }),
      );
      return;
    }
  }
  // Final validation in its own fresh session, same tab.
  if (!owns(lastTaskSessionId)) return;
  const validationSessionId = uuidv4();
  const validationPlan: PlanDocument = {
    ...plan,
    status: "in_progress",
    planningSessionId: planning.id,
    implementationSessionId: validationSessionId,
    validationSessionId,
    currentTaskId: undefined,
  };
  dispatch(
    newSession({
      sessionId: validationSessionId,
      title: planning.title,
      workspaceDirectory: planning.workspaceDirectory,
      history: visibleHistory,
      mode: "agent",
      workspaceState: baseline?.state,
      plan: validationPlan,
    }),
  );
  if (!owns(validationSessionId)) return;
  if (implementationModel) {
    await dispatch(selectChatModelForProfile(implementationModel)).unwrap();
    if (!owns(validationSessionId)) return;
  }
  let validationError: unknown;
  try {
    await dispatch(
      streamResponseThunk({
        editorState: {
          type: "doc",
          content: [
            textParagraph(formatValidationForImplementation(validationPlan)),
          ],
        },
        modifiers: {},
        hiddenFromDisplay: true,
      }),
    ).unwrap();
  } catch (error) {
    validationError = error;
  }
  await waitThroughApprovalPause(() => owns(validationSessionId), getState);
  if (!owns(validationSessionId)) return;
  const validatedPlan = getState().session.plan ?? validationPlan;
  const validated = !validationError && validatedPlan.status === "completed";
  plan = {
    ...validatedPlan,
    status: validated ? "completed" : "in_progress",
    currentTaskId: undefined,
    updatedAt: Date.now(),
  };
  try {
    if (!owns(validationSessionId)) return;
    await writePlanMarkdown(
      extra.ideMessenger,
      plan,
      planning.workspaceDirectory,
    );
  } catch (error) {
    if (owns(validationSessionId)) {
      dispatch(
        setUserNotice({
          message: "Plan validation finished but PLAN.md could not be saved.",
          details: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    return;
  }
  if (!owns(validationSessionId)) return;
  dispatch(setPlan(plan));
  if (!owns(validationSessionId)) return;
  await dispatch(
    saveCurrentSession({ openNewSession: false, generateTitle: false }),
  ).unwrap();
  if (!owns(validationSessionId)) return;
  dispatch(
    setUserNotice(
      validated
        ? {
            kind: "plan-success" as const,
            level: "info" as const,
            title: `Plan completed \u00b7 ${plan.tasks.length} of ${plan.tasks.length} tasks validated`,
            progressDone: plan.tasks.length,
            progressTotal: plan.tasks.length,
            message:
              "Each task ran in a fresh session, final validation passed. Final checkboxes are in PLAN.md.",
            details: warningDetails,
          }
        : {
            kind: "plan-failure" as const,
            title: "Plan validation did not pass",
            progressDone: plan.tasks.filter((t) => t.status === "completed")
              .length,
            progressTotal: plan.tasks.length,
            message:
              "Plan tasks are done but final validation did not approve completion. Fix the reported defect, then resume from PLAN.md.",
            details: warningDetails,
          },
    ),
  );
}

export const startPlanImplementation = createAsyncThunk<
  void,
  void,
  ThunkApiType
>(
  "session/startPlanImplementation",
  async (_, { dispatch, getState, extra }) => {
    const key = runningPlanKey(getState().session);
    try {
      await runPlanImplementation(dispatch, getState, extra);
    } finally {
      if (key) runningPlans.delete(key);
    }
  },
  {
    condition: (_, { getState }) => {
      const key = runningPlanKey(getState().session);
      if (!key || runningPlans.has(key)) return false;
      runningPlans.add(key);
      return true;
    },
  },
);

/**
 * Approving an edited plan persists PLAN.md, then restarts execution
 * through the normal Plan to Act workflow. It never streams
 * implementation work into the planning or current conversation: every
 * unfinished task runs in its own fresh Agent context.
 */
export function approveChangedPlan() {
  return async (
    dispatch: AppThunkDispatch,
    getState: () => RootState,
    extra: ThunkExtrasType,
  ) => {
    const session = getState().session;
    if (!session.plan) return;
    const owns = () => getState().session.id === session.id;
    // The user edits PLAN.md in the center editor, so the file on disk
    // wins over the session copy when approving those changes.
    const fromFile = await readPlanMarkdown(
      extra.ideMessenger,
      session.plan,
      session.workspaceDirectory,
    );
    if (!owns()) return;
    const reviewed: PlanDocument = fromFile
      ? {
          ...fromFile,
          planningSessionId: session.plan.planningSessionId,
          implementationSessionId: session.plan.implementationSessionId,
          checkBaseline: session.plan.checkBaseline,
          originalRequest:
            fromFile.originalRequest ?? session.plan.originalRequest,
        }
      : session.plan;
    const isDone =
      reviewed.tasks.length > 0 &&
      reviewed.tasks.every((task) => task.status === "completed");
    const now = Date.now();
    const plan: PlanDocument = {
      ...reviewed,
      status: isDone ? "completed" : "approved",
      approvedAt: now,
      updatedAt: now,
    };
    const markdownPath = await writePlanMarkdown(
      extra.ideMessenger,
      plan,
      session.workspaceDirectory,
    );
    if (!owns()) return;
    const approved = { ...plan, markdownPath };
    dispatch(setPlan(approved));
    if (!owns()) return;
    dispatch(setUserNotice(undefined));
    if (isDone || !owns()) return;
    await dispatch(startPlanImplementation()).unwrap();
  };
}
