/**
 * Enforced MCP failure recovery in the agent loop (issue #437).
 *
 * One counter for every MCP failure path: executed server failures,
 * local validation, unknown-tool and invalid-argument denials that
 * never reach execution, and blocked repeats. The guard state lives
 * in mcpValidationLoopGuard (PR #424 breaker); this module turns a
 * recorded failure into escalating guidance and, at the budget, a
 * structured stop summary the frontend shows while halting the run
 * instead of streaming another model turn. A corrected retry within
 * budget succeeds through the normal path and the success reset in
 * callTool clears the count. No argument values or secrets enter the
 * sequence, escalation, or summary: classification codes, server and
 * tool names, field names, and recovery steps only.
 */
import { createHash } from "crypto";

import { mcpLoopAccountingUnavailableStop } from "@continuedev/shared/contracts/diagnostics";
import type { McpLoopStop } from "@continuedev/shared/tools/operations";
import {
  MCP_CONSECUTIVE_FAILURE_BUDGET,
  MCP_IDENTICAL_FAILURE_LIMIT,
  mcpValidationLoopGuard,
  type McpValidationLoopGuard,
} from "./mcpValidationLoopGuard";

export interface McpLoopFailureInput {
  sessionId?: string;
  serverId?: string;
  toolName?: string;
  /** Classification code, for example TOOL_NOT_FOUND or POLICY_DENIED. */
  code: string;
  /** Fingerprint for identical-failure counting, names only. */
  signature: string;
  argsHash?: string;
  /** Classification maxAttempts: unchanged retries allowed. */
  unchangedRetryLimit?: number;
  recoverySteps?: string[];
  /**
   * Originating tool call id. Exact redelivery of the same event in
   * the same session returns the cached loop state without recounting.
   */
  eventId?: string;
}

export interface McpLoopState {
  /**
   * "counted" is the only state that may let a run continue inside
   * the budget. "unavailable" (for example no session to count
   * against) always carries a stop summary: an uncounted failure
   * must never hand the model an unrestricted turn.
   */
  status: "counted" | "unavailable";
  identicalFailures: number;
  consecutiveFailures: number;
  failureSequence: string[];
  /** Escalating guidance to append, when not stopped. */
  escalation?: string;
  stop?: McpLoopStop;
}

const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_EVENT_ID_RE = /^[^\s\u0000-\u001f\u007f]{1,256}$/;
const SAFE_CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const SAFE_SIGNATURE_RE = /^[A-Za-z0-9_,:.\-[\]]{1,256}$/;

