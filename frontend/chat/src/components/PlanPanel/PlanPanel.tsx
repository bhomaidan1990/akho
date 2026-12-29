import { PlanDocument, PlanTask, PlanTaskStatus } from "@continuedev/shared";
import type { PlanPanelState } from "@continuedev/shared/editor";
import { useContext, useState } from "react";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import { setPlan, setUserNotice } from "../../redux/slices/sessionSlice";
import {
  approveChangedPlan,
  startPlanImplementation,
} from "../../redux/thunks/startPlanImplementation";
import { needsPlanApproval } from "../../util/clientTools/planCheck";

/**
 * Compact plan card. On desktop it lives in the bottom panel Plan tab
 * beside Terminal and Logs; the full plan lives in the protected
 * PLAN.md preview in the center. Non-desktop surfaces keep the same
 * card in chat. Editing, clearing, run reports, packets, and thoughts
 * are not clutter here: plan content is edited in PLAN.md, reports
 * live in Diagnostics, and a new session clears the plan.
 */

const STATUS_LABELS: Record<PlanTaskStatus, string> = {
  pending: "Pending",
  in_progress: "Running",
  completed: "Done",
  blocked: "Blocked",
};

const STATUS_TEXT_CLASS: Record<PlanTaskStatus, string> = {
  pending: "text-warning",
  in_progress: "text-accent",
  completed: "text-success",
  blocked: "text-warning",
};

const STATUS_DOT_CLASS: Record<PlanTaskStatus, string> = {
  pending: "border-description bg-transparent",
  in_progress: "border-accent bg-accent",
  completed: "border-success bg-success",
  blocked: "border-warning bg-warning",
};

function checkLabel({ check, checkResult }: PlanTask): string {
  if (checkResult?.review) {
    return checkResult.review.diff
      ? "passed, but its check was changed"
      : "passed, but changes to its check could not be compared";
  }
  if (checkResult?.passed) return "check passed";
  if (checkResult) return `check failed (${checkResult.failedAttempts})`;
  if (check?.exitCode) return `not verified, expects exit ${check.exitCode}`;
  return "not verified";
}

export function buildPlanPanelState(
  sessionId: string,
  plan: PlanDocument | undefined,
  isStreaming: boolean,
  isStarting = false,
): PlanPanelState {
  if (!plan) {
    return {
      sessionId,
      completed: 0,
      total: 0,
      tasks: [],
      showAction: false,
      running: isStreaming,
    };
  }
  const waitsForApproval = needsPlanApproval(plan, sessionId);
  const canStartImplementation =
    !isStreaming &&
    !isStarting &&
    plan.tasks.length > 0 &&
    !!plan.title.trim() &&
    !!plan.objective.trim() &&
    !!plan.summary.trim() &&
    plan.tasks.every((task) => task.title.trim() && task.description.trim());
  const showAction =
    (waitsForApproval || plan.status === "draft") &&
    !isStreaming &&
    !isStarting;
  return {
    sessionId,
    completed: plan.tasks.filter((task) => task.status === "completed").length,
    total: plan.tasks.length,
    tasks: plan.tasks.map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      ...(task.checkResult?.review
        ? {
            checkLabel: checkLabel(task),
            reviewDiff: task.checkResult.review.diff,
            reviewSnapshot: task.checkResult.review.snapshot,
            acceptDisabled: isStreaming,
          }
        : {}),
    })),
    markdownPath: plan.markdownPath,
    showAction,
    running:
      isStreaming || plan.tasks.some((task) => task.status === "in_progress"),
    actionLabel: waitsForApproval ? "Continue" : "Start",
    actionDisabled: waitsForApproval
      ? isStreaming || isStarting
      : !canStartImplementation,
    ...(!isStreaming && !isStarting && !canStartImplementation && showAction
      ? {
          error:
            "Plan needs a title, objective, summary and task details in PLAN.md.",
        }
      : {}),
  };
}

export function acceptPlanReview(
  plan: PlanDocument,
  taskId: string,
  snapshot?: string,
): PlanDocument {
  const tasks = plan.tasks.map((task): PlanTask =>
    task.id === taskId
      ? {
          ...task,
          status: "completed",
          checkResult: { passed: true, failedAttempts: 0 },
        }
      : task,
  );
  return {
    ...plan,
    tasks,
    status: tasks.every((task) => task.status === "completed")
      ? "completed"
      : plan.status,
    checkBaseline: snapshot ?? plan.checkBaseline,
    updatedAt: Date.now(),
  };
}

