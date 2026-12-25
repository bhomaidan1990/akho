import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

const RUN_COMMAND_NOTES = `The shell is not stateful and will not remember any previous commands.\
      Use normal platform shell commands directly (for example: pwd, ls, cd, cat, find, grep, head, tail, git).\
      Because each invocation starts in the workspace root, combine directory changes and follow-up commands in one call (for example: cd src && ls).\
      When a command is run in the background ALWAYS suggest using shell commands to stop it; NEVER suggest using Ctrl+C.\
      When asked to perform an action, call this tool. Only print a shell code block when suggesting a command for the user to run.\
      Do NOT perform actions requiring special/admin privileges.\
      Use this tool for file renames with a no-overwrite move. To edit text contents, use Edit/MultiEdit tools instead of bash commands (sed, awk, etc).`;

export function buildRunTerminalCommandTool(platformInfo?: string): Tool {
  const notes = platformInfo
    ? `${RUN_COMMAND_NOTES}      ${platformInfo}`
    : RUN_COMMAND_NOTES;
  return {
    type: "function",
    displayTitle: "Run Terminal Command",
    wouldLikeTo: "run the following terminal command:",
    isCurrently: "running the following terminal command:",
    hasAlready: "ran the following terminal command:",
    readonly: false,
    group: BUILT_IN_GROUP_NAME,
    function: {
      name: BuiltInToolNames.RunTerminalCommand,
      description: `Run a terminal command in the current directory.\n${notes}`,
      parameters: {
        type: "object",
        required: ["command"],
        properties: {
          command: {
            type: "string",
            description:
              "The command to run. This will be passed directly into the IDE shell.",
          },
          waitForCompletion: {
            type: "boolean",
            description:
              "Whether to wait for the command to complete before returning. Default is true. Set to false to run the command in the background. Set to true to run the command in the foreground and wait to collect the output.",
          },
        },
      },
    },
    defaultToolPolicy: "allowedWithPermission",
    systemMessageDescription: {
      prefix: `To run a terminal command, use the ${BuiltInToolNames.RunTerminalCommand} tool
${notes}
You can also optionally include the waitForCompletion argument set to false to run the command in the background.      \nFor example, to see the git log, you could respond with:`,
      exampleArgs: [["command", "git log"]],
    },
  };
}

export const runTerminalCommandTool = buildRunTerminalCommandTool();
