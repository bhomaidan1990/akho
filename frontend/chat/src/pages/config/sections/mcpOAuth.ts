/**
 * Which OAuth action a protected MCP server offers, shared by the MCP
 * manager and the Tools tab so the two surfaces cannot drift (slice
 * 3B). Tokens are keyed by server URL in core (MCPOauth.ts), so a
 * rename keeps them and a URL change does not transfer them.
 */
export type McpOAuthAction =
  "authenticate" | "authenticating" | "remove-authentication" | undefined;

export function mcpOAuthAction(server: {
  isProtectedResource: boolean;
  status: string;
  url?: string;
}): McpOAuthAction {
  if (!server.isProtectedResource || !server.url) {
    return undefined;
  }
  // An untrusted workspace server is not running; trust comes first.
  // (Manager-only status; the Tools tab never sees it.)
  if (server.status === "untrusted") {
    return undefined;
  }
  if (server.status === "authenticating") {
    return "authenticating";
  }
  if (server.status === "error") {
    return "authenticate";
  }
  // Connected (or idle with stored tokens): offer logout/removal.
  // This preserves the Tools tab's pre-3B behavior exactly.
  return "remove-authentication";
}
