import {
  ContextItem,
  PlanDocument,
  PlanTask,
  PlanTaskCheck,
  PlanTaskStatus,
} from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { WRITE_CAPABILITIES } from "@continuedev/shared/subagents/decompositionPlan";
import { v4 as uuidv4 } from "uuid";
import { selectActiveTools } from "../../redux/selectors/selectActiveTools";
import { setPlan } from "../../redux/slices/sessionSlice";
import { writePlanMarkdown } from "../planMarkdownFile";
import { originalRequestFromHistory } from "../planRequest";
import type {
  ClientToolExtras,
  ClientToolImpl,
  ClientToolOutput,
} from "./callClientTool";
import {
  findRequestedChecks,
  getPlanCheckAttempts,
  needsPlanApproval,
  runCheck,
  snapshotPlanWorkspace,
  waitsForUser,
} from "./planCheck";

const TASK_STATUSES = new Set<PlanTaskStatus>([
  "pending",
  "in_progress",
  "completed",
  "blocked",
]);

function stringValue(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`The plan field "${field}" must be a non-empty string.`);
  }
  return value.trim();
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
}

function names(value: unknown): string[] | undefined {
  const unique = [...new Set(stringArray(value))];
  return unique.length > 0 ? unique : undefined;
}

function taskList(value: unknown): any[] {
  if (typeof value !== "string") return Array.isArray(value) ? value : [];
  try {
    return taskList(JSON.parse(value));
  } catch {
    throw new Error(
      'The plan field "tasks" is not valid JSON. Send an array of objects, not text: [{"title": "...", "description": "..."}]',
    );
  }
}

function taskCheck(value: any, field: string): PlanTaskCheck | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      `The plan field "${field}" must be an object with a command, or omitted entirely when no command can prove the task.`,
    );
  }
  // Models often send an empty check placeholder. An absent, empty,
  // or whitespace command means no check, not a broken plan.
  if (
    value.command === undefined ||
    value.command === null ||
    (typeof value.command === "string" && value.command.trim().length === 0)
  ) {
    return undefined;
  }
  if (typeof value.command !== "string") {
    throw new Error(
      `The plan field "${field}.command" must be a non-empty string, or omit "${field}" entirely when no command can prove the task.`,
    );
  }
  const exitCode = value.exit_code ?? 0;
  if (!Number.isInteger(exitCode)) {
    throw new Error(`The plan field "${field}.exit_code" must be an integer.`);
  }
  return { command: value.command.trim(), exitCode };
}

const MAX_DERIVED_TITLE_CHARS = 80;
const TITLE_SHAPE_EXAMPLE =
  'Send create_plan arguments like {"title": "Fix login redirect", ' +
  '"objective": "...", "summary": "...", "tasks": [{"title": "...", ' +
  '"description": "..."}]}.';

function boundedTitle(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_DERIVED_TITLE_CHARS) return collapsed;
  const cut = collapsed.slice(0, MAX_DERIVED_TITLE_CHARS);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 20 ? cut.slice(0, lastSpace) : cut).trim();
}

function titleCandidate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  for (const line of value.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // First meaningful line: strip markdown heading/list markers and
    // keep the first sentence, so an objective sentence becomes a title.
    const cleaned = trimmed
      .replace(/^#{1,6}\s+/, "")
      .replace(/^[-*]\s+/, "")
      .trim();
    if (!cleaned) continue;
    const sentence = cleaned.split(/(?<=[.!?])\s+/)[0].replace(/[.!?]+$/, "");
    return boundedTitle(sentence) || undefined;
  }
  return undefined;
}

function headingCandidate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  for (const line of value.split("\n")) {
    const match = line.trim().match(/^#{1,6}\s+(.+)$/);
    if (match) return boundedTitle(match[1]) || undefined;
  }
  return undefined;
}

/**
 * Plan title recovery, following the empty check.command precedent:
 * a missing, empty, whitespace, or null title is derived
 * deterministically from the plan content instead of dead-ending a
 * usable plan. A wrong type is never coerced; it fails with the exact
 * argument shape so a small model can retry once correctly.
 */
