import { createAsyncThunk, unwrapResult } from "@reduxjs/toolkit";
import { ChatMessage } from "@continuedev/shared";
import { renderContextItemsForModel } from "@continuedev/shared/util/messageContent";
import { needsPlanApproval } from "../../util/clientTools/planCheck";
import { selectCurrentToolCalls } from "../selectors/selectToolCalls";
import {
  ChatHistoryItemWithMessageId,
  resetNextCodeBlockToApplyIndex,
  setInactive,
  setUserNotice,
  streamUpdate,
} from "../slices/sessionSlice";
import { pinnedThunk } from "../sessionScope";
import { ThunkApiType } from "../store";
import { changesWorkspace, isPlanRun } from "../workspaceEdits";
import { shouldAutoCompactBeforeSend } from "./compactBeforeSend";
import { continuePlanRun } from "./continuePlanRun";
import { recordWorkspaceState } from "./recheckPlan";
import { autosaveCurrentSession } from "./session";
import { streamNormalInput } from "./streamNormalInput";
import { streamThunkWrapper } from "./streamThunkWrapper";

export const PLAN_APPROVAL_NOTICE =
  "The plan was changed. Approve the changes in the plan to continue this run.";

/**
 * Determines if we should continue streaming based on tool call completion status.
 */
function areAllToolsDoneStreaming(
  assistantMessage: ChatHistoryItemWithMessageId,
  continueAfterToolRejection: boolean | undefined,
): boolean {
  // This might occur because of race conditions, if so, the tools are completed
  if (!assistantMessage.toolCallStates) {
    return true;
  }

  // Only continue if all tool calls are complete
  const completedToolCalls = assistantMessage.toolCallStates.filter(
    (tc) =>
      tc.status === "done" ||
      tc.status === "errored" ||
      (continueAfterToolRejection && tc.status === "canceled"),
  );

  return completedToolCalls.length === assistantMessage.toolCallStates.length;
}

export const streamResponseAfterToolCall = pinnedThunk(
  createAsyncThunk<void, { toolCallId: string; depth?: number }, ThunkApiType>(
    "chat/streamAfterToolCall",
    async ({ toolCallId, depth = 0 }, { dispatch, getState }) => {
      await dispatch(
        streamThunkWrapper(async () => {
          const state = getState();
          const currentToolCalls = selectCurrentToolCalls(state);
          const toolCallState = currentToolCalls.find(
            (tc) => tc.toolCallId === toolCallId,
          );

          if (!toolCallState) {
            return; // in cases where edit tool is cancelled mid apply, this will be triggered
          }

          if (isPlanRun(state.session) && changesWorkspace(toolCallState)) {
            void dispatch(recordWorkspaceState());
          }

          const toolOutput = toolCallState.output ?? [];

          dispatch(resetNextCodeBlockToApplyIndex());

          // Create and dispatch the tool message
          const newMessage: ChatMessage = {
            role: "tool",
            content: renderContextItemsForModel(toolOutput),
            toolCallId,
          };
          dispatch(streamUpdate([newMessage]));
          if (state.backgroundSessions[state.session.id]) {
            void dispatch(autosaveCurrentSession());
          }

          // Check if we should continue streaming based on tool call completion
          const history = getState().session.history;
          const assistantMessage = history.findLast(
            (item) =>
              item.message.role === "assistant" &&
              item.toolCallStates?.some((tc) => tc.toolCallId === toolCallId),
          );

          if (
            assistantMessage &&
            areAllToolsDoneStreaming(
              assistantMessage,
              state.config.config.ui?.continueAfterToolRejection,
            )
          ) {
            if (
              needsPlanApproval(getState().session.plan, getState().session.id)
            ) {
              dispatch(setUserNotice({ message: PLAN_APPROVAL_NOTICE }));
              dispatch(setInactive());
              return;
            }
            const { session } = getState();
            if (
              isPlanRun(session) &&
              session.plan?.planningSessionId &&
              shouldAutoCompactBeforeSend(getState())
            ) {
              await dispatch(continuePlanRun());
              return;
            }
            unwrapResult(
              await dispatch(streamNormalInput({ depth: depth + 1 })),
            );
          }
        }),
      );
    },
  ),
);
