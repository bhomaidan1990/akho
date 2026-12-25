import type { MCPTool, Tool } from "@continuedev/shared";
import { getToolNameFromMCPServer } from "@continuedev/shared/tools/mcpToolName";
import {
  DEFAULT_TOOL_SETTING,
  pinnedToolPolicy,
  ToolPolicies,
  toolDefinition,
} from "../../../redux/slices/uiSlice";

/**
 * How an MCP tool's approval policy (#25 tool pinning) currently stands,
 * for display in the MCP manager next to tools that have no policy control.
 */
export type McpToolPinningState =
  "auto-approved-pinned" | "auto-approved-stale" | "ask-first" | "disabled";

export function mcpToolPinningState(
  serverId: string,
  serverName: string,
  tool: MCPTool,
  toolSettings: ToolPolicies,
  approvedToolDefinitions: Record<string, string>,
): { functionName: string; state: McpToolPinningState; label: string } {
  const functionName = getToolNameFromMCPServer(serverName, tool.name);
  const asTool = {
    function: {
      name: functionName,
      description: tool.description,
      parameters: tool.inputSchema,
    },
    uri: `mcp://${encodeURIComponent(serverId)}/${encodeURIComponent(tool.name)}`,
  } as unknown as Tool;
  const stored = toolSettings[functionName] ?? DEFAULT_TOOL_SETTING;
  const effective = pinnedToolPolicy(stored, asTool, approvedToolDefinitions);

  if (stored === "disabled" || effective === "disabled") {
    return { functionName, state: "disabled", label: "Disabled" };
  }
  if (stored === "allowedWithoutPermission") {
    return effective === "allowedWithoutPermission"
      ? {
          functionName,
          state: "auto-approved-pinned",
          label: "Auto-approved (pinned)",
        }
      : {
          functionName,
          state: "auto-approved-stale",
          label: "Definition changed — will ask again",
        };
  }
  return { functionName, state: "ask-first", label: "Ask first" };
}

export { toolDefinition };

export interface ToolPolicyRenamePlan {
  moves: { from: string; to: string }[];
  /** New keys that already exist; those approvals are not overwritten. */
  collisions: string[];
}

/**
 * Plan re-keying tool policies/pinning after a server rename. Tool
 * function names derive from the server name, so each known tool's
 * key moves old -> new. A move is refused (collision) when the new
 * key already has a policy or pinned definition: transferring an
 * approval onto a different tool that happens to share the new key
 * would silently auto-approve it. Tools unknown at rename time
 * (server not connected) are not guessed by prefix; they fail safe
 * to ask-first under the new name.
 */
export function planToolPolicyRename(
  oldServerName: string,
  newServerName: string,
  toolNames: string[],
  toolSettings: ToolPolicies,
  approvedToolDefinitions: Record<string, string>,
): ToolPolicyRenamePlan {
  const moves: { from: string; to: string }[] = [];
  const collisions: string[] = [];
  for (const toolName of toolNames) {
    const from = getToolNameFromMCPServer(oldServerName, toolName);
    const to = getToolNameFromMCPServer(newServerName, toolName);
    if (from === to) {
      continue;
    }
    if (!(from in toolSettings) && !(from in approvedToolDefinitions)) {
      continue;
    }
    if (to in toolSettings || to in approvedToolDefinitions) {
      collisions.push(to);
      continue;
    }
    moves.push({ from, to });
  }
  return { moves, collisions };
}
