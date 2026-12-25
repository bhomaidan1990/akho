import type { MemorySuggestion } from "@continuedev/shared/contracts/memory";
import { ToolPolicy } from "@continuedev/shared/tools/terminalSecurity";
import { createSlice, PayloadAction } from "@reduxjs/toolkit";
import { RuleWithSource, Tool } from "@continuedev/shared";
import { BUILT_IN_GROUP_NAME } from "@continuedev/shared/tools/builtIn";
import type { JSX } from "react";
import {
  MAX_PERMISSION_AUDIT_ENTRIES,
  PermissionAuditEntry,
  PermissionMode,
  PermissionRule,
} from "@continuedev/shared/tools/permissions/permissionModes";
import {
  defaultOnboardingCardState,
  OnboardingCardState,
} from "../../components/OnboardingCard";
import { getLocalStorage, LocalStorageKey } from "../../util/localStorage";

export type RulePolicy = "on" | "off";

export type ToolGroupPolicy = "include" | "exclude";

export type ToolPolicies = { [toolName: string]: ToolPolicy };
export type RulePolicies = { [ruleName: string]: RulePolicy };
export type ToolGroupPolicies = { [toolGroupName: string]: ToolGroupPolicy };
export type ReasoningSettings = { [modelTitle: string]: boolean };

type UIState = {
  memoryEnabled?: boolean;
  memorySuggestions: MemorySuggestion[];
  showDialog: boolean;
  dialogMessage: JSX.Element | undefined;
  onboardingCard: OnboardingCardState;
  isExploreDialogOpen: boolean;
  hasDismissedExploreDialog: boolean;
  shouldAddFileForEditing: boolean;
  toolSettings: ToolPolicies;
  approvedToolDefinitions: Record<string, string>;
  toolGroupSettings: ToolGroupPolicies;
  ruleSettings: RulePolicies;
  reasoningSettings: ReasoningSettings;
  ttsActive: boolean;
  isHistoryOpen: boolean;
  permissionMode: PermissionMode;
  permissionRules: PermissionRule[];
  permissionAuditLog: PermissionAuditEntry[];
  /** Session id the user explicitly opted into Autonomous for. Never persisted. */
  autonomousOptInSessionId: string | null;
};

export const DEFAULT_TOOL_SETTING: ToolPolicy = "allowedWithPermission";

export function toolDefinition(tool: Tool) {
  const recoveryHash =
    tool.mcpSessionRecoveryHash ??
    (tool.mcpSessionRecovery === false
      ? "session-recovery:disabled"
      : tool.mcpSessionRecovery
        ? `session-recovery:${tool.mcpSessionRecovery.initTool}`
        : undefined);
  const modalities =
    (tool as { modalities?: unknown }).modalities ??
    (tool.mcpMeta as { modalities?: unknown } | undefined)?.modalities;
  if (!recoveryHash && modalities === undefined) {
    return JSON.stringify([
      tool.function.description,
      tool.function.parameters,
    ]);
  }
  // Always Allow pinning covers recovery metadata and modalities:
  // changing either asks again instead of silently widening.
  return JSON.stringify([
    tool.function.description,
    tool.function.parameters,
    recoveryHash ?? null,
    modalities ?? null,
  ]);
}

export function pinnedToolPolicy(
  policy: ToolPolicy,
  tool: Tool,
  approvedDefinitions: Record<string, string>,
): ToolPolicy {
  if (
    policy === "allowedWithoutPermission" &&
    tool.uri?.startsWith("mcp://") &&
    approvedDefinitions[tool.function.name] !== toolDefinition(tool)
  ) {
    return "allowedWithPermission";
  }
  return policy;
}
export const DEFAULT_RULE_SETTING: RulePolicy = "on";
export const DEFAULT_UI_SLICE: UIState = {
  memorySuggestions: [],
  showDialog: false,
  dialogMessage: undefined,
  onboardingCard: defaultOnboardingCardState,
  isExploreDialogOpen:
    getLocalStorage(LocalStorageKey.IsExploreDialogOpen) ?? false,
  hasDismissedExploreDialog:
    getLocalStorage(LocalStorageKey.HasDismissedExploreDialog) ?? false,
  shouldAddFileForEditing: false,
  ttsActive: false,
  isHistoryOpen: false,
  toolSettings: {},
  approvedToolDefinitions: {},
  toolGroupSettings: {
    [BUILT_IN_GROUP_NAME]: "include",
  },
  ruleSettings: {},
  reasoningSettings: {},
  // Smart preserves prior defaults: reads auto-approve, write/shell ask.
  permissionMode: "smart",
  permissionRules: [],
  permissionAuditLog: [],
  autonomousOptInSessionId: null,
};

