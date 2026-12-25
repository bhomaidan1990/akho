import { combineReducers, UnknownAction } from "@reduxjs/toolkit";
import { Session } from "@continuedev/shared";
import { hasOpenApproval, isRunning } from "./sessionScope";
import configReducer from "./slices/configSlice";
import editModeStateReducer from "./slices/editState";
import indexingReducer from "./slices/indexingSlice";
import { profilesReducer } from "./slices/profilesSlice";
import sessionReducer, {
  closeBackgroundSession,
  deleteSessionMetadata,
  newSession,
  updateSessionMetadata,
} from "./slices/sessionSlice";
import tabsReducer from "./slices/tabsSlice";
import uiReducer from "./slices/uiSlice";

type SessionState = ReturnType<typeof sessionReducer>;

const slicesReducer = combineReducers({
  session: sessionReducer,
  backgroundSessions: (state: Record<string, SessionState> = {}) => state,
  ui: uiReducer,
  editModeState: editModeStateReducer,
  config: configReducer,
  indexing: indexingReducer,
  tabs: tabsReducer,
  profiles: profilesReducer,
});

type State = ReturnType<typeof slicesReducer>;

const sharedFields = (session: SessionState) => ({
  allSessionMetadata: session.allSessionMetadata,
  isSessionMetadataLoading: session.isSessionMetadataLoading,
});

function reduceShowSession(state: State, payload?: Session): State {
  const { session } = state;
  const backgroundSessions = { ...state.backgroundSessions };
  const staysOpen =
    !session.isInEdit && (isRunning(session) || hasOpenApproval(session));
  if (staysOpen) backgroundSessions[session.id] = session;

  const parked = payload && backgroundSessions[payload.sessionId];
  if (parked) {
    delete backgroundSessions[payload.sessionId];
    return {
      ...state,
      backgroundSessions,
      session: {
        ...parked,
        ...sharedFields(session),
        applyStatesBySession: {
          ...session.applyStatesBySession,
          [session.id]: session.codeBlockApplyStates.states,
        },
        lastSessionId: session.id,
        mainEditorContentTrigger:
          parked.mainEditorContentTrigger ?? parked.composerDraft,
      },
    };
  }
  return {
    ...state,
    backgroundSessions,
    session: sessionReducer(
      staysOpen
        ? { ...session, streamAborter: new AbortController() }
        : session,
      newSession(payload),
    ),
  };
}

export function rootReducer(
  state: State | undefined,
  action: UnknownAction,
): State {
  const id = (action.meta as { backgroundSessionId?: string } | undefined)
    ?.backgroundSessionId;
  if (!state) return slicesReducer(state, action);
  if (id === undefined) {
    if (
      newSession.match(action) &&
      action.payload?.sessionId !== state.session.id
    ) {
      return reduceShowSession(state, action.payload);
    }
    const next = slicesReducer(state, action);
    if (updateSessionMetadata.match(action)) {
      const { sessionId, title } = action.payload;
      const renamed = next.backgroundSessions[sessionId];
      if (!renamed || !title) return next;
      return {
        ...next,
        backgroundSessions: {
          ...next.backgroundSessions,
          [sessionId]: { ...renamed, title },
        },
      };
    }
    if (closeBackgroundSession.match(action)) {
      const { [action.payload]: _closed, ...backgroundSessions } =
        next.backgroundSessions;
      return { ...next, backgroundSessions };
    }
    if (!deleteSessionMetadata.match(action)) return next;
    const { [action.payload]: _deleted, ...backgroundSessions } =
      next.backgroundSessions;
    return { ...next, backgroundSessions };
  }

  const background = state.backgroundSessions[id];
  if (!background) {
    return { ...slicesReducer(state, action), session: state.session };
  }
  const next = slicesReducer(
    { ...state, session: { ...background, ...sharedFields(state.session) } },
    action,
  );
  return {
    ...next,
    session: { ...state.session, ...sharedFields(next.session) },
    backgroundSessions: { ...state.backgroundSessions, [id]: next.session },
  };
}
