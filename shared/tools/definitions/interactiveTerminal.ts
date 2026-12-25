import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

/**
 * Interactive shell access is separate from structured command execution.
 * Every action is ask-first. The tool does not infer command completion by
 * parsing prompts or terminal output.
 */
export const interactiveTerminalTool: Tool = {
  type: "function",
  displayTitle: "Interactive Terminal",
  wouldLikeTo: "open or interact with a live terminal session:",
  isCurrently: "using an interactive terminal session:",
  hasAlready: "used an interactive terminal session:",
  readonly: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.InteractiveTerminal,
    description: [
      "Open and control a live pseudo-terminal (PTY) for interactive CLIs and REPLs that need one persistent shell process, such as a tool that defines shell functions or an interactive Python console.",
      "Prefer run_terminal_command for one-shot commands and terminal_session for structured multi-step work with reliable exit codes.",
      "",
      "Actions:",
      "- start: launch the workspace's login shell. The result contains a session_id.",
      "- write: send text, line breaks, tabs, or supported line-editing keys to that session. Every write requires fresh human approval. Never send passwords, passphrases, API keys, tokens, one-time codes, sudo responses, or other credentials.",
      "- read: read bounded output from the session. Use next_offset for incremental reads.",
      "- resize: change the PTY dimensions.",
      "- interrupt: send Ctrl+C to the foreground process without closing the shell.",
      "- close: terminate the shell process and discard the session.",
      "",
      "Security: every action requires per-call approval, including in Autonomous mode. Input is audited without recording its contents. Known password and authentication prompts block writes. Do not attempt to answer credential prompts. The shell runs with the application's user privileges and is not sandboxed to the workspace.",
      "",
      "A PTY combines stdout and stderr and does not expose a reliable exit code for each command. Only exit of the top-level shell process is reported. Do not infer command completion from prompts or output. Nested shells, SSH sessions and REPL commands have no independent completion or exit-code detection here. Use structured terminal tools when a command's exit code matters.",
    ].join("\n"),
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["start", "write", "read", "resize", "interrupt", "close"],
          description: "The operation to perform in the interactive session.",
        },
        session_id: {
          type: "string",
          description:
            "Session id returned by start. Required for every other action.",
        },
        input: {
          type: "string",
          description:
            "Plain text, newlines and tabs for action=write. Ctrl+U, Ctrl+W and Backspace are applied to the pending line before security checks. Escape sequences and other controls are rejected. Use interrupt for Ctrl+C. Never send credentials.",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description:
            "Output offset for action=read. Use next_offset from the previous result.",
        },
        cols: {
          type: "integer",
          minimum: 20,
          maximum: 400,
          description: "Terminal width for action=start or action=resize.",
        },
        rows: {
          type: "integer",
          minimum: 5,
          maximum: 200,
          description: "Terminal height for action=start or action=resize.",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  systemMessageDescription: {
    prefix:
      "Use interactive_terminal only for a genuinely interactive CLI or REPL. Start a session, then use its session_id for writes and reads. Every action asks for approval. Never enter credentials. For normal shell commands, use run_terminal_command or terminal_session instead.",
    exampleArgs: [["action", "start"]],
  },
};
