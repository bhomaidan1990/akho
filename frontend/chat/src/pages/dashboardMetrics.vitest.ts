import { describe, expect, it } from "vitest";

import { buildDashboardMetrics } from "./dashboardMetrics";

describe("buildDashboardMetrics", () => {
  it("counts a model once across roles and keeps different endpoints distinct", () => {
    const metrics = buildDashboardMetrics({
      modelsByRole: {
        chat: [
          {
            title: "qwen",
            provider: "ollama",
            underlyingProviderName: "ollama",
            model: "qwen",
            apiBase: "http://localhost:11434",
          },
          {
            title: "gpt-4.1",
            provider: "openai",
            underlyingProviderName: "openai",
            model: "gpt-4.1",
          },
        ],
        autocomplete: [
          {
            title: "qwen",
            provider: "ollama",
            underlyingProviderName: "ollama",
            model: "qwen",
            apiBase: "http://localhost:11434",
          },
          {
            title: "qwen",
            provider: "ollama",
            underlyingProviderName: "ollama",
            model: "qwen",
            apiBase: "http://remote:11434",
          },
        ],
        embed: [],
      },
      mcpServers: [],
      indexingStatuses: [],
    });

    expect(metrics.configuredModels).toBe(3);
    expect(metrics.providers).toBe(2);
  });

  it("summarizes MCP and indexing states without inferring unavailable states", () => {
    const metrics = buildDashboardMetrics({
      modelsByRole: {},
      mcpServers: [
        { status: "connected" },
        { status: "connecting" },
        { status: "authenticating" },
        { status: "error" },
        { status: "disabled" },
        { status: "not-connected" },
      ],
      indexingStatuses: [
        { status: "indexing" },
        { status: "complete" },
        { status: "failed" },
        { status: "paused" },
      ],
    });

    expect(metrics).toMatchObject({
      configuredModels: 0,
      providers: 0,
      mcpServers: 6,
      connectedMcpServers: 1,
      pendingMcpServers: 2,
      failedMcpServers: 1,
      indexingSources: 4,
      activeIndexing: 1,
      completedIndexing: 1,
      failedIndexing: 1,
    });
  });
});
