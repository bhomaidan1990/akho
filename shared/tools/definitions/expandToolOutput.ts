import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const expandToolOutputTool: Tool = {
  type: "function",
  displayTitle: "Expand Tool Output",
  wouldLikeTo: "expand compressed or budgeted tool output {{{ ref }}}",
  isCurrently: "expanding compressed or budgeted tool output {{{ ref }}}",
  hasAlready: "expanded compressed or budgeted tool output {{{ ref }}}",
  readonly: true,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.ExpandToolOutput,
    description:
      'Read the original text of a tool result that contains a "[Compressed ...]" or "[Result budgeted: ...]" marker with an expand_tool_output ref. Pass query to get only matching lines with line numbers, startLine and endLine to read a numbered range, or startChar with startLine to continue inside one very long line. Use it when the result omits something you need; do not rerun the command just to see more output.',
    parameters: {
      type: "object",
      required: ["ref"],
      properties: {
        ref: {
          type: "string",
          description: "The ref value from the compressed result footer.",
        },
        query: {
          type: "string",
          description:
            "Optional case-insensitive text to search for in the original output.",
        },
        startLine: {
          type: "integer",
          description: "Optional first line to return, 1-based.",
          minimum: 1,
        },
        endLine: {
          type: "integer",
          description: "Optional last line to return, 1-based and inclusive.",
          minimum: 1,
        },
        startChar: {
          type: "integer",
          description:
            "Optional first character to return within startLine, 1-based. Use the startChar value from a previous expand footer to continue a very long line.",
          minimum: 1,
        },
      },
    },
  },
  systemMessageDescription: {
    prefix: `To read the original text of a compressed or budgeted tool result, use the ${BuiltInToolNames.ExpandToolOutput} tool with the ref from its marker. For example:`,
    exampleArgs: [
      ["ref", "3f2a9c1b7d4e"],
      ["query", "error"],
    ],
  },
  defaultToolPolicy: "allowedWithoutPermission",
  toolCallIcon: "MagnifyingGlassIcon",
};
