/**
 * Minimal tooling trace for the Phase 0 benchmark (issue #426).
 *
 * Bounded in-memory ring buffer living with the existing diagnostics
 * modules. It records discovery and terminal invocation metadata so the
 * benchmark and later phases can see what the agent considered and chose.
 *
 * Privacy contract: never store secrets, full tool descriptions, command
 * text, argument values, or user file contents. Raw discovery queries are
 * NOT stored by default, because redaction patterns cannot reliably catch
 * arbitrary credentials or personal data in natural language. Only query
 * length and a truncated SHA-256 hash are kept. Raw query capture requires
 * explicit opt-in via CONTINUE_TOOLING_TRACE_RAW_QUERY=1 and is still
 * capped and redacted. Recording must never break the tool call it
 * observes, so callers wrap it and this module never throws on malformed
 * input.
 */

import { createHash } from "node:crypto";

export type ToolingTraceKind = "mcp_discovery" | "terminal_command";

export interface ToolingTraceCandidate {
  serverId: string;
  toolName: string;
  score: number;
}

export interface ToolingTraceEvent {
  timestamp: string;
  kind: ToolingTraceKind;
  /** Raw query, only when explicitly opted in. Absent by default. */
  query?: string;
  queryChars?: number;
  /** Truncated SHA-256 of the query, for correlating repeats. */
  queryHash?: string;
  /** Server status counts at discovery time, for example connected: 2. */
  serverStates?: Record<string, number>;
  candidates?: ToolingTraceCandidate[];
  candidateCount: number;
  /** Length of the terminal command. The command text is never stored. */
  commandChars?: number;
  waitForCompletion?: boolean;
  /** Terminal completion duration. Absent on start events. */
  durationMs?: number;
  exitCode?: number | null;
  resultClass: string;
}

export const MAX_TOOLING_TRACE_EVENTS = 200;
const MAX_QUERY_CHARS = 200;
const MAX_CANDIDATES = 5;
const MAX_NAME_CHARS = 100;
const MAX_COUNT = 100_000;
const MAX_EVENT_CHARS = 2048;

const SECRET_PATTERNS: RegExp[] = [
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|secret)\s*[:=]\s*\S+/gi,
  /\bBearer\s+\S+/gi,
  /\b(?:sk|ghp|gho|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g,
];

export function redactToolingTraceText(value: string): string {
  let out = value.slice(0, MAX_QUERY_CHARS);
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[redacted]");
  }
  return out;
}

function capName(value: unknown): string {
  return typeof value === "string" ? value.slice(0, MAX_NAME_CHARS) : "";
}

function capCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(Math.floor(value), MAX_COUNT)
    : 0;
}

const events: ToolingTraceEvent[] = [];

export function recordToolingTrace(
  event: Omit<ToolingTraceEvent, "timestamp">,
): void {
  try {
    const sanitized: ToolingTraceEvent = {
      timestamp: new Date().toISOString(),
      kind: event.kind,
      candidateCount: capCount(event.candidateCount),
      resultClass: capName(event.resultClass) || "unknown",
    };
    if (typeof event.query === "string") {
      sanitized.queryChars = Math.min(event.query.length, MAX_COUNT);
      sanitized.queryHash = createHash("sha256")
        .update(event.query)
        .digest("hex")
        .slice(0, 16);
      if (process.env.CONTINUE_TOOLING_TRACE_RAW_QUERY === "1") {
        sanitized.query = redactToolingTraceText(event.query);
      }
    }
    if (event.serverStates && typeof event.serverStates === "object") {
      sanitized.serverStates = Object.fromEntries(
        Object.entries(event.serverStates)
          .slice(0, 16)
          .map(([state, count]) => [capName(state), capCount(count)]),
      );
    }
    if (Array.isArray(event.candidates)) {
      sanitized.candidates = event.candidates
        .slice(0, MAX_CANDIDATES)
        .map((candidate) => ({
          serverId: capName(candidate?.serverId),
          toolName: capName(candidate?.toolName),
          score:
            typeof candidate?.score === "number" &&
            Number.isFinite(candidate.score)
              ? candidate.score
              : 0,
        }));
    }
    if (typeof event.commandChars === "number" && event.commandChars >= 0) {
      sanitized.commandChars = capCount(event.commandChars);
    }
    if (typeof event.durationMs === "number" && event.durationMs >= 0) {
      sanitized.durationMs = capCount(event.durationMs);
    }
    if (
      event.exitCode === null ||
      (typeof event.exitCode === "number" && Number.isFinite(event.exitCode))
    ) {
      sanitized.exitCode = event.exitCode;
    }
    if (typeof event.waitForCompletion === "boolean") {
      sanitized.waitForCompletion = event.waitForCompletion;
    }
    // Overall event-size bound: drop optional detail before storing.
    if (JSON.stringify(sanitized).length > MAX_EVENT_CHARS) {
      delete sanitized.candidates;
      delete sanitized.serverStates;
      delete sanitized.query;
    }
    events.push(sanitized);
    if (events.length > MAX_TOOLING_TRACE_EVENTS) {
      events.splice(0, events.length - MAX_TOOLING_TRACE_EVENTS);
    }
  } catch {
    // Tracing must never break the observed tool call.
  }
}

export function listToolingTrace(): ToolingTraceEvent[] {
  // Defensive deep copies: consumers must not mutate stored events.
  return events.map((event) => ({
    ...event,
    serverStates: event.serverStates ? { ...event.serverStates } : undefined,
    candidates: event.candidates
      ? event.candidates.map((candidate) => ({ ...candidate }))
      : undefined,
  }));
}

export function clearToolingTrace(): void {
  events.length = 0;
}
