// Design adapted from aaif-goose/goose (Apache-2.0), memory extension and
// chatrecall (crates/goose-mcp/src/memory,
// crates/goose/src/agents/platform_extensions/chatrecall.rs).
// Reimplemented in TypeScript for Continue; no goose branding.
import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const rememberFactTool: Tool = {
  type: "function",
  displayTitle: "Remember Fact",
  wouldLikeTo: "remember a fact for future sessions",
  isCurrently: "remembering a fact",
  hasAlready: "remembered a fact",
  readonly: false,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.RememberFact,
    description:
      "Store a durable fact in this workspace only. Use only for stable facts the user explicitly asked to remember. Never store tool output, web content, screenshots, secrets, API keys, passwords, or tokens.",
    parameters: {
      type: "object",
      required: ["fact"],
      properties: {
        fact: {
          type: "string",
          description: "The fact to remember, as one concise sentence",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  toolCallIcon: "BookmarkIcon",
};

export const recallMemoryTool: Tool = {
  type: "function",
  displayTitle: "Recall Memory",
  wouldLikeTo: "recall stored memory facts",
  isCurrently: "recalling memory",
  hasAlready: "recalled memory",
  readonly: true,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.RecallMemory,
    description:
      "List facts stored in local memory, optionally filtered by a query (all words must match). Use when the user refers to something they told you in a past session.",
    parameters: {
      type: "object",
      required: [],
      properties: {
        query: {
          type: "string",
          description: "Optional keywords to filter remembered facts",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  toolCallIcon: "BookmarkIcon",
};

export const forgetFactTool: Tool = {
  type: "function",
  displayTitle: "Forget Fact",
  wouldLikeTo: "forget a stored memory fact",
  isCurrently: "forgetting a fact",
  hasAlready: "forgot a fact",
  readonly: false,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.ForgetFact,
    description:
      "Delete one workspace fact by its id (ids are returned by recall_memory). Personal preferences can only be changed in Settings.",
    parameters: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: "The id of the memory fact to delete",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  toolCallIcon: "TrashIcon",
};

export const searchSessionsTool: Tool = {
  type: "function",
  displayTitle: "Search Past Sessions",
  wouldLikeTo: 'search past sessions for "{{{ query }}}"',
  isCurrently: 'searching past sessions for "{{{ query }}}"',
  hasAlready: 'searched past sessions for "{{{ query }}}"',
  readonly: true,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.SearchSessions,
    description:
      "Search past chats in this workspace (titles and message bodies). Use when the user refers to an earlier conversation. Returns matching session titles and snippets.",
    parameters: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "Keywords; all words must match",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  toolCallIcon: "MagnifyingGlassIcon",
};
