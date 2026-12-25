import type { ContextItem } from "../..";
import { ToolImpl } from ".";
import { getBooleanArg, getOptionalStringArg } from "../parseArgs";
import { TerminalSessionManager } from "../terminalSessions/terminalSessionManager";
import { normalizeTerminalSessionAction } from "@continuedev/shared/tools/definitions/terminalSession";

import { resolveWorkingDirectory } from "./runTerminalCommand";

/**
 * Model-facing terminal_session tool (issue #430). One action-field
 * tool: run / poll / interrupt / close / list. run_terminal_command is
 * unchanged. Remote workspaces are refused explicitly: a session
 * command must never execute on the local host for a remote workspace,
 * and structured capture is not available through the remote terminal
 * route today.
 */

export const terminalSessionManager = new TerminalSessionManager();

// App-exit cleanup so session processes are not orphaned silently.
process.once("exit", () => {
  terminalSessionManager.closeAllSessions();
});

const LOCAL_ONLY = ["", "local"];

function formatResult(fields: {
  sessionId: string;
  status: string;
  exitCode: number | null;
  cwd: string;
  envDeltaNames: string[];
  virtualEnv: string | null;
  output: string;
  nextOffset: number;
  truncated?: boolean;
}): ContextItem[] {
  const lines = [
    `session_id: ${fields.sessionId}`,
    `status: ${fields.status}`,
    `exit_code: ${fields.exitCode === null ? "none" : fields.exitCode}`,
    `cwd: ${fields.cwd}`,
    // Names only: environment values are never returned or logged.
    `env_delta_names: ${fields.envDeltaNames.join(",") || "none"}`,
    `virtual_env: ${fields.virtualEnv ?? "none"}`,
    `next_offset: ${fields.nextOffset}`,
  ];
  if (fields.truncated) {
    lines.push("output_truncated: true (earlier output was dropped)");
  }
  lines.push("output:", fields.output);
  return [
    {
      name: "Terminal Session",
      description: "Stateful terminal session result",
      content: lines.join("\n"),
      status: fields.status,
      exitCode: fields.exitCode ?? undefined,
    } as ContextItem,
  ];
}

/**
 * A guessed or stale session_id must not dead-end: name the actual
 * active session ids in this chat (bounded, ids only) or state none
 * exist, with list/run recovery. Other errors pass through.
 */
function enrichSessionNotFound(
  error: unknown,
  scope: { workspaceKey: string; chatScope: string },
): unknown {
  const message = error instanceof Error ? error.message : "";
  if (
    !/Terminal session \S+ not found/.test(message) &&
    !/belongs to a different workspace or chat scope/.test(message)
  ) {
    return error;
  }
  let active: string[] = [];
  try {
    active = terminalSessionManager
      .listSessions(scope)
      .slice(0, 10)
      .map((entry) => entry.sessionId);
  } catch {
    active = [];
  }
  const listing = active.length
    ? `Active session_ids in this chat: ${active.join(", ")}. Copy one exactly, or use action "list" to rediscover sessions.`
    : `No active terminal sessions exist in this chat. Use action "list" to confirm, or action "run" with a command and no session_id to start a new session.`;
  return new Error(`${message} ${listing} Do not invent a session_id.`);
}

