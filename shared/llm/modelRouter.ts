export type ModelTier = "fast" | "balanced" | "strong";
export type ModelOrigin = "local" | "ssh" | "remote" | "cloud" | "unknown";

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
    /** ISO date the pricing was supplied or verified, when known. */
    asOf?: string;
  };
  healthy?: boolean;
}

export type RoutingTaskType = "simple" | "standard" | "complex";
export type RoutingRisk = "low" | "normal" | "high";
export type CloudApprovalState = "approved" | "denied" | "pending";

export interface RoutingRequirements {
  requiresTools?: boolean;
  requiresVision?: boolean;
  estimatedInputTokens: number;
  outputReserveTokens: number;
  preferredTier?: ModelTier;
  /** Explicit deterministic task signals. These outrank advisory input. */
  taskType?: RoutingTaskType;
  risk?: RoutingRisk;
  /**
   * Advisory LLM input only. It can suggest a tier when no explicit
   * signal is present, and it can never bypass a hard eligibility
   * filter, a cost cap, or cloud approval.
   */
  advisoryTier?: ModelTier;
  advisoryScore?: number;
  allowedOrigins?: ModelOrigin[];
  maxCost?: number;
  cloudApproved?: boolean;
  cloudApproval?: CloudApprovalState;
  /** Deterministic freshness check inputs, supplied by the caller. */
  pricingReferenceTime?: string;
  maxPricingAgeDays?: number;
}

export interface CloudApprovalRequest {
  modelId: string;
  origin: ModelOrigin;
  reason: string;
  costClass: RoutingDecision["costClass"];
  estimatedCost?: number;
  pricingSource?: string;
  pricingAsOf?: string;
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
  approvalRequest?: CloudApprovalRequest;
  excluded: ExcludedModel[];
  trace: RoutingTrace;
}

/**
 * Compact candidate summary recorded in the trace. Only routing
 * metadata is copied, never credentials, API bases, or headers, so
 * the trace can reproduce the decision without exposing secrets.
 */
export interface RoutingTraceCandidate {
  id: string;
  tier?: string;
  origin: ModelOrigin;
  contextLength?: number;
  toolUse?: boolean;
  imageInput?: boolean;
  healthy?: boolean;
  pricing?: {
    inputPerMillion?: number;
    outputPerMillion?: number;
    source?: string;
    asOf?: string;
  };
  estimatedCost?: number;
  costClass: RoutingDecision["costClass"];
}

/**
 * Bounded decision trace (issue #14). Candidate and exclusion lists
 * are capped, strings are truncated, and no prompt content or
 * credential material is included. When truncatedCandidates is 0,
 * replayRoutingTrace reproduces the same decision from the trace
 * alone.
 */
export interface RoutingTrace {
  traceVersion: 1;
  policyVersion: 1;
  enabled: boolean;
  /** Deterministic hash of the sorted candidate capability metadata. */
  modelSetVersion: string;
  overrides: {
    explicitModelId?: string;
    pinnedModelId?: string;
    defaultModelId?: string;
  };
  candidateIds: string[];
  candidates: RoutingTraceCandidate[];
  truncatedCandidates: number;
  requirements: RoutingRequirements;
  chosenTier?: ModelTier;
  excluded: ExcludedModel[];
  chosenOrigin?: ModelOrigin;
  pricingSource?: string;
  pricingAsOf?: string;
  approvalState: "approved" | "required" | "denied" | "not-required";
  final: {
    status: RoutingDecision["status"];
    source: RoutingDecision["source"];
    modelId?: string;
    reason: string;
    costClass: RoutingDecision["costClass"];
    estimatedCost?: number;
  };
}

export const MAX_TRACE_CANDIDATES = 32;
const MAX_TRACE_TEXT = 200;

function boundedText(value: string | undefined): string | undefined {
  return value === undefined ? undefined : value.slice(0, MAX_TRACE_TEXT);
}

function boundedExcluded(excluded: ExcludedModel[]): ExcludedModel[] {
  return excluded.slice(0, MAX_TRACE_CANDIDATES).map((entry) => ({
    id: entry.id.slice(0, MAX_TRACE_TEXT),
    reasons: entry.reasons
      .slice(0, 8)
      .map((reason) => reason.slice(0, MAX_TRACE_TEXT)),
  }));
}

