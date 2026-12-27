import {
  capacityPoolKey,
  CapacitySignal,
  CapacitySnapshot,
  resolveCapacity,
  resolveCapacityPools,
} from "@continuedev/shared/subagents/capacityTelemetry";

import { ContinueConfig, ILLM } from "..";
import { modelOrigin } from "./chatModelRouting";

/**
 * Backend capacity adapter (issue #21, M4.S1).
 *
 * Builds bounded capacity snapshots from existing model metadata and
 * explicit configuration only. Origin comes from the routing adapter
 * (SSH marker or API base host), never from a provider name table.
 * No telemetry is invented: without an explicit configured limit or
 * a supplied fresh signal, capacity stays one. Local hosts stay
 * serial unless an explicit override carries a measurement
 * reference. MCP tool servers resolve in their own pools.
 */

export interface CapacityAdapterOptions {
  /** subagentsMaxWorkers value only when explicitly configured. */
  explicitMaxWorkers?: number;
  /** Fresh telemetry signals supplied by a caller, matched by pool. */
  signals?: CapacitySignal[];
  now?: number;
}

export function capacitySnapshotForModel(
  llm: ILLM,
  config: ContinueConfig,
  options: CapacityAdapterOptions = {},
): CapacitySnapshot {
  const now = options.now ?? Date.now();
  let endpointHost: string | undefined;
  try {
    const rawEndpoint = llm.apiBase?.trim();
    const endpoint = rawEndpoint
      ? /^[a-z][a-z0-9+.-]*:\/\//i.test(rawEndpoint)
        ? rawEndpoint
        : `http://${rawEndpoint}`
      : undefined;
    endpointHost = endpoint
      ? new URL(endpoint).hostname
          .toLowerCase()
          .replace(/^\[(.*)\]$/, "$1")
          .replace(/\.$/, "")
      : undefined;
  } catch {
    endpointHost = undefined;
  }
  const policy = config.experimental?.workerCapacity ?? {};
  const origin = modelOrigin(llm);
  const configuredLimit =
    policy.providerConcurrencyLimit ?? options.explicitMaxWorkers;
  const base: CapacitySignal = {
    kind: "model-host",
    origin,
    providerId: llm.providerName,
    resourceId:
      origin === "local"
        ? "local-host"
        : origin === "ssh"
          ? (llm.originName ?? "ssh-host")
          : origin === "remote"
            ? endpointHost
            : llm.providerName,
    modelId: llm.model,
    observedAt: new Date(now).toISOString(),
    source:
      origin === "local"
        ? "config:experimental.workerCapacity"
        : policy.providerConcurrencyLimit !== undefined
          ? "config:experimental.workerCapacity.providerConcurrencyLimit"
          : options.explicitMaxWorkers !== undefined
            ? "config:experimental.subagentsMaxWorkers"
            : "config:none",
    providerLimit: origin === "local" ? undefined : configuredLimit,
    explicitConcurrencyOverride:
      origin === "local" ? policy.localConcurrencyOverride : undefined,
    overrideMeasurementRef:
      origin === "local" ? policy.localOverrideMeasurementRef : undefined,
  };
  const poolKey = capacityPoolKey(base);
  const supplied = (options.signals ?? []).filter(
    (signal) =>
      signal.kind === "model-host" && capacityPoolKey(signal) === poolKey,
  );
  if (supplied.length === 0) {
    return resolveCapacity(base, {
      now,
      maxAgeMs: policy.maxTelemetryAgeMs,
    });
  }
  // Supplied fresh telemetry supersedes the configured default for
  // this pool. Disagreeing supplied signals still resolve to one.
  return resolveCapacityPools(supplied, {
    now,
    maxAgeMs: policy.maxTelemetryAgeMs,
  })[0];
}

/** MCP tool-server capacity, independent from model-host pools. */
export function mcpCapacitySnapshots(
  serverIds: string[],
  config: ContinueConfig,
  options: CapacityAdapterOptions = {},
): CapacitySnapshot[] {
  const now = options.now ?? Date.now();
  const policy = config.experimental?.workerCapacity ?? {};
  const configured: CapacitySignal[] = serverIds.map((serverId) => ({
    kind: "mcp-tool-server",
    resourceId: serverId,
    observedAt: new Date(now).toISOString(),
    source:
      policy.mcpConcurrencyLimit !== undefined
        ? "config:experimental.workerCapacity.mcpConcurrencyLimit"
        : "config:none",
    hostConcurrency: policy.mcpConcurrencyLimit,
  }));
  const supplied = (options.signals ?? []).filter(
    (signal) => signal.kind === "mcp-tool-server",
  );
  const suppliedPools = new Set(supplied.map(capacityPoolKey));
  return resolveCapacityPools(
    [
      ...configured.filter(
        (signal) => !suppliedPools.has(capacityPoolKey(signal)),
      ),
      ...supplied,
    ],
    { now, maxAgeMs: policy.maxTelemetryAgeMs },
  );
}
