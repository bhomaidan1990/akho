import { InternalMcpOptions, MCPServerStatus } from "../..";
import MCPConnection, { MCPExtras } from "./MCPConnection";
import { McpPromptResult, McpServerAdapter } from "./mcpAdapter";
import {
  readDisabledMcpServers,
  setMcpServerDisabled,
} from "./mcpDisabledStore";
import { mcpToolCatalogCache } from "./mcpDiscovery";
import { mcpServerFingerprint } from "./mcpFingerprint";

export class MCPManagerSingleton {
  private static instance: MCPManagerSingleton;

  public onConnectionsRefreshed?: () => void;
  public connections: Map<string, MCPConnection> = new Map();

  private abortController: AbortController = new AbortController();

  private constructor() {}

  public static getInstance(): MCPManagerSingleton {
    if (!MCPManagerSingleton.instance) {
      MCPManagerSingleton.instance = new MCPManagerSingleton();
    }
    return MCPManagerSingleton.instance;
  }

  async setEnabled(serverId: string, enabled: boolean) {
    // Persist first so a config reload cannot silently re-enable a
    // server the user turned off (or vice versa).
    setMcpServerDisabled(serverId, !enabled);
    const conn = this.connections.get(serverId);
    if (conn) {
      if (enabled) {
        conn.status = "not-connected";
        await this.refreshConnection(serverId);
      } else {
        try {
          await conn.disconnect(true);
        } catch (e) {
          console.error(`Error disconnecting from MCP server ${serverId}`, e);
        }
        // Tools from this server must disappear from the config right
        // away, not only after the next unrelated reload.
        if (this.connections.get(serverId) === conn) {
          this.onConnectionsRefreshed?.();
        }
      }
    }
  }

  createConnection(
    id: string,
    options: InternalMcpOptions,
    extras?: MCPExtras,
  ): MCPConnection {
    if (this.connections.has(id)) {
      return this.connections.get(id)!;
    } else {
      const connection = new MCPConnection(options, extras);
      connection.onUnexpectedClose = () => {
        if (this.connections.get(id) === connection) {
          this.onConnectionsRefreshed?.();
        }
      };
      connection.onListChanged(() => {
        if (
          this.connections.get(id) === connection &&
          connection.status === "connected"
        ) {
          this.onConnectionsRefreshed?.();
        }
      });
      this.connections.set(id, connection);
      return connection;
    }
  }

  /**
   * Consumers outside backend/context/mcp/ see only the narrow adapter
   * contract (mcpAdapter.ts), never the SDK client.
   */
  getConnection(id: string): McpServerAdapter | undefined {
    return this.connections.get(id);
  }

  /**
   * All connections as adapters, keyed by server id. This is the
   * discovery entry point for code outside backend/context/mcp/ (e.g.
   * P0.2 capability discovery); the raw `connections` map stays an
   * implementation detail of this directory.
   */
  getAdapters(): ReadonlyMap<string, McpServerAdapter> {
    return this.connections;
  }

  async shutdown() {
    this.abortController.abort();
    this.abortController = new AbortController();
    const connections = Array.from(this.connections.values());
    this.connections.clear();
    await Promise.allSettled(
      connections.map((connection) => connection.disconnect()),
    );
  }

  setConnections(
    servers: InternalMcpOptions[],
    forceRefresh: boolean,
    extras?: MCPExtras,
  ) {
    let refresh = false;

    // Remove any connections that are no longer in config
    Array.from(this.connections.entries()).forEach(([id, connection]) => {
      if (
        !servers.find(
          // Refresh the connection if TransportOptions changed
          (s) =>
            s.id === id && this.compareTransportOptions(connection.options, s),
        )
      ) {
        refresh = true;
        void connection.disconnect().catch((error) => {
          console.error(`Error disconnecting removed MCP server ${id}`, error);
        });
        this.connections.delete(id);
      }
    });

    // Add any connections that are not yet in manager
    servers.forEach((server) => {
      if (this.connections.has(server.id)) {
        const conn = this.connections.get(server.id);
        if (conn) {
          // We need to update it. Some attributes may have changed, such as name, faviconUrl, etc.
          conn.options = server;
          conn.extras = extras;
        }
      } else {
        refresh = true;
        this.createConnection(server.id, server, extras);
      }
    });

    // Apply persisted enable/disable choices. Disabled connections stay
    // in the map (so the manager GUI can list and re-enable them) but
    // connectClient() refuses to start them.
    const disabled = new Set(readDisabledMcpServers());
    for (const [id, connection] of this.connections) {
      if (disabled.has(id) && connection.status !== "disabled") {
        void connection.disconnect(true).catch((error) => {
          console.error(`Error disabling MCP server ${id}`, error);
        });
      } else if (!disabled.has(id) && connection.status === "disabled") {
        connection.status = "not-connected";
        refresh = true;
      }
    }

    // NOTE the id is made by stringifying the options
    if (refresh) {
      void this.refreshConnections(forceRefresh);
    }
  }

