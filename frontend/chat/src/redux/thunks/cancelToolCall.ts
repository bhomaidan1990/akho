import { createAsyncThunk } from "@reduxjs/toolkit";

import { abortClientToolCall } from "../../util/clientTools/clientToolAbort";

import {
  cancelToolCall as cancelToolCallAction,
  updateToolCallOutput,
} from "../slices/sessionSlice";
import { pinnedThunk } from "../sessionScope";
import { ThunkApiType } from "../store";

import { streamResponseAfterToolCall } from "./streamResponseAfterToolCall";

// User rejection is not a model failure: skipping a tool call is
// deliberately excluded from MCP loop accounting (POLICY_DENIED
// counts policy denials in evaluateToolPolicies, never this path)
// and from the diagnostics ledger.
const DEFAULT_USER_REJECTION_MESSAGE = `The user skipped the tool call.
If the tool call is optional or non-critical to the main goal, skip it and continue with the next step.
If the tool call is essential, try an alternative approach.
If no alternatives exist, offer to pause here.`;

export const cancelToolCallThunk = pinnedThunk(
  createAsyncThunk<void, { toolCallId: string }, ThunkApiType>(
    "chat/cancelToolCall",
    async ({ toolCallId }, { dispatch, getState, extra }) => {
      const state = getState();
      const inFlight = (state.session.history ?? []).some((item) =>
        item.toolCallStates?.some(
          (call) => call.toolCallId === toolCallId && call.status === "calling",
        ),
      );
      if (inFlight) {
        // Client-side tools first: abort the exact in-flight call so a
        // late completion cannot apply after the skip.
        abortClientToolCall(toolCallId);
        const applyState = state.session.codeBlockApplyStates?.states.find(
          (apply) =>
            apply.toolCallId === toolCallId && apply.status !== "closed",
        );
        if (applyState) {
          extra?.ideMessenger?.post("rejectDiff", {
            streamId: applyState.streamId,
            filepath: applyState.filepath,
            txId: applyState.txId,
            workspaceId: applyState.workspaceId,
            engineGeneration: applyState.engineGeneration,
          });
        }
        // Skipping a call that is already running must reach the
        // backend too (#432), otherwise an automatic retry could land
        // after the user skipped it. A skip before execution sends no
        // request at all: user rejection stays out of loop accounting
        // and diagnostics.
        try {
          await extra?.ideMessenger?.request("tools/abort", { toolCallId });
        } catch (error) {
          console.error(`Failed to abort tool call ${toolCallId}:`, error);
        }
      }
      const continueAfterToolRejection =
        state.config.config.ui?.continueAfterToolRejection;

      if (continueAfterToolRejection) {
        // Update tool call output with rejection message
        dispatch(
          updateToolCallOutput({
            toolCallId,
            contextItems: [
              {
                icon: "problems",
                name: "Tool Call Rejected",
                description: "User skipped the tool call",
                content: DEFAULT_USER_REJECTION_MESSAGE,
                hidden: true,
              },
            ],
          }),
        );
      }

      // Dispatch the actual cancel action
      dispatch(cancelToolCallAction({ toolCallId }));

      void dispatch(streamResponseAfterToolCall({ toolCallId }));
    },
  ),
);