export const terminalSessionImpl: ToolImpl = async (args, extras) => {
  const action = normalizeTerminalSessionAction(args);
  if (!action) {
    const received =
      typeof args?.action === "string" && args.action.trim()
        ? ` Received action: ${JSON.stringify(args.action)}.`
        : "";
    throw new Error(
      `terminal_session requires action to be one of "run", "poll", "interrupt", "close", "list".${received} Nothing was executed. Retry with a corrected call, for example {"action":"list"} to see active sessions, {"action":"run","command":"pwd"} to run a command, or {"action":"poll","session_id":"the session_id returned by run"} to read output. Do not invent a session_id.`,
    );
  }

  const ideInfo = await extras.ide.getIdeInfo();
  if (!LOCAL_ONLY.includes(ideInfo.remoteName)) {
    throw new Error(
      `Terminal sessions are refused for remote workspaces (remote type: ${ideInfo.remoteName || "unknown"}). Session commands are never executed on the local host for a remote workspace, and structured session capture is not available through the remote terminal. Use run_terminal_command, which routes through the remote terminal.`,
    );
  }
  const workspaceDirs = await extras.ide.getWorkspaceDirs();
  const remoteDir = workspaceDirs.find(
    (dir) => dir.includes("://") && !dir.startsWith("file:/"),
  );
  if (remoteDir) {
    throw new Error(
      "Terminal sessions are refused for remote workspaces. Session commands are never executed on the local host for a remote workspace. Use run_terminal_command, which routes through the remote terminal.",
    );
  }

  const scope = {
    workspaceKey: workspaceDirs.join("\n") || "no-workspace",
    chatScope: extras.sessionId || "default",
  };
  // Blank session_id is a missing session_id, with recovery guidance
  // from the action handlers, not a generic argument error.
  const rawSessionId =
    typeof args?.session_id === "string"
      ? args.session_id
      : typeof args?.sessionId === "string"
        ? args.sessionId
        : undefined;
  const sessionId = rawSessionId?.trim() ? rawSessionId : undefined;

  try {
    return await dispatchTerminalSessionAction(
      action,
      args,
      extras,
      scope,
      sessionId,
      workspaceDirs,
    );
  } catch (error) {
    throw enrichSessionNotFound(error, scope);
  }
};

async function dispatchTerminalSessionAction(
  action: string,
  args: any,
  extras: any,
  scope: { workspaceKey: string; chatScope: string },
  sessionId: string | undefined,
  workspaceDirs: string[],
): Promise<ContextItem[]> {
  switch (action) {
    case "run": {
      const command =
        getOptionalStringArg(args, "command") ??
        getOptionalStringArg(args, "cmd");
      if (!command) {
        throw new Error(
          'terminal_session action "run" requires a command. Nothing was executed. Retry with {"action":"run","command":"pwd"}.',
        );
      }
      const result = await terminalSessionManager.run({
        scope,
        initialCwd: resolveWorkingDirectory(workspaceDirs),
        sessionId,
        command,
        background: getBooleanArg(args, "background", false) ?? false,
      });
      return formatResult(result);
    }
    case "poll": {
      if (!sessionId) {
        throw new Error(
          'terminal_session action "poll" requires session_id. Nothing was executed. Use {"action":"list"} to see active session_ids, or {"action":"run","command":"pwd"} without a session_id to start a new session. Do not invent a session_id.',
        );
      }
      const offset = typeof args?.offset === "number" ? args.offset : undefined;
      return formatResult(
        terminalSessionManager.poll({ scope, sessionId, offset }),
      );
    }
    case "interrupt": {
      if (!sessionId) {
        throw new Error(
          'terminal_session action "interrupt" requires session_id. Nothing was executed. Use {"action":"list"} to see active session_ids. Do not invent a session_id.',
        );
      }
      return formatResult(
        await terminalSessionManager.interrupt({ scope, sessionId }),
      );
    }
    case "close": {
      if (!sessionId) {
        throw new Error(
          'terminal_session action "close" requires session_id. Nothing was executed. Use {"action":"list"} to see active session_ids. Do not invent a session_id.',
        );
      }
      terminalSessionManager.close({ scope, sessionId });
      return [
        {
          name: "Terminal Session",
          description: "Stateful terminal session result",
          content: `session_id: ${sessionId}\nstatus: closed`,
          status: "closed",
        } as ContextItem,
      ];
    }
    case "list": {
      const sessions = terminalSessionManager.listSessions(scope);
      const lines = [`sessions: ${sessions.length}`];
      if (!sessions.length) {
        lines.push(
          "No active terminal sessions in this chat. Start one with action run and a command.",
        );
      }
      for (const entry of sessions) {
        lines.push(
          `session_id: ${entry.sessionId}`,
          `status: ${entry.status}`,
          `exit_code: ${entry.exitCode === null ? "none" : entry.exitCode}`,
          `cwd: ${entry.cwd}`,
          `last_command: ${entry.lastCommand ?? "none"}`,
          `started_at: ${new Date(entry.createdAt).toISOString()}`,
          `last_activity_at: ${new Date(entry.lastActivityAt).toISOString()}`,
        );
      }
      return [
        {
          name: "Terminal Session",
          description: "Stateful terminal session list",
          content: lines.join("\n"),
          status: "listed",
        } as ContextItem,
      ];
    }
    default:
      throw new Error(`Unknown terminal_session action: ${action}`);
  }
}
