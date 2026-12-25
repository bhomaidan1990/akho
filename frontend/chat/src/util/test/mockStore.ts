import { configureStore } from "@reduxjs/toolkit";
import { copyOf } from "@continuedev/shared/util";
import { vi } from "vitest";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { INITIAL_CONFIG_SLICE } from "../../redux/slices/configSlice";
import { INITIAL_EDIT_STATE } from "../../redux/slices/editState";
import { INITIAL_INDEXING_STATE } from "../../redux/slices/indexingSlice";
import { INITIAL_PROFILES_STATE } from "../../redux/slices/profilesSlice";
import { INITIAL_SESSION_STATE } from "../../redux/slices/sessionSlice";
import { INITIAL_TABS_STATE } from "../../redux/slices/tabsSlice";
import { DEFAULT_UI_SLICE } from "../../redux/slices/uiSlice";
import { rootReducer } from "../../redux/rootReducer";
import { AppThunkDispatch, RootState } from "../../redux/store";

// TODO remove non-serializable streamAborter, causes headaches
export const getEmptyRootState: () => RootState = () => {
  const withoutSession: Omit<RootState, "session"> = {
    backgroundSessions: {},
    config: INITIAL_CONFIG_SLICE,
    ui: DEFAULT_UI_SLICE,
    editModeState: INITIAL_EDIT_STATE,
    indexing: INITIAL_INDEXING_STATE,
    profiles: INITIAL_PROFILES_STATE,
    tabs: INITIAL_TABS_STATE,
  };
  const { streamAborter, ...serializableSession } = INITIAL_SESSION_STATE;
  const sessionCopy = copyOf(serializableSession) as Omit<
    RootState["session"],
    "streamAborter"
  >;
  const withoutSessionCopy = copyOf(withoutSession) as Omit<
    RootState,
    "session"
  >;
  return {
    ...withoutSessionCopy,
    session: {
      ...sessionCopy,
      streamAborter: new AbortController(),
    },
  };
};

export type MockStore = Omit<ReturnType<typeof configureStore>, "dispatch"> & {
  // Typed like the real store dispatch, so tests dispatch async thunks
  // without casts. The override below intercepts thunk functions and
  // supplies the mock messenger as the thunk extra argument.
  dispatch: AppThunkDispatch;
  mockIdeMessenger: MockIdeMessenger;
  getActions: () => any[];
  clearActions: () => void;
};

export const createMockStore = (
  initialState?: Partial<RootState>,
  mockMessenger?: MockIdeMessenger,
): MockStore => {
  const mockIdeMessenger = mockMessenger ?? new MockIdeMessenger();

  const store = configureStore({
    reducer: rootReducer,
    preloadedState: {
      ...getEmptyRootState(),
      ...initialState,
    },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({
        immutableCheck: {
          ignoredPaths: ["session.streamAborter", "backgroundSessions"],
        },
        serializableCheck: {
          ignoredPaths: [
            "session.streamAborter",
            "backgroundSessions",
            "ui.dialogMessage",
          ],
          ignoredActions: ["ui/setDialogMessage"],
        },
        thunk: {
          extraArgument: {
            ideMessenger: mockIdeMessenger,
          },
        },
      }),
  });

  // Add getActions method for testing
  const actions: any[] = [];
  const originalDispatch = store.dispatch;

  // Override dispatch to track actions and inject ideMessenger
  store.dispatch = vi.fn((action: any) => {
    if (typeof action === "function") {
      // For thunks, provide the extra argument with ideMessenger
      return action(store.dispatch, store.getState, {
        ideMessenger: mockIdeMessenger,
      });
    }
    actions.push(action);
    return originalDispatch(action);
  });

  // Expose mockIdeMessenger so tests can configure it
  return {
    ...store,
    mockIdeMessenger,
    getActions: () => actions,
    clearActions: () => actions.splice(0, actions.length),
  } as MockStore;
};
