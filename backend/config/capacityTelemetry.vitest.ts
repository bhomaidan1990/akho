import { describe, expect, it } from "vitest";

import { ContinueConfig, ILLM } from "..";
import {
  capacitySnapshotForModel,
  mcpCapacitySnapshots,
} from "./capacityTelemetry";

const NOW = Date.parse("2026-12-26T02:00:00.000Z");

function llm(partial: Record<string, unknown>): ILLM {
  return {
    providerName: "openai",
    model: "some-model",
    apiBase: "https://api.openai.com/v1",
    ...partial,
  } as unknown as ILLM;
}

function config(workerCapacity?: Record<string, unknown>): ContinueConfig {
  return {
    experimental: workerCapacity ? { workerCapacity } : {},
  } as unknown as ContinueConfig;
}

describe("capacitySnapshotForModel", () => {
  it("cloud without configured limit or telemetry stays one", () => {
    const snapshot = capacitySnapshotForModel(llm({}), config(), {
      now: NOW,
    });
    expect(snapshot.capacity).toBe(1);
    expect(snapshot.origin).toBe("cloud");
    expect(snapshot.source).toBe("config:none");
  });

  it("explicit configured cloud limit is trusted and explained", () => {
    const snapshot = capacitySnapshotForModel(llm({}), config(), {
      now: NOW,
      explicitMaxWorkers: 3,
    });
    expect(snapshot.capacity).toBe(3);
    expect(snapshot.source).toContain("subagentsMaxWorkers");
    expect(snapshot.explanation).toContain("Capacity 3");
  });

  it("local loopback stays serial, measured override raises it", () => {
    const local = llm({ apiBase: "http://localhost:11434" });
    expect(
      capacitySnapshotForModel(local, config(), { now: NOW }).capacity,
    ).toBe(1);
    expect(
      capacitySnapshotForModel(local, config({ localConcurrencyOverride: 3 }), {
        now: NOW,
      }).capacity,
    ).toBe(1);
    const backed = capacitySnapshotForModel(
      local,
      config({
        localConcurrencyOverride: 3,
        localOverrideMeasurementRef: "bench:local:2026-12-26",
      }),
      { now: NOW },
    );
    expect(backed.capacity).toBe(3);
    expect(backed.poolKey).toBe("model-host:local:local-host");
  });

  it("different local models share the pool key", () => {
    const a = capacitySnapshotForModel(
      llm({ apiBase: "http://127.0.0.1:11434", model: "one" }),
      config(),
      { now: NOW },
    );
    const b = capacitySnapshotForModel(
      llm({ apiBase: "http://127.0.0.1:9999", model: "two" }),
      config(),
      { now: NOW },
    );
    expect(a.poolKey).toBe(b.poolKey);
  });

  it("keys remote self-hosted capacity by endpoint host", () => {
    const remote = capacitySnapshotForModel(
      llm({
        providerName: "custom-compatible",
        apiBase: "https://models.gpu-host.example/v1",
      }),
      config(),
      { now: NOW, explicitMaxWorkers: 2 },
    );
    expect(remote.origin).toBe("remote");
    expect(remote.capacity).toBe(2);
    expect(remote.poolKey).toBe("model-host:remote:models.gpu-host.example");
  });

  it("normalizes remote endpoint hosts when the URL scheme is omitted", () => {
    const remote = capacitySnapshotForModel(
      llm({
        providerName: "custom-compatible",
        apiBase: "models.gpu-host.example/v1",
      }),
      config(),
      { now: NOW, explicitMaxWorkers: 2 },
    );
    expect(remote.origin).toBe("remote");
    expect(remote.poolKey).toBe("model-host:remote:models.gpu-host.example");
  });

  it("fresh supplied telemetry supersedes, stale supplied stays one", () => {
    const freshSignal = {
      kind: "model-host" as const,
      origin: "cloud" as const,
      providerId: "some-provider",
      observedAt: new Date(NOW - 500).toISOString(),
      source: "provider-api",
      providerLimit: 5,
      queueDepth: 2,
      activeCount: 3,
    };
    const fresh = capacitySnapshotForModel(llm({}), config(), {
      now: NOW,
      signals: [freshSignal],
    });
    expect(fresh.capacity).toBe(5);
    expect(fresh.queueDepth).toBe(2);
    const stale = capacitySnapshotForModel(llm({}), config(), {
      now: NOW,
      signals: [
        {
          ...freshSignal,
          observedAt: new Date(NOW - 600_000).toISOString(),
        },
      ],
    });
    expect(stale.capacity).toBe(1);
    expect(stale.status).toBe("stale");
  });
});

describe("mcpCapacitySnapshots", () => {
  it("MCP pools are separate and default to one", () => {
    const pools = mcpCapacitySnapshots(["server-a", "server-b"], config(), {
      now: NOW,
    });
    expect(pools.map((pool) => pool.capacity)).toEqual([1, 1]);
    expect(pools[0].poolKey).toBe("mcp-tool-server:server-a");
  });

  it("explicit MCP limit applies per server pool", () => {
    const pools = mcpCapacitySnapshots(
      ["server-a"],
      config({ mcpConcurrencyLimit: 2 }),
      { now: NOW },
    );
    expect(pools[0].capacity).toBe(2);
    expect(pools[0].kind).toBe("mcp-tool-server");
  });
});
