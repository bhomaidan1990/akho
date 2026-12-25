import { createHash } from "node:crypto";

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

const SAFE_EVENT_ID_RE = /^[^\s\u0000-\u001f\u007f]{1,256}$/;

interface CachedFailureGuidance {
  guidance: string | undefined;
}

/**
 * Record one executed built-in failure; returns escalation guidance.
 * Exactly-once accounting, mirroring the MCP loop guard: when the
 * caller supplies the originating tool call id as eventId, a
 * redelivery of that same failure event returns the cached guidance
 * and is never counted twice, so duplicate delivery cannot
 * prematurely escalate or block. Distinct events count independently.
 * A success reset keeps the seen-event cache, as in the MCP guard:
 * the event already happened and recounting it would be wrong.
 */
export function recordBuiltInLoopFailure(
  sessionId: string | undefined,
  toolName: string,
  args: unknown,
  code: string,
  eventId?: string,
): string | undefined {
  if (!validSession(sessionId)) return undefined;
  const eventKey =
    eventId && SAFE_EVENT_ID_RE.test(eventId)
      ? createHash("sha256")
          .update(`builtin\0${sessionId}\0${eventId}`)
          .digest("hex")
      : undefined;
  if (eventKey) {
    const cached = guard.getSeenLoopEvent<CachedFailureGuidance>(eventKey);
    if (cached) return cached.guidance;
  }
  const guidance = recordBuiltInLoopFailureOnce(
    sessionId,
    toolName,
    args,
    code,
  );
  if (eventKey) {
    guard.setSeenLoopEvent(eventKey, {
      guidance,
    } satisfies CachedFailureGuidance);
  }
  return guidance;
}

function recordBuiltInLoopFailureOnce(
  sessionId: string,
  toolName: string,
  args: unknown,
  code: string,
): string | undefined {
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
