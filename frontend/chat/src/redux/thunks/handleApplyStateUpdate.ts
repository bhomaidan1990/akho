import { createAsyncThunk } from "@reduxjs/toolkit";
import { ApplyState, ApplyToFilePayload } from "@continuedev/shared";
import { EDIT_MODE_STREAM_ID } from "@continuedev/shared/edit/constants";
import { isDesktopShell } from "../../util";
import {
  budgetToolOutputForModel,
  CLIENT_TOOL_ERROR_CHAR_CAP,
  CLIENT_TOOL_RESULT_CHAR_CAP,
  compressionEnabledFromConfig,
} from "../../util/toolOutputBudget";
import { logAgentModeEditOutcome } from "../../util/editOutcomeLogger";
import {
  selectApplyStateByToolCallId,
  selectToolCallById,
} from "../selectors/selectToolCalls";
import { updateEditStateApplyState } from "../slices/editState";
import {
  acceptToolCall,
  errorToolCall,
  updateApplyState,
  updateToolCallOutput,
} from "../slices/sessionSlice";
import { pinToSession } from "../sessionScope";
import { ThunkApiType } from "../store";
import { findToolCallById, logToolUsage } from "../util";
import { exitEdit } from "./edit";
import { streamResponseAfterToolCall } from "./streamResponseAfterToolCall";

export const handleApplyStateUpdate = createAsyncThunk<
  void,
  ApplyState,
  ThunkApiType
>(
  "apply/handleStateUpdate",
  async (applyState, { dispatch, getState, extra }) => {
    if (
      applyState.sessionId &&
      applyState.sessionId !== getState().session.id
    ) {
      if (getState().backgroundSessions[applyState.sessionId]) {
        await dispatch(
          pinToSession(
            (dispatch) => dispatch(handleApplyStateUpdate(applyState)),
            applyState.sessionId,
          ),
        );
        return;
      }
      dispatch(updateApplyState(applyState));
      return;
    }
    // Durable edit transaction outcome (PR-2.1): a closed state is
    // only a success when the transaction actually applied. Rejected /
    // conflicted / failed / expired edits wrote nothing.
    const txApplied =
      !applyState.txOutcome || applyState.txOutcome === "applied";
    if (applyState.streamId === EDIT_MODE_STREAM_ID) {
      dispatch(updateEditStateApplyState(applyState));
      if (
        applyState.status === "done" &&
        applyState.filepath &&
        isDesktopShell()
      ) {
        extra.ideMessenger.post("showFile", {
          filepath: applyState.filepath,
          txId: applyState.txId,
        });
      }

      if (applyState.status === "closed") {
        const toolCallState = findToolCallById(
          getState().session.history,
          applyState.toolCallId!,
        );
        if (toolCallState) {
          logToolUsage(toolCallState, txApplied, true, extra.ideMessenger);
        }
        if (txApplied) void dispatch(exitEdit({}));
      }
    } else {
      // chat or agent
      dispatch(updateApplyState(applyState));

      // Handle apply status updates - use toolCallId from event payload
      if (applyState.toolCallId) {
        const toolCallState = findToolCallById(
          getState().session.history,
          applyState.toolCallId,
        );

        if (applyState.status === "done" && !applyState.restored) {
          if (toolCallState?.status === "canceled") {
            // Stop or skip landed while apply was in flight: reject
            // the transaction, never auto-accept a canceled edit.
            extra.ideMessenger.post("rejectDiff", {
              streamId: applyState.streamId,
              filepath: applyState.filepath,
              txId: applyState.txId,
              workspaceId: applyState.workspaceId,
              engineGeneration: applyState.engineGeneration,
            });
          } else if (
            toolCallState?.toolCall.function.name &&
            getState().ui.toolSettings[toolCallState.toolCall.function.name] ===
              "allowedWithoutPermission"
          ) {
            // Auto-accept still settles through the durable
            // transaction path (auditable, conflict-checked).
            extra.ideMessenger.post("acceptDiff", {
              streamId: applyState.streamId,
              filepath: applyState.filepath,
              txId: applyState.txId,
              workspaceId: applyState.workspaceId,
              engineGeneration: applyState.engineGeneration,
            });
          }
        }

        if (applyState.status === "closed") {
          if (toolCallState) {
            const accepted = txApplied && toolCallState.status !== "canceled";
            if (!txApplied && toolCallState.status === "calling") {
              dispatch(errorToolCall({ toolCallId: applyState.toolCallId }));
            }

            const succeeded = accepted && toolCallState.status !== "errored";
            logToolUsage(toolCallState, succeeded, true, extra.ideMessenger);

            // Log edit outcome for Agent Mode
            const newApplyState =
              getState().session.codeBlockApplyStates.states.find(
                (s) => s.streamId === applyState.streamId,
              );
            const newState = getState();
            if (newApplyState) {
              void logAgentModeEditOutcome(
                newState.session.history,
                newState.config.config,
                toolCallState,
                newApplyState,
                succeeded,
                extra.ideMessenger,
              );
            }

            // Rejecting a diff is a tool rejection: honour the same
            // continue-after-rejection setting as cancelToolCall.
            const continueAfterRejection =
              getState().config?.config.ui?.continueAfterToolRejection;
            const hasConflict =
              applyState.txOutcome === "conflict" &&
              toolCallState.status === "calling";
            // A canceled call owns no continuation here: Stop must
            // not resurrect the turn, and skip continuation is owned
            // by cancelToolCallThunk exactly once.
            if (
              toolCallState.status !== "canceled" &&
              (accepted || continueAfterRejection || hasConflict)
            ) {
              if (succeeded) {
                dispatch(
                  acceptToolCall({
                    toolCallId: applyState.toolCallId,
                  }),
                );

                // Add autoformatting diff to tool output if present
                if (applyState.autoFormattingDiff) {
                  dispatch(
                    updateToolCallOutput({
                      toolCallId: applyState.toolCallId,
                      contextItems:
                        budgetToolOutputForModel(
                          [
                            {
                              icon: "info",
                              name: "Auto-formatting Applied",
                              description: "Editor auto-formatting changes",
                              content: `Along with your edits, the editor applied the following auto-formatting:\n\n${applyState.autoFormattingDiff}\n\n(Note: Pay close attention to changes such as single quotes being converted to double quotes, semicolons being removed or added, long lines being broken into multiple lines, adjusting indentation style, adding/removing trailing commas, etc. This will help you ensure future SEARCH/REPLACE operations to this file are accurate.)`,
                              hidden: false,
                            },
                          ],
                          CLIENT_TOOL_RESULT_CHAR_CAP,
                          compressionEnabledFromConfig(
                            getState().config?.config,
                          ),
                        ) ?? [],
                    }),
                  );
                } else {
                  dispatch(
                    updateToolCallOutput({
                      toolCallId: applyState.toolCallId,
                      contextItems: [
                        {
                          name: "Edit Success",
                          content: applyState.partial
                            ? `The user accepted only some of the changes to ${applyState.filepath} and rejected the rest. Read the file before editing it again.`
                            : `Successfully edited ${applyState.filepath}`,
                          description: "",
                          hidden: true,
                        },
                      ],
                    }),
                  );
                }
              } else if (!accepted) {
                dispatch(
                  updateToolCallOutput({
                    toolCallId: applyState.toolCallId,
                    contextItems: [
                      {
                        name: "Edit Failed",
                        content: hasConflict
                          ? `Edit to ${applyState.filepath} was not applied because the file changed in the meantime. Read the file again before editing it.`
                          : applyState.txOutcome &&
                              applyState.txOutcome !== "rejected"
                            ? `Edit to ${applyState.filepath} was not applied: ${applyState.txOutcome}.`
                            : `The user rejected the edit to ${applyState.filepath}; the file was not changed.`,
                        description: "",
                        hidden: true,
                      },
                    ],
                  }),
                );
              }

              void dispatch(
                streamResponseAfterToolCall({
                  toolCallId: applyState.toolCallId,
                }),
              );
            }
          }
        }
      }
    }
  },
);

