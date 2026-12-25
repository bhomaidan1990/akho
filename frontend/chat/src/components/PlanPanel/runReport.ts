import { ChatHistoryItem, PlanDocument, PlanTask } from "@continuedev/shared";
import { redactArgSummary } from "@continuedev/shared/tools/permissions/permissionModes";
import { redactSecrets } from "@continuedev/shared/util/errorReport";
import { PLAN_CHECK_OUTPUT } from "../../util/clientTools/planCheck";

function tokenUse(history: ChatHistoryItem[]) {
  const byModel = new Map<
    string,
    {
      model: string;
      requests: number;
      requestsWithoutUsage: number;
      promptTokens: number;
      completionTokens: number;
    }
  >();
  for (const log of history.flatMap((item) => item.promptLogs ?? [])) {
    const total = byModel.get(log.modelTitle) ?? {
      model: log.modelTitle,
      requests: 0,
      requestsWithoutUsage: 0,
      promptTokens: 0,
      completionTokens: 0,
    };
    total.requests += 1;
    total.requestsWithoutUsage += log.usage ? 0 : 1;
    total.promptTokens += log.usage?.promptTokens ?? 0;
    total.completionTokens += log.usage?.completionTokens ?? 0;
    byModel.set(log.modelTitle, total);
  }
  return [...byModel.values()];
}

export function buildRunReport(
  plan: PlanDocument,
  history: ChatHistoryItem[],
  planningHistory: ChatHistoryItem[],
) {
  const calls = history.flatMap((item) => item.toolCallStates ?? []);
  const checkRuns = (task: PlanTask) =>
    calls.flatMap(({ parsedArgs, output, startedAt }) => {
      const check = output?.find(
        ({ description }) => description === PLAN_CHECK_OUTPUT,
      );
      const updates = parsedArgs?.task_updates;
      return check &&
        Array.isArray(updates) &&
        updates.some(
          (update) =>
            update?.task_id === task.id && update.status === "completed",
        )
        ? [{ startedAt, result: check.status }]
        : [];
    });
  const report = {
    plan: {
      ...plan,
      checkBaseline: undefined,
      tasks: plan.tasks.map(({ checkResult, ...task }) => ({
        ...task,
        checkResult: checkResult && {
          passed: checkResult.passed,
          failedAttempts: checkResult.failedAttempts,
          waitsForReview: !!checkResult.review,
        },
        checkRuns: task.check && checkRuns(task),
      })),
    },
    tools: calls.map(
      ({ toolCall, parsedArgs, status, startedAt, endedAt }) => ({
        name: toolCall.function.name,
        status,
        args: redactArgSummary(toolCall.function.name, parsedArgs),
        startedAt,
        durationMs: startedAt && endedAt ? endedAt - startedAt : undefined,
      }),
    ),
    tokens: {
      planning: planningHistory.length
        ? tokenUse(planningHistory)
        : "not available",
      implementation: tokenUse(history),
    },
  };
  return JSON.stringify(
    report,
    (_key, value) => (typeof value === "string" ? redactSecrets(value) : value),
    2,
  );
}
