import type { ModelOrigin } from "../llm/modelRouter";

/**
 * Resource capacity telemetry (issue #21, M4.S1).
 *
 * Pure module: turns provider, host, and MCP tool-server capacity
 * signals into bounded snapshots a scheduler can explain. Origin is
 * recorded separately from capacity and is never proof of capacity.
 * Missing, stale, unsupported, or inconsistent telemetry resolves to
 * capacity one, so concurrency never increases on absent evidence.
 * Local model hosts stay serial by default: a higher local capacity
 * needs an explicit override backed by a measurement reference.
 * Different model names on one host share one pool, because a model
 * name does not prove independent GPU capacity. MCP tool servers use
 * their own pool kind, independent from model-host capacity.
 */

export type CapacityResourceKind = "model-host" | "mcp-tool-server";

export type CapacityStatus =
  | "trusted"
  | "serial-default"
  | "unknown"
  | "stale"
  | "unsupported"
  | "inconsistent";

export interface CapacitySignal {
  kind: CapacityResourceKind;
  /** Host or server identity. Model names must not be used here. */
  resourceId?: string;
  origin?: ModelOrigin;
  providerId?: string;
  /** Recorded for explanation only, never part of the pool key. */
  modelId?: string;
  /** ISO timestamp the signal was observed. */
  observedAt?: string;
  /** Where the signal came from, for scheduler explanation. */
  source?: string;
  supported?: boolean;
  providerLimit?: number;
  modelConcurrency?: number;
  hostConcurrency?: number;
  gpuAvailable?: boolean;
  queueDepth?: number;
  activeCount?: number;
  /** Explicit configured concurrency, local hosts included. */
  explicitConcurrencyOverride?: number;
  /** Measurement evidence backing an explicit override. */
  overrideMeasurementRef?: string;
}

export interface CapacitySnapshot {
  schemaVersion: 1;
  kind: CapacityResourceKind;
  poolKey: string;
  origin: ModelOrigin;
  providerId?: string;
  modelId?: string;
  capacity: number;
  status: CapacityStatus;
  reasons: string[];
  source: string;
  observedAt?: string;
  ageMs?: number;
  providerLimit?: number;
  modelConcurrency?: number;
  hostConcurrency?: number;
  gpuAvailable?: boolean;
  queueDepth?: number;
  activeCount?: number;
  explicitConcurrencyOverride?: number;
  overrideMeasurementRef?: string;
  explanation: string;
}

export const DEFAULT_CAPACITY_MAX_AGE_MS = 60_000;
export const MAX_CAPACITY = 64;
export const MAX_CAPACITY_POOLS = 64;
const MAX_TEXT = 128;
const MAX_REASONS = 8;

function boundedText(value: string | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, MAX_TEXT) : undefined;
}

function validLimit(value: number | undefined): boolean {
  return (
    value === undefined ||
    (Number.isInteger(value) && value >= 1 && value <= MAX_CAPACITY)
  );
}

function validCount(value: number | undefined): boolean {
  return (
    value === undefined ||
    (Number.isInteger(value) && value >= 0 && value <= 100_000)
  );
}

/**
 * Pool identity. Model-host pools key on kind, origin, and host or
 * provider identity, never on the model name, so two local models on
 * one host share one GPU pool. A missing local resource id means the
 * single local host. MCP servers pool separately by server id.
 */
export function capacityPoolKey(signal: CapacitySignal): string {
  const origin = signal.origin ?? "unknown";
  if (signal.kind === "mcp-tool-server") {
    return `mcp-tool-server:${boundedText(signal.resourceId) ?? "unknown-server"}`;
  }
  const resource =
    boundedText(signal.resourceId) ??
    boundedText(signal.providerId) ??
    (origin === "local" ? "local-host" : "unknown-host");
  return `model-host:${origin}:${resource}`;
}

export function explainCapacity(snapshot: CapacitySnapshot): string {
  return snapshot.explanation;
}

