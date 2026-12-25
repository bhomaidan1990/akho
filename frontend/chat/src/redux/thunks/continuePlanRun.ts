import { ToolCallState } from "@continuedev/shared";
import { summarizeToolOutputText } from "@continuedev/shared/util/compactionPolicy";
import {
  renderChatMessage,
  renderContextItemsForModel,
} from "@continuedev/shared/util/messageContent";
import { getTerminalCommand } from "../../util/toolCallState";
import {
  setContextPercentage,
  updateHistoryItemAtIndex,
} from "../slices/sessionSlice";
import { AppThunkDispatch, RootState } from "../store";
import { changesWorkspace } from "../workspaceEdits";
import {
  formatTaskForImplementation,
  formatValidationForImplementation,
  PLAN_INSTRUCTION,
  textParagraph,
} from "./startPlanImplementation";
import { streamResponseThunk } from "./streamResponse";

function describeStep(call: ToolCallState): string {
  const { name, arguments: args } = call.toolCall.function;
  const command = getTerminalCommand(call);
  const exitCode = call.output?.find(
    (item) => item.exitCode !== undefined,
  )?.exitCode;
  const step = command ?? `${name} ${call.parsedArgs?.filepath ?? args}`;
  const result =
    call.status !== "done"
      ? " (not completed)"
      : typeof exitCode === "number"
        ? ` (exit code ${exitCode})`
        : "";
  return `- ${step.slice(0, 200)}${result}`;
}

export function continuePlanRun() {
  return async (dispatch: AppThunkDispatch, getState: () => RootState) => {
    const { history, plan } = getState().session;
    const index = history.findLastIndex((item) => item.toolCallStates?.length);
    if (!plan || index === -1) return;

    const calls = history.flatMap((item) => item.toolCallStates ?? []);
    const steps = [
      ...new Set(calls.filter(changesWorkspace).map(describeStep)),
    ].slice(-30);
    const userItems = history.filter((item) => item.message.role === "user");
    const laterMessages = userItems
      .slice(1)
      .map((item) => renderChatMessage(item.message))
      .filter(
        (text) =>
          !text.includes(PLAN_INSTRUCTION) &&
          !text.includes("Fresh context for plan task") &&
          !text.includes("Fresh context for final plan validation"),
      );
    const lastResult = history[index]
      .toolCallStates!.map((call) =>
        summarizeToolOutputText(renderContextItemsForModel(call.output ?? [])),
      )
      .join("\n\n");

    dispatch(
      updateHistoryItemAtIndex({
        index,
        updates: {
          conversationSummary:
            "This plan run continues with a fresh context. The next message holds the request, the plan with its progress and the steps already taken.",
          compaction: {
            createdAt: Date.now(),
            trigger: "auto",
            coveredMessageCount: index + 1,
          },
        },
      }),
    );
    dispatch(setContextPercentage(0));

    const text = [
      ...laterMessages.map(
        (message) => `Later message from the user: ${message}`,
      ),
      "The earlier steps of this run no longer fit in the context. Continue from the plan below. Completed tasks stay completed: do not repeat them.",
      `Steps already taken that can change files or other state:\n${steps.join("\n") || "- None."}`,
      `Result of the last step:\n${lastResult}`,
      plan.currentTaskId
        ? formatTaskForImplementation(
            plan,
            plan.tasks.find((task) => task.id === plan.currentTaskId) ??
              plan.tasks[0],
            Math.max(
              0,
              plan.tasks.findIndex((task) => task.id === plan.currentTaskId),
            ),
          )
        : formatValidationForImplementation(plan),
    ].join("\n\n");
    await dispatch(
      streamResponseThunk({
        editorState: {
          type: "doc",
          content: [textParagraph(text)],
        },
        modifiers: { useCodebase: false, noContext: true },
      }),
    );
  };
}
