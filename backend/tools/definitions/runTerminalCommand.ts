import os from "os";
import type { Tool } from "../..";
import { buildRunTerminalCommandTool } from "@continuedev/shared/tools/definitions/runTerminalCommand";
import {
  evaluateTerminalCommandSecurity,
  type ToolPolicy,
} from "../terminalSecurity";

/**
 * Get the preferred shell for the current platform
 * @returns The preferred shell command or path
 */
function getPreferredShell(): string {
  const platform = os.platform();

  if (platform === "win32") {
    return "powershell.exe";
  } else if (platform === "darwin") {
    return process.env.SHELL || "/bin/zsh";
  } else {
    // Linux and other Unix-like systems
    return process.env.SHELL || "/bin/bash";
  }
}

const PLATFORM_INFO = `Choose terminal commands and scripts optimized for ${os.platform()} and ${os.arch()} and shell ${getPreferredShell()}.`;

export const runTerminalCommandTool: Tool = {
  ...buildRunTerminalCommandTool(PLATFORM_INFO),
  evaluateToolCallPolicy: (
    basePolicy: ToolPolicy,
    parsedArgs: Record<string, unknown>,
  ): ToolPolicy => {
    return evaluateTerminalCommandSecurity(
      basePolicy,
      parsedArgs.command as string,
    );
  },
};
