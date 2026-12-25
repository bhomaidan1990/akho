export type ModelTier = "fast" | "balanced" | "strong";
export type ModelOrigin = "local" | "ssh" | "cloud" | "unknown";

/**
 * Adapter contract: integration code must populate this from the existing
 * ModelDescription / ModelCapability metadata (shared/llm/modelCapabilities.ts,
 * modelSelection.ts), not invent a second capability source of truth.
 * Unknown vision/tool support stays undefined here, never true, so required
 * capabilities fail closed.
 */
export interface RoutableModel {
  id: string;
  tier?: ModelTier;
  origin?: ModelOrigin;
  contextLength?: number;
  capabilities?: {
    toolUse?: boolean;
    imageInput?: boolean;
  };
  // Pricing per 1M tokens, only when provider exposes it.
  pricing?: {
    inputPerMillion?: number;
    outputPerMillion?: number;
    source?: string;
  };
  healthy?: boolean;
}

export interface RoutingRequirements {
  requiresTools?: boolean;
  requiresVision?: boolean;
  estimatedInputTokens: number;
  outputReserveTokens: number;
  preferredTier?: ModelTier;
  allowedOrigins?: ModelOrigin[];
  maxCost?: number;
  cloudApproved?: boolean;
}

export interface RoutingInput {
  enabled: boolean;
  models: RoutableModel[];
  explicitModelId?: string;
  pinnedModelId?: string;
  defaultModelId?: string;
  requirements: RoutingRequirements;
}

export interface ExcludedModel {
  id: string;
  reasons: string[];
}
export interface RoutingDecision {
  status: "selected" | "no-eligible-model" | "approval-required";
  modelId?: string;
  source: "explicit" | "pinned" | "automatic" | "default" | "none";
  reason: string;
  costClass: "free-local" | "paid-cloud" | "unknown";
  estimatedCost?: number;
  excluded: ExcludedModel[];
  trace: {
    candidateIds: string[];
    requirements: RoutingRequirements;
    chosenTier?: ModelTier;
    excluded: ExcludedModel[];
    chosenOrigin?: ModelOrigin;
    pricingSource?: string;
    approvalState: "approved" | "required" | "not-required";
    policyVersion: 1;
  };
}

const tierRank: Record<ModelTier, number> = { fast: 0, balanced: 1, strong: 2 };

const validNonNegative = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && n >= 0;
function normalizedTier(m: RoutableModel): ModelTier | undefined {
  if (m.tier === undefined) return "balanced";
  return m.tier === "fast" || m.tier === "balanced" || m.tier === "strong"
    ? m.tier
    : undefined;
}
function normalizedOrigin(m: RoutableModel): ModelOrigin {
  return m.origin === "local" || m.origin === "ssh" || m.origin === "cloud"
    ? m.origin
    : "unknown";
}
function costClass(m: RoutableModel): RoutingDecision["costClass"] {
  const origin = normalizedOrigin(m);
  if (origin === "local" || origin === "ssh") return "free-local";
  if (origin === "cloud") return "paid-cloud";
  return "unknown";
}
function estimatedCost(
  m: RoutableModel,
  r: RoutingRequirements,
): number | undefined {
  const p = m.pricing;
  // Invalid pricing or token estimates are unknown pricing, never a
  // numeric estimate that could slip past a cost cap (NaN > cap is false).
  if (
    !validNonNegative(p?.inputPerMillion) ||
    !validNonNegative(p?.outputPerMillion) ||
    !validNonNegative(r.estimatedInputTokens) ||
    !validNonNegative(r.outputReserveTokens)
  )
    return undefined;
  return (
    (r.estimatedInputTokens * p.inputPerMillion +
      r.outputReserveTokens * p.outputPerMillion) /
    1_000_000
  );
}
function exclusionReasons(m: RoutableModel, r: RoutingRequirements): string[] {
  const reasons: string[] = [];
  if (m.healthy === false) reasons.push("unhealthy");
  if (normalizedTier(m) === undefined) reasons.push("tier metadata malformed");
  if (
    !validNonNegative(r.estimatedInputTokens) ||
    !validNonNegative(r.outputReserveTokens)
  )
    reasons.push("token estimate invalid");
  if (r.maxCost !== undefined && !validNonNegative(r.maxCost))
    reasons.push("cost cap invalid, cannot verify");
  if (r.requiresTools && m.capabilities?.toolUse !== true)
    reasons.push("tool-use capability missing or unknown");
  if (r.requiresVision && m.capabilities?.imageInput !== true)
    reasons.push("image-input capability missing or unknown");
  if (
    m.contextLength === undefined ||
    !Number.isFinite(m.contextLength) ||
    m.contextLength <= 0
  ) {
    reasons.push("context length missing or malformed");
  } else if (m.contextLength < r.estimatedInputTokens + r.outputReserveTokens) {
    reasons.push("context too small for estimated input plus output reserve");
  }
  if (r.allowedOrigins && !r.allowedOrigins.includes(normalizedOrigin(m)))
    reasons.push("origin not allowed");
  const cost = estimatedCost(m, r);
  if (r.maxCost !== undefined && cost !== undefined && cost > r.maxCost)
    reasons.push("estimated cost exceeds cap");
  if (
    r.maxCost !== undefined &&
    validNonNegative(r.maxCost) &&
    cost === undefined &&
    normalizedOrigin(m) === "cloud"
  )
    reasons.push("cloud cost unknown, cannot verify cap");
  return reasons;
}

