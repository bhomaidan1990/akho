import type {
  InternalMcpOptions,
  MCPConnectionStatus,
  MCPPrompt,
  MCPResource,
  MCPResourceTemplate,
  MCPServerStatus,
  MCPTool,
} from "../..";

/**
 * Narrow MCP adapter boundary (P0.5, PR #62).
 *
 * This module is the only contract code outside `backend/context/mcp/` may
 * depend on to talk to an MCP server. It deliberately imports no
 * `@modelcontextprotocol/*` package: the SDK client, transports, OAuth
 * provider, secret resolution, workspace trust, fingerprinting, and
 * disabled-server persistence all stay behind it in `MCPConnection`,
 * `MCPOauth`, `workspaceTrust`, `mcpFingerprint`, `resolveMcpSecrets`,
 * and `mcpDisabledStore`. A future SDK v2 migration
 * (`@modelcontextprotocol/client`) should therefore be confined to
 * those implementation files; consumers (#63 protocol features, #64
 * tool discovery/context) program against `McpServerAdapter` only.
 *
 * The adapter is not a security boundary and grants nothing:
 * - Workspace servers reach a connection only after the existing
 *   trust filter (`filterUntrustedWorkspaceServers`) admits them.
 * - `callTool` performs no authorization. Callers must route through
 *   Continue's existing tool permission path first (see
 *   `backend/tools/callTool.ts`); discovering a tool in `tools` is not
 *   permission to invoke it.
 * - Configured options keep `${{ secrets.X }}` templates unresolved;
 *   resolution happens inside the implementation at connect time and
 *   resolved values never appear in `getStatus()`.
 *
 * P0.6 (#63) extended this contract deliberately: cursor pagination
 * for every list operation, `list_changed` refresh of the cached
 * lists, `resources/updated` tracking, progress + cancellation for
 * in-flight tool calls, negotiated server/protocol metadata, and
 * OAuth refresh of expired stored tokens. Still no client
 * capabilities are advertised (see below): roots, sampling, and
 * elicitation have no complete secure handler/consent path yet, and
 * `logging/setLevel` is deferred — see `FEATURES.md` in this folder.
 */

/** Identity sent in the MCP `initialize` handshake. Unchanged. */
export const MCP_CLIENT_INFO = {
  name: "continue-client",
  version: "1.0.0",
} as const;

/**
 * Client capabilities advertised during negotiation: none.
 *
 * Continue implements no sampling, roots, elicitation, or other
 * client-side handlers, so it must not advertise them (P0.6 kept this
 * deliberately: no complete secure handler + user-consent path exists
 * for them yet). Add an entry here only together with the handler
 * that implements it.
 */
export const MCP_ADVERTISED_CLIENT_CAPABILITIES: Readonly<
  Record<string, never>
> = Object.freeze({});

/**
 * Declared transport for a server definition. A URL definition with
 * no explicit `type` reports `"streamable-http"`: that is what the
 * implementation tries first, falling back to SSE if the HTTP
 * connection fails (see `MCPConnection.connectClient`).
 */
export type McpTransportKind =
  "stdio" | "sse" | "streamable-http" | "websocket";

export function mcpTransportKind(
  options: InternalMcpOptions,
): McpTransportKind {
  if ("command" in options) {
    return "stdio";
  }
  return options.type ?? "streamable-http";
}

/** One content item of a tool result; `type` discriminates the rest. */
export interface McpToolContentItem {
  type: string;
  [key: string]: unknown;
}

/**
 * Result of `tools/call`, validated by the implementation against the
 * SDK's `CallToolResultSchema` exactly as before the adapter existed.
 */
