import type { ToolCallState } from "@continuedev/shared";
import { classifyToolRisk } from "@continuedev/shared/tools/permissions/permissionModes";
import { getTerminalCommand } from "../util/toolCallState";
import { hasOpenApproval, isRunning } from "./sessionScope";
import { setQueuedFor } from "./slices/sessionSlice";
import type { AppThunkDispatch, RootState } from "./store";

const workspace: { editor?: { id: string; isActive: () => boolean } } = {};

export function changesWorkspace(call: ToolCallState) {
  return (
    getTerminalCommand(call) !== undefined ||
    ["write", "shell", "unknown"].includes(
      classifyToolRisk(call.toolCall.function.name, {
        isMcp: !!call.tool?.uri,
        readonly: call.tool?.readonly,
      }),
    )
  );
}

export const isPlanRun = ({ plan }: RootState["session"]) =>
  plan?.status === "approved" || plan?.status === "in_progress";

export async function waitForWorkspace(
  dispatch: AppThunkDispatch,
  getState: () => RootState,
) {
  const { id, streamAborter } = getState().session;
  const { signal } = streamAborter;
  if (!isPlanRun(getState().session)) return;

  const isHeld = () =>
    workspace.editor?.id !== id && !!workspace.editor?.isActive();
  const isHidden = () => !!getState().backgroundSessions[id];

  if (isHeld() && isHidden()) {
    dispatch(setQueuedFor("other run's edits"));
    while (isHeld() && isHidden() && !signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (signal.aborted) return;
    dispatch(setQueuedFor(undefined));
  }
  if (isHeld()) return;
  workspace.editor = {
    id,
    isActive: () => {
      const { session } = getState();
      return (
        session.id === id && (isRunning(session) || hasOpenApproval(session))
      );
    },
  };
}
