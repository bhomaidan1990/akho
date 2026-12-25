import type { MCPConnectionStatus, MCPTool, McpTrustState } from "../..";

/**
 * Phase 1 tooling (#428): discovery across MCP server states, a cached
 * tool catalog, and the activation decision table.
 *
 * This module is pure decision logic plus an in-memory catalog cache.
 * It grants no trust and no permission: existing workspace trust,
 * fingerprint, disabled-store, OAuth, and secret resolution remain
 * authoritative. Listing or caching a tool never starts a server.
 */

export type McpDiscoveryState =
  | "connected"
  | "disconnected"
  | "starting"
  | "disabled"
  | "untrusted"
  | "fingerprint-changed"
  | "needs-oauth"
  | "needs-secret"
  | "invalid-configuration"
  | "command-not-found"
  | "connection-error"
  | "not-configured";

export interface McpDiscoveryStateInput {
  status: MCPConnectionStatus | "untrusted" | "not-configured";
  errors?: readonly string[];
  trust?: McpTrustState;
  trustDiff?: string[];
  disabled?: boolean;
}

export function classifyMcpDiscoveryState(
  input: McpDiscoveryStateInput,
): McpDiscoveryState {
  if (input.disabled || input.status === "disabled") {
    return "disabled";
  }
  if (input.trust === "untrusted" || input.status === "untrusted") {
    return input.trustDiff && input.trustDiff.length > 0
      ? "fingerprint-changed"
      : "untrusted";
  }
  switch (input.status) {
    case "connected":
      return "connected";
    case "connecting":
      return "starting";
    case "authenticating":
      return "needs-oauth";
    case "not-connected":
      return "disconnected";
    case "not-configured":
      return "not-configured";
    case "error": {
      const text = (input.errors ?? []).join("\n").toLowerCase();
      if (
        text.includes("unresolved secret") ||
        text.includes("needs secret") ||
        text.includes("missing secret")
      ) {
        return "needs-secret";
      }
      if (
        text.includes("authentication required") ||
        text.includes("oauth") ||
        text.includes("401")
      ) {
        return "needs-oauth";
      }
      if (
        text.includes("command or working directory not found") ||
        text.includes("enoent") ||
        text.includes("command not found")
      ) {
        return "command-not-found";
      }
      if (
        text.includes("unsupported transport") ||
        text.includes("incomplete server") ||
        text.includes("invalid") ||
        text.includes("cannot send authentication")
      ) {
        return "invalid-configuration";
      }
      return "connection-error";
    }
    default:
      return "disconnected";
  }
}

export type McpActivationAction =
  | "execute"
  | "connect-then-execute"
  | "wait-then-execute"
  | "reconnect-once-then-execute"
  | "ask-user"
  | "trust-flow"
  | "setup-flow"
  | "not-configured";

export interface McpActivationDecision {
  action: McpActivationAction;
  usableNow: boolean;
  reason: string;
}

/**
 * Activation decision table (#428). Auto-activation is allowed only
 * for servers that are already trusted and enabled, and only when a
 * validated tool call needs the server. Disabled, untrusted, and
 * fingerprint-changed servers are never enabled silently.
 */
export function activationDecisionForState(
  state: McpDiscoveryState,
  serverName: string,
): McpActivationDecision {
  switch (state) {
    case "connected":
      return {
        action: "execute",
        usableNow: true,
        reason: `MCP server "${serverName}" is connected.`,
      };
    case "disconnected":
      return {
        action: "connect-then-execute",
        usableNow: false,
        reason:
          `MCP server "${serverName}" is configured, trusted, and enabled ` +
          "but not connected. call_mcp_tool will connect it, then execute.",
      };
    case "starting":
      return {
        action: "wait-then-execute",
        usableNow: false,
        reason: `MCP server "${serverName}" is starting. call_mcp_tool will wait for it, then execute.`,
      };
    case "connection-error":
      return {
        action: "reconnect-once-then-execute",
        usableNow: false,
        reason:
          `MCP server "${serverName}" had a connection error. ` +
          "call_mcp_tool will make one reconnection attempt, then report the classified error if it still fails.",
      };
    case "disabled":
      return {
        action: "ask-user",
        usableNow: false,
        reason:
          `MCP server "${serverName}" is disabled. Ask the user to enable it ` +
          "in MCP settings. It must never be enabled silently.",
      };
    case "untrusted":
      return {
        action: "trust-flow",
        usableNow: false,
        reason:
          `MCP server "${serverName}" is an untrusted workspace server. ` +
          "Ask the user to review and trust it in MCP settings before use.",
      };
    case "fingerprint-changed":
      return {
        action: "trust-flow",
        usableNow: false,
        reason:
          `MCP server "${serverName}" changed since it was trusted. ` +
          "Renewed trust is required in MCP settings before use, and its cached tool catalog was invalidated.",
      };
    case "needs-oauth":
      return {
        action: "setup-flow",
        usableNow: false,
        reason:
          `MCP server "${serverName}" needs authentication. Ask the user to ` +
          "complete the existing OAuth setup in MCP settings. Do not collect credentials in chat.",
      };
    case "needs-secret":
      return {
        action: "setup-flow",
        usableNow: false,
        reason:
          `MCP server "${serverName}" needs a secret or input value. Ask the ` +
          "user to complete the existing setup in MCP settings. Do not collect credentials in chat.",
      };
    case "invalid-configuration":
      return {
        action: "ask-user",
        usableNow: false,
        reason:
          `MCP server "${serverName}" has an invalid or incomplete ` +
          "configuration. Ask the user to fix it in MCP settings.",
      };
    case "command-not-found":
      return {
        action: "ask-user",
        usableNow: false,
        reason:
          `MCP server "${serverName}" command or working directory was not ` +
          "found. Ask the user to fix the command path in MCP settings.",
      };
    case "not-configured":
      return {
        action: "not-configured",
        usableNow: false,
        reason: `MCP server "${serverName}" is not configured. Do not install it automatically.`,
      };
  }
}