  private compareTransportOptions(
    a: InternalMcpOptions,
    b: InternalMcpOptions,
  ): boolean {
    if (a.type !== b.type || a.timeout !== b.timeout) {
      return false;
    }
    if ("command" in a && "command" in b) {
      return (
        a.command === b.command &&
        JSON.stringify(a.args ?? []) === JSON.stringify(b.args ?? []) &&
        a.cwd === b.cwd &&
        JSON.stringify(a.agentPlugin ?? null) ===
          JSON.stringify(b.agentPlugin ?? null) &&
        this.compareEnv(a.env, b.env)
      );
    } else if ("url" in a && "url" in b) {
      return (
        a.url === b.url &&
        ("apiKey" in a ? a.apiKey : undefined) ===
          ("apiKey" in b ? b.apiKey : undefined) &&
        JSON.stringify(
          "requestOptions" in a ? (a.requestOptions ?? {}) : {},
        ) ===
          JSON.stringify(
            "requestOptions" in b ? (b.requestOptions ?? {}) : {},
          ) &&
        JSON.stringify(a.agentPlugin ?? null) ===
          JSON.stringify(b.agentPlugin ?? null)
      );
    }
    return false;
  }

  private compareEnv(
    aEnv: Record<string, string> | undefined,
    bEnv: Record<string, string> | undefined,
  ): boolean {
    const a = aEnv ?? {};
    const b = bEnv ?? {};
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);

    return (
      aKeys.length === bKeys.length && aKeys.every((key) => a[key] === b[key])
    );
  }

  async refreshConnection(serverId: string) {
    const connection = this.connections.get(serverId);
    if (!connection) {
      throw new Error(`MCP Connection ${serverId} not found`);
    }
    const { signal } = this.abortController;
    await connection.connectClient(true, signal);
    if (
      !signal.aborted &&
      !connection.abortController.signal.aborted &&
      this.connections.get(serverId) === connection
    ) {
      this.onConnectionsRefreshed?.();
    }
  }

  /**
   * Reconnect enabled servers whose definition references a secret that
   * just rotated or was removed. Headers and env are resolved only at
   * connect time, so without this an existing connection would keep
   * using the old value until an unrelated restart.
   */
  async refreshConnectionsForSecret(name: string, changed = true) {
    // Main re-injects referenced secrets before MCP lifecycle
    // messages, including every Settings listServers. Reconnecting
    // on an unchanged value flaps status Connecting / Not
    // connected in a loop: reconnect, config reload, re-list,
    // re-inject. Only a real rotation or removal reconnects.
    if (!changed) return [];
    const references = [
      `\${{ secrets.${name} }}`,
      `\${{secrets.${name}}}`,
      `\${${name}}`,
    ];
    const ids = Array.from(this.connections.entries())
      .filter(
        ([, connection]) =>
          connection.status !== "disabled" &&
          references.some((reference) =>
            JSON.stringify(connection.options).includes(reference),
          ),
      )
      .map(([id]) => id);
    await Promise.all(ids.map((id) => this.refreshConnection(id)));
    return ids;
  }

  async refreshConnections(force: boolean) {
    this.abortController.abort();
    this.abortController = new AbortController();
    const { signal } = this.abortController;
    await Promise.race([
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          resolve(undefined);
        });
      }),
      (async () => {
        await Promise.all(
          Array.from(this.connections.values()).map(async (connection) => {
            if (!force && connection.status === "error") return;
            await connection.connectClient(force, signal);
          }),
        );
        if (!signal.aborted) {
          this.onConnectionsRefreshed?.();
        }
      })(),
    ]);
  }

  getStatuses(): MCPServerStatus[] {
    return Array.from(this.connections.values()).map((connection) => {
      const status = connection.getStatus();
      if (status.status === "connected") {
        // Cache the catalog for discovery after a later disconnect.
        // The cache is pinned to the definition fingerprint, so a
        // changed definition invalidates it (see mcpDiscovery.ts).
        try {
          mcpToolCatalogCache.remember(
            status.id,
            mcpServerFingerprint(connection.options),
            status.tools,
          );
        } catch {
          // Discovery cache is best effort; status stays authoritative.
        }
      }
      return status;
    });
  }

  setStatus(serverId: string, status: MCPServerStatus["status"]) {
    this.connections.get(serverId)!.status = status;
  }

  async getPrompt(
    serverName: string,
    promptName: string,
    args: Record<string, string> = {},
  ): Promise<McpPromptResult> {
    const connection = this.connections.get(serverName);
    if (!connection) {
      throw new Error(
        `Error getting prompt: MCP Connection ${serverName} not found`,
      );
    }
    return await connection.getPrompt(promptName, args);
  }
}
