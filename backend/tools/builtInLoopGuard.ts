import { hashToolArguments } from "../context/mcp/mcpDuplicateGuard";
import {
  MCP_CONSECUTIVE_FAILURE_BUDGET,
  McpValidationLoopGuard,
} from "../context/mcp/mcpValidationLoopGuard";

/**
 * Loop breaker for built-in tools, mirroring the MCP breaker
 * semantics (identical failures escalate then block, consecutive
 * failures have a budget, success resets) on a separate guard
 * instance so built-in failures never pollute MCP server accounting.
 * Fingerprint is tool name plus a hash of the arguments; argument
 * values are never stored. Without a session id there is nothing to
 * count against and the guard is a no-op.
 */
const BUILTIN_SERVER_ID = "builtin";
/** Identical failures allowed to execute before the next is blocked. */
export const BUILTIN_IDENTICAL_FAILURE_LIMIT = 2;

const guard = new McpValidationLoopGuard();

function signature(args: unknown): string {
  return `args:${hashToolArguments(args ?? {})}`;
}

function validSession(sessionId: string | undefined): sessionId is string {
  return (
    typeof sessionId === "string" &&
    sessionId.length > 0 &&
    sessionId.length <= 512
  );
}

/**
 * Blocked message when this exact call already failed identically
 * BUILTIN_IDENTICAL_FAILURE_LIMIT times, or the consecutive built-in
 * failure budget is exhausted. Checked before execution, so a blocked
 * call never reaches the tool implementation.
 */
export function builtInLoopBlockedMessage(
  sessionId: string | undefined,
  toolName: string,
  args: unknown,
): string | undefined {
  if (!validSession(sessionId)) return undefined;
  const identical = guard.countFor(
    sessionId,
    BUILTIN_SERVER_ID,
    toolName,
    signature(args),
  );
  if (identical >= BUILTIN_IDENTICAL_FAILURE_LIMIT) {
    return (
      `Blocked repeated ${toolName} failure: this exact call already ` +
      `failed ${identical} times in this session, so it was not executed ` +
      `again. Materially change the arguments following the recovery ` +
      `guidance from the last failure, use a different tool, or stop and ` +
      `report the failure to the user.`
    );
  }
  const consecutive = guard.consecutiveCount(sessionId, BUILTIN_SERVER_ID);
  if (consecutive >= MCP_CONSECUTIVE_FAILURE_BUDGET) {
    const sequence = guard.consecutiveState(
      sessionId,
      BUILTIN_SERVER_ID,
    ).sequence;
    return (
      `Blocked built-in tool failure loop: ${consecutive} consecutive ` +
      `built-in tool failures in this session (${sequence.join(" -> ")}), ` +
      `so ${toolName} was not executed. Materially change the approach ` +
      `following the recovery guidance, or stop and report the failure ` +
      `to the user.`
    );
  }
  return undefined;
}

/** Record one executed built-in failure; returns escalation guidance. */
export function recordBuiltInLoopFailure(
  sessionId: string | undefined,
  toolName: string,
  args: unknown,
  code: string,
): string | undefined {
  if (!validSession(sessionId)) return undefined;
  const identical = guard.recordFailure(
    sessionId,
    BUILTIN_SERVER_ID,
    toolName,
    signature(args),
    hashToolArguments(args ?? {}),
    0,
  );
  const budget = guard.recordConsecutiveFailure(
    sessionId,
    BUILTIN_SERVER_ID,
    code,
    toolName,
  );
  if (identical === BUILTIN_IDENTICAL_FAILURE_LIMIT) {
    return (
      `This is the second identical ${code} failure for "${toolName}" ` +
      `in this session. Materially change the arguments following the ` +
      `recovery guidance; a third identical call will be blocked before ` +
      `execution.`
    );
  }
  if (budget.count >= MCP_CONSECUTIVE_FAILURE_BUDGET) {
    return (
      `This is consecutive built-in tool failure ${budget.count} in this ` +
      `session (${budget.sequence.join(" -> ")}). Further built-in tool ` +
      `calls are blocked until one succeeds; materially change the ` +
      `approach or stop and report the failure to the user.`
    );
  }
  if (budget.count >= 3) {
    return (
      `This is consecutive built-in tool failure ${budget.count} in this ` +
      `session (${budget.sequence.join(" -> ")}). Materially change the ` +
      `approach or stop and report the failure to the user.`
    );
  }
  return undefined;
}

/** A success resets identical counts for the tool and the budget. */
export function recordBuiltInLoopSuccess(
  sessionId: string | undefined,
  toolName: string,
): void {
  if (!validSession(sessionId)) return;
  guard.clearForTool(sessionId, BUILTIN_SERVER_ID, toolName);
  guard.clearConsecutive(sessionId, BUILTIN_SERVER_ID);
}

export function resetBuiltInLoopGuardForTests(): void {
  guard.clearAll();
}
