# MCP protocol features (P0.6, PR #63)

Feature coverage added on top of the P0.5 adapter (`ADAPTER.md`).
Everything stays behind `McpServerAdapter`; no SDK types leak to
consumers, and tool invocation still goes through Continue's existing
permission path (`backend/tools/callTool.ts`), so discovery/refresh grants
nothing. Workspace trust, fingerprinting, disabled-server persistence,
secret resolution, and auth precedence (explicit `apiKey` > OAuth
token > configured headers) are unchanged.

## Implemented

- **Cursor pagination** for `tools/list`, `prompts/list`,
  `resources/list`, and `resources/templates/list`, at connect and on
  refresh (`mcpPagination.ts`): follows `nextCursor` in order,
  de-duplicates by name/URI/URI-template (first occurrence wins),
  fails closed on repeated cursors, >100 pages, or >10,000 items.
  A pagination failure surfaces through the existing connection
  error path; lists are never silently truncated.
- **`list_changed` notifications** (`tools`/`prompts`/`resources`):
  handlers register only when the server advertises the matching
  `listChanged` capability (SDK-gated), debounced 250 ms, coalesced
  while a refresh is in flight, and refreshed through the paginated
  helpers (the SDK's built-in auto-refresh reads a single page, so it
  stays off). `resources/list_changed` also refreshes templates.
  A failed refresh keeps the previous cache and records one error
  per kind. Consumers subscribe via `adapter.onListChanged(...)`.
  Notifications arriving during the initial listing are flushed
  after connect instead of being dropped.
- **`resources/updated`**: tracked on the adapter
  (`updatedResourceUris`, bounded to the 256 most recent URIs) and
  pushed to `adapter.onResourceUpdated(...)` listeners. Continue
  does not send `resources/subscribe` (no consumer needs live
  contents yet), so this only records notifications a server sends
  anyway; listed contents for those URIs should be treated as stale.
- **Progress + cancellation for `tools/call`**:
  `callTool(name, args, { signal, onProgress })`. The signal is
  forwarded to the SDK, which sends `notifications/cancelled` and
  rejects the call; disconnecting also cancels in-flight calls.
  Cancellation is best-effort — the server may already have executed
  the tool. Progress notifications are mapped to
  `{ progress, total?, message? }` (message capped). The configured
  per-server timeout still bounds the call; progress does not reset
  it. Wiring a GUI cancel button/progress display into the chat tool
  path is follow-up work — the adapter contract is ready for it.
- **Negotiated metadata**: `adapter.serverInfo` and
  `MCPServerStatus.serverInfo` carry the server-reported
  name/version (length-capped, untrusted display strings) and the
  protocol version the server selected during `initialize`
  (captured via the transport's `setProtocolVersion` hook, so it
  works for stdio too). Server instructions are not surfaced, and no
  secrets/headers/tokens ever enter status.
- **OAuth refresh**: stored tokens now record their save time
  (`tokensObtainedAt`). At connect, an expired (or legacy
  unknown-expiry) access token with a refresh token is refreshed
  non-interactively — RFC 9728 discovery + `refreshAuthorization`,
  resource indicator preserved, refresh token never posted to a
  different authorization server than its issuer, 15 s bound. A
  failed refresh falls back to the stored token, so connect surfaces
  the usual 401/re-auth state; the browser flow is never started
  implicitly. When an explicit `apiKey` is configured it outranks
  OAuth, so no refresh round trip is spent. Tokens without
  `expires_in` or a refresh token behave exactly as before.

## Deliberately not implemented / not advertised

Client capabilities remain `{}` (`MCP_ADVERTISED_CLIENT_CAPABILITIES`):

- **Roots**: no handler. Advertising workspace roots needs a
  consent/scoping decision (which folders, per-server or global)
  that has not been made; sending paths to arbitrary servers by
  default would be a privacy regression.
- **Sampling**: no handler. It would let servers spend the user's
  model quota and inject prompts; it needs per-server consent, model
  selection, and cost controls in the GUI first.
- **Elicitation**: no handler. It needs a GUI form/URL consent flow
  with phishing-resistant presentation; a headless auto-response
  would be unsafe.
- **`logging/setLevel`**: deferred. There is no per-server log
  surface in the GUI to route `notifications/message` to, and
  forwarding server-controlled log payloads into core logs risks
  log injection/secret echo. Revisit with a bounded, redacted
  per-server log view; until then the level is never set and
  unsolicited log notifications are ignored by the SDK.
- **Tasks / completion / subscribe**: unchanged from the P0.5 audit;
  no consumer yet.

Each of these may only be advertised together with its handler and
tests, per the adapter contract.
