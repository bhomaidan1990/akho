import { createAsyncThunk } from "@reduxjs/toolkit";
import {
  PlanDocument,
  PlanTask,
  PlanTaskContextBudget,
  MAX_PLAN_RESEARCH_BATCH_SIZE,
} from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import {
  DECOMPOSITION_CAPS,
  READ_CAPABILITIES,
} from "@continuedev/shared/subagents/decompositionPlan";
import { JSONContent } from "@tiptap/react";
import { v4 as uuidv4 } from "uuid";
import { snapshotPlanWorkspace } from "../../util/clientTools/planCheck";
import {
  readPlanMarkdown,
  writePlanMarkdown,
} from "../../util/planMarkdownFile";
import { originalRequestFromHistory } from "../../util/planRequest";
import { newSession, setPlan, setUserNotice } from "../slices/sessionSlice";
import {
  AppThunkDispatch,
  RootState,
  ThunkApiType,
  ThunkExtrasType,
} from "../store";
import { saveCurrentSession, selectChatModelForProfile } from "./session";
import { streamResponseThunk } from "./streamResponse";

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
): PlanTaskContextBudget {
  const parts = taskPacketParts(plan, task, index);
  return {
    sessionId,
    packetChars: packet.length,
    estimatedTokens: Math.ceil(packet.length / 4),
    dependencyResults: parts.dependencies.length,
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

export function formatResearchTaskForWorker(
  plan: PlanDocument,
  task: PlanTask,
  index: number,
): string {
  const dependencies = plan.tasks.filter(
    (candidate) =>
      (task.dependencies ?? []).includes(candidate.id) &&
      candidate.status === "completed",
  );
  return [
    `Fresh read-only research context for plan task ${index + 1} of ${plan.tasks.length}.`,
    ...(plan.originalRequest?.trim()
      ? [
          "",
          `Original user request (historical context; product constraints still apply):\n${plan.originalRequest.trim()}`,
        ]
      : []),
    "",
    `Plan objective: ${plan.objective}`,
    `Plan constraints: ${plan.summary}`,
    ...(plan.decisions?.length
      ? [
          "",
          "Architectural decisions:",
          ...plan.decisions.map((value) => `- ${value}`),
        ]
      : []),
    ...(dependencies.length
      ? [
          "",
          "Verified dependency results (do not repeat this work):",
          ...dependencies.map(
            (dependency) =>
              `- ${dependency.title}: ${dependency.result ?? "completed"}`,
          ),
        ]
      : []),
    "",
    `Task: ${task.title} (task_id: ${task.id})`,
    task.description,
    ...(task.files.length ? [`Relevant files: ${task.files.join(", ")}`] : []),
    ...(task.acceptanceCriteria?.length
      ? [
          "Acceptance criteria:",
          ...task.acceptanceCriteria.map((value) => `- ${value}`),
        ]
      : [
          "Acceptance criteria: return verified, relevant findings or explicit blockers.",
        ]),
    "",
    "Investigate only. Use only the read-only tools provided to you. Do not edit or create files, run terminal commands, use MCP or browser tools, access external services, or delegate further.",
    "Return concise typed findings with workspace-relative file paths, line numbers and observations from tools you actually used. Separate verified evidence from inference. If evidence is unavailable or the task cannot be completed, report a blocker instead of guessing.",
  ].join("\n");
}

/** Build the existing Phase A contract from ready PlanDocument tasks. */
export function buildResearchDispatchArguments(
  plan: PlanDocument,
  tasks: PlanTask[],
): Record<string, unknown> {
  const workerTasks = tasks.map((task, index) => {
    const planIndex = plan.tasks.findIndex(
      (candidate) => candidate.id === task.id,
    );
    const prompt = formatResearchTaskForWorker(
      plan,
      task,
      Math.max(0, planIndex),
    );
    return {
      task,
      prompt,
      title: task.title.slice(0, 80),
    };
  });

  if (workerTasks.length > 1) {
    return {
      waitForCompletion: true,
      plan: {
        schemaVersion: 1,
        objective: plan.objective.slice(0, 600),
        subtasks: workerTasks.map(({ task, prompt }) => ({
          id: task.id,
          objective: `${task.title}: ${task.description}`.slice(0, 600),
          context: prompt.slice(0, DECOMPOSITION_CAPS.maxTaskContextChars),
          acceptanceCriteria: task.acceptanceCriteria?.length
            ? task.acceptanceCriteria
                .slice(0, 6)
                .map((value) => value.slice(0, 300))
            : [
                "Return verified findings with file and line evidence, or explicit blockers.",
              ],
          dependencies: [],
          requiredReadCapabilities: [...READ_CAPABILITIES],
          kind: "read",
          writeCapabilities: [],
          risk: "normal",
          budget: {
            contextTokens: Math.max(
              2_000,
              Math.min(20_000, Math.ceil(prompt.length / 4)),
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
    waitForCompletion: true,
    tasks: workerTasks.map(({ title, prompt }) => ({ title, prompt })),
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

function researchWorkerSummary(worker: any): string {
  const result = worker?.result ?? {};
  const findings = Array.isArray(result.findings) ? result.findings : [];
  const findingLines = findings.slice(0, 4).map((finding: any) => {
    const evidence = Array.isArray(finding.evidence)
      ? finding.evidence
          .slice(0, 3)
          .map(
            (item: any) =>
              `${item.path ?? "unknown"}${item.line ? `:${item.line}` : ""}${item.verified === false ? " (unverified)" : ""}`,
          )
          .join(", ")
      : "";
    return `- ${String(finding.claim ?? "Finding").slice(0, 240)}${evidence ? ` [${evidence}]` : ""}`;
  });
  const blockers = Array.isArray(result.blockers)
    ? result.blockers
        .slice(0, 3)
        .map((value: unknown) => `- Blocker: ${String(value).slice(0, 240)}`)
    : [];
  return [
    typeof result.summary === "string" ? result.summary.slice(0, 500) : "",
    ...findingLines,
    ...blockers,
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 1_500);
}

function researchWorkerSnapshots(toolCallState: any): any[] {
  const content = toolCallState?.output?.find(
    (item: any) =>
      typeof item.content === "string" && item.content.trim().startsWith("{"),
  )?.content;
  if (typeof content !== "string") return [];
  try {
    const parsed = JSON.parse(content);
    return parsed && Array.isArray(parsed.workers) ? parsed.workers : [];
  } catch {
    return [];
  }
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
    reviewed.tasks.every((task) => task.status === "completed");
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
  for (let index = 0; index < plan.tasks.length; index++) {
    const task = plan.tasks[index];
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
      const workerToolAvailable =
        phaseAEnabled &&
        (getState().config.config.tools ?? []).some(
          (tool) => tool.function.name === BuiltInToolNames.DelegateResearch,
        );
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
        const packet = formatResearchTaskForWorker(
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
            packet,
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
        const directToolCall = workerToolAvailable
          ? {
              name: BuiltInToolNames.DelegateResearch,
              arguments: JSON.stringify(
                buildResearchDispatchArguments(plan, tasksToRun),
              ),
            }
          : undefined;
        if (!workerToolAvailable) {
          dispatch(
            setUserNotice({
              message:
                "Read-only research workers are disabled or unavailable. This research task will use the normal read-only Plan path.",
              level: "warning",
            }),
          );
        }
        await dispatch(
          streamResponseThunk({
            editorState: {
              type: "doc",
              content: [
                textParagraph(
                  workerToolAvailable
                    ? `Dispatching ${tasksToRun.length} approved read-only research task(s) through the worker fleet.`
                    : formatResearchTaskForAgent(
                        plan,
                        tasksToRun[0],
                        Math.max(0, index),
                      ),
                ),
              ],
            },
            modifiers: {},
            hiddenFromDisplay: true,
            ...(directToolCall
              ? {
                  directToolCall,
                  suppressToolContinuation: true,
                }
              : {}),
          }),
        ).unwrap();
      } catch (error) {
        streamError = error;
      }
      await waitThroughApprovalPause(() => owns(taskSessionId), getState);
      if (!owns(taskSessionId)) return;

      const after = getState().session;
      let researchFailed = !!streamError;
      let failureReason = streamError
        ? `research dispatch error: ${streamError instanceof Error ? streamError.message : String(streamError)}`
        : "";
      const updates = new Map<
        string,
        { status: "completed" | "blocked"; result: string }
      >();

      if (workerToolAvailable && !streamError) {
        const calls = after.history
          .filter((item) => !item.displayOnly)
          .flatMap((item) => item.toolCallStates ?? []);
        const delegateCall = calls.findLast(
          (call) =>
            call.toolCall.function.name === BuiltInToolNames.DelegateResearch,
        );
        const snapshots = researchWorkerSnapshots(delegateCall);
        if (
          !delegateCall ||
          delegateCall.status !== "done" ||
          snapshots.length === 0
        ) {
          researchFailed = true;
          failureReason =
            delegateCall?.output?.[0]?.content ??
            "The research tool did not return a settled worker snapshot. No task was marked completed.";
        } else {
          for (let taskIndex = 0; taskIndex < tasksToRun.length; taskIndex++) {
            const candidate = tasksToRun[taskIndex];
            const worker =
              snapshots.find((entry) => entry.workerId === candidate.id) ??
              snapshots[taskIndex];
            const completed =
              worker?.status === "completed" &&
              worker?.result?.status === "completed";
            const result =
              researchWorkerSummary(worker) ||
              worker?.error ||
              worker?.result?.blockers?.join("; ") ||
              "Worker returned no verified findings.";
            updates.set(candidate.id, {
              status: completed ? "completed" : "blocked",
              result,
            });
            if (!completed) {
              researchFailed = true;
              failureReason ||= `Research worker for "${candidate.title}" did not complete successfully.`;
            }
          }
        }
      } else if (!workerToolAvailable && !streamError) {
        const fallbackPlan = after.plan ?? taskPlan;
        for (const candidate of tasksToRun) {
          const outcome = fallbackPlan.tasks.find(
            (entry) => entry.id === candidate.id,
          );
          updates.set(candidate.id, {
            status: outcome?.status === "completed" ? "completed" : "blocked",
            result:
              outcome?.result ??
              "The read-only single-agent research task did not mark itself completed.",
          });
          if (outcome?.status !== "completed") {
            researchFailed = true;
            failureReason ||= `Read-only research task "${candidate.title}" was not marked completed.`;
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
