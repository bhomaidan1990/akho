# MCP adapter boundary and compatibility audit (P0.5, PR #62)

Audit of `core/context/mcp/` against `devel` at `b9f455aaf` (rebased and
re-reviewed on `22ddeccbf`, incl. P0.2 discovery consuming
`getAdapters()`), plus the
narrow adapter introduced by this PR. Scope is audit + boundary only:
no protocol features were added (#63), no tool authorization changed
(#64 integrates discovery/context on top of this contract).

## The adapter contract

`mcpAdapter.ts` is the only MCP contract code outside
`core/context/mcp/` may depend on. It imports no
`@modelcontextprotocol/*` package.

```ts
interface McpServerAdapter {
  readonly options: InternalMcpOptions; // secret templates unresolved
  readonly status: MCPConnectionStatus;
  readonly errors: readonly string[];
  readonly infos: readonly string[];
  readonly isProtectedResource: boolean;
  readonly tools: readonly MCPTool[]; // connect-time snapshot
  readonly prompts: readonly MCPPrompt[];
  readonly resources: readonly MCPResource[];
  readonly resourceTemplates: readonly MCPResourceTemplate[];
  getStatus(): MCPServerStatus; // serializable, no SDK client
  connectClient(forceRefresh: boolean, signal: AbortSignal): Promise<void>;
  disconnect(disable?: boolean): Promise<void>;
  callTool(
    name: string,
    args: Record<string, unknown> | undefined,
  ): Promise<McpToolCallResult>;
  getPrompt(
    name: string,
    args?: Record<string, string>,
  ): Promise<McpPromptResult>;
  getResource(uri: string): Promise<McpReadResourceResult>;
}
```

Plus `MCP_CLIENT_INFO`, `MCP_ADVERTISED_CLIENT_CAPABILITIES` (empty,
frozen), `McpTransportKind`, and `mcpTransportKind(options)`.

`MCPConnection` implements it; its SDK `Client` and transport are now
private. `MCPManagerSingleton.getConnection()` returns
`McpServerAdapter | undefined` and `getStatuses()` returns plain
`MCPServerStatus[]` (previously each status carried the raw SDK
`client`, which the sole consumer stripped before serialization —
serialized output is unchanged). `core/tools/callTool.ts` and
`core/commands/slash/mcpSlashCommand.ts` no longer import the SDK.
Contract tests: `mcpAdapter.vitest.ts`.

The adapter grants nothing. Workspace trust filtering happens before
a connection exists, `callTool` performs no authorization (callers
route through the existing tool permission path first), and secret
templates in `options` stay unresolved outside the implementation.

## Supported / unsupported matrix (audited, unchanged by this PR)

| Area               | Supported                                                                                                                                                                                                                                                                                                   | Not supported / gaps                                                                                                                                                                                                                                                         |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transports         | stdio (`command` present); Streamable HTTP (`type: "streamable-http"`); SSE (`type: "sse"`); WebSocket (`type: "websocket"`, explicit only); untyped URL tries Streamable HTTP then falls back to SSE                                                                                                       | No other transports; unknown explicit `type` errors at connect                                                                                                                                                                                                               |
| Negotiation        | SDK `initialize` handshake; client info `continue-client`/`1.0.0`; server capabilities gate which primitives are listed                                                                                                                                                                                     | Advertised client capabilities are `{}` — accurate, since no client handlers exist. Server version/instructions/protocol version are not surfaced anywhere                                                                                                                   |
| Tools              | `tools/list` at connect (cached), `tools/call` with `CallToolResultSchema` validation and per-server `timeout` (default connect timeout 20s)                                                                                                                                                                | Pagination: only the first `listTools` page is read, `nextCursor` ignored (same for prompts/resources/templates). No `tools/list_changed` handling; list refreshes only on reconnect                                                                                         |
| Resources          | `resources/list`, `resources/templates/list` at connect; `resources/read` via `getResource` (text used by context provider / MCP UI resource)                                                                                                                                                               | No subscribe/unsubscribe, no `resources/updated` or `list_changed` notifications, blob contents unsupported by consumers                                                                                                                                                     |
| Prompts            | `prompts/list` at connect; `prompts/get` via `getPrompt` (slash commands fetch with empty args)                                                                                                                                                                                                             | Prompt argument completion (`completion/complete`) not implemented; arguments not collected in GUI flow                                                                                                                                                                      |
| Client primitives  | —                                                                                                                                                                                                                                                                                                           | Sampling, roots, elicitation: no handlers, correctly not advertised                                                                                                                                                                                                          |
| Utilities          | Connection timeout + abort; stdio stderr tail (16KB cap, 8KB in status)                                                                                                                                                                                                                                     | No progress notifications, no cancellation of in-flight `tools/call` (timeout only), no logging (`logging/setLevel`) handler, no ping                                                                                                                                        |
| Tasks / extensions | MCP Apps UI resource (`_meta.ui.resourceUri`) read after tool call via ext-apps types                                                                                                                                                                                                                       | Tasks primitive not implemented; MCP Skills extension not implemented                                                                                                                                                                                                        |
| Auth               | Static `apiKey`/headers (secret-ref aware); OAuth authorization-code + PKCE via SDK `auth()` (`performAuth`, localhost:3000 redirect or IDE external URI, state-mapped callbacks, concurrent flows); stored access token attached at connect for non-WebSocket URL servers; 401 marks `isProtectedResource` | Connect path does **not** refresh tokens: `getOauthToken` returns the stored access token as-is, so an expired token fails with 401 until the user re-authenticates. No OAuth for WebSocket/stdio. Tokens stored in `GlobalContext` (`mcpOauthStorage`), not the OS keychain |
| Config sources     | Continue YAML `mcpServers`; JSON in `~/.continue/mcpServers/` and workspace `.continue/mcpServers/`; workspace `.mcp.json` and `.cursor/mcp.json`; Claude Code-like (`mcpServers` + per-project) and Claude Desktop-like JSON shapes; single-server JSON; JSONC comments                                    | Duplicate names across JSON files de-duplicated by name (first wins, order-dependent). JSON `type` accepts only `stdio`/`sse`/`http` (no websocket in JSON schema)                                                                                                           |

## Security invariants preserved (untouched by this PR)

- **Fingerprint v2** (`mcpFingerprint.ts`, `mcp-fp-v2`): SHA-256 over
  command/args/cwd/url/env key _names_/transport/header
  names+non-sensitive values/apiKey presence-or-secret-ref. Secret
  values never enter it; golden fixtures pin canonicalization.
  `mcp-fp-v1` entries are diffed but never trusted.
- **Workspace trust** (`workspaceTrust.ts`): workspace-defined
  servers are dropped by `filterUntrustedWorkspaceServers` on both
  config-load paths until explicitly trusted; trust is pinned to
  fingerprint + server id + source file; definition changes force
  re-consent with a field diff; corrupt store fails closed; legacy
  v1 hashes migrate. Global/config servers need no trust.
- **Disabled state** (`mcpDisabledStore.ts`): persisted by server id
  in `~/.continue/mcpDisabledServers.json` (0600), applied in
  `setConnections` before refresh; disabled connections refuse to
  connect and advertise no tools/prompts.
- **Secrets** (`resolveMcpSecrets.ts`): `${{ secrets.X }}` in
  env/args/headers/apiKey resolved at connect time from
  `~/.continue/.env` then process env (never workspace `.env`);
  unresolved names are reported by name only. Resolved values never
  land in status/GUI/logs. Stdio child env is allowlisted
  (HOME/USER/…/PATH + configured env), not the full process env.
- **OAuth** (`MCPOauth.ts`): token kept separate from configured
  headers so removing auth cannot leave stale credentials; explicit
  `apiKey` wins over OAuth token.
- **Tool authorization**: unchanged. MCP tools still execute only
  through `core/tools/callTool.ts` and its existing permission path;
  annotations are advisory (`readOnlyHint` only opts into Plan mode).

## SDK version and v2 decision

Current: `@modelcontextprotocol/sdk` `^1.32.2` in `core/package.json`
(plus `@modelcontextprotocol/ext-apps` `^1.7.5` in core/gui). After
this PR, SDK imports in core are confined to `MCPConnection.ts` and
`MCPOauth.ts`, with two type-only leaks outside the boundary:
`TextResourceContents` in `core/index.d.ts` (`McpUiResourceContents`)
and OAuth storage types in `core/util/GlobalContext.ts`.

**Decision: do not migrate in this PR; schedule a dedicated SDK v2
PR.** Evidence (checked 2026-12-15): v2 is the stable line as split
packages `@modelcontextprotocol/client` / `@modelcontextprotocol/server`
implementing the 2026-07-28 spec, replacing the single v1 package;
v1 is maintenance-only, so migration should not be deferred
indefinitely. It is nevertheless a dependency + protocol change, not
an adapter change: it needs its own PR with lockfile review,
ext-apps compatibility check, OAuth provider interface review, and
protocol-level regression tests. Prerequisites already hold here
(zod `^4.6.7`, Node `>=22.14.0`). The adapter boundary is the seam
that keeps that PR confined to the implementation files above;
consumers (#63/#64) must not import the SDK directly or the seam is
lost. Reference: https://ts.sdk.modelcontextprotocol.io/v2/api/@modelcontextprotocol/client/

## Gaps handed to #63 / #64

- #63 (done, see `FEATURES.md`): pagination cursors for all list
  calls; `list_changed` refresh + `resources/updated` tracking;
  progress/cancellation for `tools/call`; OAuth refresh of expired
  tokens on connect; negotiated protocol version/server info
  surfaced; sampling/roots/elicitation/logging deliberately kept
  unadvertised/deferred with rationale. Still open: SDK v2 migration
  PR, GUI wiring for progress/cancel and server info.
- #64: consume `McpServerAdapter` + `mcpTransportKind` for tool
  discovery metadata; do not reach for `MCPConnection` internals or
  SDK types; keep discovery separate from the existing authorized
  invocation path.
- Known pre-existing quirks (not fixed here): prompt content fetched
  eagerly at config load with empty args; JSON config de-duplication
  is name-only; dead `constructMcpSlashCommand` removed in review.
