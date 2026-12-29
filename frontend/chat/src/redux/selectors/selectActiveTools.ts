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
import { isTrustedEnabledConnectedMcpServer } from "@continuedev/shared/context/mcp/mcpPresets";

/**
 * Direct MCP schema budget in approximate tokens. An explicit
 * experimental.directMcpToolsMaxTokens always wins, including 0
 * forcing wrapper discovery. Otherwise every tool of an activated
 * server is offered directly by default (Belal decision
 * 2026-12-26): the budget is one quarter of the model context with
 * an 8192-token floor, so a typical catalogue of about 5150 tokens
 * fits directly even when the reported context is small or unknown,
 * while a huge catalogue still falls back to search_mcp_tools plus
 * call_mcp_tool instead of flooding the payload.
 */
export function directMcpToolsBudget(
  explicit: number | undefined,
  contextLength: number | undefined,
): number {
  if (explicit !== undefined) {
    return explicit;
  }
  if (!contextLength || contextLength <= 0) {
    return 8192;
  }
  return Math.max(8192, Math.floor(contextLength / 4));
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
      // Chat stays non-mutating and exposes no MCP tools. Plan keeps
      // built-in write tools out, but terminal tools and every tool of a
      // trusted, enabled, connected MCP server are active by default,
      // read or write, direct or through search_mcp_tools plus
      // call_mcp_tool (Belal decision 2026-12-26). Per-call approval
      // still applies, and the policy gate re-checks the MCP target
      // before any call. When no status snapshot is available, a
      // direct MCP tool in the config already implies its server was
      // connected at load, because untrusted and disabled servers
      // never connect.
      const activeServerIds = new Set(
        (mcpServerStatuses ?? [])
          .filter(isTrustedEnabledConnectedMcpServer)
          .map((server) => server.id),
      );
      const hasStatusSnapshot = (mcpServerStatuses?.length ?? 0) > 0;
      const isActiveMcpTool = (tool: Tool): boolean => {
        if (!tool.uri?.startsWith("mcp://")) return false;
        if (!hasStatusSnapshot) return true;
        const rest = tool.uri.slice("mcp://".length);
        const slash = rest.indexOf("/");
        if (slash < 0) return false;
        try {
          return activeServerIds.has(decodeURIComponent(rest.slice(0, slash)));
        } catch {
          return false;
        }
      };
      const terminalTools: string[] = [
        BuiltInToolNames.RunTerminalCommand,
        BuiltInToolNames.TerminalSession,
        BuiltInToolNames.InteractiveTerminal,
      ];
      return sentTools.filter((tool) => {
        if (mode === "chat") {
          return (
            tool.readonly === true &&
            !terminalTools.includes(tool.function.name) &&
            tool.function.name !== BuiltInToolNames.CallMcpTool &&
            tool.function.name !== BuiltInToolNames.SearchMcpTools &&
            !tool.uri?.startsWith("mcp://")
          );
        }
        return (
          tool.readonly === true ||
          terminalTools.includes(tool.function.name) ||
          tool.function.name === BuiltInToolNames.CreatePlan ||
          tool.function.name === BuiltInToolNames.SearchMcpTools ||
          tool.function.name === BuiltInToolNames.CallMcpTool ||
          isActiveMcpTool(tool)
        );
      });
    }

    return sentTools;
  },
);
