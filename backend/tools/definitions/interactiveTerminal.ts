import type { Tool } from "../..";
import { interactiveTerminalTool as sharedInteractiveTerminalTool } from "@continuedev/shared/tools/definitions/interactiveTerminal";
import type { ToolPolicy } from "../terminalSecurity";

export const interactiveTerminalTool: Tool = {
  ...sharedInteractiveTerminalTool,
  evaluateToolCallPolicy: (basePolicy: ToolPolicy): ToolPolicy =>
    basePolicy === "disabled" ? "disabled" : "allowedWithPermission",
};
