import type { ModelDescription } from "@continuedev/shared";
import type { ProviderModelUsage } from "@continuedev/shared/contracts/providerUsage";
import { LLMConfigurationStatuses } from "@continuedev/shared/llm/constants";
import { describe, expect, it } from "vitest";
import { buildProviderDashboard } from "./providerDashboard";

function model(
  partial: Partial<ModelDescription> & Pick<ModelDescription, "title">,
): ModelDescription {
  return {
    provider: "ollama",
    underlyingProviderName: partial.provider ?? "ollama",
    model: partial.title,
    ...partial,
  };
}

function usage(
  partial: Partial<ProviderModelUsage> &
    Pick<ProviderModelUsage, "provider" | "model">,
): ProviderModelUsage {
  const promptTokens = partial.promptTokens ?? 0;
  const generatedTokens = partial.generatedTokens ?? 0;
  return {
    promptTokens,
    generatedTokens,
    totalTokens: promptTokens + generatedTokens,
    requests: 1,
    daily: Array.from({ length: 14 }, (_, i) => ({
      day: `2026-12-${String(i + 3).padStart(2, "0")}`,
      promptTokens: 0,
      generatedTokens: 0,
      totalTokens: 0,
    })),
    ...partial,
  };
}

const emptyRoles = {
  chat: [],
  autocomplete: [],
  edit: [],
  apply: [],
  embed: [],
  rerank: [],
  summarize: [],
};

describe("buildProviderDashboard", () => {
  it("groups by provider+endpoint, reuses location badges, joins usage", () => {
    const local = model({
      title: "Local Llama",
      provider: "ollama",
      model: "llama3",
      hasKey: false,
      configurationStatus: LLMConfigurationStatuses.VALID,
    });
    const tunnel = model({
      title: "Tunnel Llama",
      provider: "ollama",
      model: "llama3",
      apiBase: "http://localhost:11435/v1",
      hasKey: false,
      configurationStatus: LLMConfigurationStatuses.VALID,
    });
    const cloud = model({
      title: "Gemini Flash",
      provider: "gemini",
      model: "gemini-flash",
      hasKey: true,
      configurationStatus: LLMConfigurationStatuses.VALID,
    });
    const dashboard = buildProviderDashboard({
      modelsByRole: { ...emptyRoles, chat: [local, cloud, tunnel] },
      selectedChatModel: cloud,
      usage: [
        usage({
          provider: "ollama",
          model: "llama3",
          promptTokens: 900,
          generatedTokens: 100,
          requests: 4,
          lastUsedAt: "2026-12-16T20:00:00Z",
        }),
        usage({
          provider: "gemini",
          model: "gemini-flash",
          promptTokens: 3000,
          generatedTokens: 1000,
          requests: 2,
          lastUsedAt: "2026-12-15T10:00:00Z",
        }),
      ],
    });

    expect(dashboard.groups).toHaveLength(3);
    expect(dashboard.groups[0].location.badgeLabel).toBe("Local·Ollama");
    expect(dashboard.groups[1].location.kind).toBe("cloud");
    expect(dashboard.groups[1].keyStatus).toBe("stored");
    expect(dashboard.groups[1].usage?.totalTokens).toBe(4000);
    expect(dashboard.groups[1].usageShare).toBeCloseTo(0.8);
    // Same provider+model on two endpoints shares one usage row.
    expect(dashboard.usageAmbiguous).toBe(true);
    expect(dashboard.routing.map((m) => m.title)).toEqual([
      "Local Llama",
      "Gemini Flash",
      "Tunnel Llama",
    ]);
    expect(dashboard.routing[1].isSelectedChat).toBe(true);
    expect(dashboard.totals).toMatchObject({
      providers: 3,
      models: 3,
      requests: 6,
      totalTokens: 5000,
      lastUsedAt: "2026-12-16T20:00:00Z",
    });
    expect(dashboard.orphanUsage).toEqual([]);
  });

  it("labels missing keys as incomplete and never claims probed health", () => {
    const dashboard = buildProviderDashboard({
      modelsByRole: {
        ...emptyRoles,
        chat: [
          model({
            title: "No Key",
            provider: "openai",
            model: "gpt-x",
            hasKey: false,
            configurationStatus: LLMConfigurationStatuses.MISSING_API_KEY,
          }),
          model({
            title: "Fine",
            provider: "ollama",
            model: "llama3",
            configurationStatus: LLMConfigurationStatuses.VALID,
          }),
        ],
      },
      usage: [],
    });
    expect(dashboard.groups[0].health).toEqual({
      kind: "incomplete",
      label: "Configuration incomplete — missing API key",
    });
    expect(dashboard.groups[0].keyStatus).toBe("none");
    expect(dashboard.groups[1].health.label).toBe("Configured — not probed");
    expect(dashboard.groups[1].keyStatus).toBe("unknown");
    expect(dashboard.groups[1].usage).toBeUndefined();
  });

  it("dedupes models across roles and surfaces orphan usage", () => {
    const embed = model({
      title: "Embedder",
      provider: "ollama",
      model: "nomic-embed",
    });
    const dashboard = buildProviderDashboard({
      modelsByRole: {
        ...emptyRoles,
        chat: [embed],
        embed: [embed],
      },
      usage: [usage({ provider: "groq", model: "removed-model", requests: 3 })],
    });
    expect(dashboard.totals.models).toBe(1);
    expect(dashboard.groups[0].models[0].roles).toEqual(["chat", "embed"]);
    expect(dashboard.orphanUsage).toHaveLength(1);
    expect(dashboard.orphanUsage[0].model).toBe("removed-model");
  });

  it("never copies secret values into the view model", () => {
    const dashboard = buildProviderDashboard({
      modelsByRole: {
        ...emptyRoles,
        chat: [
          model({
            title: "Cloud",
            provider: "openai",
            model: "gpt-x",
            // Even if a payload wrongly carried a value, it must not
            // flow into the dashboard view model.
            apiKey: "sk-should-never-appear",
            hasKey: true,
          }),
        ],
      },
      usage: [],
    });
    expect(JSON.stringify(dashboard)).not.toContain("sk-should-never-appear");
    expect(dashboard.groups[0].keyStatusLabel).toBe("Key stored");
  });
});
