import { createAsyncThunk } from "@reduxjs/toolkit";
import { abortClientToolCall } from "../../util/clientTools/clientToolAbort";
import { getTerminalCommand } from "../../util/toolCallState";
import {
  abortStream,
  cancelToolCall,
  clearDanglingMessages,
  setInactive,
} from "../slices/sessionSlice";
import { pinnedThunk } from "../sessionScope";
import { ThunkApiType } from "../store";

export const cancelStream = pinnedThunk(
  createAsyncThunk<void, undefined, ThunkApiType>(
    "chat/cancelStream",
    async (messages, { dispatch, extra, getState }) => {
      dispatch(setInactive());
      dispatch(abortStream());
      if (getState().session.isInEdit) {
        extra.ideMessenger.post("cancelApply", undefined);
      }
      // Stop must also reach tool calls already running in this turn:
      // aborting the LLM stream does not kill a calling terminal process,
      // which would otherwise run to completion into a cancelled turn.
      // tools/abort (#432) aborts the exact in-flight core tool call in
      // the backend, which cancels MCP calls and blocks any automatic
      // retry from landing after Stop.
      const calling = getState().session.history.flatMap((item) =>
        (item.toolCallStates ?? []).filter((call) => call.status === "calling"),
      );
      await Promise.all(
        calling.map(async (call) => {
          // Client-side tools (edit, plan) have no backend registry
          // entry; abort them through the frontend registry first so
          // a late completion cannot apply or mutate plan state.
          abortClientToolCall(call.toolCallId);
          const applyState =
            getState().session.codeBlockApplyStates.states.find(
              (state) =>
                state.toolCallId === call.toolCallId &&
                state.status !== "closed",
            );
          if (applyState) {
            extra.ideMessenger.post("rejectDiff", {
              streamId: applyState.streamId,
              filepath: applyState.filepath,
              txId: applyState.txId,
              workspaceId: applyState.workspaceId,
              engineGeneration: applyState.engineGeneration,
            });
          }
          dispatch(cancelToolCall({ toolCallId: call.toolCallId }));
          try {
            await extra.ideMessenger.request("tools/abort", {
              toolCallId: call.toolCallId,
            });
          } catch (error) {
            console.error(
              `Failed to abort tool call ${call.toolCallId}:`,
              error,
            );
          }
          if (getTerminalCommand(call) !== undefined) {
            try {
              await extra.ideMessenger.request("process/killTerminalProcess", {
                toolCallId: call.toolCallId,
              });
            } catch (error) {
              console.error(
                `Failed to kill terminal process ${call.toolCallId}:`,
                error,
              );
            }
          }
        }),
      );

      // Clear any dangling incomplete tool calls, thinking messages, etc.
      dispatch(clearDanglingMessages());
    },
  ),
);