export function resolveCapacity(
  signal: CapacitySignal | undefined,
  options: { now?: number; maxAgeMs?: number } = {},
): CapacitySnapshot {
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_CAPACITY_MAX_AGE_MS;
  const base: CapacitySignal = signal ?? { kind: "model-host" };
  const origin = base.origin ?? "unknown";
  const reasons: string[] = [];
  let status: CapacityStatus = "trusted";
  let capacity = 1;

  const observedMs = base.observedAt ? Date.parse(base.observedAt) : NaN;
  const ageMs = Number.isFinite(observedMs) ? now - observedMs : undefined;

  const limits = [
    base.providerLimit,
    base.modelConcurrency,
    base.hostConcurrency,
  ].filter((value): value is number => value !== undefined);
  const inconsistent =
    !validLimit(base.providerLimit) ||
    !validLimit(base.modelConcurrency) ||
    !validLimit(base.hostConcurrency) ||
    !validLimit(base.explicitConcurrencyOverride) ||
    !validCount(base.queueDepth) ||
    !validCount(base.activeCount) ||
    (base.gpuAvailable === false && (base.hostConcurrency ?? 1) > 1) ||
    (base.explicitConcurrencyOverride !== undefined &&
      base.explicitConcurrencyOverride > 1 &&
      origin === "local" &&
      !boundedText(base.overrideMeasurementRef));

  if (!signal) {
    status = "unknown";
    reasons.push("No capacity telemetry supplied, capacity stays one.");
  } else if (base.supported === false) {
    status = "unsupported";
    reasons.push(
      "Capacity telemetry unsupported for this resource, capacity stays one.",
    );
  } else if (inconsistent) {
    status = "inconsistent";
    reasons.push("Capacity telemetry is inconsistent, capacity stays one.");
  } else if (ageMs === undefined || ageMs < 0 || ageMs > maxAgeMs) {
    status = "stale";
    reasons.push(
      ageMs === undefined
        ? "Capacity telemetry has no valid timestamp, capacity stays one."
        : "Capacity telemetry is stale, capacity stays one.",
    );
  } else if (origin === "local" && base.kind === "model-host") {
    if (
      base.explicitConcurrencyOverride !== undefined &&
      base.explicitConcurrencyOverride > 1 &&
      boundedText(base.overrideMeasurementRef)
    ) {
      capacity = Math.min(
        base.explicitConcurrencyOverride,
        ...(limits.length ? limits : [MAX_CAPACITY]),
      );
      reasons.push("Explicit local override backed by measurement evidence.");
    } else {
      status = "serial-default";
      reasons.push(
        "Local model host is serial by default without an explicit measured override.",
      );
    }
  } else if (origin === "unknown" && base.kind === "model-host") {
    status = "unknown";
    reasons.push("Model origin is unknown, capacity stays one.");
  } else {
    const candidates = [
      ...limits,
      ...(base.explicitConcurrencyOverride !== undefined
        ? [base.explicitConcurrencyOverride]
        : []),
    ];
    if (candidates.length === 0) {
      status = "unknown";
      reasons.push(
        "Fresh telemetry carries no concurrency limit, capacity stays one.",
      );
    } else {
      capacity = Math.min(...candidates);
      reasons.push("Capacity from fresh provider or host limits.");
    }
  }

  const snapshot: CapacitySnapshot = {
    schemaVersion: 1,
    kind: base.kind,
    poolKey: capacityPoolKey(base),
    origin,
    providerId: boundedText(base.providerId),
    modelId: boundedText(base.modelId),
    capacity: Math.max(1, Math.min(MAX_CAPACITY, capacity)),
    status,
    reasons: reasons.slice(0, MAX_REASONS),
    source: boundedText(base.source) ?? "none",
    observedAt:
      ageMs !== undefined ? new Date(observedMs).toISOString() : undefined,
    ageMs,
    providerLimit: validLimit(base.providerLimit)
      ? base.providerLimit
      : undefined,
    modelConcurrency: validLimit(base.modelConcurrency)
      ? base.modelConcurrency
      : undefined,
    hostConcurrency: validLimit(base.hostConcurrency)
      ? base.hostConcurrency
      : undefined,
    gpuAvailable: base.gpuAvailable,
    queueDepth: validCount(base.queueDepth) ? base.queueDepth : undefined,
    activeCount: validCount(base.activeCount) ? base.activeCount : undefined,
    explicitConcurrencyOverride: validLimit(base.explicitConcurrencyOverride)
      ? base.explicitConcurrencyOverride
      : undefined,
    overrideMeasurementRef: boundedText(base.overrideMeasurementRef),
    explanation: "",
  };
  snapshot.explanation =
    `Capacity ${snapshot.capacity} for ${snapshot.poolKey} ` +
    `(${snapshot.status}, source ${snapshot.source}` +
    `${snapshot.observedAt ? `, observed ${snapshot.observedAt}` : ""}): ` +
    snapshot.reasons.join(" ");
  return snapshot;
}

