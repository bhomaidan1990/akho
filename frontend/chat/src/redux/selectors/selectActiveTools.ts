import { createSelector } from "@reduxjs/toolkit";
import { Tool } from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { selectSelectedChatModel } from "../slices/configSlice";
import { DEFAULT_TOOL_SETTING } from "../slices/uiSlice";
import { RootState } from "../store";
import {
  mcpModelCapabilityForModels,
  resolveFrontendMcpToolModalities,
} from "../util/mcpModelCapability";

/**
 * Direct MCP schema budget in approximate tokens. An explicit
 * experimental.directMcpToolsMaxTokens always wins, including 0
 * forcing wrapper discovery. Otherwise the budget scales with the
 * selected model context: one quarter of the window, so a catalogue
 * of about 5150 tokens fits a 32768 context model directly while
 * huge catalogues and tiny contexts still fall back to
 * search_mcp_tools plus call_mcp_tool. Unknown context keeps the
 * previous safe default.
 */
export function directMcpToolsBudget(
  explicit: number | undefined,
  contextLength: number | undefined,
): number {
  if (explicit !== undefined) {
    return explicit;
  }
  if (!contextLength || contextLength <= 0) {
    return 3000;
  }
  return Math.floor(contextLength / 4);
}

export const selectActiveTools = createSelector(
  [
    (store: RootState) => store.session.mode,
    (store: RootState) => store.config.config?.tools,
    (store: RootState) => store.ui.toolSettings,
    (store: RootState) => store.ui.toolGroupSettings,
    (store: RootState) => store.session.plan,
    (store: RootState) => store.ui.memoryEnabled,
    selectSelectedChatModel,
    (store: RootState) => store.config.config?.modelsByRole?.chat,
    (store: RootState) =>
      store.config.config?.experimental?.modelRoles?.imageDescription,
    (store: RootState) =>
      store.config.config?.experimental?.directMcpToolsMaxTokens,
    (store: RootState) => store.config.config?.mcpServerStatuses,
  ],
  (
    mode,
    tools,
    policies,
    groupPolicies,
    plan,
    memoryEnabled,
    chatModel,
    chatModels,
    imageDescriptionTitle,
    directMcpToolsMaxTokens,
    mcpServerStatuses,
  ): Tool[] => {
    // Shared derivation: separate booleans, missing models both
    // false, no crash when modelsByRole.chat is absent.
    const capability = mcpModelCapabilityForModels(
      chatModel,
      chatModels,
      imageDescriptionTitle,
    );
    const chatSeesImages = capability.chatSeesImages;
    const imagesDescribed = capability.hasImageDescriber;
    const hasMcpTools = (tools ?? []).some((tool) =>
      tool.uri?.startsWith("mcp://"),
    );
    const enabledTools = (tools ?? []).filter((tool) => {
      if (
        !hasMcpTools &&
        (tool.function.name === BuiltInToolNames.SearchMcpTools ||
          tool.function.name === BuiltInToolNames.CallMcpTool)
      ) {
        return false;
      }

      if (
        !memoryEnabled &&
        (tool.function.name === BuiltInToolNames.RememberFact ||
          tool.function.name === BuiltInToolNames.RecallMemory ||
          tool.function.name === BuiltInToolNames.ForgetFact ||
          tool.function.name === BuiltInToolNames.SearchSessions)
      ) {
        return false;
      }

      // The structured plan-authoring tool is specific to Plan mode.
      if (
        mode !== "plan" &&
        tool.function.name === BuiltInToolNames.CreatePlan
      ) {
        return false;
      }

      // Progress updates only make sense after a plan exists.
      if (tool.function.name === BuiltInToolNames.UpdatePlan && !plan) {
        return false;
      }

      if (
        (tool.function.name === BuiltInToolNames.TakeScreenshot ||
          tool.function.name === BuiltInToolNames.ReadImage) &&
        !chatSeesImages &&
        !imagesDescribed
      ) {
        return false;
      }

      // Direct MCP tools that return image output get the same
      // proactive gating as the built-in image tools (issue 446):
      // hidden from a model that cannot see images when no Image
      // description model will transform the result. Text-output
      // MCP tools stay available, and wrapper discovery still
      // annotates the gated tool unavailable with the reason.
      if (
        tool.uri?.startsWith("mcp://") &&
        !chatSeesImages &&
        !imagesDescribed
      ) {
        // Live-resolve from server statuses when the configured
        // snapshot has no modalities, so a known image tool fails
        // closed and a known text neighbour stays available.
        const rest = tool.uri.slice("mcp://".length);
        const slash = rest.indexOf("/");
        if (slash >= 0) {
          try {
            const serverId = decodeURIComponent(rest.slice(0, slash));
            const toolName =
              tool.originalFunctionName ??
              decodeURIComponent(rest.slice(slash + 1));
            const modalities = resolveFrontendMcpToolModalities(
              tool,
              serverId,
              toolName,
              mcpServerStatuses,
            );
            if (modalities.output.includes("image")) {
              return false;
            }
          } catch {
            // Malformed uri proves nothing; backend still gates.
          }
        }
      }

      const toolPolicy =
        policies?.[tool.function.name] ??
        tool.defaultToolPolicy ??
        DEFAULT_TOOL_SETTING;

      return (
        toolPolicy !== "disabled" && groupPolicies?.[tool.group] !== "exclude"
      );
    });

    const mcpTools = enabledTools.filter((tool) =>
      tool.uri?.startsWith("mcp://"),
    );
    const mcpToolTokens =
      JSON.stringify(mcpTools.map((tool) => tool.function)).length / 4;
    const contextLength =
      (chatModel as { contextLength?: number } | undefined)?.contextLength ??
      (
        chatModel as
          { defaultCompletionOptions?: { contextLength?: number } } | undefined
      )?.defaultCompletionOptions?.contextLength;
    const sendMcpToolsDirectly =
      mcpTools.length > 0 &&
      mcpToolTokens <=
        directMcpToolsBudget(directMcpToolsMaxTokens, contextLength);
    const sentTools = enabledTools.filter((tool) =>
      sendMcpToolsDirectly
        ? tool.function.name !== BuiltInToolNames.SearchMcpTools &&
          tool.function.name !== BuiltInToolNames.CallMcpTool
        : !tool.uri?.startsWith("mcp://"),
    );

    if (mode === "chat" || mode === "plan") {
      // Chat and Plan are non-mutating: expose only explicitly read-only
      // tools, never shell. Plan investigates with read-only tools,
      // including read-only MCP tools directly or through
      // search_mcp_tools plus call_mcp_tool, and writes PLAN.md through
      // create_plan. Write-capable MCP tools stay out of Plan, and the
      // policy gate re-checks the MCP target before any call. Chat
      // exposes no MCP tools at all. Acting happens in Agent sessions
      // started from the approved plan.
      return sentTools.filter(
        (tool) =>
          tool.readonly === true &&
          tool.function.name !== BuiltInToolNames.RunTerminalCommand &&
          (mode === "plan" ||
            (tool.function.name !== BuiltInToolNames.CallMcpTool &&
              tool.function.name !== BuiltInToolNames.SearchMcpTools &&
              !tool.uri?.startsWith("mcp://"))),
      );
    }

    return sentTools;
  },
);
