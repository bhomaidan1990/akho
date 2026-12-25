import type { AsyncThunk } from "@reduxjs/toolkit";
import { modelSelectionKey } from "@continuedev/shared/llm/modelSelection";
import type { AppThunkDispatch, RootState, ThunkExtrasType } from "./store";

type Thunk<R> = (
  dispatch: AppThunkDispatch,
  getState: () => RootState,
  extra: ThunkExtrasType,
) => R;

export function isRunning({
  isStreaming,
  history,
  compactionLoading,
  interrupted,
}: RootState["session"]): boolean {
  if (interrupted) return false;
  return (
    isStreaming ||
    Object.values(compactionLoading).includes(true) ||
    history.some((item) =>
      item.toolCallStates?.some((call) => call.status === "calling"),
    )
  );
}

export const hasOpenApproval = ({ history }: RootState["session"]) =>
  history.some((item) =>
    item.toolCallStates?.some((call) => call.status === "generated"),
  );

export function getRunStatus(session: RootState["session"]) {
  const tasks = session.plan?.tasks ?? [];
  if (session.queuedFor) return "waiting";
  if (session.codeBlockApplyStates.states.some((s) => s.status === "done")) {
    return "review";
  }
  if (isRunning(session)) return "running";
  if (hasOpenApproval(session)) return "approval";
  if (tasks.some((task) => task.checkResult?.review)) return "review";
  if (session.runFailed || tasks.some((task) => task.status === "blocked")) {
    return "blocked";
  }
  return "done";
}

export const isUnfinished = (session: RootState["session"]) =>
  session.interrupted || ["running", "waiting"].includes(getRunStatus(session));

export const canStop = (session: RootState["session"]) =>
  isRunning(session) || hasOpenApproval(session);

export function pinToSession<R>(thunk: Thunk<R>, sessionId?: string): Thunk<R> {
  return (dispatch, getState, extra) => {
    const id = sessionId ?? getState().session.id;
    const getPinnedState = () => {
      const state = getState();
      const session =
        state.session.id === id ? state.session : state.backgroundSessions[id];
      if (!session) return state;
      const pinned = session === state.session ? state : { ...state, session };
      const { config } = state.config;
      const key = session.runModelKey;
      const selected = config.selectedModelByRole.chat;
      if (!key || (selected && modelSelectionKey(selected) === key)) {
        return pinned;
      }
      const chat =
        config.modelsByRole.chat.find(
          (model) => modelSelectionKey(model) === key,
        ) ?? null;
      return {
        ...pinned,
        config: {
          ...state.config,
          config: {
            ...config,
            selectedModelByRole: { ...config.selectedModelByRole, chat },
          },
        },
      };
    };
    const pinnedDispatch = ((action: any) => {
      if (typeof action === "function") {
        return action(pinnedDispatch, getPinnedState, extra);
      }
      return dispatch(
        getState().session.id === id
          ? action
          : { ...action, meta: { ...action.meta, backgroundSessionId: id } },
      );
    }) as AppThunkDispatch;
    return thunk(pinnedDispatch, getPinnedState, extra);
  };
}

export function pinnedThunk<T extends AsyncThunk<any, any, any>>(thunk: T): T {
  const create = (arg: unknown) => pinToSession(thunk(arg) as Thunk<unknown>);
  return Object.assign(create, thunk) as unknown as T;
}
