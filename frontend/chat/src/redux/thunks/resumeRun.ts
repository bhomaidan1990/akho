import { createAsyncThunk, unwrapResult } from "@reduxjs/toolkit";
import { ContextItem, ToolCallState } from "@continuedev/shared";
import { modelSelectionKey } from "@continuedev/shared/llm/modelSelection";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { needsPlanApproval } from "../../util/clientTools/planCheck";
import { isEditTool } from "../../util/toolCallState";
import {
  selectApplyStateByToolCallId,
  selectCurrentToolCalls,
} from "../selectors/selectToolCalls";
import { pinnedThunk } from "../sessionScope";
import { selectSelectedChatModel } from "../slices/configSlice";
import {
  acceptToolCall,
  errorToolCall,
  resumeInterruptedRun,
  setToolGenerated,
  setUnknownOutcomes,
  setUserNotice,
  updateToolCallOutput,
} from "../slices/sessionSlice";
import { ThunkApiType } from "../store";
import { callToolById } from "./callToolById";
import { recheckChangedWorkspace } from "./recheckPlan";
import {
  PLAN_APPROVAL_NOTICE,
  streamResponseAfterToolCall,
} from "./streamResponseAfterToolCall";
import { streamNormalInput } from "./streamNormalInput";
import { streamThunkWrapper } from "./streamThunkWrapper";

export type OutcomeDecision = "repeat" | "skip";

const interruptedOutput = (content: string): ContextItem[] => [
  {
    icon: "problems",
    name: "Interrupted",
    description: "Outcome unknown",
    content,
    hidden: false,
  },
];

export const resumeRun = pinnedThunk(
  createAsyncThunk<
    void,
    Record<string, OutcomeDecision> | undefined,
    ThunkApiType
  >("chat/resumeRun", async (decisions = {}, { dispatch, extra, getState }) => {
    const model = selectSelectedChatModel(getState());
    if (!model) {
      dispatch(
        setUserNotice({ message: "Select a chat model to resume this run." }),
      );
      return;
    }
    if (needsPlanApproval(getState().session.plan, getState().session.id)) {
      dispatch(setUserNotice({ message: PLAN_APPROVAL_NOTICE }));
      return;
    }
    const journal = await extra.ideMessenger.request("tools/journal", {
      sessionId: getState().session.id,
    });
    if (!getState().session.interrupted) return;
    if (journal.status === "error") {
      dispatch(
        setUserNotice({
          message:
            "This run was not resumed, because the record of its tool calls could not be read.",
          details: journal.error,
        }),
      );
      return;
    }

    const operations = new Map(
      journal.content.map((operation) => [operation.toolCallId, operation]),
    );
    const open = selectCurrentToolCalls(getState()).filter(
      (call) => call.status === "calling",
    );
    const undecided = open.filter(({ toolCallId }) => {
      const operation = operations.get(toolCallId);
      return (
        operation?.effect === "side-effecting" &&
        !operation.endedAt &&
        !decisions[toolCallId]
      );
    });
    if (undecided.length > 0) {
      dispatch(setUnknownOutcomes(undecided.map((call) => call.toolCallId)));
      return;
    }

    if (
      !(await dispatch(recheckChangedWorkspace())) ||
      !getState().session.interrupted
    ) {
      return;
    }

    dispatch(resumeInterruptedRun(modelSelectionKey(model)));

    const settle = async (
      { toolCallId }: ToolCallState,
      contextItems: ContextItem[],
      failed: boolean,
    ) => {
      dispatch(updateToolCallOutput({ toolCallId, contextItems }));
      dispatch((failed ? errorToolCall : acceptToolCall)({ toolCallId }));
      unwrapResult(await dispatch(streamResponseAfterToolCall({ toolCallId })));
    };

    for (const call of open) {
      const { toolCallId } = call;
      const name = call.toolCall.function.name;
      const operation = operations.get(toolCallId);
      if (isEditTool(name)) {
        if (
          selectApplyStateByToolCallId(getState(), toolCallId)?.status !==
          "done"
        ) {
          await settle(
            call,
            interruptedOutput(
              "The app closed before the result of this edit was recorded. Read the file to see whether the edit was applied before editing it again.",
            ),
            true,
          );
        }
      } else if (operation?.endedAt && name !== BuiltInToolNames.UpdatePlan) {
        await settle(
          call,
          operation.errorMessage
            ? interruptedOutput(
                `${name} failed with the message: ${operation.errorMessage}`,
              )
            : (operation.contextItems ?? []),
          !!operation.errorMessage,
        );
      } else if (decisions[toolCallId] === "skip") {
        await settle(
          call,
          interruptedOutput(
            `${name} was interrupted. It may have run completely, partly or not at all, and the user chose not to run it again. Check the current state before relying on it.`,
          ),
          true,
        );
      } else {
        dispatch(
          setToolGenerated({
            toolCallId,
            tools: getState().config.config.tools,
          }),
        );
        unwrapResult(
          await dispatch(callToolById({ toolCallId, isAutoApproved: true })),
        );
      }
    }

    const last = getState().session.history.at(-1);
    if (
      open.length === 0 &&
      (last?.message.role === "user" || last?.message.role === "tool")
    ) {
      await dispatch(
        streamThunkWrapper(async () => {
          unwrapResult(await dispatch(streamNormalInput({})));
        }),
      );
    }
  }),
);
