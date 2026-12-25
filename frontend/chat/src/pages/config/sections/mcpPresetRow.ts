import type { ManagedMcpServer } from "@continuedev/shared";
import type { McpPreset } from "@continuedev/shared/context/mcp/mcpPresets";

export type McpPresetRowAction = "add" | "trust" | "enable" | "none";

export interface McpPresetRowState {
  added: boolean;
  server?: ManagedMcpServer;
  statusLabel?: string;
  action: McpPresetRowAction;
  buttonLabel: string;
}

const STATUS_LABELS: Record<ManagedMcpServer["status"], string> = {
  connected: "Connected",
  connecting: "Connecting",
  "not-connected": "Not connected",
  disabled: "Disabled",
  authenticating: "Authenticating",
  error: "Connection failed",
  untrusted: "Awaiting trust",
};

function matchesPreset(preset: McpPreset, server: ManagedMcpServer): boolean {
  return (
    server.name === preset.server.name ||
    (preset.server.url
      ? server.url === preset.server.url
      : server.command === preset.server.command &&
        JSON.stringify(server.args ?? []) ===
          JSON.stringify(preset.server.args ?? []))
  );
}

/**
 * State for one Optional presets row. An added preset is never a dead
 * end: the row names the live server status and offers the next
 * activation step (trust, then enable) in place.
 */
export function mcpPresetRowState(
  preset: McpPreset,
  servers: ManagedMcpServer[],
): McpPresetRowState {
  const server = servers.find((candidate) => matchesPreset(preset, candidate));
  if (!server) {
    return {
      added: false,
      action: "add",
      buttonLabel: preset.startDisabled
        ? "Add preset, starts disabled"
        : "Add preset",
    };
  }
  const statusLabel = STATUS_LABELS[server.status];
  if (server.trust === "untrusted" || server.status === "untrusted") {
    return {
      added: true,
      server,
      statusLabel,
      action: "trust",
      buttonLabel: "Trust & start",
    };
  }
  if (!server.enabled) {
    return {
      added: true,
      server,
      statusLabel,
      action: "enable",
      buttonLabel: "Enable & start",
    };
  }
  const toolCount = server.tools?.length ?? 0;
  return {
    added: true,
    server,
    statusLabel:
      server.status === "connected"
        ? `Active: ${statusLabel}, ${toolCount} tool${toolCount === 1 ? "" : "s"} active`
        : statusLabel,
    action: "none",
    buttonLabel:
      server.status === "connected"
        ? `Active: ${toolCount} tool${toolCount === 1 ? "" : "s"} active`
        : `Added: ${statusLabel}`,
  };
}
