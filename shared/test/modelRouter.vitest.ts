import { describe, expect, it } from "vitest";
import {
  preferredTierForRequirements,
  routeModel,
  RoutableModel,
} from "../llm/modelRouter";

const local: RoutableModel = {
  id: "local-fast",
  tier: "fast",
  origin: "local",
  contextLength: 32768,
  capabilities: { toolUse: true },
};
const cloud: RoutableModel = {
  id: "cloud-strong",
  tier: "strong",
  origin: "cloud",
  contextLength: 200000,
  capabilities: { toolUse: true, imageInput: true },
  pricing: { inputPerMillion: 3, outputPerMillion: 15, source: "provider" },
};
const req = {
  estimatedInputTokens: 4000,
  outputReserveTokens: 1000,
  requiresTools: true,
};

describe("routeModel", () => {
  it("explicit selection beats automatic routing", () => {
    const d = routeModel({
      enabled: true,
      models: [local, cloud],
      explicitModelId: "local-fast",
      requirements: { ...req, preferredTier: "strong" },
    });
    expect(d).toMatchObject({
      status: "selected",
      modelId: "local-fast",
      source: "explicit",
    });
  });
  it("pinned beats automatic, explicit beats pinned", () => {
    expect(
      routeModel({
        enabled: true,
        models: [local, cloud],
        pinnedModelId: "local-fast",
        requirements: req,
      }).source,
    ).toBe("pinned");
    expect(
      routeModel({
        enabled: true,
        models: [local, cloud],
        explicitModelId: "cloud-strong",
        pinnedModelId: "local-fast",
        requirements: { ...req, cloudApproved: true },
      }).modelId,
    ).toBe("cloud-strong");
  });
  it("explicit ineligible model is explained, not silently replaced", () => {
    const d = routeModel({
      enabled: true,
      models: [local, cloud],
      explicitModelId: "local-fast",
      requirements: { ...req, requiresVision: true },
    });
    expect(d.status).toBe("no-eligible-model");
    expect(d.reason).toContain("image-input");
  });
  it("excludes text-only, small-context, malformed metadata", () => {
    const bad: RoutableModel[] = [
      {
        id: "text",
        origin: "local",
        contextLength: 32768,
        capabilities: { toolUse: false },
      },
      {
        id: "small",
        origin: "local",
        contextLength: 1000,
        capabilities: { toolUse: true },
      },
      { id: "malformed", origin: "local", capabilities: { toolUse: true } },
    ];
    const d = routeModel({ enabled: true, models: bad, requirements: req });
    expect(d.status).toBe("no-eligible-model");
    expect(d.excluded).toHaveLength(3);
  });
  it("vision task routes to vision model, cloud needs approval", () => {
    const d = routeModel({
      enabled: true,
      models: [local, cloud],
      requirements: { ...req, requiresVision: true },
    });
    expect(d).toMatchObject({
      status: "approval-required",
      modelId: "cloud-strong",
      costClass: "paid-cloud",
    });
    expect(d.estimatedCost).toBeCloseTo(0.027);
  });
  it("single model and flag-off default work", () => {
    expect(
      routeModel({ enabled: true, models: [local], requirements: req }).modelId,
    ).toBe("local-fast");
    expect(
      routeModel({
        enabled: false,
        models: [local, cloud],
        defaultModelId: "cloud-strong",
        requirements: req,
      }),
    ).toMatchObject({ modelId: "cloud-strong", source: "default" });
  });
  it("unknown cloud pricing gives cost class only and fails cost cap closed", () => {
    const noPrice = { ...cloud, pricing: undefined };
    const d = routeModel({
      enabled: true,
      models: [noPrice],
      requirements: { ...req, cloudApproved: true },
    });
    expect(d.estimatedCost).toBeUndefined();
    expect(d.costClass).toBe("paid-cloud");
    expect(
      routeModel({
        enabled: true,
        models: [noPrice],
        requirements: { ...req, maxCost: 1 },
      }).status,
    ).toBe("no-eligible-model");
  });
  it("tier fit with deterministic tie-break", () => {
    const a = { ...local, id: "b-model" };
    const b = { ...local, id: "a-model" };
    expect(
      routeModel({
        enabled: true,
        models: [a, b],
        requirements: { ...req, preferredTier: "fast" },
      }).modelId,
    ).toBe("a-model");
  });

  it("explicit and pinned cloud need approval, selection is not consent", () => {
    for (const key of ["explicitModelId", "pinnedModelId"] as const) {
      const d = routeModel({
        enabled: true,
        models: [local, cloud],
        [key]: "cloud-strong",
        requirements: req,
      });
      expect(d).toMatchObject({
        status: "approval-required",
        modelId: "cloud-strong",
      });
      expect(d.trace.approvalState).toBe("required");
      expect(d.trace.chosenOrigin).toBe("cloud");
    }
  });
  it("missing explicit or pinned model is an error, no substitute", () => {
    for (const key of ["explicitModelId", "pinnedModelId"] as const) {
      const d = routeModel({
        enabled: true,
        models: [local],
        [key]: "gone",
        requirements: req,
      });
      expect(d.status).toBe("no-eligible-model");
      expect(d.modelId).toBeUndefined();
      expect(d.reason).toContain("unavailable");
      expect(d.trace.excluded[0].id).toBe("gone");
    }
  });
  it("invalid pricing, tokens, cap and tier fail closed deterministically", () => {
    const badPrice = {
      ...cloud,
      pricing: { inputPerMillion: Number.NaN, outputPerMillion: -1 },
    };
    const capped = routeModel({
      enabled: true,
      models: [badPrice],
      requirements: { ...req, maxCost: 1, cloudApproved: true },
    });
    expect(capped.status).toBe("no-eligible-model");
    expect(capped.estimatedCost).toBeUndefined();
    for (const requirements of [
      { ...req, estimatedInputTokens: Number.NaN },
      { ...req, outputReserveTokens: -5 },
      { ...req, maxCost: Number.POSITIVE_INFINITY },
    ]) {
      expect(
        routeModel({ enabled: true, models: [local], requirements }).status,
      ).toBe("no-eligible-model");
    }
    const badTier = {
      ...local,
      id: "bad-tier",
      tier: "huge",
    } as unknown as RoutableModel;
    const d = routeModel({
      enabled: true,
      models: [badTier, local],
      requirements: req,
    });
    expect(d.modelId).toBe("local-fast");
    expect(d.trace.excluded).toEqual([
      { id: "bad-tier", reasons: ["tier metadata malformed"] },
    ]);
  });
  it("trace records exclusions and policy version", () => {
    const d = routeModel({
      enabled: true,
      models: [local, cloud],
      requirements: { ...req, requiresVision: true, cloudApproved: true },
    });
    expect(d.trace.policyVersion).toBe(1);
    expect(d.trace.excluded[0].reasons.join(" ")).toContain("image-input");
    expect(d.trace.pricingSource).toBe("provider");
  });

  it("task type and risk derive tier, advisory cannot bypass filters", () => {
    expect(
      preferredTierForRequirements({ ...req, taskType: "simple", risk: "low" }),
    ).toBe("fast");
    expect(preferredTierForRequirements({ ...req, taskType: "standard" })).toBe(
      "balanced",
    );
    expect(preferredTierForRequirements({ ...req, risk: "high" })).toBe(
      "strong",
    );
    expect(preferredTierForRequirements({ ...req, advisoryScore: 0.9 })).toBe(
      "strong",
    );
    expect(
      preferredTierForRequirements({
        ...req,
        taskType: "simple",
        risk: "low",
        advisoryScore: 0.9,
      }),
    ).toBe("fast");
    expect(
      preferredTierForRequirements({ ...req, advisoryScore: Number.NaN }),
    ).toBe("balanced");
    const d = routeModel({
      enabled: true,
      models: [{ ...cloud, capabilities: { toolUse: false } }, local],
      requirements: { ...req, advisoryTier: "strong" },
    });
    expect(d.modelId).toBe("local-fast");
  });
  it("same tier fit prefers local over cloud, no needless escalation", () => {
    const cloudBalanced = {
      ...cloud,
      id: "a-cloud",
      tier: "balanced" as const,
    };
    const localBalanced = {
      ...local,
      id: "z-local",
      tier: "balanced" as const,
    };
    const d = routeModel({
      enabled: true,
      models: [cloudBalanced, localBalanced],
      requirements: req,
    });
    expect(d).toMatchObject({ status: "selected", modelId: "z-local" });
  });
  it("cloud approval request names model origin reason cost class", () => {
    const d = routeModel({
      enabled: true,
      models: [cloud],
      requirements: req,
    });
    expect(d.status).toBe("approval-required");
    expect(d.approvalRequest).toMatchObject({
      modelId: "cloud-strong",
      origin: "cloud",
      costClass: "paid-cloud",
      pricingSource: "provider",
    });
    expect(d.approvalRequest?.reason).toContain("approval required");
  });
  it("denial falls back to local automatic, blocks pinned, no substitute", () => {
    const fallback = routeModel({
      enabled: true,
      models: [cloud, local],
      requirements: {
        ...req,
        preferredTier: "strong",
        cloudApproval: "denied",
      },
    });
    expect(fallback).toMatchObject({
      status: "selected",
      modelId: "local-fast",
    });
    expect(fallback.excluded[0].reasons).toContain("cloud approval denied");
    const pinned = routeModel({
      enabled: true,
      models: [cloud, local],
      pinnedModelId: "cloud-strong",
      requirements: { ...req, cloudApproval: "denied" },
    });
    expect(pinned.status).toBe("no-eligible-model");
    expect(pinned.modelId).toBeUndefined();
    expect(pinned.trace.approvalState).toBe("denied");
    const none = routeModel({
      enabled: true,
      models: [cloud],
      requirements: { ...req, cloudApproval: "denied" },
    });
    expect(none.status).toBe("no-eligible-model");
    expect(none.reason).toContain("cloud approval denied");
  });
  it("unknown origin needs approval and cannot bypass cost cap", () => {
    const unknown = { ...local, id: "mystery", origin: undefined };
    const d = routeModel({
      enabled: true,
      models: [unknown],
      requirements: req,
    });
    expect(d.status).toBe("approval-required");
    expect(d.costClass).toBe("unknown");
    expect(
      routeModel({
        enabled: true,
        models: [unknown],
        requirements: { ...req, maxCost: 1, cloudApproved: true },
      }).status,
    ).toBe("no-eligible-model");
  });
  it("stale or malformed pricing freshness is unknown, never zero", () => {
    const stale = {
      ...cloud,
      pricing: { ...cloud.pricing, asOf: "2020-01-01" },
    };
    const requirements = {
      ...req,
      cloudApproved: true,
      pricingReferenceTime: "2026-12-26T00:00:00Z",
      maxPricingAgeDays: 90,
    };
    const d = routeModel({ enabled: true, models: [stale], requirements });
    expect(d.estimatedCost).toBeUndefined();
    expect(d.trace.pricingAsOf).toBe("2020-01-01");
    expect(
      routeModel({
        enabled: true,
        models: [stale],
        requirements: { ...requirements, maxCost: 1 },
      }).status,
    ).toBe("no-eligible-model");
    const fresh = {
      ...cloud,
      pricing: { ...cloud.pricing, asOf: "2026-12-01" },
    };
    expect(
      routeModel({ enabled: true, models: [fresh], requirements })
        .estimatedCost,
    ).toBeCloseTo(0.027);
  });
  it("decision and exclusions deterministic under input permutation", () => {
    const bad = { ...local, id: "a-bad", capabilities: { toolUse: false } };
    const bad2 = { ...local, id: "z-bad", contextLength: 10 };
    const one = routeModel({
      enabled: true,
      models: [bad2, local, bad],
      requirements: req,
    });
    const two = routeModel({
      enabled: true,
      models: [bad, local, bad2],
      requirements: req,
    });
    expect(two).toEqual(one);
  });
});
