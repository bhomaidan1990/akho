import type { Tool } from "../..";

export type TerminalSessionAction =
  "run" | "poll" | "interrupt" | "close" | "list";

const ACTION_ALIASES: Record<string, TerminalSessionAction> = {
  run: "run",
  execute: "run",
  exec: "run",
  start: "run",
  command: "run",
  poll: "poll",
  check: "poll",
  status: "poll",
  read: "poll",
  output: "poll",
  interrupt: "interrupt",
  stop: "interrupt",
  cancel: "interrupt",
  kill: "interrupt",
  close: "close",
  list: "list",
  sessions: "list",
  end: "close",
  exit: "close",
  dispose: "close",
};

/**
 * Generic recovery for small-model argument drift: case, whitespace,
 * punctuation and common synonyms normalize to the five real actions.
 * A missing action is inferred only from unambiguous fields (a command
 * means run, a session_id alone means poll). Anything else returns
 * undefined so the caller can ask for a corrected call without
 * executing anything.
 */
export function normalizeTerminalSessionAction(
  args: Record<string, unknown> | undefined,
): TerminalSessionAction | undefined {
  const raw = typeof args?.action === "string" ? args.action : "";
  const key = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z]/g, "");
  if (key) {
    return ACTION_ALIASES[key];
  }
  const command =
    typeof args?.command === "string"
      ? args.command
      : typeof args?.cmd === "string"
        ? args.cmd
        : "";
  if (command.trim()) {
    return "run";
  }
  const sessionId =
    typeof args?.session_id === "string"
      ? args.session_id
      : typeof args?.sessionId === "string"
        ? args.sessionId
        : "";
  if (sessionId.trim()) {
    return "poll";
  }
  return undefined;
}
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

/**
 * One action-field tool instead of three separate session tools, to keep
 * the model-facing surface small (issue #430: at most three new tools).
 * run_terminal_command is unchanged for one-shot commands.
 */
export const terminalSessionTool: Tool = {
  type: "function",
  displayTitle: "Terminal Session",
  wouldLikeTo: "use a stateful terminal session:",
  isCurrently: "using a stateful terminal session:",
  hasAlready: "used a stateful terminal session:",
  readonly: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.TerminalSession,
    description: `Run commands in a stateful terminal session where the working directory, exported environment variables, and an activated Python virtual environment persist between commands. Use this for multi-step workflows (cd into a project, activate a venv, run a server in the background and poll it). Use run_terminal_command for one-shot commands.
Actions:
- run: run "command". Omit session_id to start a new session; the result returns the session_id to reuse. Set background=true for long-running processes, then poll. One command runs per session at a time; overlapping commands are rejected.
- poll: return output since "offset" (use next_offset from the previous result) plus status and exit code.
- interrupt: terminate the running command's process tree.
- close: terminate any running command and discard the session.
- list: list active sessions in this chat (session_id, status, cwd, last command). Read-only, takes no session_id or command; use it to rediscover a session_id instead of guessing.
Aliases and shell functions do not persist between commands. Every run command needs the same permission as run_terminal_command; a session grants no standing approval.`,
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["run", "poll", "interrupt", "close", "list"],
          description: "What to do with the session.",
        },
        session_id: {
          type: "string",
          description:
            "Session id returned by a previous run. Required for poll, interrupt, and close. Omit on run to start a new session.",
        },
        command: {
          type: "string",
          description: "The command to run. Required for action=run.",
        },
        background: {
          type: "boolean",
          description:
            "For action=run: return immediately and let the command keep running; poll for output. Default false (wait for completion, 2 minute timeout).",
        },
        offset: {
          type: "number",
          description:
            "For action=poll: output offset to read from. Use next_offset from the previous result for incremental output.",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  systemMessageDescription: {
    prefix: `To run commands with persistent working directory and environment, use the ${BuiltInToolNames.TerminalSession} tool with action "run" and a command, then reuse the returned session_id for poll, interrupt, and close. Use action "list" to rediscover active sessions. For example:`,
    exampleArgs: [
      ["action", "run"],
      ["command", "cd src && export MODE=dev"],
    ],
  },
};
