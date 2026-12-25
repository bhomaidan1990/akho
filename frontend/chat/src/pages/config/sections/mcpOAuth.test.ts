import { describe, expect, it } from "vitest";
import { mcpOAuthAction } from "./mcpOAuth";

describe("mcpOAuthAction (shared by MCP manager and Tools tab)", () => {
  const base = {
    isProtectedResource: true,
    url: "https://example.com/mcp",
  };

  it("offers authenticate on error, remove when connected/idle", () => {
    expect(mcpOAuthAction({ ...base, status: "error" })).toBe("authenticate");
    expect(mcpOAuthAction({ ...base, status: "connected" })).toBe(
      "remove-authentication",
    );
    expect(mcpOAuthAction({ ...base, status: "not-connected" })).toBe(
      "remove-authentication",
    );
    expect(mcpOAuthAction({ ...base, status: "disabled" })).toBe(
      "remove-authentication",
    );
  });

  it("shows authenticating state and hides OAuth when not applicable", () => {
    expect(mcpOAuthAction({ ...base, status: "authenticating" })).toBe(
      "authenticating",
    );
    // Untrusted workspace server: trust first, no OAuth.
    expect(mcpOAuthAction({ ...base, status: "untrusted" })).toBeUndefined();
    expect(
      mcpOAuthAction({ ...base, isProtectedResource: false, status: "error" }),
    ).toBeUndefined();
    expect(
      mcpOAuthAction({ isProtectedResource: true, status: "error" }),
    ).toBeUndefined();
  });
});