export function routeModel(input: RoutingInput): RoutingDecision {
  const r = input.requirements;
  const makeTrace = (
    excluded: ExcludedModel[],
    chosen?: RoutableModel,
    approvalState: RoutingDecision["trace"]["approvalState"] = "not-required",
  ): RoutingDecision["trace"] => ({
    candidateIds: input.models.map((m) => m.id),
    requirements: r,
    chosenTier: chosen ? normalizedTier(chosen) : undefined,
    excluded,
    chosenOrigin: chosen ? normalizedOrigin(chosen) : undefined,
    pricingSource: chosen?.pricing?.source,
    approvalState,
    policyVersion: 1,
  });
  const byId = (id?: string) => input.models.find((m) => m.id === id);

  // Explicit and pinned selection always win, even when routing is enabled.
  // Capability problems are reported, never silently routed around.
  for (const [id, source] of [
    [input.explicitModelId, "explicit"],
    [input.pinnedModelId, "pinned"],
  ] as const) {
    if (!id) continue;
    const model = byId(id);
    if (!model) {
      // Never silently substitute another model for a stale reference.
      // Flag-off keeps legacy default behavior, documented below.
      if (!input.enabled) continue;
      const excluded = [{ id, reasons: ["configured model is unavailable"] }];
      return {
        status: "no-eligible-model",
        source,
        reason: `${source} model ${id} is unavailable. Choose another model; no substitute was selected.`,
        costClass: "unknown",
        excluded,
        trace: makeTrace(excluded),
      };
    }
    const reasons = exclusionReasons(model, r);
    // Explicit selection is precedence, not consent to cloud processing.
    const needsApproval =
      input.enabled &&
      !reasons.length &&
      normalizedOrigin(model) === "cloud" &&
      !r.cloudApproved;
    const excluded = reasons.length ? [{ id: model.id, reasons }] : [];
    return {
      status: reasons.length
        ? "no-eligible-model"
        : needsApproval
          ? "approval-required"
          : "selected",
      modelId: reasons.length ? undefined : model.id,
      source,
      reason: reasons.length
        ? `${source} model ${model.id} cannot meet requirements: ${reasons.join(", ")}. Choose another model or change requirements.`
        : needsApproval
          ? `${source} cloud model ${model.id} (origin cloud, cost class paid-cloud) requires approval before use`
          : `${source} model selection takes precedence over automatic routing`,
      costClass: costClass(model),
      estimatedCost: estimatedCost(model, r),
      excluded,
      trace: makeTrace(
        excluded,
        model,
        needsApproval
          ? "required"
          : r.cloudApproved
            ? "approved"
            : "not-required",
      ),
    };
  }

  if (!input.enabled) {
    // Legacy compatibility path: flag-off preserves existing default
    // behavior and intentionally does not validate capabilities, cloud
    // approval, or stale explicit/pinned references. Strict checks apply
    // only when routing is enabled.
    const model = byId(input.defaultModelId) ?? input.models[0];
    return model
      ? {
          status: "selected",
          modelId: model.id,
          source: "default",
          reason: "model routing disabled, existing default behavior",
          costClass: costClass(model),
          estimatedCost: estimatedCost(model, r),
          excluded: [],
          trace: makeTrace([], model),
        }
      : {
          status: "no-eligible-model",
          source: "none",
          reason: "no models configured",
          costClass: "unknown",
          excluded: [],
          trace: makeTrace([]),
        };
  }

  const excluded: ExcludedModel[] = [];
  const eligible = input.models.filter((m) => {
    const reasons = exclusionReasons(m, r);
    if (reasons.length) excluded.push({ id: m.id, reasons });
    return reasons.length === 0;
  });
  if (!eligible.length) {
    return {
      status: "no-eligible-model",
      source: "none",
      reason: `no eligible model: ${excluded.map((e) => `${e.id} (${e.reasons.join(", ")})`).join("; ") || "no models configured"}`,
      costClass: "unknown",
      excluded,
      trace: makeTrace(excluded),
    };
  }
  const preferredTier =
    r.preferredTier === "fast" ||
    r.preferredTier === "balanced" ||
    r.preferredTier === "strong"
      ? r.preferredTier
      : "balanced";
  const preferred = tierRank[preferredTier];
  const ranked = [...eligible].sort((a, b) => {
    const da = Math.abs(tierRank[normalizedTier(a) ?? "balanced"] - preferred);
    const db = Math.abs(tierRank[normalizedTier(b) ?? "balanced"] - preferred);
    if (da !== db) return da - db;
    const ca = estimatedCost(a, r) ?? Number.POSITIVE_INFINITY;
    const cb = estimatedCost(b, r) ?? Number.POSITIVE_INFINITY;
    if (ca !== cb) return ca - cb;
    return a.id.localeCompare(b.id);
  });
  const chosen = ranked[0];
  const needsApproval =
    normalizedOrigin(chosen) === "cloud" && !r.cloudApproved;
  return {
    status: needsApproval ? "approval-required" : "selected",
    modelId: chosen.id,
    source: "automatic",
    reason: needsApproval
      ? `cloud model ${chosen.id} selected by tier/capability routing, approval required before use`
      : `selected ${chosen.id} by capability filter, tier fit, cost, deterministic tie-break`,
    costClass: costClass(chosen),
    estimatedCost: estimatedCost(chosen, r),
    excluded,
    trace: makeTrace(
      excluded,
      chosen,
      needsApproval
        ? "required"
        : r.cloudApproved
          ? "approved"
          : "not-required",
    ),
  };
}
