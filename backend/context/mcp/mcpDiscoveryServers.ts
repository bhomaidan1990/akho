import { MCP_PRESETS } from "@continuedev/shared/context/mcp/mcpPresets";
import type { InternalMcpOptions, MCPServerStatus } from "../..";
import { MCPManagerSingleton } from "./MCPManagerSingleton";
import { readDisabledMcpServers } from "./mcpDisabledStore";
import {
  activationDecisionForState,
  classifyMcpDiscoveryState,
  McpDiscoveryState,
  mcpToolCatalogCache,
} from "./mcpDiscovery";
import { mcpServerFingerprint } from "./mcpFingerprint";
import {
  getMcpTrustDiff,
  getUntrustedWorkspaceServers,
} from "./workspaceTrust";

export interface McpDiscoveryServer {
  id: string;
  name: string;
  status: string;
  state: McpDiscoveryState;
  reason: string;
  usableNow: boolean;
  cached: boolean;
  cacheAgeSeconds?: number;
  errors: string[];
  /** Preset title and description, or server-reported metadata, capped.
   * Ranking signal only (#429); grants nothing. */
  metadata?: string;
  /** Curated tags when the server definition carries them, capped. */
  tags?: string[];
  tools: {
    name: string;
    description?: string;
    inputSchema: any;
    annotations?: { title?: string };
  }[];
}

export interface McpDiscoveryOptions {
  /** Snapshot from config, used only when the live manager is empty. */
  snapshot?: MCPServerStatus[];
  /** Injectable for tests; defaults to the persisted disabled store. */
  disabledIds?: string[];
  /** Injectable for tests; defaults to the trust filter result. */
  untrustedServers?: InternalMcpOptions[];
  now?: number;
}

function toDiscoveryServer(
  base: {
    id: string;
    name: string;
    status: MCPServerStatus["status"] | "untrusted";
    errors?: string[];
    tools?: {
      name: string;
      description?: string;
      inputSchema: any;
      annotations?: { title?: string };
    }[];
    metadata?: string;
    tags?: string[];
    trust?: "trusted" | "untrusted" | "not-required";
    trustDiff?: string[];
    disabled?: boolean;
    fingerprint?: string;
  },
  now: number,
): McpDiscoveryServer {
  const state = classifyMcpDiscoveryState({
    status: base.status,
    errors: base.errors,
    trust: base.trust,
    trustDiff: base.trustDiff,
    disabled: base.disabled,
  });
  const decision = activationDecisionForState(state, base.name);
  let tools = base.tools ?? [];
  let cached = false;
  let cacheAgeSeconds: number | undefined;
  if (state !== "connected" && tools.length > 0) {
    // Tools present on a non-connected snapshot are last-known tools.
    cached = true;
  }
  if (tools.length === 0 && base.fingerprint) {
    const catalog = mcpToolCatalogCache.lookup(base.id, base.fingerprint, now);
    if (catalog && catalog.tools.length > 0) {
      tools = catalog.tools;
      cached = true;
      cacheAgeSeconds = Math.round(catalog.ageMs / 1000);
    }
  }
  return {
    id: base.id,
    name: base.name,
    status: base.status,
    state,
    reason: decision.reason,
    usableNow: decision.usableNow,
    cached,
    ...(cacheAgeSeconds !== undefined ? { cacheAgeSeconds } : {}),
    errors: (base.errors ?? []).slice(0, 3),
    ...(base.metadata ? { metadata: base.metadata.slice(0, 600) } : {}),
    ...(base.tags?.length
      ? {
          tags: base.tags
            .filter((tag) => typeof tag === "string")
            .slice(0, 12)
            .map((tag) => tag.slice(0, 40)),
        }
      : {}),
    tools,
  };
}

/**
 * Every configured MCP server for discovery: live manager connections
 * in any state, plus workspace servers refused by the trust filter.
 * Discovery is read-only here. It starts nothing and grants nothing.
 */
export function listMcpDiscoveryServers(
  options: McpDiscoveryOptions = {},
): McpDiscoveryServer[] {
  const now = options.now ?? Date.now();
  const manager = MCPManagerSingleton.getInstance();
  const live = manager.getStatuses();
  const usingSnapshot = live.length === 0 && !!options.snapshot?.length;
  const statuses = usingSnapshot ? options.snapshot! : live;
  const disabled = new Set(
    options.disabledIds ?? (usingSnapshot ? [] : readDisabledMcpServers()),
  );

  const servers = statuses.map((server: any) =>
    toDiscoveryServer(
      {
        id: server.id,
        name: server.name,
        status: server.status,
        errors: server.errors,
        tools: server.tools,
        trust: server.trust,
        trustDiff: server.trustDiff,
        disabled: server.disabled ?? disabled.has(server.id),
        fingerprint: usingSnapshot
          ? server.fingerprint
          : safeFingerprint(server),
        metadata:
          typeof server.metadata === "string"
            ? server.metadata
            : presetMetadata(server),
        tags: Array.isArray(server.tags) ? server.tags : undefined,
      },
      now,
    ),
  );

  const known = new Set(servers.map((server) => server.id));
  const untrusted =
    options.untrustedServers ??
    (usingSnapshot ? [] : getUntrustedWorkspaceServers());
  for (const server of untrusted) {
    if (known.has(server.id)) {
      continue;
    }
    servers.push(
      toDiscoveryServer(
        {
          id: server.id,
          name: server.name,
          status: "untrusted",
          trust: "untrusted",
          trustDiff: safeTrustDiff(server),
          disabled: disabled.has(server.id),
          fingerprint: safeFingerprint(server),
          metadata: presetMetadata(server),
          tools: [],
        },
        now,
      ),
    );
  }
  return servers;
}

function safeFingerprint(server: InternalMcpOptions): string | undefined {
  try {
    return mcpServerFingerprint(server);
  } catch {
    return undefined;
  }
}

function safeTrustDiff(server: InternalMcpOptions): string[] | undefined {
  try {
    return getMcpTrustDiff(server);
  } catch {
    return undefined;
  }
}

/**
 * Ranking metadata for a server that matches a bundled preset by id
 * or by the preset server name: the preset title and description.
 * This is our own curated text, capped by the caller, and it only
 * helps discovery ranking (#429). It never enables or trusts a server.
 */
function presetMetadata(server: {
  id?: string;
  name?: string;
}): string | undefined {
  const preset = MCP_PRESETS.find(
    (candidate) =>
      candidate.id === server.id ||
      candidate.id === server.name ||
      candidate.server.name === server.name,
  );
  return preset ? `${preset.title}. ${preset.description}` : undefined;
}
