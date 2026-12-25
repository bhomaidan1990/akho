import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const callMcpToolTool: Tool = {
  type: "function",
  displayTitle: "Call MCP Tool",
  wouldLikeTo: "call MCP tool {{{ tool_name }}}",
  isCurrently: "calling MCP tool {{{ tool_name }}}",
  hasAlready: "called MCP tool {{{ tool_name }}}",
  // The target MCP tool's own permission setting is checked dynamically
  // before execution. Plan mode can use MCP tools for research and planning;
  // permission prompts and the Plan instructions govern side effects.
  readonly: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.CallMcpTool,
    description:
      "Invoke a tool discovered with search_mcp_tools. Pass the exact server_id and tool_name returned by discovery, and provide its arguments as a JSON object. The target server and the original MCP tool's permission policy are checked before execution.",
    parameters: {
      type: "object",
      required: ["server_id", "tool_name", "arguments"],
      properties: {
        server_id: {
          type: "string",
          description: "Stable server_id returned by search_mcp_tools.",
        },
        tool_name: {
          type: "string",
          description: "Exact MCP tool_name returned by search_mcp_tools.",
        },
        arguments: {
          type: "object",
          description:
            "Arguments matching the compact argument summary returned by search_mcp_tools.",
          additionalProperties: true,
        },
      },
    },
  },
  // Let the underlying MCP tool's own policy decide whether approval is needed.
  defaultToolPolicy: "allowedWithoutPermission",
  systemMessageDescription: {
    prefix:
      "Invoke MCP tools only after discovering them with search_mcp_tools. Copy the exact server_id and tool_name from a search result and put the target tool's arguments in the arguments object.",
    exampleArgs: [
      ["server_id", "github"],
      ["tool_name", "create_pull_request"],
      ["arguments", '{"title":"Improve MCP support","head":"feature/mcp"}'],
    ],
  },
  toolCallIcon: "CommandLineIcon",
};