/** FNV-1a hash, deterministic across runs and input order. */
function modelSetVersion(models: RoutableModel[]): string {
  const stable = [...models]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((m) =>
      [
        m.id,
        m.tier ?? "",
        normalizedOrigin(m),
        m.contextLength ?? "",
        m.capabilities?.toolUse ?? "",
        m.capabilities?.imageInput ?? "",
        m.healthy ?? "",
        m.pricing?.inputPerMillion ?? "",
        m.pricing?.outputPerMillion ?? "",
        m.pricing?.source ?? "",
        m.pricing?.asOf ?? "",
      ].join("|"),
    )
    .join(";");
  let hash = 0x811c9dc5;
  for (let i = 0; i < stable.length; i++) {
    hash ^= stable.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `v1-${hash.toString(16).padStart(8, "0")}`;
}

/**
 * Reproduce a routing decision from its trace alone. Throws when
 * the trace was truncated, since a partial candidate set cannot
 * honestly reproduce the original decision.
 */
export function replayRoutingTrace(trace: RoutingTrace): RoutingDecision {
  if (trace.truncatedCandidates > 0) {
    throw new Error(
      "routing trace was truncated and cannot reproduce the decision",
    );
  }
  return routeModel({
    enabled: trace.enabled,
    models: trace.candidates.map((candidate) => ({
      id: candidate.id,
      tier: candidate.tier as ModelTier | undefined,
      origin: candidate.origin,
      contextLength: candidate.contextLength,
      capabilities: {
        toolUse: candidate.toolUse,
        imageInput: candidate.imageInput,
      },
      pricing: candidate.pricing,
      healthy: candidate.healthy,
    })),
    explicitModelId: trace.overrides.explicitModelId,
    pinnedModelId: trace.overrides.pinnedModelId,
    defaultModelId: trace.overrides.defaultModelId,
    requirements: trace.requirements,
  });
}

/**
 * Concise human explanation for the model or run surface: why the
 * model was selected, or why each candidate was excluded. Bounded
 * length, no dashboard, no prompt or credential content.
 */
export function explainRoutingDecision(decision: RoutingDecision): string {
  const excluded = decision.trace.excluded;
  const shown = excluded
    .slice(0, 4)
    .map((entry) => `${entry.id} (${entry.reasons.join(", ")})`)
    .join("; ");
  const more =
    excluded.length > 4 ? `; and ${excluded.length - 4} more excluded` : "";
  const excludedText = shown ? ` Excluded: ${shown}${more}.` : "";
  let head: string;
  if (decision.status === "selected" && decision.modelId) {
    const verb =
      decision.source === "automatic"
        ? "selected"
        : decision.source === "default"
          ? "kept default"
          : `kept ${decision.source}`;
    const tier = decision.trace.chosenTier
      ? `, tier ${decision.trace.chosenTier}`
      : "";
    const origin = decision.trace.chosenOrigin
      ? `, origin ${decision.trace.chosenOrigin}`
      : "";
    const cost =
      decision.estimatedCost !== undefined
        ? `, estimated cost ${decision.estimatedCost.toFixed(4)}` +
          (decision.trace.pricingSource
            ? ` from ${decision.trace.pricingSource}`
            : "")
        : `, cost class ${decision.costClass}`;
    head = `Model routing ${verb} ${decision.modelId}${tier}${origin}${cost}.`;
  } else if (decision.status === "approval-required") {
    head = `Model routing needs approval for ${decision.modelId ?? "the selected model"}: ${decision.reason}.`;
  } else {
    head = `Model routing found no eligible model: ${decision.reason}.`;
  }
  return (head + excludedText).slice(0, 600);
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
  return m.origin === "local" ||
    m.origin === "ssh" ||
    m.origin === "remote" ||
    m.origin === "cloud"
    ? m.origin
    : "unknown";
}
function costClass(m: RoutableModel): RoutingDecision["costClass"] {
  const origin = normalizedOrigin(m);
  if (origin === "local" || origin === "ssh") return "free-local";
  if (origin === "cloud") return "paid-cloud";
  return "unknown";
}
export function cloudApprovalState(r: RoutingRequirements): CloudApprovalState {
  if (r.cloudApproval === "approved" || r.cloudApproval === "denied") {
    return r.cloudApproval;
  }
  return r.cloudApproved ? "approved" : "pending";
}

/** Paid or unclassified remote: cloud, remote, or unknown origin needs consent. */
function needsCloudApproval(m: RoutableModel): boolean {
  const origin = normalizedOrigin(m);
  return origin === "cloud" || origin === "remote" || origin === "unknown";
}

const validTier = (t: unknown): t is ModelTier =>
  t === "fast" || t === "balanced" || t === "strong";

/**
 * Deterministic tier preference. Explicit preferredTier wins, then
 * explicit task type and risk, then advisory LLM input, then balanced.
 * Advisory input never affects eligibility, only this preference.
 */
export function preferredTierForRequirements(
  r: RoutingRequirements,
): ModelTier {
  if (validTier(r.preferredTier)) return r.preferredTier;
  if (r.risk === "high" || r.taskType === "complex") return "strong";
  if (r.taskType === "simple" && r.risk !== "normal") return "fast";
  if (r.taskType === "standard" || r.risk === "normal" || r.risk === "low") {
    return r.taskType === "simple" ? "fast" : "balanced";
  }
  if (validTier(r.advisoryTier)) return r.advisoryTier;
  if (
    typeof r.advisoryScore === "number" &&
    Number.isFinite(r.advisoryScore) &&
    r.advisoryScore >= 0 &&
    r.advisoryScore <= 1
  ) {
    return r.advisoryScore < 0.34
      ? "fast"
      : r.advisoryScore < 0.67
        ? "balanced"
        : "strong";
  }
  return "balanced";
}

function pricingIsUsable(m: RoutableModel, r: RoutingRequirements): boolean {
  const p = m.pricing;
  if (
    !validNonNegative(p?.inputPerMillion) ||
    !validNonNegative(p?.outputPerMillion)
  ) {
    return false;
  }
  if (p?.asOf !== undefined && Number.isNaN(Date.parse(p.asOf))) {
    return false;
  }
  if (r.maxPricingAgeDays !== undefined) {
    if (!validNonNegative(r.maxPricingAgeDays) || !p?.asOf) return false;
    const reference = r.pricingReferenceTime
      ? Date.parse(r.pricingReferenceTime)
      : Number.NaN;
    if (Number.isNaN(reference)) return false;
    const ageMs = reference - Date.parse(p.asOf);
    if (ageMs < 0 || ageMs > r.maxPricingAgeDays * 86_400_000) return false;
  }
  return true;
}

function estimatedCost(
  m: RoutableModel,
  r: RoutingRequirements,
): number | undefined {
  const p = m.pricing;
  // Invalid pricing or token estimates are unknown pricing, never a
  // numeric estimate that could slip past a cost cap (NaN > cap is false).
  if (
    !pricingIsUsable(m, r) ||
    !validNonNegative(r.estimatedInputTokens) ||
    !validNonNegative(r.outputReserveTokens)
  )
    return undefined;
  return (
    (r.estimatedInputTokens * (p?.inputPerMillion ?? 0) +
      r.outputReserveTokens * (p?.outputPerMillion ?? 0)) /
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
    needsCloudApproval(m)
  )
    reasons.push("paid cost unknown, cannot verify cap");
  return reasons;
}

export function routeModel(input: RoutingInput): RoutingDecision {
  const r = input.requirements;
  const makeTrace = (
    excluded: ExcludedModel[],
    chosen: RoutableModel | undefined,
    approvalState: RoutingTrace["approvalState"],
    final: RoutingTrace["final"],
  ): RoutingTrace => {
    const sorted = [...input.models].sort((a, b) => a.id.localeCompare(b.id));
    return {
      traceVersion: 1,
      policyVersion: 1,
      enabled: input.enabled,
      modelSetVersion: modelSetVersion(input.models),
      overrides: {
        explicitModelId: boundedText(input.explicitModelId),
        pinnedModelId: boundedText(input.pinnedModelId),
        defaultModelId: boundedText(input.defaultModelId),
      },
      candidateIds: sorted
        .slice(0, MAX_TRACE_CANDIDATES)
        .map((m) => m.id.slice(0, MAX_TRACE_TEXT)),
      candidates: sorted.slice(0, MAX_TRACE_CANDIDATES).map((m) => ({
        id: m.id.slice(0, MAX_TRACE_TEXT),
        tier: boundedText(m.tier),
        origin: normalizedOrigin(m),
        contextLength: m.contextLength,
        toolUse: m.capabilities?.toolUse,
        imageInput: m.capabilities?.imageInput,
        healthy: m.healthy,
        pricing: m.pricing
          ? {
              inputPerMillion: m.pricing.inputPerMillion,
              outputPerMillion: m.pricing.outputPerMillion,
              source: boundedText(m.pricing.source),
              asOf: boundedText(m.pricing.asOf),
            }
          : undefined,
        estimatedCost: estimatedCost(m, r),
        costClass: costClass(m),
      })),
      truncatedCandidates: Math.max(0, sorted.length - MAX_TRACE_CANDIDATES),
      requirements: {
        ...r,
        allowedOrigins: r.allowedOrigins?.slice(0, 8),
      },
      chosenTier: chosen ? normalizedTier(chosen) : undefined,
      excluded: boundedExcluded(excluded),
      chosenOrigin: chosen ? normalizedOrigin(chosen) : undefined,
      pricingSource: boundedText(chosen?.pricing?.source),
      pricingAsOf: boundedText(chosen?.pricing?.asOf),
      approvalState,
      final: {
        ...final,
        modelId: boundedText(final.modelId),
        reason: final.reason.slice(0, MAX_TRACE_TEXT * 2),
      },
    };
  };
  const finish = (
    decision: Omit<RoutingDecision, "trace">,
    chosen?: RoutableModel,
    approvalState: RoutingTrace["approvalState"] = "not-required",
  ): RoutingDecision => ({
    ...decision,
    trace: makeTrace(decision.excluded, chosen, approvalState, {
      status: decision.status,
      source: decision.source,
      modelId: decision.modelId,
      reason: decision.reason,
      costClass: decision.costClass,
      estimatedCost: decision.estimatedCost,
    }),
  });
  const byId = (id?: string) => input.models.find((m) => m.id === id);
  const approvalRequestFor = (
    model: RoutableModel,
    reason: string,
  ): CloudApprovalRequest => ({
    modelId: model.id,
    origin: normalizedOrigin(model),
    reason,
    costClass: costClass(model),
    estimatedCost: estimatedCost(model, r),
    pricingSource: model.pricing?.source,
    pricingAsOf: model.pricing?.asOf,
  });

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
      return finish({
        status: "no-eligible-model",
        source,
        reason: `${source} model ${id} is unavailable. Choose another model; no substitute was selected.`,
        costClass: "unknown",
        excluded,
      });
    }
    const reasons = exclusionReasons(model, r);
    // Explicit selection is precedence, not consent to cloud processing.
    const approval = cloudApprovalState(r);
    const paid = needsCloudApproval(model);
    const needsApproval =
      input.enabled && !reasons.length && paid && approval === "pending";
    const denied =
      input.enabled && !reasons.length && paid && approval === "denied";
    const blocked = reasons.length > 0 || denied;
    const excluded = reasons.length
      ? [{ id: model.id, reasons }]
      : denied
        ? [{ id: model.id, reasons: ["cloud approval denied"] }]
        : [];
    const reason = reasons.length
      ? `${source} model ${model.id} cannot meet requirements: ${reasons.join(", ")}. Choose another model or change requirements.`
      : denied
        ? `${source} model ${model.id} (origin ${normalizedOrigin(model)}, cost class ${costClass(model)}) was denied cloud approval. No substitute was selected.`
        : needsApproval
          ? `${source} model ${model.id} (origin ${normalizedOrigin(model)}, cost class ${costClass(model)}) requires approval before use`
          : `${source} model selection takes precedence over automatic routing`;
    return finish(
      {
        status: blocked
          ? "no-eligible-model"
          : needsApproval
            ? "approval-required"
            : "selected",
        modelId: blocked ? undefined : model.id,
        source,
        reason,
        costClass: costClass(model),
        estimatedCost: estimatedCost(model, r),
        approvalRequest:
          needsApproval || denied
            ? approvalRequestFor(model, reason)
            : undefined,
        excluded,
      },
      model,
      needsApproval
        ? "required"
        : denied
          ? "denied"
          : paid && approval === "approved"
            ? "approved"
            : "not-required",
    );
  }

  if (!input.enabled) {
    // Legacy compatibility path: flag-off preserves existing default
    // behavior and intentionally does not validate capabilities, cloud
    // approval, or stale explicit/pinned references. Strict checks apply
    // only when routing is enabled.
    const model = byId(input.defaultModelId) ?? input.models[0];
    return model
      ? finish(
          {
            status: "selected",
            modelId: model.id,
            source: "default",
            reason: "model routing disabled, existing default behavior",
            costClass: costClass(model),
            estimatedCost: estimatedCost(model, r),
            excluded: [],
          },
          model,
        )
      : finish({
          status: "no-eligible-model",
          source: "none",
          reason: "no models configured",
          costClass: "unknown",
          excluded: [],
        });
  }

  const excluded: ExcludedModel[] = [];
  const approval = cloudApprovalState(r);
  const eligible = input.models.filter((m) => {
    const reasons = exclusionReasons(m, r);
    if (approval === "denied" && needsCloudApproval(m)) {
      reasons.push("cloud approval denied");
    }
    if (reasons.length) excluded.push({ id: m.id, reasons });
    return reasons.length === 0;
  });
  excluded.sort((a, b) => a.id.localeCompare(b.id));
  if (!eligible.length) {
    return finish({
      status: "no-eligible-model",
      source: "none",
      reason: `no eligible model: ${excluded.map((e) => `${e.id} (${e.reasons.join(", ")})`).join("; ") || "no models configured"}`,
      costClass: "unknown",
      excluded,
    });
  }
  const preferredTier = preferredTierForRequirements(r);
  const preferred = tierRank[preferredTier];
  const ranked = [...eligible].sort((a, b) => {
    const da = Math.abs(tierRank[normalizedTier(a) ?? "balanced"] - preferred);
    const db = Math.abs(tierRank[normalizedTier(b) ?? "balanced"] - preferred);
    if (da !== db) return da - db;
    // Same tier fit: never escalate to a paid or unknown-origin model
    // while a local or SSH model is eligible.
    const originRank = (m: RoutableModel) =>
      needsCloudApproval(m) ? (normalizedOrigin(m) === "cloud" ? 2 : 1) : 0;
    const oa = originRank(a);
    const ob = originRank(b);
    if (oa !== ob) return oa - ob;
    const ca = estimatedCost(a, r) ?? Number.POSITIVE_INFINITY;
    const cb = estimatedCost(b, r) ?? Number.POSITIVE_INFINITY;
    if (ca !== cb) return ca - cb;
    return a.id.localeCompare(b.id);
  });
  const chosen = ranked[0];
  const needsApproval = needsCloudApproval(chosen) && approval === "pending";
  const reason = needsApproval
    ? `model ${chosen.id} (origin ${normalizedOrigin(chosen)}, cost class ${costClass(chosen)}) selected by tier and capability routing, approval required before use`
    : `selected ${chosen.id} by capability filter, tier fit, origin, cost, deterministic tie-break`;
  return finish(
    {
      status: needsApproval ? "approval-required" : "selected",
      modelId: chosen.id,
      source: "automatic",
      reason,
      costClass: costClass(chosen),
      estimatedCost: estimatedCost(chosen, r),
      approvalRequest: needsApproval
        ? approvalRequestFor(chosen, reason)
        : undefined,
      excluded,
    },
    chosen,
    needsApproval
      ? "required"
      : approval === "denied"
        ? "denied"
        : needsCloudApproval(chosen) && approval === "approved"
          ? "approved"
          : "not-required",
  );
}
