import type { CapacitySnapshot } from "./capacityTelemetry";

/**
 * Dependency-aware admission and resource reservations
 * (issue #22, M4.S2).
 *
 * Pure module: atomic all-or-nothing reservations across named
 * resource pools (model/provider, host, MCP tool-server, per-run,
 * global). Acquisition is synchronous with no await between the
 * capacity check and the increment, so concurrent launches in one
 * process cannot oversubscribe a pool: the event loop serializes
 * each tryAcquire call. A failed acquisition changes nothing and
 * returns an explicit wait reason, the work stays queued.
 * Reservations release idempotently, so every terminal path
 * (completion, failure, cancellation, timeout, startup failure,
 * exception) can release in a finally block without double-free.
 * Capacities come from issue #21 snapshots: missing or untrusted
 * telemetry is already capacity one there, so local and unknown
 * capacity stay serial here without special cases.
 */

export interface PoolRequirement {
  poolKey: string;
  capacity: number;
}

export interface Reservation {
  id: string;
  holderId: string;
  pools: string[];
  /** Idempotent. Returns true only for the first release. */
  release: () => boolean;
}

export type AcquireResult =
  | { ok: true; reservation: Reservation }
  | { ok: false; blockedPool: string; waitReason: string };

export interface PoolState {
  poolKey: string;
  capacity: number;
  active: number;
  holders: string[];
}

const MAX_POOLS_PER_ACQUIRE = 16;

function saneCapacity(value: number): number {
  return Number.isInteger(value) && value >= 1 ? Math.min(value, 64) : 1;
}

export function requirementFromSnapshot(
  snapshot: CapacitySnapshot,
): PoolRequirement {
  return {
    poolKey: snapshot.poolKey,
    // Defense in depth: only trusted telemetry may exceed one,
    // matching parseCapacitySnapshot on replay.
    capacity:
      snapshot.status === "trusted" ? saneCapacity(snapshot.capacity) : 1,
  };
}

export class ReservationManager {
  private readonly pools = new Map<
    string,
    { capacity: number; holders: Set<string> }
  >();
  private readonly reservations = new Map<string, Reservation>();
  private readonly releaseListeners = new Set<() => void>();
  private sequence = 0;

  /**
   * Atomically acquire every required pool or none of them.
   * Duplicate pool keys collapse to the smallest capacity, the
   * conservative reading of inconsistent limits.
   */
  tryAcquire(holderId: string, requirements: PoolRequirement[]): AcquireResult {
    const wanted = new Map<string, number>();
    for (const requirement of requirements.slice(0, MAX_POOLS_PER_ACQUIRE)) {
      const poolKey = requirement.poolKey.slice(0, 256);
      const capacity = saneCapacity(requirement.capacity);
      const existing = wanted.get(poolKey);
      wanted.set(
        poolKey,
        existing === undefined ? capacity : Math.min(existing, capacity),
      );
    }
    if (wanted.size === 0) {
      wanted.set("global:workers", 1);
    }
    for (const [poolKey, capacity] of wanted) {
      const pool = this.pools.get(poolKey);
      const active = pool?.holders.size ?? 0;
      // Conservative while holders are active: inconsistent limits
      // resolve to the smallest. Once the pool is empty its stored
      // capacity must not stick, or one conservative run would
      // serialize the pool for the process lifetime (issue #10).
      const effectiveCapacity =
        pool && active > 0 ? Math.min(pool.capacity, capacity) : capacity;
      if (active >= effectiveCapacity) {
        return {
          ok: false,
          blockedPool: poolKey,
          waitReason:
            `Waiting for capacity: pool ${poolKey} is at capacity ` +
            `${effectiveCapacity} (${active} active). ` +
            "Queued, not started.",
        };
      }
    }
    // No await between check and increment: this is the atomic step.
    const id = `reservation-${++this.sequence}`;
    for (const [poolKey, capacity] of wanted) {
      const pool = this.pools.get(poolKey) ?? {
        capacity,
        holders: new Set<string>(),
      };
      pool.capacity =
        pool.holders.size === 0 ? capacity : Math.min(pool.capacity, capacity);
      pool.holders.add(id);
      this.pools.set(poolKey, pool);
    }
    let released = false;
    const reservation: Reservation = {
      id,
      holderId,
      pools: [...wanted.keys()],
      release: () => {
        if (released) {
          return false;
        }
        released = true;
        this.reservations.delete(id);
        for (const poolKey of reservation.pools) {
          this.pools.get(poolKey)?.holders.delete(id);
        }
        for (const listener of [...this.releaseListeners]) {
          try {
            listener();
          } catch {
            // A broken waiter must not block release.
          }
        }
        return true;
      },
    };
    this.reservations.set(id, reservation);
    return { ok: true, reservation };
  }

  /** Notify on any release, so queued work can retry admission. */
  onRelease(listener: () => void): () => void {
    this.releaseListeners.add(listener);
    return () => this.releaseListeners.delete(listener);
  }

  activeCount(poolKey?: string): number {
    if (poolKey !== undefined) {
      return this.pools.get(poolKey)?.holders.size ?? 0;
    }
    return this.reservations.size;
  }

  snapshot(): PoolState[] {
    return [...this.pools.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([poolKey, pool]) => ({
        poolKey,
        capacity: pool.capacity,
        active: pool.holders.size,
        holders: [...pool.holders]
          .map((id) => this.reservations.get(id)?.holderId ?? id)
          .slice(0, 64),
      }));
  }
}
