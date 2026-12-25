import { PlanTask } from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { v4 as uuidv4 } from "uuid";
import {
  runCheckCommand,
  snapshotPlanWorkspace,
} from "../../util/clientTools/planCheck";
import {
  setPlan,
  setUserNotice,
  setWorkspaceState,
  updateHistoryItemAtIndex,
} from "../slices/sessionSlice";
import type { AppThunkDispatch, RootState, ThunkExtrasType } from "../store";
import { isPlanRun } from "../workspaceEdits";
import { autosaveCurrentSession } from "./session";

export function recordWorkspaceState() {
  return async (
    dispatch: AppThunkDispatch,
    getState: () => RootState,
    { ideMessenger }: ThunkExtrasType,
  ) => {
    const current = await snapshotPlanWorkspace(ideMessenger, []);
    if (!current) return;
    dispatch(setWorkspaceState(current.state));
    const { backgroundSessions, session } = getState();
    if (backgroundSessions[session.id]) {
      await dispatch(autosaveCurrentSession());
    }
  };
}

export function addRequestContext(
  name: string,
  description: string,
  content: string,
) {
  return (dispatch: AppThunkDispatch, getState: () => RootState) => {
    const { history } = getState().session;
    const index = history.findLastIndex(
      ({ message }) => message.role === "user",
    );
    if (index === -1) return;
    dispatch(
      updateHistoryItemAtIndex({
        index,
        updates: {
          contextItems: [
            ...history[index].contextItems,
            {
              id: { providerTitle: "plan", itemId: uuidv4() },
              name,
              description,
              content,
            },
          ],
        },
      }),
    );
  };
}

export function recheckChangedWorkspace() {
  return async (
    dispatch: AppThunkDispatch,
    getState: () => RootState,
    { ideMessenger }: ThunkExtrasType,
  ): Promise<boolean> => {
    const { session } = getState();
    const { plan, workspaceState, streamAborter } = session;
    const { signal } = streamAborter;
    if (!plan || !isPlanRun(session) || !workspaceState) return true;
    const current = await snapshotPlanWorkspace(ideMessenger, []);
    if (current?.state === workspaceState) return !signal.aborted;

    const rechecked = new Map<string, PlanTask>();
    for (const task of plan.tasks) {
      const { check, checkResult, status } = task;
      if (status !== "completed" || !check || !checkResult?.passed) continue;
      if (signal.aborted) return false;
      const toolCallId = `recheck-${uuidv4()}`;
      const kill = () =>
        ideMessenger.post("process/killTerminalProcess", { toolCallId });
      signal.addEventListener("abort", kill);
      try {
        const { passed, review } = await runCheckCommand(
          task,
          check,
          {
            id: toolCallId,
            type: "function",
            function: {
              name: BuiltInToolNames.RunTerminalCommand,
              arguments: JSON.stringify({ command: check.command }),
            },
          },
          { getState, ideMessenger },
        );
        if (passed && !review) {
          rechecked.set(task.id, task);
        } else {
          rechecked.set(task.id, {
            ...task,
            status: passed ? "in_progress" : "pending",
            checkResult: passed
              ? { passed, failedAttempts: 0, review }
              : undefined,
          });
        }
      } catch (error) {
        if (signal.aborted) return false;
        throw error;
      } finally {
        signal.removeEventListener("abort", kill);
      }
    }
    const after = await snapshotPlanWorkspace(ideMessenger, []);
    if (signal.aborted || !getState().session.interrupted) return false;

    const tasks = plan.tasks.map((task) => rechecked.get(task.id) ?? task);
    const reopened = tasks.filter(
      (task) => rechecked.has(task.id) && task.status !== "completed",
    );
    if (reopened.length > 0) {
      dispatch(
        setPlan({
          ...plan,
          tasks,
          status: "in_progress",
          updatedAt: Date.now(),
        }),
      );
    }
    if (after) dispatch(setWorkspaceState(after.state));

    const names = reopened.map(({ title }) => `"${title}"`).join(", ");
    const message = [
      current
        ? "The workspace changed since the last recorded step of this run."
        : "It could not be determined whether the workspace changed since the last recorded step of this run.",
      rechecked.size > 0 &&
        `The checks of ${rechecked.size} completed task(s) were run again.`,
      rechecked.size > 0 &&
        (names ? `No longer completed: ${names}.` : "All of them still pass."),
    ]
      .filter(Boolean)
      .join(" ");
    dispatch(setUserNotice({ message, level: names ? "warning" : "info" }));
    dispatch(
      addRequestContext(
        "Workspace changed",
        "Found when the run was resumed",
        `${message} Read files again before you edit them.`,
      ),
    );
    return true;
  };
}