/**
 * Resolve one snapshot per pool. Signals landing in the same pool
 * that disagree on capacity are inconsistent as a pool: two models
 * on one host cannot each claim separate GPU capacity. Queue and
 * active counts keep the largest observed value.
 */
export function resolveCapacityPools(
  signals: CapacitySignal[],
  options: { now?: number; maxAgeMs?: number } = {},
): CapacitySnapshot[] {
  const byPool = new Map<string, CapacitySnapshot[]>();
  for (const signal of signals.slice(0, MAX_CAPACITY_POOLS * 4)) {
    const snapshot = resolveCapacity(signal, options);
    const list = byPool.get(snapshot.poolKey) ?? [];
    list.push(snapshot);
    byPool.set(snapshot.poolKey, list);
  }
  const pools: CapacitySnapshot[] = [];
  for (const [poolKey, list] of [...byPool.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (pools.length >= MAX_CAPACITY_POOLS) {
      break;
    }
    const capacities = new Set(list.map((entry) => entry.capacity));
    const first = list[0];
    if (capacities.size > 1) {
      pools.push({
        ...first,
        capacity: 1,
        status: "inconsistent",
        reasons: [
          `Signals for pool ${poolKey} disagree on capacity, capacity stays one.`,
        ],
        explanation:
          `Capacity 1 for ${poolKey} (inconsistent, source ${first.source}): ` +
          "pool signals disagree on capacity, capacity stays one.",
      });
      continue;
    }
    pools.push({
      ...first,
      queueDepth: maxDefined(list.map((entry) => entry.queueDepth)),
      activeCount: maxDefined(list.map((entry) => entry.activeCount)),
    });
  }
  return pools;
}

function maxDefined(values: Array<number | undefined>): number | undefined {
  const defined = values.filter(
    (value): value is number => value !== undefined,
  );
  return defined.length ? Math.max(...defined) : undefined;
}

const CAPACITY_STATUSES: ReadonlySet<string> = new Set([
  "trusted",
  "serial-default",
  "unknown",
  "stale",
  "unsupported",
  "inconsistent",
]);

/**
 * Parse a serialized snapshot, for replay and UI rendering. A
 * capacity above one survives only with trusted status, so a
 * tampered or stale record cannot raise concurrency.
 */
export function parseCapacitySnapshot(
  value: unknown,
): CapacitySnapshot | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.schemaVersion !== 1 ||
    (record.kind !== "model-host" && record.kind !== "mcp-tool-server") ||
    typeof record.poolKey !== "string" ||
    typeof record.capacity !== "number" ||
    typeof record.status !== "string" ||
    !CAPACITY_STATUSES.has(record.status)
  ) {
    return undefined;
  }
  const status = record.status as CapacityStatus;
  const capacity =
    status === "trusted"
      ? Math.max(1, Math.min(MAX_CAPACITY, Math.floor(record.capacity)))
      : 1;
  const reasons = Array.isArray(record.reasons)
    ? record.reasons
        .filter((entry): entry is string => typeof entry === "string")
        .slice(0, MAX_REASONS)
        .map((entry) => entry.slice(0, 256))
    : [];
  return {
    schemaVersion: 1,
    kind: record.kind,
    poolKey: record.poolKey.slice(0, MAX_TEXT),
    origin: (["local", "ssh", "remote", "cloud", "unknown"].includes(
      record.origin as string,
    )
      ? record.origin
      : "unknown") as ModelOrigin,
    providerId: boundedText(record.providerId as string),
    modelId: boundedText(record.modelId as string),
    capacity,
    status,
    reasons,
    source: boundedText(record.source as string) ?? "none",
    observedAt: boundedText(record.observedAt as string),
    explanation:
      typeof record.explanation === "string"
        ? record.explanation.slice(0, 512)
        : "",
  };
}