function hashPrefix(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

/**
 * Loop identity normalization, shared by every counting path:
 * identifier-like names are kept verbatim so the sequence stays
 * readable, unsafe model-supplied names become unknown plus a
 * truncated SHA-256 (same name still clusters, the raw value is
 * never stored or shown), and a missing name falls into one bounded
 * unknown bucket instead of escaping counting altogether.
 */
export function normalizeMcpLoopIdentity(
  value: string | undefined,
  fallback: "unknown-server" | "unknown-tool",
): string {
  if (!value) return fallback;
  if (IDENTIFIER_RE.test(value)) return value;
  if (value.length > 512) return "unknown";
  return `unknown-${hashPrefix(value)}`;
}

function normalizeCode(code: string): string {
  return SAFE_CODE_RE.test(code) ? code : "UNKNOWN_FAILURE";
}

function normalizeSignature(signature: string): string {
  return SAFE_SIGNATURE_RE.test(signature)
    ? signature
    : `sig:${hashPrefix(signature.slice(0, 4096))}`;
}

function unavailableState(): McpLoopState {
  return {
    status: "unavailable",
    identicalFailures: 0,
    consecutiveFailures: 0,
    failureSequence: [],
    stop: mcpLoopAccountingUnavailableStop(),
  };
}

function defaultRecoverySteps(code: string, toolName: string): string[] {
  switch (code) {
    case "TOOL_NOT_FOUND":
      return [
        "Run search_mcp_tools and use an exact configured tool name from its results. Do not invent a replacement tool name.",
      ];
    case "VALIDATION_FAILED":
      return [
        `Fix the named argument fields for ${toolName} to match the corrected argument shape in the guidance, omitting invalid optional fields. Do not retry unchanged arguments.`,
      ];
    case "RESOURCE_NOT_FOUND":
    case "STATE_CONFLICT":
      return [
        "Follow the documented session or state recovery sequence in the guidance once, then retry the original tool once with all required arguments.",
      ];
    case "POLICY_DENIED":
      return [
        "This call was denied by policy. Do not retry the same denied call. Use an allowed tool, change the mode or policy with the user, or report the denial to the user.",
      ];
    case "PARSE_FAILED":
      return [
        "Re-emit the tool call in the exact format from the correction message, with every argument closed, or answer without tools.",
      ];
    case "MCP_SERVER_UNREACHABLE":
      return [
        "Check that the MCP server is connected and its configuration is valid, then retry in a new chat session.",
      ];
    default:
      return [
        "Follow the recovery guidance for the last failure, materially change the approach, or report the failure to the user.",
      ];
  }
}

function cleanSteps(
  steps: string[] | undefined,
  code: string,
  toolName: string,
): string[] {
  const cleaned = [
    ...new Set((steps ?? []).map((step) => step.trim()).filter(Boolean)),
  ].slice(0, 4);
  return cleaned.length ? cleaned : defaultRecoverySteps(code, toolName);
}

export function buildMcpLoopStop(input: {
  serverId?: string;
  toolName?: string;
  code: string;
  consecutiveFailures: number;
  failureSequence: string[];
  recoverySteps?: string[];
}): McpLoopStop {
  const serverId = normalizeMcpLoopIdentity(input.serverId, "unknown-server");
  const toolName = normalizeMcpLoopIdentity(input.toolName, "unknown-tool");
  const code = normalizeCode(input.code);
  const recoverySteps = cleanSteps(input.recoverySteps, code, toolName);
  const sequence = input.failureSequence.length
    ? input.failureSequence.join(" -> ")
    : `${code} (${toolName})`;
  const summary =
    `Stopped MCP failure loop on server "${serverId}": ` +
    `${input.consecutiveFailures} consecutive MCP failure${input.consecutiveFailures === 1 ? "" : "s"} in this session reached the enforced budget ` +
    `(identical failures stop at ${MCP_IDENTICAL_FAILURE_LIMIT}, consecutive failures stop at ${MCP_CONSECUTIVE_FAILURE_BUDGET}). ` +
    `Failure sequence: ${sequence}. Recovery steps: ${recoverySteps.join(" ")} ` +
    `No further tools on this server will run in this session. Do not retry this tool again in this session. Fix the cause or start a new chat session, then retry.`;
  return {
    consecutiveFailures: input.consecutiveFailures,
    failureSequence: input.failureSequence,
    recoverySteps,
    summary,
  };
}

/**
 * Record one MCP failure in the session guard and return the loop
 * state: escalation guidance from the second identical failure or
 * the third consecutive failure, and a stop summary at the budget.
 * Without a session id there is nothing to count against, so the
 * state is "unavailable" with a safe-stop summary instead of an
 * unrestricted turn. Exact redelivery of one eventId returns the
 * cached state and never recounts, so a late duplicate cannot
 * un-stop a stopped run; distinct events count independently,
 * including in parallel.
 */
export function recordMcpLoopFailure(
  input: McpLoopFailureInput,
  guard: McpValidationLoopGuard = mcpValidationLoopGuard,
): McpLoopState {
  const sessionId =
    typeof input.sessionId === "string" &&
    input.sessionId.length > 0 &&
    input.sessionId.length <= 512
      ? input.sessionId
      : undefined;
  if (!sessionId) {
    return unavailableState();
  }
  const serverId = normalizeMcpLoopIdentity(input.serverId, "unknown-server");
  const toolName = normalizeMcpLoopIdentity(input.toolName, "unknown-tool");
  const code = normalizeCode(input.code);
  const signature = normalizeSignature(input.signature);
  const eventKey =
    input.eventId && SAFE_EVENT_ID_RE.test(input.eventId)
      ? createHash("sha256")
          .update(`${sessionId}\0${input.eventId}`)
          .digest("hex")
      : undefined;
  if (eventKey) {
    const cached = guard.getSeenLoopEvent<McpLoopState>(eventKey);
    if (cached) return structuredClone(cached);
  }
  const identicalFailures = guard.recordFailure(
    sessionId,
    serverId,
    toolName,
    signature,
    input.argsHash,
    input.unchangedRetryLimit,
  );
  const budget = guard.recordConsecutiveFailure(
    sessionId,
    serverId,
    code,
    toolName,
  );
  const state: McpLoopState = {
    status: "counted",
    identicalFailures,
    consecutiveFailures: budget.count,
    failureSequence: [...budget.sequence],
  };
  if (
    identicalFailures >= MCP_IDENTICAL_FAILURE_LIMIT ||
    budget.count >= MCP_CONSECUTIVE_FAILURE_BUDGET
  ) {
    state.stop = buildMcpLoopStop({
      serverId,
      toolName,
      code,
      consecutiveFailures: budget.count,
      failureSequence: [...budget.sequence],
      recoverySteps: input.recoverySteps,
    });
  } else if (identicalFailures === 2) {
    state.escalation =
      `This is the second identical ${code} failure for "${toolName}" in this session. ` +
      `Materially change the approach following the recovery guidance, or stop and report the failure to the user. ` +
      `A third identical failure stops this run with a summary.`;
  } else if (budget.count >= 3) {
    state.escalation =
      `This is consecutive MCP failure ${budget.count} on server "${serverId}" in this session ` +
      `(${budget.sequence.join(" -> ")}). Materially change the approach or stop and report the failure to the user. ` +
      `Further calls to this server are blocked after ${MCP_CONSECUTIVE_FAILURE_BUDGET} consecutive failures.`;
  }
  if (eventKey) {
    guard.setSeenLoopEvent(eventKey, structuredClone(state));
  }
  return state;
}

/**
 * Stop summary for an attempt blocked before execution because the
 * budget is already exhausted or the unchanged-retry allowance is
 * used up. Records nothing: the blocked attempt is not a new server
 * failure, so the exact recorded sequence is preserved.
 */
export function currentMcpLoopStop(
  input: {
    sessionId?: string;
    serverId?: string;
    toolName?: string;
    code: string;
    recoverySteps?: string[];
  },
  guard: McpValidationLoopGuard = mcpValidationLoopGuard,
): McpLoopStop | undefined {
  if (!input.sessionId) return mcpLoopAccountingUnavailableStop();
  const budget = guard.consecutiveState(
    input.sessionId,
    normalizeMcpLoopIdentity(input.serverId, "unknown-server"),
  );
  if (budget.count === 0) return undefined;
  return buildMcpLoopStop({
    serverId: input.serverId,
    toolName: input.toolName,
    code: input.code,
    consecutiveFailures: budget.count,
    failureSequence: budget.sequence,
    recoverySteps: input.recoverySteps,
  });
}

/** True when the consecutive budget for this server is already exhausted. */
export function mcpLoopBudgetExhausted(
  sessionId: string | undefined,
  serverId: string,
  guard: McpValidationLoopGuard = mcpValidationLoopGuard,
): boolean {
  return (
    !!sessionId &&
    guard.consecutiveCount(
      sessionId,
      normalizeMcpLoopIdentity(serverId, "unknown-server"),
    ) >= MCP_CONSECUTIVE_FAILURE_BUDGET
  );
}
