import { createAsyncThunk } from "@reduxjs/toolkit";
import { sanitizePermissionMode } from "@continuedev/shared/tools/permissions/permissionModes";
import { BUILT_IN_GROUP_NAME } from "@continuedev/shared/tools/builtIn";
import { applyToolOverrides } from "@continuedev/shared/tools/applyToolOverrides";
import {
  mcpModelCapabilityForModels,
  modelKindForModel,
} from "../util/mcpModelCapability";
import { asTerminalCall } from "../../util/clientTools/planCheck";
import { selectActiveTools } from "../selectors/selectActiveTools";
import { selectPendingToolCalls } from "../selectors/selectToolCalls";
import { selectSelectedChatModel } from "../slices/configSlice";
import { setInactive, setUserNotice } from "../slices/sessionSlice";
import { RootState, ThunkApiType } from "../store";
import { evaluateToolPolicies } from "./evaluateToolPolicies";
import { executeAutoApprovedToolCalls } from "./executeAutoApprovedToolCalls";

const resumingSessions = new Set<string>();

function isAutonomousForCurrentSession(state: RootState): boolean {
  return (
    state.ui.permissionMode === "autonomous" &&
    state.ui.autonomousOptInSessionId !== null &&
    state.ui.autonomousOptInSessionId === state.session.id
  );
}

export const resumeAutonomousPendingToolCalls = createAsyncThunk<
  void,
  void,
  ThunkApiType
>(
  "chat/resumeAutonomousPendingToolCalls",
  async (_args, { dispatch, extra, getState }) => {
    const initial = getState();
    const sessionId = initial.session.id;
    if (
      !sessionId ||
      initial.session.isStreaming ||
      !isAutonomousForCurrentSession(initial) ||
      resumingSessions.has(sessionId)
    ) {
      return;
    }

    resumingSessions.add(sessionId);
    try {
      const state = getState();
      if (
        state.session.id !== sessionId ||
        state.session.isStreaming ||
        !isAutonomousForCurrentSession(state)
      ) {
        return;
      }

      const pending = selectPendingToolCalls(state);
      if (pending.length === 0) return;

      const selectedChatModel = selectSelectedChatModel(state);
      if (!selectedChatModel) {
        dispatch(setInactive());
        return;
      }

      let activeTools = selectActiveTools(state);
      if (selectedChatModel.toolOverrides?.length) {
        const { tools: overriddenTools, errors } = applyToolOverrides(
          activeTools,
          selectedChatModel.toolOverrides,
        );
        activeTools = overriddenTools;
        for (const error of errors) {
          if (!error.fatal) {
            console.warn(`Tool override warning: ${error.message}`);
          }
        }
      }

      const policies = await evaluateToolPolicies(
        dispatch,
        extra.ideMessenger,
        activeTools,
        pending.map((call) => asTerminalCall(call, activeTools)),
        state.ui.toolSettings,
        state.config.config.tools,
        state.ui.toolGroupSettings,
        state.session.mode ?? "agent",
        state.ui.approvedToolDefinitions,
        {
          mode: sanitizePermissionMode(state.ui.permissionMode),
          rules: state.ui.permissionRules ?? [],
          autonomousOptedIn: true,
          sessionId,
          modelCapability: mcpModelCapabilityForModels(
            selectedChatModel,
            state.config.config.modelsByRole?.chat,
            state.config.config.experimental?.modelRoles?.imageDescription,
          ),
          mcpServerStatuses: state.config.config.mcpServerStatuses,
          modelKind: modelKindForModel(
            selectedChatModel,
            state.config.config.experimental?.onlyUseSystemMessageTools,
          ),
        },
        state.config.config.experimental?.toolOutputCompression?.enabled !==
          false,
      );

      const current = getState();
      if (
        current.session.id !== sessionId ||
        current.session.isStreaming ||
        !isAutonomousForCurrentSession(current)
      ) {
        return;
      }

      if (policies.some(({ mcpLoopStop }) => mcpLoopStop)) {
        dispatch(
          setUserNotice({
            message:
              "MCP failure loop stopped. See the failure sequence and recovery steps in the chat.",
            level: "error",
          }),
        );
        dispatch(setInactive());
        return;
      }

      const autoApproved = policies.filter(
        ({ policy }) => policy === "allowedWithoutPermission",
      );
      const needsApproval = policies.filter(
        ({ policy }) => policy === "allowedWithPermission",
      );

      if (needsApproval.length > 0) {
        const firstNeedsApproval = policies.findIndex(
          ({ policy }) => policy === "allowedWithPermission",
        );
        const readonlyBeforeApproval = policies
          .slice(0, firstNeedsApproval)
          .filter(
            ({ policy, toolCallState }) =>
              policy === "allowedWithoutPermission" &&
              toolCallState.tool?.group === BUILT_IN_GROUP_NAME &&
              toolCallState.tool?.readonly,
          );
        if (readonlyBeforeApproval.length > 0) {
          await executeAutoApprovedToolCalls(readonlyBeforeApproval, {
            dispatch,
            getState,
          });
        }
        dispatch(setInactive());
        return;
      }

      if (autoApproved.length > 0) {
        await executeAutoApprovedToolCalls(autoApproved, {
          dispatch,
          getState,
        });
      } else {
        dispatch(setInactive());
      }
    } finally {
      resumingSessions.delete(sessionId);
    }
  },
);