export interface McpToolCallResult {
  content: McpToolContentItem[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export interface McpPromptMessage {
  role: string;
  content: {
    type: string;
    text?: string;
    _meta?: Record<string, unknown>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** Result of `prompts/get`. */
export interface McpPromptResult {
  description?: string;
  messages: McpPromptMessage[];
  _meta?: Record<string, unknown>;
}

export interface McpResourceContents {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  _meta?: Record<string, unknown>;
}

/** Result of `resources/read`. */
export interface McpReadResourceResult {
  contents: McpResourceContents[];
  _meta?: Record<string, unknown>;
}

/**
 * Negotiated server identity from the `initialize` handshake.
 * `name`/`version` are server-reported (untrusted display strings,
 * length-capped by the implementation); `protocolVersion` is the
 * version the server selected. Never carries secrets, headers, or
 * server instructions.
 */
export interface McpServerInfo {
  name: string;
  version: string;
  protocolVersion?: string;
}

/** One `notifications/progress` update for an in-flight request. */
export interface McpProgress {
  progress: number;
  total?: number;
  message?: string;
}

/** Per-call options for `tools/call`. */
export interface McpCallToolOptions {
  /**
   * Cancels the in-flight call: the implementation forwards this to
   * the SDK, which sends `notifications/cancelled` and rejects the
   * call with an abort error. Cancellation is best-effort — the
   * server may already have executed the tool.
   */
  signal?: AbortSignal;
  /** Receives progress notifications the server sends for this call. */
  onProgress?: (progress: McpProgress) => void;
}

/** Which cached primitive list a `list_changed` refresh replaced. */
export type McpListChangeKind = "tools" | "prompts" | "resources";

/**
 * One MCP server connection, as seen by the rest of Continue.
 *
 * `tools`/`prompts`/`resources`/`resourceTemplates` are the cached
 * lists: fully paginated at connect time and refreshed when the
 * server sends the corresponding `list_changed` notification (only
 * when it advertised that capability). Empty unless
 * `status === "connected"`, and cleared when the server is disabled.
 * They are discovery metadata only: listing never executes anything
 * and never authorizes a call.
 */
export interface McpServerAdapter {
  /** Configured definition, secret templates unresolved. */
  readonly options: InternalMcpOptions;
  readonly status: MCPConnectionStatus;
  readonly errors: readonly string[];
  readonly infos: readonly string[];
  readonly isProtectedResource: boolean;
  readonly tools: readonly MCPTool[];
  readonly prompts: readonly MCPPrompt[];
  readonly resources: readonly MCPResource[];
  readonly resourceTemplates: readonly MCPResourceTemplate[];
  /** Negotiated server identity; undefined until connected. */
  readonly serverInfo: McpServerInfo | undefined;
  /**
   * Connection lifecycle generation (issue 440): increments on each
   * successful connect and each disconnect, so session-loss events
   * can be tied to a reconnect. No session ids, no values.
   */
  readonly connectionGeneration: number;
  /**
   * URIs the server reported via `resources/updated` since connect
   * (bounded, most recent last). Continue does not subscribe to
   * resources, so this only fills for servers that notify anyway;
   * consumers should treat listed contents as stale.
   */
  readonly updatedResourceUris: readonly string[];

  /**
   * Subscribe to cached-list refreshes driven by `list_changed`
   * notifications. Returns an unsubscribe function. Listeners are
   * discovery-only: a refreshed list grants no invocation rights.
   */
  onListChanged(listener: (kind: McpListChangeKind) => void): () => void;

  /** Subscribe to `resources/updated` notifications by URI. */
  onResourceUpdated(listener: (uri: string) => void): () => void;

  /** Serializable status snapshot; contains no SDK client object. */
  getStatus(): MCPServerStatus;

  /**
   * Connect (or, with `forceRefresh`, reconnect) and refresh the
   * cached primitive lists. No-op for a disabled server. Connection
   * failures are reported via `status`/`errors`, not thrown.
   */
  connectClient(
    forceRefresh: boolean,
    externalSignal: AbortSignal,
  ): Promise<void>;

  /**
   * Close the connection. With `disable`, also clear the cached
   * primitive lists and mark the server `"disabled"` so it stops
   * advertising tools/prompts immediately.
   */
  disconnect(disable?: boolean): Promise<void>;

  /**
   * Invoke `tools/call` with the server's configured timeout.
   * Performs no authorization; see the module header.
   */
  callTool(
    name: string,
    args: Record<string, unknown> | undefined,
    options?: McpCallToolOptions,
  ): Promise<McpToolCallResult>;

  /** Fetch `prompts/get` for a discovered prompt. */
  getPrompt(
    name: string,
    args?: Record<string, string>,
  ): Promise<McpPromptResult>;

  /** Fetch `resources/read` with the server's configured timeout. */
  getResource(uri: string): Promise<McpReadResourceResult>;
}
