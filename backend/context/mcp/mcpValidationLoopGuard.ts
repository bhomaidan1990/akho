/**
 * Session-scoped validation loop breaker for MCP tool calls.
 *
 * Small models can repeat the same invalid MCP arguments (an invented
 * optional session_id, a missing required xml) or the same state
 * failure (no active session) until the step budget is gone. This
 * guard counts repeated MCP failures per session with a
 * fingerprint of server, tool, and validation signature (error kinds and
 * field names only, never argument values). The first failure returns
 * the normal precise guidance, the second escalates with the corrected
 * argument shape, and the third identical failure is blocked before the
 * MCP server is called. A success for the same server and tool resets
 * the counter. State is in memory only and bounded; nothing is
 * persisted and arguments are never silently mutated.
 */

const MAX_ENTRIES = 200;

/** Enforced loop budget (issue #437): identical failures stop at 3,
 * consecutive failures on one server in one session stop at 5. */
export const MCP_IDENTICAL_FAILURE_LIMIT = 3;
export const MCP_CONSECUTIVE_FAILURE_BUDGET = 5;

interface LoopEntry {
  sessionId: string;
  serverId: string;
  toolName: string;
  signature: string;
  count: number;
  argsHash?: string;
  /** Unchanged retries allowed for this failure class (classification
   * maxAttempts). 0 means an identical retry is blocked at once. */
  unchangedRetryLimit?: number;
  updatedAt: number;
}

/**
 * Derive a stable validation signature from an error message: error
 * kinds and field names only, so different invented values for the same
 * field share one fingerprint and no argument value is ever stored.
 */
export function validationSignature(message: string): string {
  const tokens = new Set<string>();
  for (const match of message.matchAll(/missing required: ([\w.[\]]+)/g)) {
    tokens.add(`missing:${match[1]}`);
  }
  for (const match of message.matchAll(/([\w.[\]]+) must match pattern/g)) {
    tokens.add(`pattern:${match[1]}`);
  }
  for (const match of message.matchAll(
    /([\w.[\]]+) must be (?:one of|at least|at most|>=|<=|>|<|\w)/g,
  )) {
    tokens.add(`constraint:${match[1]}`);
  }
  for (const match of message.matchAll(/at ([\w.[\]]+)(?:\s|$|;|,)/g)) {
    tokens.add(`field:${match[1]}`);
  }
  if (/VALIDATION_FAILED|-32602|Invalid arguments/i.test(message)) {
    tokens.add("code:VALIDATION_FAILED");
  }
  return tokens.size ? [...tokens].sort().join(",") : "validation";
}

/**
 * Fingerprint for a server-side MCP failure: classification code plus a
 * normalized state or field signature, never argument values.
 */
export function failureSignature(code: string, message: string): string {
  const tokens = new Set<string>([`code:${code}`]);
  if (/no active session/i.test(message)) tokens.add("state:no-active-session");
  if (/session (not found|expired|invalid)/i.test(message)) {
    tokens.add("state:session-invalid");
  }
  if (/not found/i.test(message)) tokens.add("state:not-found");
  for (const token of validationSignature(message).split(",")) {
    if (token && token !== "validation") tokens.add(token);
  }
  return [...tokens].sort().join(",");
}

interface ConsecutiveEntry {
  sessionId: string;
  serverId: string;
  count: number;
  codes: string[];
  /** Exact recent failure sequence, "CODE (tool)", bounded to the budget. */
  sequence: string[];
}

const MAX_SEEN_LOOP_EVENTS = 500;

export class McpValidationLoopGuard {
  private entries = new Map<string, LoopEntry>();
  private consecutive = new Map<string, ConsecutiveEntry>();
  /**
   * Exact-delivery idempotency cache for loop accounting, keyed by a
   * hash of session and event id (never the raw ids). A redelivered
   * event returns its cached loop state and is never counted twice;
   * a late duplicate therefore cannot un-stop a stopped run. A
   * success reset deliberately keeps this cache: the event already
   * happened, and recounting it after recovery would be wrong.
   */
  private seenLoopEvents = new Map<string, unknown>();

  private key(
    sessionId: string,
    serverId: string,
    toolName: string,
    signature: string,
  ): string {
    return `${sessionId}\0${serverId}\0${toolName}\0${signature}`;
  }