export const applyForEditTool = createAsyncThunk<
  void,
  ApplyToFilePayload & { toolCallId: string },
  ThunkApiType
>("apply/editTool", async (payload, { dispatch, getState, extra }) => {
  const { toolCallId, streamId } = payload;
  dispatch(
    updateApplyState({
      streamId,
      toolCallId,
      status: "not-started",
    }),
  );

  let failure: string | undefined;
  try {
    const response = await extra.ideMessenger.request(
      "applyToFile",
      isDesktopShell()
        ? { ...payload, sessionId: getState().session.id }
        : payload,
    );
    if (response.status === "error") {
      failure = response.error;
    }
  } catch (e) {
    failure = e instanceof Error ? e.message : String(e);
  }
  if (failure !== undefined) {
    const state = getState();

    const toolCallState = selectToolCallById(state, toolCallId);
    const applyState = selectApplyStateByToolCallId(state, toolCallId);
    if (
      toolCallState &&
      applyState &&
      applyState.status !== "closed" &&
      toolCallState.status === "calling"
    ) {
      dispatch(
        errorToolCall({
          toolCallId,
        }),
      );
      dispatch(
        updateToolCallOutput({
          toolCallId,
          contextItems:
            budgetToolOutputForModel(
              [
                {
                  icon: "problems",
                  name: "Apply Error",
                  description: "Failed to apply changes",
                  content: `Failed to edit ${payload.filepath}: ${failure}`,
                  hidden: false,
                },
              ],
              CLIENT_TOOL_ERROR_CHAR_CAP,
              compressionEnabledFromConfig(state.config?.config),
            ) ?? [],
        }),
      );
      void dispatch(
        handleApplyStateUpdate({
          status: "closed",
          streamId: applyState.streamId,
          filepath: payload.filepath,
          toolCallId,
          txOutcome: "failed",
        }),
      );
    }
  }
});
