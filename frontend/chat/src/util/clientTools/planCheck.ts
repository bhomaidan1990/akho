import {
  BrowserSerializedContinueConfig,
  ContextItem,
  PlanDocument,
  PlanTask,
  PlanTaskCheck,
  Tool,
  ToolCall,
  ToolCallState,
} from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { selectCurrentToolCalls } from "../../redux/selectors/selectToolCalls";
import { getTerminalCommand } from "../toolCallState";
import type { IIdeMessenger } from "../../context/IdeMessenger";
import type { ClientToolExtras } from "./callClientTool";

export const PLAN_CHECK_OUTPUT = "Plan check";

export function getPlanCheckAttempts(
  config: Pick<BrowserSerializedContinueConfig, "ui">,
): number {
  return config.ui?.planCheckAttempts ?? 3;
}

export function getPlanToolNames(plan: PlanDocument | undefined): string[] {
  if (!plan?.planningSessionId) return [];
  return [
    ...(plan.tools ?? []),
    ...(plan.skills?.length ? [BuiltInToolNames.ReadSkill] : []),
  ];
}

export function findRequestedChecks(
  plan: PlanDocument | undefined,
  args: any,
): PlanTask[] {
  const updates: any[] = Array.isArray(args?.task_updates)
    ? args.task_updates
    : [];
  return (plan?.tasks ?? []).filter(
    (task) =>
      task.check &&
      task.status !== "completed" &&
      updates.some(
        (update) =>
          update?.task_id === task.id && update.status === "completed",
      ),
  );
}

export function findRequestedCheck(
  plan: PlanDocument | undefined,
  args: any,
  maxAttempts: number,
): PlanTaskCheck | undefined {
  const tasks = findRequestedChecks(plan, args);
  return tasks.length === 1 && !waitsForUser(tasks[0], maxAttempts)
    ? tasks[0].check
    : undefined;
}

export async function snapshotPlanWorkspace(
  ideMessenger: IIdeMessenger,
  tasks: PlanTask[],
  since?: string,
): Promise<{ snapshot: string; diff: string; state: string } | undefined> {
  const result = await ideMessenger.request("plan/snapshot", {
    commands: tasks.flatMap(({ check }) => (check ? [check.command] : [])),
    since,
  });
  return result.status === "success" ? result.content : undefined;
}

export const needsPlanApproval = (
  plan: PlanDocument | undefined,
  sessionId?: string,
) =>
  !!plan?.planningSessionId &&
  plan.planningSessionId !== sessionId &&
  plan.status === "draft";

export function waitsForUser(task: PlanTask, maxAttempts: number): boolean {
  return !!task.checkResult?.review || isOutOfAttempts(task, maxAttempts);
}

export function isOutOfAttempts(task: PlanTask, maxAttempts: number): boolean {
  return (task.checkResult?.failedAttempts ?? 0) >= maxAttempts;
}

export function asTerminalCall(
  call: ToolCallState,
  tools: Tool[],
): ToolCallState {
  const command = getTerminalCommand(call);
  if (
    command === undefined ||
    call.toolCall.function.name === BuiltInToolNames.RunTerminalCommand
  ) {
    return call;
  }
  return {
    ...call,
    toolCall: {
      ...call.toolCall,
      function: {
        name: BuiltInToolNames.RunTerminalCommand,
        arguments: JSON.stringify({ command }),
      },
    },
    parsedArgs: { command },
    processedArgs: undefined,
    tool: tools.find(
      (tool) => tool.function.name === BuiltInToolNames.RunTerminalCommand,
    ),
  };
}

export async function runCheck(
  task: PlanTask,
  check: PlanTaskCheck,
  toolCallId: string,
  extras: ClientToolExtras,
) {
  const state = extras.getState();
  const calls = selectCurrentToolCalls(state);
  const call = calls.find((candidate) => candidate.toolCallId === toolCallId);
  if (!call || getTerminalCommand(call) !== check.command) {
    throw new Error(
      "The check of this task changed after this call was made. Mark the task completed again.",
    );
  }
  if (
    calls.some(
      (other) =>
        other !== call &&
        (["generated", "calling"].includes(other.status) ||
          // Auto-approved batches now sequence side-effecting barriers
          // after earlier calls finish. A plan check generated next to
          // another call must still be refused in that batch, not run
          // once its siblings complete: the model has to mark the task
          // completed in a separate call after seeing their results.
          // A user approving the check individually after siblings
          // finished keeps the previous behavior.
          (extras.isAutoApproved && other.status !== "canceled")),
    )
  ) {
    throw new Error(
      "Mark a task with a check as completed in a separate call, after your other tool calls have finished.",
    );
  }
  return runCheckCommand(
    task,
    check,
    asTerminalCall(call, []).toolCall,
    extras,
  );
}

export async function runCheckCommand(
  task: PlanTask,
  check: PlanTaskCheck,
  toolCall: ToolCall,
  {
    getState,
    ideMessenger,
  }: Pick<ClientToolExtras, "getState" | "ideMessenger">,
): Promise<{
  passed: boolean;
  review?: { diff: string; snapshot?: string };
  output: ContextItem;
}> {
  const state = getState();
  const run = () => {
    state.session.streamAborter.signal.throwIfAborted();
    return ideMessenger.request("tools/call", {
      toolCall,
      sessionId: state.session.id,
      taskId: task.id,
      modelKey: state.session.runModelKey,
    });
  };
  const before = await snapshotPlanWorkspace(ideMessenger, [task]);
  let result = await run();
  const after = await snapshotPlanWorkspace(ideMessenger, [task]);
  if (before?.snapshot !== after?.snapshot) result = await run();
  const item =
    result.status === "success"
      ? result.content.contextItems.find(({ name }) => name === "Terminal")
      : undefined;
  const errorMessage =
    result.status === "error" ? result.error : result.content.errorMessage;
  const passed = !errorMessage && item?.exitCode === check.exitCode;
  const baseline = state.session.plan?.checkBaseline;
  const changes = passed
    ? await snapshotPlanWorkspace(ideMessenger, [task], baseline)
    : undefined;
  const degraded = changes?.diff.startsWith("Git diff unavailable:");
  const needsReview =
    passed && !degraded && (!baseline || !changes || !!changes.diff);
  return {
    passed,
    review: needsReview
      ? { diff: changes?.diff ?? "", snapshot: changes?.snapshot }
      : undefined,
    output: {
      name: "Terminal",
      description: PLAN_CHECK_OUTPUT,
      content: errorMessage ?? item?.content ?? "",
      modelContent: errorMessage ?? item?.modelContent ?? item?.content ?? "",
      status: `Check ${passed ? "passed" : "failed"}: exit code ${item?.exitCode ?? "unknown"}, expected ${check.exitCode}`,
      hidden: false,
    },
  };
}
