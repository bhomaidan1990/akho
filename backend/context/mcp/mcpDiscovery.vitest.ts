import { describe, expect, it } from "vitest";
import {
  activationDecisionForState,
  classifyMcpDiscoveryState,
  McpToolCatalogCache,
} from "./mcpDiscovery";

describe("classifyMcpDiscoveryState", () => {
  it("maps every lifecycle status onto a discovery state", () => {
    expect(classifyMcpDiscoveryState({ status: "connected" })).toBe(
      "connected",
    );
    expect(classifyMcpDiscoveryState({ status: "not-connected" })).toBe(
      "disconnected",
    );
    expect(classifyMcpDiscoveryState({ status: "connecting" })).toBe(
      "starting",
    );
    expect(classifyMcpDiscoveryState({ status: "disabled" })).toBe("disabled");
    expect(
      classifyMcpDiscoveryState({ status: "connected", disabled: true }),
    ).toBe("disabled");
    expect(classifyMcpDiscoveryState({ status: "authenticating" })).toBe(
      "needs-oauth",
    );
    expect(classifyMcpDiscoveryState({ status: "untrusted" })).toBe(
      "untrusted",
    );
    expect(
      classifyMcpDiscoveryState({
        status: "untrusted",
        trustDiff: ["command changed"],
      }),
    ).toBe("fingerprint-changed");
    expect(classifyMcpDiscoveryState({ status: "not-configured" })).toBe(
      "not-configured",
    );
  });

  it("classifies connection errors by their existing error text", () => {
    const state = (errors: string[]) =>
      classifyMcpDiscoveryState({ status: "error", errors });
    expect(state(["Server has unresolved secrets: API_KEY."])).toBe(
      "needs-secret",
    );
    expect(state(["Failed to connect. Authentication required."])).toBe(
      "needs-oauth",
    );
    expect(
      state(["Failed to connect. Command or working directory not found."]),
    ).toBe("command-not-found");
    expect(state(["Unsupported transport type: foo"])).toBe(
      "invalid-configuration",
    );
    expect(state(["Failed to connect. Check the URL and retry."])).toBe(
      "connection-error",
    );
  });
});

describe("activationDecisionForState", () => {
  it("covers the activation table without silent enablement", () => {
    const action = (state: Parameters<typeof activationDecisionForState>[0]) =>
      activationDecisionForState(state, "srv").action;
    expect(action("connected")).toBe("execute");
    expect(action("disconnected")).toBe("connect-then-execute");
    expect(action("starting")).toBe("wait-then-execute");
    expect(action("connection-error")).toBe("reconnect-once-then-execute");
    expect(action("disabled")).toBe("ask-user");
    expect(action("untrusted")).toBe("trust-flow");
    expect(action("fingerprint-changed")).toBe("trust-flow");
    expect(action("needs-oauth")).toBe("setup-flow");
    expect(action("needs-secret")).toBe("setup-flow");
    expect(action("invalid-configuration")).toBe("ask-user");
    expect(action("command-not-found")).toBe("ask-user");
    expect(action("not-configured")).toBe("not-configured");
    expect(activationDecisionForState("disabled", "srv").reason).toContain(
      "never be enabled silently",
    );
    expect(activationDecisionForState("connected", "srv").usableNow).toBe(true);
    expect(activationDecisionForState("disconnected", "srv").usableNow).toBe(
      false,
    );
  });
});

describe("McpToolCatalogCache", () => {
  const tool = {
    name: "read_file",
    description: "x".repeat(500),
    inputSchema: {
      type: "object" as const,
      required: ["path"],
      properties: {
        path: { type: "string", default: "secret-like-value" },
      },
    },
  };

  it("returns cached tools with age and caps descriptions", () => {
    const cache = new McpToolCatalogCache();
    cache.remember("srv", "fp-1", [tool as any], 1000);
    const hit = cache.lookup("srv", "fp-1", 61000);
    expect(hit?.ageMs).toBe(60000);
    expect(hit?.tools[0].name).toBe("read_file");
    expect(hit?.tools[0].description.length).toBeLessThanOrEqual(200);
    expect(JSON.stringify(hit)).not.toContain("secret-like-value");
  });

  it("invalidates the catalog when the fingerprint changes", () => {
    const cache = new McpToolCatalogCache();
    cache.remember("srv", "fp-1", [tool as any], 1000);
    expect(cache.lookup("srv", "fp-2", 2000)).toBeUndefined();
    // Evicted, not merely hidden for the new fingerprint.
    expect(cache.lookup("srv", "fp-1", 3000)).toBeUndefined();
  });

  it("has no catalog for a server that never connected", () => {
    const cache = new McpToolCatalogCache();
    expect(cache.lookup("never", "fp-1")).toBeUndefined();
  });
});
