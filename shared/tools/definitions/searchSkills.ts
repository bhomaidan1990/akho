import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const searchSkillsTool: Tool = {
  type: "function",
  displayTitle: "Search Skills",
  wouldLikeTo: 'search enabled skills for "{{{ query }}}"',
  isCurrently: 'searching enabled skills for "{{{ query }}}"',
  hasAlready: 'searched enabled skills for "{{{ query }}}"',
  readonly: true,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.SearchSkills,
    description:
      'Search the enabled local skill catalog for procedures relevant to the current task. Skills listed under "Preloaded skills" in the system message are already loaded: never search for or read those again. Returns at most 3 concise matches by default; request up to 5 only when needed. Search results contain metadata only, never skill instructions or supporting files. Call read_skill for one selected result from matches. Results in catalogMatches are not installed: use install_skill before reading one.',
    parameters: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description:
            "Describe the task or procedure you need help with using a few specific terms.",
        },
        limit: {
          type: "integer",
          description: "Optional result count. Defaults to 3; maximum is 5.",
          minimum: 1,
          maximum: 5,
        },
      },
    },
  },
};
