import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const installSkillTool: Tool = {
  type: "function",
  displayTitle: "Install Skill",
  wouldLikeTo: "install skill {{{ skillName }}} {{{ installDetails }}}",
  isCurrently: "installing skill {{{ skillName }}}",
  hasAlready: "installed skill {{{ skillName }}}",
  readonly: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.InstallSkill,
    description:
      "Install one skill from catalogMatches in search_skills for this user. The user is always asked first. Use it only when no installed skill fits the task, then call read_skill.",
    parameters: {
      type: "object",
      required: ["skillName"],
      properties: {
        skillName: {
          type: "string",
          description: "Exact name from catalogMatches in search_skills.",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
};
