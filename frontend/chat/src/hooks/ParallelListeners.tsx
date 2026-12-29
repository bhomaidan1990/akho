import { reasoningSettingKey } from "../redux/slices/uiSlice";
import { createSelector } from "@reduxjs/toolkit";
import {
  SharedConfigSchema,
  modifyAnyConfigWithSharedConfig,
} from "@continuedev/shared/config/sharedConfig";
import { ModelRole } from "@continuedev/shared/config/yaml-schema/browser";
import { resolveAutoCompactSettings } from "@continuedev/shared/util/compactionPolicy";
import { modelSelectionKey } from "@continuedev/shared/llm/modelSelection";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { useStore } from "react-redux";
import { IdeMessengerContext } from "../context/IdeMessenger";
import { isNoticeAcknowledged } from "../util/noticeAck";

import { FromCoreProtocol } from "@continuedev/shared/protocol";
import { useAppDispatch, useAppSelector } from "../redux/hooks";
import { selectDoneApplyStates } from "../redux/selectors/selectToolCalls";
import { RootState } from "../redux/store";
import {
  setConfigLoading,
  setConfigResult,
  updateConfig,
} from "../redux/slices/configSlice";
import { setLastNonEditSessionEmpty } from "../redux/slices/editState";
import {
  initializeProfilePreferences,
  setProfiles,
  setSelectedProfile,
} from "../redux/slices/profilesSlice";
import {
  newSession,
  setHasReasoningEnabled,
  setPlan,
  setIsSessionMetadataLoading,
  setMode,
  pushUserNotice,
  dismissUserNoticeByDedupeKey,
  setUserNotice,
} from "../redux/slices/sessionSlice";
import { setTTSActive } from "../redux/slices/uiSlice";

import {
  modelSupportsImages,
  modelSupportsReasoning,
} from "@continuedev/shared/llm/modelCapabilities";
import { selectSelectedProfile } from "../redux/slices/profilesSlice";
import { cancelStream } from "../redux/thunks/cancelStream";
import { updateSelectedModelByRole } from "../redux/thunks/updateSelectedModelByRole";
import { handleApplyStateUpdate } from "../redux/thunks/handleApplyStateUpdate";
import { loadSession, refreshSessionMetadata } from "../redux/thunks/session";
import { updateFileSymbolsFromHistory } from "../redux/thunks/updateFileSymbols";
import { isDesktopShell } from "../util";
import { setLocalStorage } from "../util/localStorage";
import { migrateLocalStorage } from "../util/migrateLocalStorage";
import { useWebviewListener } from "./useWebviewListener";
import {
  acceptPlanReview,
  buildPlanPanelState,
} from "../components/PlanPanel/PlanPanel";
import {
  approveChangedPlan,
  startPlanImplementation,
} from "../redux/thunks/startPlanImplementation";
import { needsPlanApproval } from "../util/clientTools/planCheck";

const desktopRoles = [
  "chat",
  "edit",
  "apply",
  "autocomplete",
  "embed",
] as const;

const selectDesktopModelState = createSelector(
  [
    (store: RootState) => store.config.config.modelsByRole,
    (store: RootState) => store.config.config.selectedModelByRole,
    (store: RootState) => store.config.config.experimental,
    (store: RootState) => store.profiles.profiles,
    (store: RootState) => store.profiles.selectedProfileId,
  ],
  (
    modelsByRole,
    selectedModelByRole,
    experimental,
    profiles,
    selectedProfileId,
  ) => ({
    roles: {
      ...Object.fromEntries(
        desktopRoles.map((role) => [
          role,
          {
            models: (modelsByRole[role] ?? []).map((model) => {
              const { title, provider, apiBase, origin, originName } = model;
              return {
                key: modelSelectionKey(model),
                title,
                provider,
                apiBase,
                origin,
                originName,
              };
            }),
            selected: selectedModelByRole[role]
              ? modelSelectionKey(selectedModelByRole[role])
              : null,
          },
        ]),
      ),
      imageDescription: {
        models: (modelsByRole.chat ?? [])
          .filter((model) =>
            modelSupportsImages(
              model.provider,
              model.model,
              model.title,
              model.capabilities,
            ),
          )
          .map((model) => {
            const { title, provider, apiBase, origin, originName } = model;
            return {
              key: modelSelectionKey(model),
              title,
              provider,
              apiBase,
              origin,
              originName,
            };
          }),
        selected: experimental?.modelRoles?.imageDescription ?? null,
      },
    },
    autoCompact: resolveAutoCompactSettings(experimental),
    profiles: (profiles ?? []).map(({ id, title }) => ({ id, title })),
    selectedProfileId,
  }),
);

