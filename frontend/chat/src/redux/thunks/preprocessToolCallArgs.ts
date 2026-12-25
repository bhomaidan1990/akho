import { ToolCallState } from "@continuedev/shared";
import { ContinueErrorReason } from "@continuedev/shared/util/errors";

import { IIdeMessenger } from "../../context/IdeMessenger";
import {
  budgetToolOutputForModel,
  CLIENT_TOOL_ERROR_CHAR_CAP,
} from "../../util/toolOutputBudget";
import {
  errorToolCall,
  setProcessedToolCallArgs,
  updateToolCallOutput,
} from "../slices/sessionSlice";
import { AppThunkDispatch } from "../store";

export async function preprocessToolCalls(
  dispatch: AppThunkDispatch,
  ideMessenger: IIdeMessenger,
  generatedToolCalls: ToolCallState[],
  compressionEnabled: boolean = true,
): Promise<void> {
  // Tool call pre-processing
  await Promise.all(
    generatedToolCalls.map(async (tcState) => {
      if (!tcState.tool) return;
      let errorReason: ContinueErrorReason | undefined = undefined;
      let errorMessage: string | undefined = undefined;
      let preprocessedArgs: Record<string, unknown> | undefined = undefined;
      const result = await ideMessenger.request("tools/preprocessArgs", {
        toolName: tcState.toolCall.function.name,
        args: tcState.parsedArgs,
      });
      if (result.status === "success") {
        preprocessedArgs = result.content.preprocessedArgs;
        errorMessage = result.content.errorMessage;
        errorReason = result.content.errorReason;
      } else {
        errorMessage = result.error;
        errorReason = ContinueErrorReason.Unknown;
      }
      if (errorReason) {
        dispatch(
          errorToolCall({
            toolCallId: tcState.toolCallId,
          }),
        );
        dispatch(
          updateToolCallOutput({
            toolCallId: tcState.toolCallId,
            contextItems:
              budgetToolOutputForModel(
                [
                  {
                    icon: "problems",
                    name: "Tool Call Error",
                    description: "",
                    content: `${tcState.toolCall.function.name} could not be prepared: ${errorMessage}\n\nPlease try something else or request further instructions.`,
                    hidden: false,
                  },
                ],
                CLIENT_TOOL_ERROR_CHAR_CAP,
                compressionEnabled,
              ) ?? [],
          }),
        );
      } else if (preprocessedArgs) {
        dispatch(
          setProcessedToolCallArgs({
            toolCallId: tcState.toolCallId,
            newArgs: preprocessedArgs,
          }),
        );
      }
    }),
  );
}
