import { useAppDispatch, useAppSelector } from "../redux/hooks";
import { setWorkspaceSwitchNotice } from "../redux/slices/sessionSlice";

/**
 * Shown when opening a workspace would have restored a session recorded
 * under a different workspace. A fresh session was started instead; the
 * previous session is preserved in history for its own workspace.
 */
export default function WorkspaceSwitchNotice() {
  const dispatch = useAppDispatch();
  const notice = useAppSelector((state) => state.session.workspaceSwitchNotice);
  if (!notice) {
    return null;
  }
  const from = notice.fromWorkspace || "an unknown workspace";
  return (
    <div
      data-testid="workspace-switch-notice"
      className="relative m-2 flex flex-col gap-1 rounded-md border border-solid border-border bg-transparent p-4"
    >
      <p className="thread-message text-center">
        {`Workspace changed from ${from} to ${notice.toWorkspace}. Started a fresh session so the previous conversation does not leak into this workspace. The previous session is preserved in history.`}
      </p>
      <div className="flex flex-row items-center justify-center">
        <span
          className="cursor-pointer text-xs hover:underline"
          onClick={() => dispatch(setWorkspaceSwitchNotice(undefined))}
        >
          Dismiss
        </span>
      </div>
    </div>
  );
}
