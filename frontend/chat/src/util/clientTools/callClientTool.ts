import { ContextItem, ToolCallState } from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import {
  ContinueError,
  ContinueErrorReason,
} from "@continuedev/shared/util/errors";
import { IIdeMessenger } from "../../context/IdeMessenger";
import { AppThunkDispatch, RootState } from "../../redux/store";
import {
  registerClientToolCall,
  unregisterClientToolCall,
} from "./clientToolAbort";
import { editToolImpl } from "./editImpl";
import { multiEditImpl } from "./multiEditImpl";
import { singleFindAndReplaceImpl } from "./singleFindAndReplaceImpl";
import { createPlanImpl, updatePlanImpl } from "./planImpl";

export interface ClientToolExtras {
  getState: () => RootState;
  dispatch: AppThunkDispatch;
  ideMessenger: IIdeMessenger;
  /** True when policy auto-approved this call in its generated batch,
   * false or undefined when the user approved it individually. */
  isAutoApproved?: boolean;
  /** Aborted by Stop or skip for this exact toolCallId. Impls must
   * check it before mutating state or starting apply. */
  signal?: AbortSignal;
}

export interface ClientToolOutput {
  output: ContextItem[] | undefined;
  respondImmediately: boolean;
}

export interface ClientToolResult extends ClientToolOutput {
  error?: ContinueError;
  /** True when Stop or skip aborted this call; output must not apply. */
  aborted?: boolean;
}

export type ClientToolImpl = (
  args: any,
  toolCallId: string,
  extras: ClientToolExtras,
) => Promise<ClientToolOutput>;

export async function callClientTool(
  toolCallState: ToolCallState,
  extras: ClientToolExtras,
): Promise<ClientToolResult> {
  const { toolCall, parsedArgs } = toolCallState;
  const signal = registerClientToolCall(toolCallState.toolCallId);
  const extrasWithSignal: ClientToolExtras = { ...extras, signal };
  try {
    let output: ClientToolOutput;
    switch (toolCall.function.name) {
      case BuiltInToolNames.EditExistingFile:
        output = await editToolImpl(parsedArgs, toolCall.id, extrasWithSignal);
        break;
      case BuiltInToolNames.SingleFindAndReplace:
        output = await singleFindAndReplaceImpl(
          parsedArgs,
          toolCall.id,
          extrasWithSignal,
        );
        break;
      case BuiltInToolNames.MultiEdit:
        output = await multiEditImpl(parsedArgs, toolCall.id, extrasWithSignal);
        break;
      case BuiltInToolNames.CreatePlan:
        output = await createPlanImpl(
          parsedArgs,
          toolCall.id,
          extrasWithSignal,
        );
        break;
      case BuiltInToolNames.UpdatePlan:
        output = await updatePlanImpl(
          parsedArgs,
          toolCall.id,
          extrasWithSignal,
        );
        break;
      default:
        throw new Error(`Invalid client tool name ${toolCall.function.name}`);
    }
    if (signal.aborted) {
      return { respondImmediately: false, output: undefined, aborted: true };
    }
    return output;
  } catch (e) {
    if (signal.aborted) {
      return { respondImmediately: false, output: undefined, aborted: true };
    }
    return {
      respondImmediately: true,
      error:
        e instanceof ContinueError
          ? e
          : e instanceof Error
            ? new ContinueError(ContinueErrorReason.Unspecified, e.message)
            : new ContinueError(ContinueErrorReason.Unknown, String(e)),
      output: undefined,
    };
  } finally {
    unregisterClientToolCall(toolCallState.toolCallId);
  }
}
