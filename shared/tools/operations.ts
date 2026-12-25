import type { ContextItem } from "..";
import { BuiltInToolNames } from "./builtIn";
import { classifyToolRisk } from "./permissions/permissionModes";

export type OperationEffect = "read-only" | "repeatable" | "side-effecting";

/**
 * Enforced MCP failure loop stop (issue #437). Present only when the
 * session failure budget is exhausted: the agent loop must halt and
 * show this summary instead of streaming another model turn.
 * Failure sequence entries are "CODE (tool)" only, never argument
 * values or secrets.
 */
export interface McpLoopStop {
  consecutiveFailures: number;
  failureSequence: string[];
  recoverySteps: string[];
  summary: string;
}

/** Classification summary for a failed MCP call (issue #399). Code,
 * server, and tool only: never raw arguments or structuredContent. */
export interface McpErrorRecord {
  code: string;
  serverId: string;
  toolName: string;
  retrySafe: boolean;
  sideEffectUnknown: boolean;
  loopStop?: McpLoopStop;
}

export interface ToolOperation {
  toolCallId: string;
  toolName: string;
  effect: OperationEffect;
  taskId?: string;
  startedAt: number;
  endedAt?: number;
  contextItems?: ContextItem[];
  errorMessage?: string;
  mcpError?: McpErrorRecord;
}

export function classifyOperation(tool: {
  name: string;
  uri?: string;
  readonly?: boolean;
}): OperationEffect {
  const risk = classifyToolRisk(tool.name, {
    isMcp: !!tool.uri || tool.name === BuiltInToolNames.CallMcpTool,
    readonly: tool.readonly,
  });
  if (risk === "read") return "read-only";
  return risk === "network" ? "repeatable" : "side-effecting";
}
