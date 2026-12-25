import type { ContextItem } from "../..";
import type { ToolImpl } from ".";
import { getNumberArg, getOptionalStringArg, getStringArg } from "../parseArgs";
import { PtySessionManager } from "../terminalSessions/ptySessionManager";
import { resolveWorkingDirectory } from "./runTerminalCommand";

/**
 * Optional PTY-backed interactive shell. Remote workspaces are rejected so a
 * local PTY is never accidentally started for a remote folder.
 */
export const ptySessionManager = new PtySessionManager();

process.once("exit", () => {
  ptySessionManager.closeAllSessions();
});

const LOCAL_ONLY = ["", "local"];

function formatResult(result: {
  sessionId: string;
  status: string;
  shell: string;
  cwd: string;
  pid: number;
  cols: number;
  rows: number;
  exitCode: number | null;
  signal: number | null;
  output: string;
  nextOffset: number;
  truncated: boolean;
  hasMore: boolean;
}): ContextItem[] {
  const content = [
    "session_id: " + result.sessionId,
    "status: " + result.status,
    "shell: " + result.shell,
    "cwd: " + result.cwd,
    "pid: " + result.pid,
    "size: " + result.cols + "x" + result.rows,
    "shell_exit_code: " +
      (result.exitCode === null ? "unknown" : result.exitCode),
    "signal: " + (result.signal === null ? "none" : result.signal),
    "next_offset: " + result.nextOffset,
    "output_truncated: " + result.truncated,
    "more_available: " + result.hasMore,
    "output:",
    result.output,
  ].join("\n");
  return [
    {
      name: "Interactive Terminal",
      description: "PTY session state and terminal output",
      content,
      status: result.status,
      exitCode: result.exitCode ?? undefined,
    } as ContextItem,
  ];
}

export const interactiveTerminalImpl: ToolImpl = async (args, extras) => {
  const action = getStringArg(args, "action");
  const validActions = [
    "start",
    "write",
    "read",
    "resize",
    "interrupt",
    "close",
  ];
  if (!validActions.includes(action)) {
    throw new Error(
      'interactive_terminal action must be one of "start", "write", "read", "resize", "interrupt", or "close".',
    );
  }

  const ideInfo = await extras.ide.getIdeInfo();
  if (!LOCAL_ONLY.includes(ideInfo.remoteName)) {
    throw new Error(
      "Interactive PTY sessions are available only for local workspaces. This request was not run on the local host for a remote workspace. Use run_terminal_command for a remote terminal.",
    );
  }
  const workspaceDirs = await extras.ide.getWorkspaceDirs();
  const remoteDir = workspaceDirs.find(
    (dir) => dir.includes("://") && !dir.startsWith("file:/"),
  );
  if (remoteDir) {
    throw new Error(
      "Interactive PTY sessions are available only for local workspaces. Use run_terminal_command for a remote terminal.",
    );
  }

  const scope = {
    workspaceKey: workspaceDirs.join("\n") || "no-workspace",
    chatScope: extras.sessionId || "default",
  };
  const sessionId = getOptionalStringArg(args, "session_id");
  const requireSessionId = () => {
    if (!sessionId) {
      throw new Error(
        'interactive_terminal action "' + action + '" requires session_id.',
      );
    }
    return sessionId;
  };

  switch (action) {
    case "start": {
      if (sessionId) {
        throw new Error(
          'interactive_terminal action "start" must not include session_id.',
        );
      }
      return formatResult(
        ptySessionManager.start({
          scope,
          cwd: resolveWorkingDirectory(workspaceDirs),
          cols:
            args?.cols === undefined ? undefined : getNumberArg(args, "cols"),
          rows:
            args?.rows === undefined ? undefined : getNumberArg(args, "rows"),
        }),
      );
    }
    case "write":
      return formatResult(
        ptySessionManager.write({
          scope,
          sessionId: requireSessionId(),
          input: getStringArg(args, "input", true),
        }),
      );
    case "read":
      return formatResult(
        ptySessionManager.read({
          scope,
          sessionId: requireSessionId(),
          offset:
            args?.offset === undefined
              ? undefined
              : getNumberArg(args, "offset"),
        }),
      );
    case "resize":
      return formatResult(
        ptySessionManager.resize({
          scope,
          sessionId: requireSessionId(),
          cols: getNumberArg(args, "cols"),
          rows: getNumberArg(args, "rows"),
        }),
      );
    case "interrupt":
      return formatResult(
        ptySessionManager.interrupt({
          scope,
          sessionId: requireSessionId(),
        }),
      );
    case "close": {
      const id = requireSessionId();
      ptySessionManager.close({ scope, sessionId: id });
      return [
        {
          name: "Interactive Terminal",
          description: "PTY session closed",
          content: "session_id: " + id + "\nstatus: closed",
          status: "closed",
        } as ContextItem,
      ];
    }
    default:
      throw new Error("Unknown interactive_terminal action: " + action);
  }
};
