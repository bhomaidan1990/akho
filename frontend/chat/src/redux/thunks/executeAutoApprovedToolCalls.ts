import { unwrapResult } from "@reduxjs/toolkit";
import type { ToolCallState } from "@continuedev/shared";
import type { AppThunkDispatch, RootState } from "../store";
import {
  callToolById,
  canonicalToolCallKey,
  isParallelSafeReadonlyCall,
} from "./callToolById";
import { streamResponseAfterToolCall } from "./streamResponseAfterToolCall";
import { runToolCallsInOrder } from "./toolCallScheduling";

interface AutoApprovedCall {
  toolCallState: ToolCallState;
}

export async function executeAutoApprovedToolCalls(
  toRun: readonly AutoApprovedCall[],
  options: {
    dispatch: AppThunkDispatch;
    getState: () => RootState;
    depth?: number;
    suppressToolContinuation?: boolean;
  },
): Promise<void> {
  if (toRun.length === 0) return;

  const {
    dispatch,
    getState,
    depth = 0,
    suppressToolContinuation = false,
  } = options;
  const tools = getState().config.config.tools;

  await runToolCallsInOrder(
    toRun,
    {
      isParallelSafe: ({ toolCallState }) =>
        isParallelSafeReadonlyCall(toolCallState, tools),
      canonicalKey: ({ toolCallState }) =>
        canonicalToolCallKey(toolCallState),
    },
    async ({ toolCallState }) =>
      unwrapResult(
        await dispatch(
          callToolById({
            toolCallId: toolCallState.toolCallId,
            isAutoApproved: true,
            depth: depth + 1,
            deferStreamResponse: true,
            waitForApplySettle:
              toRun.findIndex(
                (entry) =>
                  entry.toolCallState.toolCallId === toolCallState.toolCallId,
              ) <
              toRun.length - 1,
          }),
        ),
      ),
    async ({ toolCallState }, result) => {
      if (result.streamResponse && !suppressToolContinuation) {
        unwrapResult(
          await dispatch(
            streamResponseAfterToolCall({
              toolCallId: toolCallState.toolCallId,
              depth: depth + 2,
            }),
          ),
        );
      }
    },
  );
}
