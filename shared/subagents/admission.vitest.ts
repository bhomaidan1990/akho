import { describe, expect, it } from "vitest";

import { ReservationManager, requirementFromSnapshot } from "./admission";
import { resolveCapacity } from "./capacityTelemetry";

describe("ReservationManager", () => {
  it("acquires all pools atomically or none, with a wait reason", () => {
    const manager = new ReservationManager();
    const first = manager.tryAcquire("a", [
      { poolKey: "model-host:cloud:p", capacity: 1 },
      { poolKey: "mcp-tool-server:s", capacity: 1 },
    ]);
    expect(first.ok).toBe(true);
    const second = manager.tryAcquire("b", [
      { poolKey: "model-host:cloud:q", capacity: 4 },
      { poolKey: "mcp-tool-server:s", capacity: 1 },
    ]);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.blockedPool).toBe("mcp-tool-server:s");
      expect(second.waitReason).toContain("Waiting for capacity");
      expect(second.waitReason).toContain("Queued, not started");
    }
    // Nothing was partially acquired for b.
    expect(manager.activeCount("model-host:cloud:q")).toBe(0);
    expect(manager.activeCount()).toBe(1);
  });

  it("never exceeds capacity under concurrent launches", async () => {
    const manager = new ReservationManager();
    let maxActive = 0;
    const launches = Array.from({ length: 50 }, (_, index) =>
      (async () => {
        const result = manager.tryAcquire(`w${index}`, [
          { poolKey: "model-host:cloud:p", capacity: 3 },
          { poolKey: "global:workers", capacity: 5 },
        ]);
        if (!result.ok) {
          return false;
        }
        maxActive = Math.max(
          maxActive,
          manager.activeCount("model-host:cloud:p"),
        );
        await new Promise((resolve) => setTimeout(resolve, 1));
        result.reservation.release();
        return true;
      })(),
    );
    const admitted = (await Promise.all(launches)).filter(Boolean).length;
    expect(admitted).toBe(3);
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(manager.activeCount()).toBe(0);
  });

  it("release is idempotent and notifies waiters once", () => {
    const manager = new ReservationManager();
    let notices = 0;
    manager.onRelease(() => notices++);
    const result = manager.tryAcquire("a", [{ poolKey: "p", capacity: 1 }]);
    if (!result.ok) throw new Error("expected acquire");
    expect(result.reservation.release()).toBe(true);
    expect(result.reservation.release()).toBe(false);
    expect(notices).toBe(1);
    expect(manager.activeCount("p")).toBe(0);
    const again = manager.tryAcquire("b", [{ poolKey: "p", capacity: 1 }]);
    expect(again.ok).toBe(true);
  });

  it("inconsistent or invalid capacities resolve conservatively", () => {
    const manager = new ReservationManager();
    const first = manager.tryAcquire("a", [
      { poolKey: "p", capacity: 4 },
      { poolKey: "p", capacity: 1 },
    ]);
    expect(first.ok).toBe(true);
    const second = manager.tryAcquire("b", [
      { poolKey: "p", capacity: Number.NaN },
    ]);
    expect(second.ok).toBe(false);
    expect(manager.snapshot()[0].capacity).toBe(1);
  });

  it("pool capacity recovers after release, not stuck at smallest seen (issue #10)", () => {
    const manager = new ReservationManager();
    const conservative = manager.tryAcquire("a", [
      { poolKey: "p", capacity: 1 },
    ]);
    if (!conservative.ok) throw new Error("expected acquire");
    expect(manager.tryAcquire("b", [{ poolKey: "p", capacity: 4 }]).ok).toBe(
      false,
    );
    conservative.reservation.release();
    const admitted = ["b", "c", "d"].map((holder) =>
      manager.tryAcquire(holder, [{ poolKey: "p", capacity: 4 }]),
    );
    expect(admitted.every((result) => result.ok)).toBe(true);
    expect(manager.activeCount("p")).toBe(3);
    expect(manager.snapshot()[0].capacity).toBe(4);
  });

  it("untrusted snapshots require capacity one, trusted keep theirs", () => {
    const unknown = resolveCapacity(undefined);
    expect(requirementFromSnapshot(unknown).capacity).toBe(1);
    const local = resolveCapacity({
      kind: "model-host",
      origin: "local",
      observedAt: new Date().toISOString(),
      hostConcurrency: 8,
    });
    expect(requirementFromSnapshot(local).capacity).toBe(1);
    const cloud = resolveCapacity({
      kind: "model-host",
      origin: "cloud",
      providerId: "p",
      observedAt: new Date().toISOString(),
      providerLimit: 3,
    });
    expect(requirementFromSnapshot(cloud).capacity).toBe(3);
  });
});