function planTitle(args: any, tasksInput: any[]): string {
  const value = args?.title;
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  if (value !== undefined && value !== null && typeof value !== "string") {
    throw new Error(
      `The plan field "title" must be a non-empty string. ${TITLE_SHAPE_EXAMPLE}`,
    );
  }
  const derived =
    headingCandidate(args?.objective) ??
    headingCandidate(args?.summary) ??
    titleCandidate(args?.objective) ??
    titleCandidate(args?.summary) ??
    titleCandidate(tasksInput[0]?.title);
  if (!derived) {
    throw new Error(
      `The plan field "title" must be a non-empty string, and no title ` +
        `could be derived from the objective, summary, or first task. ` +
        TITLE_SHAPE_EXAMPLE,
    );
  }
  return derived;
}

function taskWriteBudget(value: any, field: string) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`The plan field "${field}" must be a write_budget object.`);
  }
  const contextTokens = value.context_tokens;
  const toolCalls = value.tool_calls;
  const timeSeconds = value.time_seconds;
  const costUsd = value.cost_usd;
  if (
    !Number.isInteger(contextTokens) ||
    contextTokens < 1 ||
    contextTokens > 200000 ||
    !Number.isInteger(toolCalls) ||
    toolCalls < 1 ||
    toolCalls > 100 ||
    !Number.isInteger(timeSeconds) ||
    timeSeconds < 1 ||
    timeSeconds > 3600 ||
    (costUsd !== undefined &&
      (typeof costUsd !== "number" ||
        !Number.isFinite(costUsd) ||
        costUsd < 0 ||
        costUsd > 1000))
  ) {
    throw new Error(
      `The plan field "${field}" must include context_tokens (1..200000), tool_calls (1..100), time_seconds (1..3600), and optional cost_usd (0..1000).`,
    );
  }
  return {
    contextTokens,
    toolCalls,
    timeSeconds,
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

export function buildPlanDocument(args: any, now = Date.now()): PlanDocument {
  const tasksInput = taskList(args.tasks);
  if (tasksInput.length === 0) {
    throw new Error("A plan must contain at least one task.");
  }
  const title = planTitle(args, tasksInput);

  const taskIds = tasksInput.map(() => uuidv4());
  const tasks: PlanTask[] = tasksInput.map((task: any, index: number) => {
    const execution = task?.execution ?? "agent";
    if (
      execution !== "agent" &&
      execution !== "research" &&
      execution !== "write"
    ) {
      throw new Error(
        `The plan field "tasks[${index}].execution" must be "agent", "research", or "write".`,
      );
    }
    let writeCapabilities: PlanTask["writeCapabilities"];
    let writeBudget: PlanTask["writeBudget"];
    let risk: PlanTask["risk"];
    if (execution === "write") {
      const provided = task?.write_capabilities;
      if (
        !Array.isArray(provided) ||
        provided.length === 0 ||
        provided.some(
          (capability: unknown) =>
            typeof capability !== "string" ||
            !WRITE_CAPABILITIES.includes(capability as never),
        ) ||
        new Set(provided).size !== provided.length
      ) {
        throw new Error(
          `The plan field "tasks[${index}].write_capabilities" must be a non-empty, duplicate-free list of write_file, edit_file, and/or delete_file.`,
        );
      }
      writeCapabilities = [...provided];
      writeBudget = taskWriteBudget(
        task?.write_budget,
        `tasks[${index}].write_budget`,
      );
      if (!writeBudget) {
        throw new Error(
          `The plan field "tasks[${index}].write_budget" is required for execution "write".`,
        );
      }
      risk = task?.risk ?? "normal";
      if (risk !== "low" && risk !== "normal" && risk !== "high") {
        throw new Error(
          `The plan field "tasks[${index}].risk" must be low, normal, or high.`,
        );
      }
    } else if (
      task?.write_capabilities !== undefined ||
      task?.write_budget !== undefined ||
      task?.risk !== undefined
    ) {
      throw new Error(
        `Write capabilities, risk and write_budget are only valid when tasks[${index}].execution is "write".`,
      );
    }
    const dependencyNumbers = Array.isArray(task?.dependencies)
      ? task.dependencies
      : [];
    const dependencies: string[] = dependencyNumbers.map((value: unknown) => {
      if (
        !Number.isInteger(value) ||
        (value as number) < 1 ||
        (value as number) > index
      ) {
        throw new Error(
          `The plan field "tasks[${index}].dependencies" must list earlier task numbers only.`,
        );
      }
      return taskIds[(value as number) - 1] as string;
    });
    return {
      id: taskIds[index],
      title: stringValue(task?.title, `tasks[${index}].title`),
      description: stringValue(
        task?.description,
        `tasks[${index}].description`,
      ),
      files: stringArray(task?.files),
      status: "pending" as const,
      execution,
      ...(execution === "write"
        ? { writeCapabilities, writeBudget, risk }
        : {}),
      ...(dependencies.length
        ? { dependencies: [...new Set(dependencies)] }
        : {}),
      ...(stringArray(task?.acceptance_criteria).length
        ? { acceptanceCriteria: stringArray(task.acceptance_criteria) }
        : {}),
      check: taskCheck(task?.check, `tasks[${index}].check`),
    };
  });

  return {
    id: uuidv4(),
    title,
    objective: stringValue(args.objective, "objective"),
    summary: stringValue(args.summary, "summary"),
    tasks,
    risks: stringArray(args.risks),
    ...(stringArray(args.decisions).length
      ? { decisions: stringArray(args.decisions) }
      : {}),
    testStrategy: stringArray(args.test_strategy),
    tools: names(args.tools),
    skills: names(args.skills),
    status: "draft",
    createdAt: now,
    updatedAt: now,
  };
}

async function rejectUnknownNames(
  { tools = [], skills = [] }: PlanDocument,
  toolCallId: string,
  { getState, ideMessenger }: ClientToolExtras,
) {
  const state = getState();
  const { toolSettings, toolGroupSettings } = state.ui;
  const known = new Set(
    [
      ...selectActiveTools(state),
      ...state.config.config.tools.filter(
        (tool) =>
          tool.uri?.startsWith("mcp://") &&
          toolSettings[tool.function.name] !== "disabled" &&
          toolGroupSettings[tool.group] !== "exclude",
      ),
    ].map((tool) => tool.function.name),
  );
  const unknown = tools.filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown or disabled tool(s): ${unknown.join(", ")}. Use exact names of available tools, or leave them out.`,
    );
  }
  if (skills.length > 0 && !known.has(BuiltInToolNames.ReadSkill)) {
    throw new Error("Skills are disabled. Leave them out of the plan.");
  }
  for (const [index, skillName] of skills.entries()) {
    const result = await ideMessenger.request("tools/call", {
      toolCall: {
        id: `${toolCallId}-skill-${index}`,
        type: "function",
        function: {
          name: BuiltInToolNames.ReadSkill,
          arguments: JSON.stringify({ skillName }),
        },
      },
    });
    const error =
      result.status === "error" ? result.error : result.content.errorMessage;
    if (error) throw new Error(error);
  }
}

export const createPlanImpl: ClientToolImpl = async (
  args,
  toolCallId,
  extras,
): Promise<ClientToolOutput> => {
  const session = extras.getState().session;
  if (session.mode !== "plan") {
    throw new Error(
      "create_plan is only available in Plan mode. In Act mode, execute the current task with tools and mark it with update_plan.",
    );
  }
  const plan: PlanDocument = {
    ...buildPlanDocument(args),
    planningSessionId: session.id,
    // Capture the verbatim request now, while the planning history is
    // present, so every fresh task packet carries its constraints.
    originalRequest: originalRequestFromHistory(
      session.history,
      session.mode === "plan",
    ),
  };
  const { id } = session;
  await rejectUnknownNames(plan, toolCallId, extras);
  const baseline = await snapshotPlanWorkspace(extras.ideMessenger, plan.tasks);
  if (extras.signal?.aborted || extras.getState().session.id !== id) {
    return { respondImmediately: false, output: undefined };
  }
  const workspaceDirectory = extras.getState().session.workspaceDirectory;
  const markdownPath = await writePlanMarkdown(
    extras.ideMessenger,
    plan,
    workspaceDirectory,
  );
  if (extras.getState().session.id !== id) {
    return { respondImmediately: false, output: undefined };
  }
  extras.dispatch(
    setPlan({ ...plan, markdownPath, checkBaseline: baseline?.snapshot }),
  );
  if (markdownPath) {
    // Managed PLAN.md opens as a protected preview in the center.
    // Chat keeps only compact plan status and actions.
    extras.ideMessenger.post("showFile", { filepath: markdownPath });
  }
  return {
    respondImmediately: true,
    output: [
      {
        name: "Implementation plan created",
        description: plan.title,
        content: JSON.stringify(
          {
            plan_id: plan.id,
            plan_markdown: markdownPath ?? "not written (no workspace)",
            tasks: plan.tasks.map(({ id, title, status }) => ({
              task_id: id,
              title,
              status,
            })),
          },
          null,
          2,
        ),
        hidden: false,
      },
    ],
  };
};

export const updatePlanImpl: ClientToolImpl = async (
  args,
  toolCallId,
  extras,
): Promise<ClientToolOutput> => {
  const currentPlan = extras.getState().session.plan;
  if (!currentPlan) {
    throw new Error(
      "There is no implementation plan in this conversation yet.",
    );
  }

  if (needsPlanApproval(currentPlan, extras.getState().session.id)) {
    return {
      respondImmediately: false,
      output: [
        {
          icon: "problems",
          name: "Plan waits for approval",
          description: currentPlan.title,
          content:
            "The user changed the plan, so its tasks were not updated. The user has to approve the changes first.",
          hidden: false,
        },
      ],
    };
  }

  const updates: any[] = Array.isArray(args.task_updates)
    ? args.task_updates
    : [];
  const unknownTaskIds = updates
    .map((update) => update?.task_id)
    .filter(
      (taskId: unknown) =>
        typeof taskId !== "string" ||
        !currentPlan.tasks.some((task) => task.id === taskId),
    );
  if (unknownTaskIds.length > 0) {
    throw new Error(
      `Unknown plan task ID(s): ${unknownTaskIds.map(String).join(", ")}`,
    );
  }
  if (
    currentPlan.currentTaskId &&
    updates.some((update) => update.task_id !== currentPlan.currentTaskId)
  ) {
    throw new Error(
      "This session is scoped to one plan task. Only that task may be updated here; later tasks run in their own fresh sessions.",
    );
  }
  if (new Set(updates.map((update) => update.task_id)).size < updates.length) {
    throw new Error("A plan task may only be updated once per request.");
  }

  const requestedStatus = args.plan_status;
  if (
    requestedStatus !== undefined &&
    requestedStatus !== "in_progress" &&
    requestedStatus !== "completed"
  ) {
    throw new Error("Invalid overall plan status.");
  }

  const maxAttempts = getPlanCheckAttempts(extras.getState().config.config);
  for (const { task_id, status } of updates) {
    if (!TASK_STATUSES.has(status)) {
      throw new Error(`Invalid status for plan task "${task_id}".`);
    }
    const task = currentPlan.tasks.find(({ id }) => id === task_id)!;
    if (waitsForUser(task, maxAttempts)) {
      const inReview = !!task.checkResult?.review;
      return {
        respondImmediately: false,
        output: [
          {
            icon: "problems",
            name: inReview ? "Task waits for review" : "Task blocked",
            description: task.title,
            content: inReview
              ? `"${task.title}" passed, but the user has to review the changes to its check in the plan before it is completed.`
              : `"${task.title}" is blocked because its check failed ${maxAttempts} times. Only the user can reopen it, by changing its status in the plan.`,
            hidden: false,
          },
        ],
      };
    }
  }

  const checkedTasks = findRequestedChecks(currentPlan, args);
  if (checkedTasks.length > 1) {
    throw new Error("Complete tasks with a check one at a time.");
  }
  const [checkedTask] = checkedTasks;
  const before = extras.getState().session;
  const checked =
    checkedTask?.check &&
    (await runCheck(checkedTask, checkedTask.check, toolCallId, extras));
  const after = extras.getState().session;
  if (
    extras.signal?.aborted ||
    !after.plan ||
    after.id !== before.id ||
    after.streamAborter !== before.streamAborter
  ) {
    return { respondImmediately: false, output: undefined };
  }

  const failedAttempts =
    (checkedTask?.checkResult?.failedAttempts ?? 0) + (checked?.passed ? 0 : 1);
  const isBlocked =
    !!checked && !checked.passed && failedAttempts >= maxAttempts;
  const tasks = after.plan.tasks.map((task): PlanTask => {
    const update = updates.find(({ task_id }) => task_id === task.id);
    if (!update) return task;
    if (!checked || task.id !== checkedTask.id) {
      return {
        ...task,
        status: update.status,
        result:
          typeof update.result === "string" && update.result.trim()
            ? update.result.trim()
            : task.result,
      };
    }
    return {
      ...task,
      result:
        typeof update.result === "string" && update.result.trim()
          ? update.result.trim()
          : task.result,
      status: isBlocked
        ? "blocked"
        : checked.passed && !checked.review
          ? "completed"
          : "in_progress",
      checkResult: {
        passed: checked.passed,
        failedAttempts: checked.passed ? 0 : failedAttempts,
        review: checked.review,
      },
    };
  });

  const allCompleted =
    tasks.length > 0 && tasks.every((task) => task.status === "completed");
  const status = allCompleted
    ? "completed"
    : requestedStatus === "completed"
      ? "in_progress"
      : requestedStatus === "in_progress" || updates.length > 0
        ? "in_progress"
        : after.plan.status;

  const plan: PlanDocument = {
    ...after.plan,
    tasks,
    status,
    updatedAt: Date.now(),
  };
  await writePlanMarkdown(
    extras.ideMessenger,
    plan,
    extras.getState().session.workspaceDirectory,
  );
  if (extras.getState().session.id !== before.id) {
    return { respondImmediately: false, output: undefined };
  }
  extras.dispatch(setPlan(plan));

  const unverified = tasks.filter(
    (task) =>
      !task.check &&
      updates.some(
        ({ task_id, status }) => task_id === task.id && status === "completed",
      ),
  );
  const summary: ContextItem = {
    name: "Implementation plan updated",
    description: plan.title,
    content: [
      `Updated ${updates.length} task(s). Overall status: ${plan.status}.`,
      checked?.passed &&
        (checked.review
          ? `"${checkedTask.title}" passed, but it is not completed: ${checked.review.diff ? "files its check depends on were changed" : "changes to its check could not be compared"}, so the user has to review it. Do not mark it completed again. Continue with the other tasks and name it in your final report.`
          : `"${checkedTask.title}" is completed.`),
      checked &&
        !checked.passed &&
        (isBlocked
          ? `"${checkedTask.title}" is blocked: its check failed ${failedAttempts} times.`
          : `"${checkedTask.title}" is not completed. Fix the cause, then mark it completed again. Attempts left: ${maxAttempts - failedAttempts}.`),
      ...unverified.map(
        (task) => `"${task.title}" has no check: not verified.`,
      ),
    ]
      .filter(Boolean)
      .join("\n"),
    hidden: false,
  };

  return {
    respondImmediately: !isBlocked,
    output: checked
      ? [
          {
            ...checked.output,
            content: `${checked.output.status}\n${checked.output.content}`,
            modelContent: `${checked.output.status}\n${checked.output.modelContent ?? checked.output.content}`,
          },
          summary,
        ]
      : [summary],
  };
};
