import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const searchMcpToolsTool: Tool = {
  type: "function",
  displayTitle: "Discover MCP Tools",
  wouldLikeTo: 'discover MCP tools relevant to "{{{ query }}}"',
  isCurrently: 'discovering MCP tools relevant to "{{{ query }}}"',
  hasAlready: 'discovered MCP tools relevant to "{{{ query }}}"',
  readonly: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.SearchMcpTools,
    description:
      "Search connected MCP servers for tools relevant to a task. Call this before call_mcp_tool. The result includes stable server_id and tool_name values plus a compact argument summary (required fields and property types). Discovery is limited to the most relevant matches to keep tool context small.",
    parameters: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description:
            "Describe the operation you need (for example: create a GitHub pull request, query a database, inspect a deployment, or search a ticket system).",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  systemMessageDescription: {
    prefix:
      "Discover connected MCP tools before invoking one. Search with a natural-language description using the search_mcp_tools tool. Use only the returned server_id and tool_name values when calling call_mcp_tool.",
    exampleArgs: [["query", "search GitHub issues and pull requests"]],
  },
  toolCallIcon: "MagnifyingGlassIcon",
};