function ParallelListeners() {
  const dispatch = useAppDispatch();
  const store = useStore<RootState>();
  const pending = useAppSelector(selectDoneApplyStates);
  const ideMessenger = useContext(IdeMessengerContext);
  const history = useAppSelector((store) => store.session.history);
  const isInEdit = useAppSelector((store) => store.session.isInEdit);
  const selectedProfileId = useAppSelector(
    (store) => store.profiles.selectedProfileId,
  );
  const reasoningSettings = useAppSelector(
    (store) => store.ui.reasoningSettings,
  );
  const hasDoneInitialConfigLoad = useRef(false);
  const selectedProfile = useAppSelector(selectSelectedProfile);
  const desktopModelState = useAppSelector(selectDesktopModelState);
  const config = useAppSelector((store) => store.config.config);
  const [settingsSave, setSettingsSave] = useState<
    "saving" | "saved" | "failed"
  >("saved");

  // Load symbols for chat on any session change
  const sessionId = useAppSelector((state) => state.session.id);
  const plan = useAppSelector((state) => state.session.plan);
  const isStreaming = useAppSelector((state) => state.session.isStreaming);
  const lastSessionId = useAppSelector((store) => store.session.lastSessionId);
  const [initialSession] = useState({
    id: sessionId,
    restore: sessionId || lastSessionId,
  });

  const handleConfigUpdate = useCallback(
    async (isInitial: boolean, result: FromCoreProtocol["configUpdate"][0]) => {
      const { result: configResult, profileId, profiles } = result;
      if (isInitial && hasDoneInitialConfigLoad.current) {
        return;
      }
      if (configResult.configLoadInterrupted || !configResult.config) {
        return;
      }
      hasDoneInitialConfigLoad.current = true;
      dispatch(setProfiles(profiles));
      dispatch(setSelectedProfile(profileId));
      dispatch(setConfigResult(configResult));

      const isNewProfileId = profileId && profileId !== selectedProfileId;

      if (isNewProfileId) {
        dispatch(
          initializeProfilePreferences({
            defaultSlashCommands: [],
            profileId,
          }),
        );
      }

      // Perform any actions needed with the config
      if (configResult.config?.ui?.fontSize) {
        setLocalStorage("fontSize", configResult.config.ui.fontSize);
        document.body.style.fontSize = `${configResult.config.ui.fontSize}px`;
      }

      const chatModel = configResult.config?.selectedModelByRole.chat;
      const supportsReasoning = modelSupportsReasoning(chatModel);
      const isReasoningDisabled =
        chatModel?.completionOptions?.reasoning === false;
      const wasReasoningPreviouslyEnabled = chatModel
        ? (reasoningSettings[reasoningSettingKey(chatModel)] ??
            reasoningSettings[chatModel.title]) !== false
        : true;
      dispatch(
        setHasReasoningEnabled(
          supportsReasoning &&
            !isReasoningDisabled &&
            wasReasoningPreviouslyEnabled,
        ),
      );
    },
    [dispatch, hasDoneInitialConfigLoad, selectedProfileId, reasoningSettings],
  );

  // Load config from the IDE
  useEffect(() => {
    async function initialLoadConfig() {
      dispatch(setIsSessionMetadataLoading(true));
      dispatch(setConfigLoading(true));
      const result = await ideMessenger.request(
        "config/getSerializedProfileInfo",
        undefined,
      );
      if (result.status === "success") {
        await handleConfigUpdate(true, result.content);
      }
      dispatch(setConfigLoading(false));
      if (initialSession.restore && hasDoneInitialConfigLoad.current) {
        await dispatch(
          loadSession({
            sessionId: initialSession.restore,
            saveCurrentSession: false,
            restoreIfIdle: initialSession.id,
          }),
        );
      }
    }
    void initialLoadConfig();
    const interval = setInterval(() => {
      if (hasDoneInitialConfigLoad.current) {
        // Init to run on initial config load
        void dispatch(updateFileSymbolsFromHistory());
        void dispatch(refreshSessionMetadata({}));

        // This triggers sending pending status to the GUI for relevant docs indexes
        clearInterval(interval);
      } else {
        void initialLoadConfig();
      }
    }, 2_000);

    return () => clearInterval(interval);
  }, [hasDoneInitialConfigLoad, ideMessenger, initialSession]);

  useWebviewListener(
    "configUpdate",
    async (update) => {
      if (!update) {
        return;
      }
      await handleConfigUpdate(false, update);
    },
    [handleConfigUpdate],
  );

  useEffect(() => {
    if (sessionId) {
      void dispatch(updateFileSymbolsFromHistory());
    }
  }, [sessionId]);

  // ON LOAD
  useEffect(() => {
    // Override persisted state
    void dispatch(cancelStream());
  }, []);

  // IDE event listeners
  useWebviewListener("setTTSActive", async (status) => {
    dispatch(setTTSActive(status));
  });

  useWebviewListener("ttsUnavailable", async ({ message }) => {
    if (!isNoticeAcknowledged("tts-unavailable")) {
      dispatch(
        setUserNotice({
          level: "warning",
          message,
          id: "tts-unavailable",
        } as any),
      );
    }
  });

  useWebviewListener("desktop/notice", async (notice) => {
    if (!isNoticeAcknowledged(notice.id)) {
      dispatch(pushUserNotice(notice));
    }
  });

  // MCP connection cards: connecting progress, then green connected
  // with tool count, or a red error card with Retry. Same dedupe key
  // per server, so one card evolves instead of stacking duplicates.
  const mcpStatuses = useAppSelector(
    (store) => store.config.config.mcpServerStatuses,
  );
  // MCP cards render in the shell center editor, under Start
  // working, outside the chat section. Same BroadcastChannel
  // mechanism as settings. Without a desktop window id (VS Code)
  // cards stay in chat as before.
  const mcpNoticeChannel = useRef<BroadcastChannel | undefined>(undefined);
  if (!mcpNoticeChannel.current && window.windowId) {
    mcpNoticeChannel.current = new BroadcastChannel(
      `mcp-notices:${window.windowId}`,
    );
    mcpNoticeChannel.current.onmessage = ({ data }) => {
      if (typeof data?.retry === "string") {
        void ideMessenger?.request("mcp/reloadServer", { id: data.retry });
      }
    };
  }
  const postMcpNotice = (notice: Record<string, unknown>) => {
    if (mcpNoticeChannel.current) {
      mcpNoticeChannel.current.postMessage({ notice });
    } else {
      dispatch(pushUserNotice(notice as never));
    }
  };
  const previousMcpStatus = useRef(new Map<string, string>());
  useEffect(() => {
    for (const server of Array.isArray(mcpStatuses) ? mcpStatuses : []) {
      const previous = previousMcpStatus.current.get(server.id);
      if (previous === server.status) continue;
      previousMcpStatus.current.set(server.id, server.status);
      if (previous === undefined && server.status === "connected") {
        // Already connected on first sight (startup or config
        // reload): seed silently, no green card spam.
        continue;
      }
      if (server.status === "disabled" || server.status === "not-connected") {
        if (mcpNoticeChannel.current) {
          mcpNoticeChannel.current.postMessage({
            dismiss: `mcp-connection:${server.id}`,
          });
        } else {
          dispatch(dismissUserNoticeByDedupeKey(`mcp-connection:${server.id}`));
        }
        continue;
      }
      const titled = server.name.charAt(0).toUpperCase() + server.name.slice(1);
      const display = /mcp$/i.test(titled) ? titled : `${titled} MCP`;
      if (server.status === "connecting") {
        postMcpNotice({
          level: "info",
          title: `Connecting to ${display}`,
          message: "Connecting...",
          progress: null,
          dedupeKey: `mcp-connection:${server.id}`,
          autoDismissMs: 0,
        });
      } else if (server.status === "connected") {
        postMcpNotice({
          level: "success",
          title: `${display} connected`,
          message: `${server.tools.length} tools available.`,
          progress: 1,
          dedupeKey: `mcp-connection:${server.id}`,
        });
      } else if (server.status === "error") {
        postMcpNotice({
          level: "error",
          title: `${display} could not start`,
          message:
            server.errors[0] ??
            "The connection failed. Your chat was not interrupted.",
          details: [...server.errors, server.lastStderr]
            .filter(Boolean)
            .join("\n"),
          dedupeKey: `mcp-connection:${server.id}`,
          actions: [
            {
              id: `mcp-retry:${server.id}`,
              label: "Retry",
              style: "primary",
            },
          ],
        });
      }
    }
  }, [dispatch, mcpStatuses]);

  useWebviewListener(
    "updateApplyState",
    async (state) => {
      void dispatch(handleApplyStateUpdate(state));
    },
    [],
  );

  useWebviewListener(
    "desktop/settleReview",
    async ({ sessionId, workspaceId, txId, accept }) => {
      const state = store.getState();
      if (!isDesktopShell() || sessionId !== state.session.id) return;
      const edit = selectDoneApplyStates(state).find(
        (item) => item.txId === txId && item.workspaceId === workspaceId,
      );
      if (!edit) return;
      ideMessenger.post(accept ? "acceptDiff" : "rejectDiff", {
        txId,
        workspaceId,
        streamId: edit.streamId,
        engineGeneration: edit.engineGeneration,
        filepath: edit.filepath,
      });
    },
    [store],
  );

  useEffect(() => {
    if (isDesktopShell()) {
      ideMessenger.post("desktop/reviewState", {
        sessionId,
        txIds: pending.flatMap((edit) => (edit.txId ? [edit.txId] : [])),
      });
    }
  }, [ideMessenger, sessionId, pending]);

  useEffect(() => {
    if (isDesktopShell()) {
      ideMessenger.post(
        "desktop/planState",
        buildPlanPanelState(sessionId, plan, isStreaming),
      );
    }
  }, [ideMessenger, sessionId, plan, isStreaming]);

  const sessionMode = useAppSelector((store) => store.session.mode);
  useEffect(() => {
    if (isDesktopShell()) {
      ideMessenger.post("desktop/modeState", { mode: sessionMode });
    }
  }, [ideMessenger, sessionMode]);

  useWebviewListener("desktop/setMode", async ({ mode: nextMode }) => {
    if (!isDesktopShell()) return;
    const state = store.getState();
    if (nextMode === state.session.mode) return;
    if (nextMode === "agent") {
      const plan = state.session.plan;
      if (
        state.session.mode === "plan" &&
        plan &&
        plan.tasks.length > 0 &&
        plan.tasks.some((task) => task.status !== "completed") &&
        !state.session.isStreaming
      ) {
        void dispatch(startPlanImplementation());
        return;
      }
      dispatch(setMode("agent"));
    } else if (nextMode === "chat" || nextMode === "plan") {
      dispatch(setMode(nextMode));
    }
  });

  useWebviewListener(
    "desktop/planAction",
    async ({ sessionId: actionSessionId, action, taskId, snapshot }) => {
      const state = store.getState();
      if (!isDesktopShell() || actionSessionId !== state.session.id) return;
      const currentPlan = state.session.plan;
      if (!currentPlan) return;
      try {
        if (action === "acceptReview" && taskId) {
          dispatch(setPlan(acceptPlanReview(currentPlan, taskId, snapshot)));
        } else if (action === "start") {
          if (needsPlanApproval(currentPlan, state.session.id)) {
            await dispatch(approveChangedPlan());
          } else {
            await dispatch(startPlanImplementation()).unwrap();
          }
        }
      } catch (error) {
        dispatch(
          setUserNotice({
            message: "Could not start the implementation.",
            details: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    },
    [store],
  );

  useEffect(() => {
    if (!isInEdit) {
      dispatch(setLastNonEditSessionEmpty(history.length === 0));
    }
  }, [isInEdit, history]);

  useEffect(() => {
    migrateLocalStorage(dispatch);
  }, []);

  useEffect(() => {
    if (isDesktopShell()) {
      ideMessenger.post("desktop/modelState", {
        ...desktopModelState,
        save: settingsSave,
      });
    }
  }, [desktopModelState, settingsSave]);

  useWebviewListener(
    "desktop/selectModel",
    async ({ role, title }) => {
      await dispatch(
        updateSelectedModelByRole({
          selectedProfile,
          role: role as ModelRole,
          modelTitle: title,
          onSave: setSettingsSave,
        }),
      );
    },
    [selectedProfile],
  );

  useWebviewListener(
    "desktop/selectProfile",
    async ({ id }) => {
      dispatch(setSelectedProfile(id));
      ideMessenger.post("didChangeSelectedProfile", { id });
    },
    [],
  );

  useWebviewListener(
    "desktop/updateSharedConfig",
    async (sharedConfig) => {
      dispatch(
        updateConfig(
          modifyAnyConfigWithSharedConfig(
            config,
            sharedConfig as SharedConfigSchema,
          ),
        ),
      );
      setSettingsSave("saving");
      const { status } = await ideMessenger.request(
        "config/updateSharedConfig",
        sharedConfig as SharedConfigSchema,
      );
      setSettingsSave(status === "success" ? "saved" : "failed");
    },
    [config],
  );

  useWebviewListener(
    "desktop/newConfig",
    async () => {
      ideMessenger.post("config/newAssistantFile", undefined);
    },
    [],
  );

  return <></>;
}

export default ParallelListeners;