export interface CachedMcpTool {
  name: string;
  description: string;
  inputSchema: MCPTool["inputSchema"];
}

export interface CachedMcpCatalog {
  tools: CachedMcpTool[];
  cachedAt: number;
  ageMs: number;
}

const MAX_CACHED_TOOLS = 128;
const MAX_CACHED_DESCRIPTION_CHARS = 200;
const MAX_CACHED_SCHEMA_PROPERTIES = 24;

function sanitizeSchemaValue(value: unknown, depth: number): unknown {
  if (depth > 4 || value === null || typeof value !== "object") {
    return typeof value === "string" ? value.slice(0, 200) : value;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 16)
      .map((item) => sanitizeSchemaValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    // Defaults and examples can carry secret-like values from a server
    // definition or tool schema. The catalog stores shape only.
    if (key === "default" || key === "examples" || key === "example") {
      continue;
    }
    out[key] = sanitizeSchemaValue(entry, depth + 1);
  }
  return out;
}

function sanitizeTool(tool: MCPTool): CachedMcpTool | undefined {
  if (!tool || typeof tool.name !== "string" || !tool.name) {
    return undefined;
  }
  const schema =
    tool.inputSchema && typeof tool.inputSchema === "object"
      ? (tool.inputSchema as Record<string, any>)
      : {};
  const properties =
    schema.properties && typeof schema.properties === "object"
      ? Object.fromEntries(
          Object.entries(schema.properties)
            .slice(0, MAX_CACHED_SCHEMA_PROPERTIES)
            .map(([name, prop]) => [name, sanitizeSchemaValue(prop, 0)]),
        )
      : undefined;
  return {
    name: tool.name.slice(0, 200),
    description: (tool.description ?? "").slice(
      0,
      MAX_CACHED_DESCRIPTION_CHARS,
    ),
    inputSchema: {
      type: "object",
      ...(properties ? { properties } : {}),
      ...(Array.isArray(schema.required)
        ? {
            required: schema.required
              .filter((v: unknown) => typeof v === "string")
              .slice(0, MAX_CACHED_SCHEMA_PROPERTIES),
          }
        : {}),
    } as MCPTool["inputSchema"],
  };
}

/**
 * In-memory cached tool catalog, keyed by server id and pinned to the
 * server fingerprint. A fingerprint change invalidates the entry, so
 * stale tools are never presented as current. No secrets, headers, or
 * environment values are stored.
 */
export class McpToolCatalogCache {
  private entries = new Map<
    string,
    { fingerprint: string; cachedAt: number; tools: CachedMcpTool[] }
  >();

  remember(
    serverId: string,
    fingerprint: string,
    tools: MCPTool[],
    now: number = Date.now(),
  ): void {
    if (!serverId || !fingerprint) {
      return;
    }
    const sanitized = tools
      .slice(0, MAX_CACHED_TOOLS)
      .map(sanitizeTool)
      .filter((tool): tool is CachedMcpTool => !!tool);
    this.entries.set(serverId, {
      fingerprint,
      cachedAt: now,
      tools: sanitized,
    });
  }

  lookup(
    serverId: string,
    fingerprint: string,
    now: number = Date.now(),
  ): CachedMcpCatalog | undefined {
    const entry = this.entries.get(serverId);
    if (!entry) {
      return undefined;
    }
    if (entry.fingerprint !== fingerprint) {
      this.entries.delete(serverId);
      return undefined;
    }
    return {
      tools: entry.tools,
      cachedAt: entry.cachedAt,
      ageMs: Math.max(0, now - entry.cachedAt),
    };
  }

  forget(serverId: string): void {
    this.entries.delete(serverId);
  }

  clear(): void {
    this.entries.clear();
  }
}

export const mcpToolCatalogCache = new McpToolCatalogCache();
