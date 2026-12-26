import { describe, expect, it } from "vitest";

import {
  capacityPoolKey,
  CapacitySignal,
  explainCapacity,
  parseCapacitySnapshot,
  resolveCapacity,
  resolveCapacityPools,
} from "./capacityTelemetry";

const NOW = Date.parse("2026-12-26T02:00:00.000Z");
const fresh = new Date(NOW - 1000).toISOString();

function signal(partial: Partial<CapacitySignal> = {}): CapacitySignal {
  return {
    kind: "model-host",
    origin: "cloud",
    providerId: "provider-a",
    observedAt: fresh,
    source: "provider-api",
    ...partial,
  };
}

describe("resolveCapacity", () => {
  it("missing telemetry stays capacity one", () => {
    const snapshot = resolveCapacity(undefined, { now: NOW });
    expect(snapshot.capacity).toBe(1);
    expect(snapshot.status).toBe("unknown");
  });

  it("stale, future, and untimestamped telemetry stays capacity one", () => {
    for (const observedAt of [
      new Date(NOW - 120_000).toISOString(),
      new Date(NOW + 60_000).toISOString(),
      undefined,
      "not-a-date",
    ]) {
      const snapshot = resolveCapacity(
        signal({ providerLimit: 8, observedAt }),
        { now: NOW },
      );
      expect(snapshot.capacity).toBe(1);
      expect(snapshot.status).toBe("stale");
    }
  });

  it("unsupported telemetry stays capacity one", () => {
    const snapshot = resolveCapacity(
      signal({ providerLimit: 8, supported: false }),
      { now: NOW },
    );
    expect(snapshot.capacity).toBe(1);
    expect(snapshot.status).toBe("unsupported");
  });

  it("inconsistent limits stay capacity one", () => {
    for (const partial of [
      { providerLimit: 0 },
      { providerLimit: 2.5 },
      { modelConcurrency: -1 },
      { hostConcurrency: 999 },
      { queueDepth: -1 },
      { gpuAvailable: false, hostConcurrency: 4 },
    ]) {
      const snapshot = resolveCapacity(signal(partial), { now: NOW });
      expect(snapshot.capacity).toBe(1);
      expect(snapshot.status).toBe("inconsistent");
    }
  });

  it("fresh cloud limits give the minimum, independent per provider", () => {
    const a = resolveCapacity(
      signal({ providerLimit: 8, modelConcurrency: 3 }),
      { now: NOW },
    );
    const b = resolveCapacity(
      signal({ providerId: "provider-b", providerLimit: 2 }),
      { now: NOW },
    );
    expect(a.capacity).toBe(3);
    expect(a.status).toBe("trusted");
    expect(b.capacity).toBe(2);
    expect(a.poolKey).not.toBe(b.poolKey);
    expect(explainCapacity(a)).toContain("provider-api");
    expect(a.observedAt).toBe(fresh);
  });

  it("origin alone is not capacity, unknown origin stays one", () => {
    expect(
      resolveCapacity(signal({ providerLimit: undefined }), { now: NOW })
        .capacity,
    ).toBe(1);
    expect(
      resolveCapacity(signal({ origin: "unknown", providerLimit: 8 }), {
        now: NOW,
      }).capacity,
    ).toBe(1);
    expect(
      resolveCapacity(signal({ origin: "ssh", hostConcurrency: 2 }), {
        now: NOW,
      }).capacity,
    ).toBe(2);
  });

  it("local host is serial by default even with fresh limits", () => {
    const snapshot = resolveCapacity(
      signal({
        origin: "local",
        providerId: undefined,
        hostConcurrency: 4,
        gpuAvailable: true,
      }),
      { now: NOW },
    );
    expect(snapshot.capacity).toBe(1);
    expect(snapshot.status).toBe("serial-default");
    expect(snapshot.poolKey).toBe("model-host:local:local-host");
  });

  it("explicit local override needs measurement evidence", () => {
    const unbacked = resolveCapacity(
      signal({
        origin: "local",
        explicitConcurrencyOverride: 3,
      }),
      { now: NOW },
    );
    expect(unbacked.capacity).toBe(1);
    const backed = resolveCapacity(
      signal({
        origin: "local",
        explicitConcurrencyOverride: 3,
        overrideMeasurementRef: "bench:2026-12-26:local-host",
        hostConcurrency: 2,
      }),
      { now: NOW },
    );
    expect(backed.capacity).toBe(2);
    expect(backed.status).toBe("trusted");
  });

  it("snapshot is bounded and carries no credential fields", () => {
    const snapshot = resolveCapacity(
      signal({
        providerLimit: 2,
        source: "x".repeat(500),
        queueDepth: 5,
        activeCount: 2,
      }),
      { now: NOW },
    );
    expect(snapshot.source.length).toBeLessThanOrEqual(128);
    expect(snapshot.queueDepth).toBe(5);
    expect(snapshot.activeCount).toBe(2);
    expect(Object.keys(snapshot)).not.toContain("apiKey");
    expect(JSON.stringify(snapshot)).not.toContain("apiBase");
  });
});

describe("resolveCapacityPools", () => {
  it("different local model names share one GPU pool", () => {
    const pools = resolveCapacityPools(
      [
        signal({
          origin: "local",
          providerId: undefined,
          modelId: "model-one",
        }),
        signal({
          origin: "local",
          providerId: undefined,
          modelId: "model-two",
        }),
      ],
      { now: NOW },
    );
    expect(pools).toHaveLength(1);
    expect(pools[0].capacity).toBe(1);
    expect(
      capacityPoolKey(
        signal({ origin: "local", providerId: undefined, modelId: "x" }),
      ),
    ).toBe(
      capacityPoolKey(
        signal({ origin: "local", providerId: undefined, modelId: "y" }),
      ),
    );
  });

  it("pool signals disagreeing on capacity resolve to one", () => {
    const pools = resolveCapacityPools(
      [
        signal({ origin: "local", providerId: undefined, modelId: "a" }),
        signal({
          origin: "local",
          providerId: undefined,
          modelId: "b",
          explicitConcurrencyOverride: 3,
          overrideMeasurementRef: "bench:1",
        }),
      ],
      { now: NOW },
    );
    expect(pools).toHaveLength(1);
    expect(pools[0].capacity).toBe(1);
    expect(pools[0].status).toBe("inconsistent");
  });

  it("MCP tool servers pool separately from model hosts", () => {
    const pools = resolveCapacityPools(
      [
        signal({ providerLimit: 4 }),
        signal({
          kind: "mcp-tool-server",
          resourceId: "server-a",
          providerId: undefined,
          hostConcurrency: 2,
        }),
        signal({
          kind: "mcp-tool-server",
          resourceId: "server-b",
          providerId: undefined,
        }),
      ],
      { now: NOW },
    );
    expect(pools.map((pool) => [pool.poolKey, pool.capacity])).toEqual([
      ["mcp-tool-server:server-a", 2],
      ["mcp-tool-server:server-b", 1],
      ["model-host:cloud:provider-a", 4],
    ]);
  });
  it("serialized capacity above one needs trusted status", () => {
    const trusted = resolveCapacity(signal({ providerLimit: 4 }), {
      now: NOW,
    });
    expect(parseCapacitySnapshot(trusted)?.capacity).toBe(4);
    expect(
      parseCapacitySnapshot({ ...trusted, status: "stale" })?.capacity,
    ).toBe(1);
    expect(parseCapacitySnapshot({ capacity: 99 })).toBeUndefined();
  });
});
