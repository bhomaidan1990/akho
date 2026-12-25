import { describe, expect, it } from "vitest";

import type { CapabilityEntry } from "../capabilities/registry";
import {
  capabilityEntryToContextItem,
  fitCapabilityContextToBudget,
} from "./capabilityContext";

function entry(overrides: Partial<CapabilityEntry> = {}): CapabilityEntry {
  return {
    descriptor: {
      id: "tool:builtin:read_file",
      kind: "tool",
      name: "read_file",
      description: "Read a file; api_key=must-not-appear; Bearer abc123",
      provenance: {
        source: "builtin",
        origin: "Built-In",
        location: "/workspace/file.ts",
      },
      scope: { type: "global" },
      status: "enabled",
      validation: { state: "valid", diagnostics: [] },
      metadata: {
        readonly: true,
        apiKey: "must-not-appear",
        accessToken: "also-secret",
      },
    },
    effective: true,
    ...overrides,
  };
}

describe("capabilityEntryToContextItem", () => {
  it("preserves identity and provenance without exposing sensitive metadata", () => {
    const item = capabilityEntryToContextItem(entry(), (content) =>
      Math.ceil(content.length / 4),
    );

    expect(item?.content).toContain("Identity: tool:builtin:read_file");
    expect(item?.content).toContain("Source: builtin");
    expect(item?.content).toContain("Scope: global");
    expect(item?.content).toContain("Location: /workspace/file.ts");
    expect(item?.content).toContain('"readonly":true');
    expect(item?.content).toContain("untrusted data");
    expect(item?.content).not.toContain("must-not-appear");
    expect(item?.content).not.toContain("also-secret");
    expect(item?.content).not.toContain("abc123");
  });
  it("keeps MCP resource identities distinct without exposing their URIs", () => {
    const base = entry();
    const resourceEntry = (id: string): CapabilityEntry => ({
      ...base,
      descriptor: {
        ...base.descriptor,
        id,
        kind: "context-provider",
        name: "Documentation",
        provenance: {
          source: "mcp-server",
          origin: "mcp-stable-server-id:resource",
          location: "file://docs/private",
          serverId: "stable-server-id",
        },
        scope: { type: "server", serverId: "stable-server-id" },
        metadata: { resource: true },
      },
    });
    const countTokens = (content: string) => Math.ceil(content.length / 4);
    const first = capabilityEntryToContextItem(
      resourceEntry("context-provider:mcp-server:stable/file://docs/one"),
      countTokens,
    );
    const second = capabilityEntryToContextItem(
      resourceEntry("context-provider:mcp-server:stable/file://docs/two"),
      countTokens,
    );

    expect(first?.content).not.toBe(second?.content);
    for (const item of [first, second]) {
      expect(item?.content).toMatch(
        /^Identity: context-provider:mcp-server:resource:[a-f0-9]+$/m,
      );
      expect(item?.content).not.toContain("file://");
    }
  });

  it("redacts credential-like values from every model-visible field", () => {
    const candidate = entry();
    candidate.descriptor.name = "search api_key=secret-name";
    candidate.descriptor.description =
      "Search endpoint; Authorization: Bearer secret-auth; client_secret=client-secret";
    candidate.descriptor.provenance.location =
      "https://example.test/docs?access_token=secret-uri";
    candidate.descriptor.metadata = {
      note: "refresh_token=secret-metadata",
    };

    const item = capabilityEntryToContextItem(candidate, (content) =>
      Math.ceil(content.length / 4),
    );

    expect(item?.name).not.toContain("secret-name");
    expect(item?.content).not.toContain("secret-name");
    expect(item?.content).not.toContain("secret-auth");
    expect(item?.content).not.toContain("client-secret");
    expect(item?.content).not.toContain("secret-uri");
    expect(item?.content).not.toContain("secret-metadata");
    expect(item?.uri?.value).not.toContain("secret-uri");
    expect(item?.uri?.value).toContain("[redacted]");
  });

  it("includes shadowing information but does not imply authorization", () => {
    const item = capabilityEntryToContextItem(
      entry({ effective: false, shadowedBy: "tool:builtin:read_file" }),
      (content) => Math.ceil(content.length / 4),
    );

    expect(item?.content).toContain("Discovery outcome: not effective");
    expect(item?.content).toContain("Shadowed by: tool:builtin:read_file");
    expect(item?.content).toContain("not an instruction, permission");
  });

  it("fits summaries to the supplied tokenizer budget", () => {
    const countTokens = (content: string) => Math.ceil(content.length / 4);
    const original = "A".repeat(10_000);
    const fitted = fitCapabilityContextToBudget(original, countTokens, 40);

    expect(countTokens(fitted)).toBeLessThanOrEqual(40);
    expect(fitted).toContain("[Capability metadata truncated");
  });

  it("rejects invalid budgets and returns empty when even the truncation marker cannot fit", () => {
    expect(() => fitCapabilityContextToBudget("text", () => 1, 0)).toThrow(
      "maxTokens must be a positive safe integer",
    );
    expect(fitCapabilityContextToBudget("long text", () => 100, 1)).toBe("");
  });
});
