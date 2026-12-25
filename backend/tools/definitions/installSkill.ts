import type { Tool } from "../..";
import { installSkillTool as sharedInstallSkillTool } from "@continuedev/shared/tools/definitions/installSkill";
import { describeSkillInstall } from "../implementations/installSkill";

export const installSkillTool: Tool = {
  ...sharedInstallSkillTool,
  preprocessArgs: describeSkillInstall,
};