export function reasoningSettingKey(model: {
  title: string;
  provider: string;
  model: string;
  apiBase?: string;
  originName?: string;
}): string {
  return JSON.stringify([
    model.title,
    model.provider,
    model.model,
    model.originName ?? model.apiBase ?? "",
  ]);
}

export const uiSlice = createSlice({
  name: "ui",
  initialState: DEFAULT_UI_SLICE,
  reducers: {
    setMemoryEnabled: (state, action: PayloadAction<boolean>) => {
      state.memoryEnabled = action.payload;
    },
    setMemorySuggestions: (
      state,
      action: PayloadAction<MemorySuggestion[]>,
    ) => {
      state.memorySuggestions = action.payload;
    },
    setOnboardingCard: (
      state,
      action: PayloadAction<Partial<OnboardingCardState>>,
    ) => {
      state.onboardingCard = { ...state.onboardingCard, ...action.payload };
    },
    setDialogMessage: (
      state,
      action: PayloadAction<UIState["dialogMessage"]>,
    ) => {
      state.dialogMessage = action.payload;
    },
    setShowDialog: (state, action: PayloadAction<UIState["showDialog"]>) => {
      state.showDialog = action.payload;
    },
    setIsExploreDialogOpen: (
      state,
      action: PayloadAction<UIState[LocalStorageKey.IsExploreDialogOpen]>,
    ) => {
      state.isExploreDialogOpen = action.payload;
    },
    syncPersistedUi: (state, action: PayloadAction<Partial<UIState>>) => {
      for (const [key, value] of Object.entries(action.payload)) {
        const field = key as keyof UIState;
        if (JSON.stringify(state[field]) !== JSON.stringify(value)) {
          (state as Record<string, unknown>)[field] = value;
        }
      }
    },
    // Tools
    addTool: (state, action: PayloadAction<Tool>) => {
      state.toolSettings[action.payload.function.name] =
        action.payload.defaultToolPolicy ?? DEFAULT_TOOL_SETTING;
    },
    setToolPolicy: (
      state,
      action: PayloadAction<{
        toolName: string;
        policy: ToolPolicy;
        definition?: string;
      }>,
    ) => {
      const { toolName, policy, definition } = action.payload;
      state.toolSettings[toolName] = policy;
      if (policy === "allowedWithoutPermission" && definition) {
        state.approvedToolDefinitions[toolName] = definition;
      } else {
        delete state.approvedToolDefinitions[toolName];
      }
    },
    clearToolPolicy: (state, action: PayloadAction<string>) => {
      delete state.toolSettings[action.payload];
    },
    /**
     * Re-key tool policies + pinned definitions after an MCP server
     * rename (moves planned by planToolPolicyRename, which refuses
     * collisions), plus the tool-group setting keyed by server name.
     */
    renameMcpServerToolPolicies: (
      state,
      action: PayloadAction<{
        oldServerName: string;
        newServerName: string;
        moves: { from: string; to: string }[];
      }>,
    ) => {
      const { oldServerName, newServerName, moves } = action.payload;
      for (const { from, to } of moves) {
        if (from in state.toolSettings && !(to in state.toolSettings)) {
          state.toolSettings[to] = state.toolSettings[from];
          delete state.toolSettings[from];
        }
        if (
          from in state.approvedToolDefinitions &&
          !(to in state.approvedToolDefinitions)
        ) {
          state.approvedToolDefinitions[to] =
            state.approvedToolDefinitions[from];
          delete state.approvedToolDefinitions[from];
        }
      }
      if (
        oldServerName in state.toolGroupSettings &&
        !(newServerName in state.toolGroupSettings)
      ) {
        state.toolGroupSettings[newServerName] =
          state.toolGroupSettings[oldServerName];
        delete state.toolGroupSettings[oldServerName];
      }
    },
    toggleToolSetting: (state, action: PayloadAction<string>) => {
      const setting = state.toolSettings[action.payload];

      switch (setting) {
        case "allowedWithPermission":
          state.toolSettings[action.payload] = "allowedWithoutPermission";
          break;
        case "allowedWithoutPermission":
          state.toolSettings[action.payload] = "disabled";
          break;
        case "disabled":
          state.toolSettings[action.payload] = "allowedWithPermission";
          break;
        default:
          state.toolSettings[action.payload] = DEFAULT_TOOL_SETTING;
          break;
      }
    },
    toggleToolGroupSetting: (state, action: PayloadAction<string>) => {
      const setting = state.toolGroupSettings[action.payload] ?? "include";

      if (setting === "include") {
        state.toolGroupSettings[action.payload] = "exclude";
      } else {
        state.toolGroupSettings[action.payload] = "include";
      }
    },
    // Rules
    addRule: (state, action: PayloadAction<RuleWithSource>) => {
      state.ruleSettings[action.payload.name!] = DEFAULT_RULE_SETTING;
    },
    setRuleSetting: (
      state,
      action: PayloadAction<{ key: string; policy: RulePolicy }>,
    ) => {
      state.ruleSettings[action.payload.key] = action.payload.policy;
    },
    toggleHistoryPanel: (state) => {
      state.isHistoryOpen = !state.isHistoryOpen;
    },
    setTTSActive: (state, { payload }: PayloadAction<boolean>) => {
      state.ttsActive = payload;
    },
    setPermissionMode: (state, action: PayloadAction<PermissionMode>) => {
      state.permissionMode = action.payload;
      if (action.payload !== "autonomous") {
        state.autonomousOptInSessionId = null;
      }
    },
    optInAutonomous: (state, action: PayloadAction<string>) => {
      state.permissionMode = "autonomous";
      state.autonomousOptInSessionId = action.payload;
    },
    clearAutonomousOptIn: (state) => {
      state.autonomousOptInSessionId = null;
    },
    addPermissionRule: (state, action: PayloadAction<PermissionRule>) => {
      const rule = action.payload;
      state.permissionRules = state.permissionRules.filter(
        (r) =>
          !(
            r.toolName === rule.toolName &&
            (r.argPattern ?? "") === (rule.argPattern ?? "") &&
            (r.argsFingerprint ?? "") === (rule.argsFingerprint ?? "") &&
            JSON.stringify(r.mcpScope ?? null) ===
              JSON.stringify(rule.mcpScope ?? null)
          ),
      );
      state.permissionRules.push(rule);
    },
    removePermissionRule: (state, action: PayloadAction<string>) => {
      state.permissionRules = state.permissionRules.filter(
        (r) => r.id !== action.payload,
      );
    },
    clearPermissionRules: (state) => {
      state.permissionRules = [];
    },
    addPermissionAudit: (
      state,
      action: PayloadAction<PermissionAuditEntry>,
    ) => {
      state.permissionAuditLog.push(action.payload);
      if (state.permissionAuditLog.length > MAX_PERMISSION_AUDIT_ENTRIES) {
        state.permissionAuditLog = state.permissionAuditLog.slice(
          -MAX_PERMISSION_AUDIT_ENTRIES,
        );
      }
    },
    // No clearPermissionAudit (slice 3D): the durable audit log is
    // append-only and has no clear path in GUI or protocol.
    setReasoningSetting: (
      state,
      action: PayloadAction<{ modelTitle: string; enabled: boolean }>,
    ) => {
      state.reasoningSettings[action.payload.modelTitle] =
        action.payload.enabled;
    },
  },
});

export const {
  setMemoryEnabled,
  setMemorySuggestions,
  setOnboardingCard,
  setDialogMessage,
  setShowDialog,
  setIsExploreDialogOpen,
  toggleToolSetting,
  setToolPolicy,
  clearToolPolicy,
  renameMcpServerToolPolicies,
  toggleToolGroupSetting,
  addTool,
  syncPersistedUi,
  addRule,
  setRuleSetting,
  setTTSActive,
  toggleHistoryPanel,
  setReasoningSetting,
  setPermissionMode,
  optInAutonomous,
  clearAutonomousOptIn,
  addPermissionRule,
  removePermissionRule,
  clearPermissionRules,
  addPermissionAudit,
} = uiSlice.actions;

export default uiSlice.reducer;
