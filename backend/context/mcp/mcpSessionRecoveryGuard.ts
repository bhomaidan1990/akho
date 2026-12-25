/**
 * Bounded session-state recovery guard (issue 440).
 *
 * One automatic recovery per session-bound call: one declared
 * re-init plus one retry. When that recovery ends in a second
 * session loss (or the re-init itself fails), the guard marks the
 * chat session and server exhausted: further session-bound calls
 * stop before reaching the server with a summary, until an explicit
 * init-tool call or another successful call on the server resets
 * it. Recovery attempts are also counted by the loop guard in
 * mcpLoopRecovery, so recovery cannot loop outside the breaker.
 *
 * State is bounded and keyed by a hash of chat session plus
 * server. No argument values or raw session ids are stored. A
 * per-session-plus-server lock allows at most one concurrent
 * re-init: a parallel caller waits for the in-flight recovery and
 * then fails cleanly without a second init or retry. Calls with
 * no chat session lock per server, so they stay bounded too.
 * Approval bindings are consumed once.
 */
import { createHash } from "node:crypto";

interface RecoveryState {
  attempts: number;
  exhausted: boolean;
  lastToolName: string;
}

const MAX_ENTRIES = 256;
const MAX_CONSUMED_BINDINGS = 1024;

export class McpSessionRecoveryGuard {
  private states = new Map<string, RecoveryState>();
  private locks = new Map<string, Promise<void>>();
  private consumedBindings = new Set<string>();

  private key(sessionId: string, serverId: string): string {
    return createHash("sha256")
      .update(`${sessionId}\0${serverId}`)
      .digest("hex");
  }

  /**
   * Acquire the recovery lock for this session and server. Returns
   * a release function for the one caller that may re-init, or
   * null when another recovery was already in flight (this caller
   * waited for it and must not init or retry) or the bounded lock
   * table is full.
   */
  async acquireRecovery(
    sessionId: string | undefined,
    serverId: string,
  ): Promise<(() => void) | null> {
    const key = this.key(sessionId ?? "", serverId);
    const existing = this.locks.get(key);
    if (existing) {
      await existing;
      return null;
    }
    if (this.locks.size >= MAX_ENTRIES) return null;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = () => {
        if (this.locks.get(key) === held) this.locks.delete(key);
        resolve();
      };
    });
    this.locks.set(key, held);
    return release;
  }

  /** Consume a one-time approval binding. False when already used. */
  consumeApprovalBinding(binding: string): boolean {
    if (this.consumedBindings.has(binding)) return false;
    this.consumedBindings.add(binding);
    while (this.consumedBindings.size > MAX_CONSUMED_BINDINGS) {
      const oldest = this.consumedBindings.values().next().value;
      if (oldest === undefined) break;
      this.consumedBindings.delete(oldest);
    }
    return true;
  }

  /** True when a prior recovery in this session already failed. */
  isExhausted(sessionId: string | undefined, serverId: string): boolean {
    if (!sessionId) return false;
    return this.states.get(this.key(sessionId, serverId))?.exhausted ?? false;
  }

  attempts(sessionId: string | undefined, serverId: string): number {
    if (!sessionId) return 0;
    return this.states.get(this.key(sessionId, serverId))?.attempts ?? 0;
  }

  /** Record one recovery attempt before the re-init runs. */
  recordAttempt(
    sessionId: string | undefined,
    serverId: string,
    toolName: string,
  ): number {
    if (!sessionId) return 1;
    const key = this.key(sessionId, serverId);
    const state = this.states.get(key) ?? {
      attempts: 0,
      exhausted: false,
      lastToolName: toolName,
    };
    state.attempts++;
    state.lastToolName = toolName;
    this.states.delete(key);
    this.states.set(key, state);
    while (this.states.size > MAX_ENTRIES) {
      const oldest = this.states.keys().next().value;
      if (oldest === undefined) break;
      this.states.delete(oldest);
    }
    return state.attempts;
  }

  /** Recovery ended in a second loss or a failed re-init: stop. */
  markExhausted(
    sessionId: string | undefined,
    serverId: string,
    toolName: string,
  ): void {
    if (!sessionId) return;
    const key = this.key(sessionId, serverId);
    const state = this.states.get(key) ?? {
      attempts: 0,
      exhausted: false,
      lastToolName: toolName,
    };
    state.exhausted = true;
    state.lastToolName = toolName;
    this.states.delete(key);
    this.states.set(key, state);
  }

  /** A successful call on the server resets recovery state. */
  clearForServer(sessionId: string | undefined, serverId: string): void {
    if (!sessionId) return;
    this.states.delete(this.key(sessionId, serverId));
  }

  clear(): void {
    this.states.clear();
    this.locks.clear();
    this.consumedBindings.clear();
  }
}

export const mcpSessionRecoveryGuard = new McpSessionRecoveryGuard();
