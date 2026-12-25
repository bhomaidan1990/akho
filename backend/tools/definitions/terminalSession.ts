import type { Tool } from "../..";
import {
  normalizeTerminalSessionAction,
  terminalSessionTool as sharedTerminalSessionTool,
} from "@continuedev/shared/tools/definitions/terminalSession";
import {
  evaluateTerminalCommandSecurity,
  type ToolPolicy,
} from "../terminalSecurity";

export const terminalSessionTool: Tool = {
  ...sharedTerminalSessionTool,
  evaluateToolCallPolicy: (
    basePolicy: ToolPolicy,
    parsedArgs: Record<string, unknown>,
  ): ToolPolicy => {
    if (basePolicy === "disabled") {
      return "disabled";
    }
    const action = normalizeTerminalSessionAction(parsedArgs);
    if (action === "run") {
      // Same evaluation as run_terminal_command, on every command.
      // Session state does not grant standing approval.
      return evaluateTerminalCommandSecurity(
        basePolicy,
        (parsedArgs.command ?? parsedArgs.cmd) as string,
      );
    }
    if (action === "poll" || action === "list") {
      // Reading output of, or listing, sessions this chat already
      // started. Neither executes anything.
      return "allowedWithoutPermission";
    }
    // interrupt / close act on the session's own process only, but keep
    // the base policy so a user-disabled tool stays disabled above.
    return basePolicy;
  },
};
