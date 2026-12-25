import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const codebaseTool: Tool = {
  type: "function",
  displayTitle: "Codebase Search",
  wouldLikeTo: "search the codebase for: {{{ query }}}",
  isCurrently: "searching the codebase for: {{{ query }}}",
  hasAlready: "searched the codebase for: {{{ query }}}",
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.CodebaseTool,
    description:
      "Find relevant workspace code by natural language or symbol name. Uses indexed search when enabled and live keyword search when the index is off or has no matches.",
    parameters: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description:
            "Natural language description of what you're looking for in the codebase (e.g., 'authentication logic', 'database connection setup', 'error handling')",
        },
        directory: {
          type: "string",
          description:
            "Optional workspace-relative directory to scope the search to, for example 'src'. Omit to search the whole workspace.",
        },
      },
    },
  },
  // Searching indexed workspace content is read-only and should work out of the box.
  defaultToolPolicy: "allowedWithoutPermission",
  systemMessageDescription: {
    prefix: `To search the codebase, use the ${BuiltInToolNames.CodebaseTool} tool with a natural language query. For example, to find authentication logic, you might respond with:`,
    exampleArgs: [
      ["query", "How is user authentication handled in this codebase?"],
    ],
  },
};
