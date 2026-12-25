import { createHash } from "node:crypto";

/**
 * Session-scoped duplicate guard for ambiguous MCP failures (issue #398).
 *
 * When a side-effecting MCP call fails with sideEffectUnknown=true, the
 * change may already have been applied. Phase 1 guidance tells the model
 * not to retry blindly; this guard enforces it for an identical retry in
 * the same session until a read-only call on the same server succeeds.
 *
 * Records hold only server id, tool name, and a hash of the canonical
 * arguments. Raw arguments are never stored. State is in memory only and
 * bounded; nothing is persisted.
 */

const MAX_ENTRIES = 200;

interface GuardEntry {
  sessionId: string;
  serverId: string;
  toolName: string;
  argsHash: string;
  armedAt: number;
}

export function hashToolArguments(args: unknown): string {
  return createHash("sha256")
    .update(canonicalJson(args))
    .digest("hex")
    .slice(0, 16);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    .join(",")}}`;
}

export class McpDuplicateGuard {
  private entries = new Map<string, GuardEntry>();

  private key(
    sessionId: string,
    serverId: string,
    toolName: string,
    argsHash: string,
  ): string {
    return `${sessionId}\0${serverId}\0${toolName}\0${argsHash}`;
  }

  arm(
    sessionId: string,
    serverId: string,
    toolName: string,
    args: unknown,
  ): void {
    const argsHash = hashToolArguments(args);
    const key = this.key(sessionId, serverId, toolName, argsHash);
    this.entries.delete(key);
    this.entries.set(key, {
      sessionId,
      serverId,
      toolName,
      argsHash,
      armedAt: Date.now(),
    });
    while (this.entries.size > MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  isBlocked(
    sessionId: string,
    serverId: string,
    toolName: string,
    args: unknown,
  ): boolean {
    return this.entries.has(
      this.key(sessionId, serverId, toolName, hashToolArguments(args)),
    );
  }

  /** A successful read-only call on the server counts as state
   * verification and clears every armed entry for that server and
   * session. */
  clearForServer(sessionId: string, serverId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.sessionId === sessionId && entry.serverId === serverId) {
        this.entries.delete(key);
      }
    }
  }

  clearSession(sessionId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.sessionId === sessionId) this.entries.delete(key);
    }
  }

  clearAll(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/** Process-wide guard used by the MCP call path. */
export const mcpDuplicateGuard = new McpDuplicateGuard();

export function duplicateBlockedMessage(
  serverId: string,
  toolName: string,
): string {
  return [
    `Blocked duplicate MCP call: "${toolName}" on server "${serverId}" already failed ambiguously in this session, and the change may already have been applied.`,
    "Do not retry blindly, state may already be changed, verify with a read-only tool first.",
    "Retry only if the state check proves the change did not happen, or ask the user to confirm.",
  ].join("\n");
}
