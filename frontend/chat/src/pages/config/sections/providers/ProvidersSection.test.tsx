import { screen } from "@testing-library/dom";
import { LLMConfigurationStatuses } from "@continuedev/shared/llm/constants";
import { describe, expect, it } from "vitest";
import { MockIdeMessenger } from "../../../../context/MockIdeMessenger";
import {
  EMPTY_CONFIG,
  updateConfig,
} from "../../../../redux/slices/configSlice";
import { setupStore } from "../../../../redux/store";
import { renderWithProviders } from "../../../../util/test/render";
import { ProvidersSection } from "./ProvidersSection";

const daily = Array.from({ length: 14 }, (_, i) => ({
  day: `2026-12-${String(i + 3).padStart(2, "0")}`,
  promptTokens: i === 13 ? 900 : 0,
  generatedTokens: i === 13 ? 100 : 0,
  totalTokens: i === 13 ? 1000 : 0,
}));

function storeWithModels(mockIdeMessenger: MockIdeMessenger) {
  const store = setupStore({ ideMessenger: mockIdeMessenger });
  const gemini = {
    title: "Gemini Flash",
    provider: "gemini",
    underlyingProviderName: "gemini",
    model: "gemini-flash",
    hasKey: true,
    configurationStatus: LLMConfigurationStatuses.VALID,
  };
  const ollama = {
    title: "Local Llama",
    provider: "ollama",
    underlyingProviderName: "ollama",
    model: "llama3",
    hasKey: false,
    configurationStatus: LLMConfigurationStatuses.VALID,
  };
  const config = {
    ...EMPTY_CONFIG,
    modelsByRole: {
      ...EMPTY_CONFIG.modelsByRole,
      chat: [ollama, gemini],
    },
    selectedModelByRole: {
      ...EMPTY_CONFIG.selectedModelByRole,
      chat: gemini,
    },
  };
  store.dispatch(updateConfig(config));
  // ParallelListeners reloads config from the messenger on mount.
  mockIdeMessenger.responses["config/getSerializedProfileInfo"] = {
    profileId: "local",
    profiles: [],
    result: { config, errors: [], configLoadInterrupted: false },
  };
  return store;
}

describe("ProvidersSection", () => {
  it("shows provider cards with badges, usage, sparkline and honest unknowns", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responses["stats/getProviderUsage"] = [
      {
        provider: "gemini",
        model: "gemini-flash",
        promptTokens: 900,
        generatedTokens: 100,
        totalTokens: 1000,
        requests: 3,
        lastUsedAt: "2026-12-16T20:00:00Z",
        daily,
      },
    ];
    await renderWithProviders(<ProvidersSection />, {
      mockIdeMessenger,
      store: storeWithModels(mockIdeMessenger),
    });

    expect(
      await screen.findByTestId("provider-card-gemini"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("provider-card-ollama")).toBeInTheDocument();
    // Badges appear on the provider cards and in the routing list.
    expect(screen.getAllByText("Cloud·Gemini").length).toBeGreaterThanOrEqual(
      2,
    );
    expect(screen.getAllByText("Local·Ollama").length).toBeGreaterThanOrEqual(
      2,
    );
    expect(screen.getByText("Key stored")).toBeInTheDocument();
    expect(screen.getByText("No key configured")).toBeInTheDocument();
    expect(screen.getAllByText("Configured — not probed")).toHaveLength(2);
    expect(screen.getByTestId("provider-sparkline")).toBeInTheDocument();
    expect(screen.getAllByText(/Quota: Unknown/).length).toBeGreaterThanOrEqual(
      2,
    );
    expect(screen.getAllByText(/Cost: Unknown/).length).toBeGreaterThanOrEqual(
      2,
    );
    expect(
      screen.getAllByText(/Last error: Not recorded/).length,
    ).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/Routing \(read-only\)/)).toBeInTheDocument();
    expect(
      screen.getByText("No recorded usage for this provider yet."),
    ).toBeInTheDocument();
  });

  it("shows usage as unknown, not zero, when the stats request fails", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responseHandlers["stats/getProviderUsage"] = async () => {
      throw new Error("stats db unavailable");
    };
    await renderWithProviders(<ProvidersSection />, {
      mockIdeMessenger,
      store: storeWithModels(mockIdeMessenger),
    });

    expect(
      (await screen.findAllByText(/Recorded usage could not be loaded/)).length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Unknown").length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByTestId("provider-sparkline")).not.toBeInTheDocument();
  });
});