  /** Record one validation failure and return its count in this session. */
  recordFailure(
    sessionId: string,
    serverId: string,
    toolName: string,
    signature: string,
    argsHash?: string,
    unchangedRetryLimit?: number,
  ): number {
    const key = this.key(sessionId, serverId, toolName, signature);
    const existing = this.entries.get(key);
    const count = (existing?.count ?? 0) + 1;
    this.entries.delete(key);
    this.entries.set(key, {
      sessionId,
      serverId,
      toolName,
      signature,
      count,
      argsHash: argsHash ?? existing?.argsHash,
      unchangedRetryLimit: unchangedRetryLimit ?? existing?.unchangedRetryLimit,
      updatedAt: Date.now(),
    });
    while (this.entries.size > MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return count;
  }

  countFor(
    sessionId: string,
    serverId: string,
    toolName: string,
    signature: string,
  ): number {
    return (
      this.entries.get(this.key(sessionId, serverId, toolName, signature))
        ?.count ?? 0
    );
  }

  /**
   * True when this exact call (by argument hash) already used its
   * unchanged-retry allowance for its failure class (classification
   * maxAttempts, default 1), so the next identical attempt is blocked
   * before the server. A materially corrected call has a different
   * hash and is allowed through within the loop budget.
   */
  blockedIdentical(
    sessionId: string,
    serverId: string,
    toolName: string,
    argsHash: string,
  ): boolean {
    for (const entry of this.entries.values()) {
      if (
        entry.sessionId === sessionId &&
        entry.serverId === serverId &&
        entry.toolName === toolName &&
        entry.count >= (entry.unchangedRetryLimit ?? 1) + 1 &&
        entry.argsHash === argsHash
      ) {
        return true;
      }
    }
    return false;
  }

  /** Highest failure count for this server and tool in the session. */
  maxCountForTool(
    sessionId: string,
    serverId: string,
    toolName: string,
  ): number {
    let max = 0;
    for (const entry of this.entries.values()) {
      if (
        entry.sessionId === sessionId &&
        entry.serverId === serverId &&
        entry.toolName === toolName
      ) {
        max = Math.max(max, entry.count);
      }
    }
    return max;
  }

  /**
   * Consecutive failure budget per session and server, across tools and
   * error kinds, so alternating errors cannot doom loop. Escalate at 3,
   * block at 5, reset on any success on that server.
   */
  recordConsecutiveFailure(
    sessionId: string,
    serverId: string,
    code: string,
    toolName?: string,
  ): { count: number; codes: string[]; sequence: string[] } {
    const key = `${sessionId}\0${serverId}`;
    const existing = this.consecutive.get(key);
    const entry: ConsecutiveEntry = {
      sessionId,
      serverId,
      count: (existing?.count ?? 0) + 1,
      codes: [...(existing?.codes ?? []), code].slice(
        -MCP_CONSECUTIVE_FAILURE_BUDGET,
      ),
      sequence: [
        ...(existing?.sequence ?? []),
        toolName ? `${code} (${toolName})` : code,
      ].slice(-MCP_CONSECUTIVE_FAILURE_BUDGET),
    };
    this.consecutive.delete(key);
    this.consecutive.set(key, entry);
    while (this.consecutive.size > MAX_ENTRIES) {
      const oldest = this.consecutive.keys().next().value;
      if (oldest === undefined) break;
      this.consecutive.delete(oldest);
    }
    return {
      count: entry.count,
      codes: entry.codes,
      sequence: entry.sequence,
    };
  }

  /** Current consecutive state without recording a new failure. */
  consecutiveState(
    sessionId: string,
    serverId: string,
  ): { count: number; codes: string[]; sequence: string[] } {
    const entry = this.consecutive.get(`${sessionId}\0${serverId}`);
    return entry
      ? { count: entry.count, codes: entry.codes, sequence: entry.sequence }
      : { count: 0, codes: [], sequence: [] };
  }

  consecutiveCount(sessionId: string, serverId: string): number {
    return this.consecutive.get(`${sessionId}\0${serverId}`)?.count ?? 0;
  }

  clearConsecutive(sessionId: string, serverId: string): void {
    this.consecutive.delete(`${sessionId}\0${serverId}`);
  }

  /** A success for the same server and tool resets every signature. */
  clearForTool(sessionId: string, serverId: string, toolName: string): void {
    for (const [key, entry] of this.entries) {
      if (
        entry.sessionId === sessionId &&
        entry.serverId === serverId &&
        entry.toolName === toolName
      ) {
        this.entries.delete(key);
      }
    }
  }

  /**
   * A success on this server proves recovery (for example the
   * documented start_session sequence, or a read-only state check
   * after an ambiguous failure), so identical-failure entries and
   * the consecutive count for the server reset together. Without
   * this, a verified identical retry would stay blocked.
   */
  clearForServer(sessionId: string, serverId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.sessionId === sessionId && entry.serverId === serverId) {
        this.entries.delete(key);
      }
    }
    this.clearConsecutive(sessionId, serverId);
  }

  getSeenLoopEvent<T>(eventKey: string): T | undefined {
    return this.seenLoopEvents.get(eventKey) as T | undefined;
  }

  setSeenLoopEvent(eventKey: string, state: unknown): void {
    this.seenLoopEvents.delete(eventKey);
    this.seenLoopEvents.set(eventKey, state);
    while (this.seenLoopEvents.size > MAX_SEEN_LOOP_EVENTS) {
      const oldest = this.seenLoopEvents.keys().next().value;
      if (oldest === undefined) break;
      this.seenLoopEvents.delete(oldest);
    }
  }

  get seenLoopEventSize(): number {
    return this.seenLoopEvents.size;
  }

  clearSession(sessionId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.sessionId === sessionId) this.entries.delete(key);
    }
    for (const [key, entry] of this.consecutive) {
      if (entry.sessionId === sessionId) this.consecutive.delete(key);
    }
  }

  clearAll(): void {
    this.entries.clear();
    this.consecutive.clear();
    this.seenLoopEvents.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  get consecutiveSize(): number {
    return this.consecutive.size;
  }
}

/** Process-wide guard used by the MCP call path. */
export const mcpValidationLoopGuard = new McpValidationLoopGuard();
