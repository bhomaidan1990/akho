import { describe, expect, it, vi } from "vitest";
import { LLMConfigurationStatuses } from "@continuedev/shared/llm/constants";

import { ContinueConfig, ILLM } from "..";
import { createRoutedCritic } from "./verification";

function fakeConfig(chat: unknown, routing = true): ContinueConfig {
  return {
    modelsByRole: { chat: [chat] },
    selectedModelByRole: { chat },
    experimental: routing ? { enableModelRouting: true } : {},
  } as unknown as ContinueConfig;
}

function fakeModel(content: string): ILLM {
  return {
    title: "Local A",
    model: "model-a",
    apiBase: "http://127.0.0.1:11434/",
    contextLength: 32768,
    capabilities: { tools: true },
    getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
    chat: vi.fn(async () => ({ role: "assistant", content })),
  } as unknown as ILLM;
}

describe("routed critic (issue #19)", () => {
  it("routes through M1 and records model, origin, and verdict", async () => {
    const critic = createRoutedCritic({
      config: fakeConfig(fakeModel("PASS\nEvidence supports it.")),
      requestApproval: async () => false,
    });
    const verdict = await critic("Criterion", "evidence");
    expect(verdict.outcome).toBe("PASS");
    expect(verdict.critic?.modelId).toBe("Local A");
    expect(verdict.critic?.origin).toBe("local");
  });

  it("unparseable or failing critic is NOT RUN, never PASS", async () => {
    const vague = createRoutedCritic({
      config: fakeConfig(fakeModel("Looks fine to me")),
      requestApproval: async () => false,
    });
    expect((await vague("Criterion", "evidence")).outcome).toBe("NOT RUN");

    const failingModel = fakeModel("PASS");
    (failingModel as unknown as { chat: unknown }).chat = vi.fn(async () => {
      throw new Error("model down");
    });
    const failing = createRoutedCritic({
      config: fakeConfig(failingModel),
      requestApproval: async () => false,
    });
    const verdict = await failing("Criterion", "evidence");
    expect(verdict.outcome).toBe("NOT RUN");
    expect(verdict.reason).toContain("model down");
  });

  it("no configured model is NOT RUN", async () => {
    const critic = createRoutedCritic({
      config: {
        modelsByRole: { chat: [] },
        selectedModelByRole: { chat: null },
        experimental: {},
      } as unknown as ContinueConfig,
      requestApproval: async () => false,
    });
    expect((await critic("Criterion", "evidence")).outcome).toBe("NOT RUN");
  });
});