export function PlanPanel() {
  const dispatch = useAppDispatch();
  const plan = useAppSelector((state) => state.session.plan);
  const sessionId = useAppSelector((state) => state.session.id);
  const isStreaming = useAppSelector((state) => state.session.isStreaming);
  const ideMessenger = useContext(IdeMessengerContext);
  const [isStarting, setIsStarting] = useState(false);

  if (!plan) {
    return null;
  }

  const completedTasks = plan.tasks.filter(
    (task) => task.status === "completed",
  ).length;
  const waitsForApproval = needsPlanApproval(plan, sessionId);
  const canStartImplementation =
    !isStreaming &&
    !isStarting &&
    plan.tasks.length > 0 &&
    !!plan.title.trim() &&
    !!plan.objective.trim() &&
    !!plan.summary.trim() &&
    plan.tasks.every((task) => task.title.trim() && task.description.trim());
  const showAction = waitsForApproval || plan.status === "draft";

  const run = async (start: () => Promise<void>) => {
    setIsStarting(true);
    try {
      await start();
    } catch (error) {
      console.error("Failed to start the plan implementation", error);
      dispatch(
        setUserNotice({
          message: "Could not start the implementation.",
          details: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setIsStarting(false);
    }
  };

  const openPlanMarkdown = () => {
    if (plan.markdownPath) {
      ideMessenger.post("showFile", { filepath: plan.markdownPath });
    }
  };

  const acceptReview = (taskId: string, snapshot?: string) => {
    dispatch(setPlan(acceptPlanReview(plan, taskId, snapshot)));
  };

  return (
    <section
      className="mx-1.5 mb-2 rounded-md border border-border bg-vsc-input-background px-3 py-2"
      aria-label="Plan"
      data-testid="plan-panel"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-foreground">
          Plan {completedTasks} of {plan.tasks.length} done
        </span>
        {plan.markdownPath && (
          <button
            type="button"
            className="cursor-pointer border-none bg-transparent p-0 text-xs text-accent [font-family:inherit] hover:underline"
            onClick={openPlanMarkdown}
          >
            Open PLAN.md
          </button>
        )}
      </div>
      <div
        className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-border"
        role="progressbar"
        aria-label="Plan progress"
        aria-valuemax={plan.tasks.length}
        aria-valuenow={completedTasks}
      >
        <div
          className="h-full"
          style={{
            width: `${(100 * completedTasks) / (plan.tasks.length || 1)}%`,
            background: "linear-gradient(90deg, var(--accent), var(--success))",
          }}
        />
      </div>
      <ul className="m-0 mt-1 list-none p-0">
        {plan.tasks.map((task, index) => (
          <li key={task.id} className="py-1">
            <div className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className={`h-2 w-2 flex-none rounded-full border-2 border-solid ${STATUS_DOT_CLASS[task.status]}`}
              />
              <span className="min-w-0 flex-1 text-xs text-foreground [overflow-wrap:anywhere]">
                {task.title}
              </span>
              <span
                className={`flex-none text-2xs font-semibold ${STATUS_TEXT_CLASS[task.status]}`}
              >
                {STATUS_LABELS[task.status]}
              </span>
            </div>
            {task.checkResult?.review && (
              <div className="ml-4 mt-1 flex flex-col items-start gap-1.5">
                <span className="text-2xs text-description">
                  {checkLabel(task)}
                </span>
                {task.checkResult.review.diff && (
                  <details className="w-full text-2xs text-description">
                    <summary className="cursor-pointer">
                      Changes to the check
                    </summary>
                    <pre className="max-h-60 overflow-auto whitespace-pre text-2xs">
                      {task.checkResult.review.diff}
                    </pre>
                  </details>
                )}
                <button
                  type="button"
                  className="rounded border border-input bg-transparent px-2 py-1 text-xs text-foreground"
                  onClick={() =>
                    acceptReview(task.id, task.checkResult?.review?.snapshot)
                  }
                  disabled={isStreaming}
                >
                  Accept and complete task {index + 1}
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {!isStreaming && !isStarting && !canStartImplementation && showAction && (
        <p className="m-0 mt-1 text-2xs text-error">
          Plan needs a title, objective, summary and task details in PLAN.md.
        </p>
      )}
      {showAction && (
        <button
          type="button"
          className="bg-vsc-button-background text-vsc-button-foreground hover:bg-vsc-button-hoverBackground mt-2 w-full cursor-pointer rounded px-3 py-1.5 text-xs font-semibold disabled:opacity-50"
          onClick={() =>
            void run(() =>
              waitsForApproval
                ? dispatch(approveChangedPlan())
                : dispatch(startPlanImplementation()).unwrap(),
            )
          }
          disabled={
            waitsForApproval
              ? isStreaming || isStarting
              : !canStartImplementation
          }
          data-testid="start-plan-implementation"
        >
          {waitsForApproval ? "Continue" : "Start"}
        </button>
      )}
    </section>
  );
}
