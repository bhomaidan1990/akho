import { describe, expect, it } from "vitest";

import type { ContinueConfig, ILLM } from "../index";
import { buildOrchestrationRuntimeState } from "./orchestrationRuntime";

function model(partial: Record<string, unknown> = {}): ILLM {
  return {
    title: "Runtime test model",
    model: "runtime-test-model",
    providerName: "runtime-test-provider",
    apiBase: "https://runtime.example.test/v1",
    ...partial,
  } as unknown as ILLM;
}

function config(
  selected: ILLM | undefined,
  experimental: Record<string, unknown> = {},
): ContinueConfig {
  return {
    selectedModelByRole: { chat: selected },
    experimental: {
      enableSubagentsPhaseA: true,
      enableSubagentsPhaseB: true,
      enableDecompositionPlanning: true,
      enableParallelReadOnlyWorkers: true,
      enableSubagentsPhaseC: true,
      subagentsMaxWorkers: 3,
      subagentsMaxWriters: 2,
      ...experimental,
    },
  } as unknown as ContinueConfig;
}

describe("buildOrchestrationRuntimeState", () => {
  it("explains an unavailable selected model without inventing capacity", () => {
    const state = buildOrchestrationRuntimeState(config(undefined));

    expect(state.selectedModel).toBeNull();
    expect(state.research).toBeNull();
    expect(state.writes).toBeNull();
    expect(state.unavailableReason).toContain("No chat model is selected");
  });

  it("uses the same explicit remote host limit and caps as worker dispatch", () => {
    const state = buildOrchestrationRuntimeState(
      config(model(), {
        workerCapacity: { providerConcurrencyLimit: 3 },
      }),
    );

    expect(state.selectedModel).toEqual({
      title: "Runtime test model",
      origin: "remote",
    });
    expect(state.research?.configuredLimit).toBe(3);
    expect(state.research?.effectiveConcurrency).toBe(3);
    expect(state.writes?.configuredLimit).toBe(2);
    expect(state.writes?.effectiveConcurrency).toBe(2);
    expect(state.research?.capacity.status).toBe("trusted");
    expect(state.writes?.capacity.status).toBe("trusted");
    expect(state.research?.explanation).toContain(
      "Effective research concurrency: 3 of 3",
    );
    expect(state.writes?.explanation).toContain(
      "Effective write concurrency: 2 of 2",
    );
  });

  it("distinguishes the configured research-worker cap from missing Phase C host capacity", () => {
    const state = buildOrchestrationRuntimeState(config(model()));

    // Research dispatch explicitly supplies subagentsMaxWorkers as its
    // configured capacity ceiling. Phase C write dispatch does not, so
    // without workerCapacity.providerConcurrencyLimit it remains serial.
    expect(state.research?.effectiveConcurrency).toBe(3);
    expect(state.research?.capacity.status).toBe("trusted");
    expect(state.research?.capacity.source).toBe(
      "config:experimental.subagentsMaxWorkers",
    );
    expect(state.writes?.effectiveConcurrency).toBe(1);
    expect(state.writes?.capacity.status).toBe("unknown");
    expect(state.writes?.capacity.explanation).toContain(
      "no concurrency limit",
    );
  });

  it("keeps Phase B writes serial when parallel-write scheduling is off", () => {
    const state = buildOrchestrationRuntimeState(
      config(model(), {
        enableSubagentsPhaseC: false,
        workerCapacity: { providerConcurrencyLimit: 3 },
      }),
    );

    expect(state.writes?.capacity.capacity).toBe(3);
    expect(state.writes?.effectiveConcurrency).toBe(1);
    expect(state.writes?.explanation).toContain(
      "Effective write concurrency: 1 of 2",
    );
    expect(state.writes?.explanation).toContain("Parallel writing is off");
  });

  it("reports SSH origin and uses its configured remote host capacity", () => {
    const sshModel = model({
      apiBase: "http://127.0.0.1:11435",
      origin: "ssh",
      originName: "remote-execution-host",
    });
    const state = buildOrchestrationRuntimeState(
      config(sshModel, {
        workerCapacity: { providerConcurrencyLimit: 3 },
      }),
    );

    expect(state.selectedModel?.origin).toBe("ssh");
    expect(state.research?.capacity.origin).toBe("ssh");
    expect(state.research?.capacity.poolKey).toContain("remote-execution-host");
    expect(state.research?.effectiveConcurrency).toBe(3);
  });

  it("keeps local capacity serial unless a measured override is configured", () => {
    const localModel = model({ apiBase: "http://localhost:11434" });
    const serial = buildOrchestrationRuntimeState(
      config(localModel, {
        workerCapacity: { localConcurrencyOverride: 3 },
      }),
    );
    expect(serial.selectedModel?.origin).toBe("local");
    expect(serial.research?.effectiveConcurrency).toBe(1);
    expect(serial.research?.capacity.status).toBe("inconsistent");
    expect(serial.research?.capacity.explanation).toContain("inconsistent");

    const measured = buildOrchestrationRuntimeState(
      config(localModel, {
        workerCapacity: {
          localConcurrencyOverride: 2,
          localOverrideMeasurementRef: "measurement:host-capacity",
        },
      }),
    );
    expect(measured.research?.effectiveConcurrency).toBe(2);
    expect(measured.writes?.effectiveConcurrency).toBe(2);
    expect(measured.research?.capacity.status).toBe("trusted");
  });

  it("reports zero usable concurrency when worker capabilities are disabled", () => {
    const state = buildOrchestrationRuntimeState(
      config(model(), {
        enableSubagentsPhaseA: false,
        enableSubagentsPhaseB: false,
        workerCapacity: { providerConcurrencyLimit: 3 },
      }),
    );

    // A configured host limit is not executable capacity when the
    // corresponding worker capability is disabled.
    expect(state.research?.capacity.capacity).toBe(3);
    expect(state.writes?.capacity.capacity).toBe(3);
    expect(state.research?.effectiveConcurrency).toBe(0);
    expect(state.writes?.effectiveConcurrency).toBe(0);
    expect(state.research?.explanation).toContain(
      "Read-only research workers are off",
    );
    expect(state.writes?.explanation).toContain(
      "Isolated write workers are off",
    );
  });
});
