import { configureStore, ThunkDispatch, UnknownAction } from "@reduxjs/toolkit";
import {
  createMigrate,
  MigrationManifest,
  persistReducer,
  persistStore,
} from "redux-persist";
import { createFilter } from "redux-persist-transform-filter";
import autoMergeLevel2 from "redux-persist/es/stateReconciler/autoMergeLevel2";
import { IdeMessenger, IIdeMessenger } from "../context/IdeMessenger";
import { rootReducer } from "./rootReducer";
import { syncPersistedUi } from "./slices/uiSlice";

const PERSISTED_UI_FIELDS = [
  "toolSettings",
  "approvedToolDefinitions",
  "toolGroupSettings",
  "ruleSettings",
  "reasoningSettings",
  "permissionMode",
  "permissionRules",
] as const;

const saveSubsetFilters = [
  createFilter("session", [
    "id",
    "lastSessionId",
    "title",
    "workspaceDirectory",

    // Persist edit mode in case closes in middle
    "mode",

    // higher risk to persist
    // codeBlockApplyStates
    // symbols
  ]),
  createFilter("backgroundSessions", []),
  createFilter("editModeState", [
    "returnToMode",
    "lastNonEditSessionWasEmpty",
    "codeToEdit",
  ]),
  createFilter("config", []),
  createFilter("ui", [
    ...PERSISTED_UI_FIELDS,
    // permissionAuditLog intentionally NOT persisted (slice 3D): the
    // durable, hash-chained core audit log is the source of truth; the
    // redux copy is a session-only cache.
    // autonomousOptInSessionId intentionally NOT persisted: Autonomous
    // requires a fresh explicit opt-in every session.
  ]),
  createFilter("indexing", []),
  createFilter("tabs", ["tabs"]),
  createFilter("profiles", ["preferencesByProfileId", "selectedProfileId"]),
];

const migrations: MigrationManifest = {
  "0": (state) => {
    const oldState = state as any;

    return {
      config: {
        defaultModelTitle: oldState?.state?.defaultModelTitle ?? undefined,
      },
      session: {
        id: oldState?.state?.sessionId ?? "",
      },
      tabs: {
        tabs: [
          {
            id:
              Date.now().toString(36) + Math.random().toString(36).substring(2),
            title: "Chat 1",
            isActive: true,
          },
        ],
      },
      _persist: oldState?._persist,
    };
  },
};

// redux-persist/lib/storage relies on CJS default-export interop that breaks
// in the Vite bundle (storage.getItem is not a function), which prevents the
// persistor from bootstrapping and leaves the GUI blank. Use an explicit
// localStorage adapter instead.
const storage = {
  // Guard against environments without localStorage (e.g. a persist
  // write firing after the jsdom environment has been torn down).
  getItem: (key: string) =>
    Promise.resolve(globalThis.localStorage?.getItem(key) ?? null),
  setItem: (key: string, value: string) =>
    Promise.resolve(globalThis.localStorage?.setItem(key, value)),
  removeItem: (key: string) =>
    Promise.resolve(globalThis.localStorage?.removeItem(key)),
};

const persistConfig = {
  version: 1,
  key: "root",
  storage,
  transforms: [...saveSubsetFilters],
  stateReconciler: autoMergeLevel2,
  migrate: createMigrate(migrations, { debug: false }),
};

const persistedReducer = persistReducer<ReturnType<typeof rootReducer>>(
  persistConfig,
  rootReducer,
);

export function setupStore(options: { ideMessenger?: IIdeMessenger }) {
  const ideMessenger = options.ideMessenger ?? new IdeMessenger();

  return configureStore({
    // persistedReducer causes type errors with async thunks
    reducer: persistedReducer as unknown as typeof rootReducer,
    // reducer: rootReducer,
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({
        serializableCheck: false,
        immutableCheck: { ignoredPaths: [/streamAborter/] },
        thunk: {
          extraArgument: {
            ideMessenger,
          },
        },
      }),
  });
}

export type ThunkExtrasType = { ideMessenger: IIdeMessenger };

export type ThunkApiType = {
  state: RootState;
  extra: ThunkExtrasType;
};

export type AppThunkDispatch = ThunkDispatch<
  RootState,
  ThunkExtrasType,
  UnknownAction
>;

export const store = setupStore({});

export type RootState = ReturnType<typeof rootReducer>;

export type AppDispatch = typeof store.dispatch;

export const persistor = persistStore(store);

export function followPersistedUi(dispatch: AppDispatch) {
  const onStorage = (event: StorageEvent) => {
    if (event.key !== "persist:root" || !event.newValue) {
      return;
    }
    const savedUi = JSON.parse(event.newValue).ui;
    if (typeof savedUi !== "string") {
      return;
    }
    const ui = JSON.parse(savedUi);
    const fields = PERSISTED_UI_FIELDS.filter((field) => field in ui);
    dispatch(
      syncPersistedUi(
        Object.fromEntries(fields.map((field) => [field, ui[field]])),
      ),
    );
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

followPersistedUi(store.dispatch);
