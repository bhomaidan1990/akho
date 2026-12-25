import type { BrowserSerializedContinueConfig } from "@continuedev/shared";

export interface DashboardStatusSource {
  status: string;
}

export interface DashboardMetricsInput {
  modelsByRole: Partial<BrowserSerializedContinueConfig["modelsByRole"]>;
  mcpServers: DashboardStatusSource[];
}

export interface DashboardMetrics {
  configuredModels: number;
  providers: number;
  mcpServers: number;
  connectedMcpServers: number;
  pendingMcpServers: number;
  failedMcpServers: number;
}

/**
 * Builds a dashboard summary only from state Continue already owns.
 * Models assigned to multiple roles are counted once; endpoints remain
 * distinct so a local and remote instance of the same model do not collapse.
 */
export function buildDashboardMetrics(
  input: DashboardMetricsInput,
): DashboardMetrics {
  const modelKeys = new Set<string>();
  const providers = new Set<string>();

  for (const models of Object.values(input.modelsByRole)) {
    for (const model of models ?? []) {
      const provider = model.provider.trim();
      const modelName = model.model.trim();
      if (!provider || !modelName) {
        continue;
      }

      modelKeys.add(`${provider}\n${modelName}\n${model.apiBase ?? ""}`);
      providers.add(provider);
    }
  }

  const mcpStatuses = input.mcpServers.map((server) =>
    server.status.toLowerCase(),
  );

  return {
    configuredModels: modelKeys.size,
    providers: providers.size,
    mcpServers: mcpStatuses.length,
    connectedMcpServers: mcpStatuses.filter((status) => status === "connected")
      .length,
    pendingMcpServers: mcpStatuses.filter(
      (status) => status === "connecting" || status === "authenticating",
    ).length,
    failedMcpServers: mcpStatuses.filter((status) => status === "error").length,
  };
}
