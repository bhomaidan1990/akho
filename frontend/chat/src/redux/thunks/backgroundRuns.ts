import { canStop, pinToSession } from "../sessionScope";
import { closeBackgroundSession, newSession } from "../slices/sessionSlice";
import { AppThunkDispatch, RootState } from "../store";
import { cancelStream } from "./cancelStream";
import { loadSession, saveCurrentSession } from "./session";

export function stopBackgroundRun(sessionId: string) {
  return pinToSession(async (dispatch: AppThunkDispatch) => {
    await dispatch(cancelStream());
    await dispatch(
      saveCurrentSession({ openNewSession: false, generateTitle: false }),
    ).unwrap();
  }, sessionId);
}

/**
 * Close a task tab without deleting its saved history. A background task
 * is stopped first, then removed from the open tasks. Closing the shown
 * task saves it, then shows another open task or a fresh session.
 */
export function closeTaskTab(sessionId: string) {
  return async (dispatch: AppThunkDispatch, getState: () => RootState) => {
    const { session, backgroundSessions } = getState();
    const background = backgroundSessions[sessionId];
    if (background) {
      if (canStop(background)) {
        await dispatch(stopBackgroundRun(sessionId));
      }
      dispatch(closeBackgroundSession(sessionId));
      return;
    }
    if (session.id !== sessionId) return;
    if (canStop(session)) {
      await dispatch(
        pinToSession((dispatch) => dispatch(cancelStream()), sessionId),
      );
    }
    await dispatch(
      saveCurrentSession({ openNewSession: false, generateTitle: true }),
    ).unwrap();
    const nextId = Object.keys(getState().backgroundSessions)[0];
    if (nextId) {
      await dispatch(
        loadSession({ sessionId: nextId, saveCurrentSession: false }),
      ).unwrap();
    } else {
      dispatch(newSession());
    }
  };
}
