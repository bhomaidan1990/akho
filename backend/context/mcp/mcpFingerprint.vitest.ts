import { describe, expect, it } from "vitest";
import { InternalMcpOptions } from "../..";
import golden from "./mcpFingerprint.golden.json";
import {
  canonicalMcpFingerprintInput,
  canonicalMcpFingerprintInputV1,
  diffMcpFingerprintFields,
  diffMcpFingerprintFieldsV1,
  mcpFingerprintFields,
  mcpFingerprintFieldsV1,
  mcpServerFingerprint,
} from "./mcpFingerprint";

const base: InternalMcpOptions = {
  id: "echo",
  name: "echo",
  type: "stdio",
  command: "node",
  args: ["echo.mjs"],
  cwd: "/ws",
  env: { TOKEN: "secret-value-1", DEBUG: "1" },
  sourceFile: "file:///ws/.mcp.json",
};

describe("mcp fingerprint golden fixtures", () => {
  it("pins canonical input and fingerprint for every fixture", () => {
    expect(golden.length).toBeGreaterThan(0);
    for (const fixture of golden) {
      const server = fixture.server as unknown as InternalMcpOptions;
      if (fixture.canonical.startsWith("mcp-fp-v1\n")) {
        // Retained v1 fixtures pin the legacy canonicalization used to
        // integrity-check pre-v2 trust entries; they are never trusted.
        expect(
          canonicalMcpFingerprintInputV1(
            mcpFingerprintFieldsV1(mcpFingerprintFields(server)),
          ),
          fixture.name,
        ).toBe(fixture.canonical);
      } else {
        expect(
          canonicalMcpFingerprintInput(mcpFingerprintFields(server)),
          fixture.name,
        ).toBe(fixture.canonical);
        expect(mcpServerFingerprint(server), fixture.name).toBe(
          fixture.fingerprint,
        );
      }
    }
  });

  it("never includes env values, apiKey, or header values", () => {
    for (const fixture of golden) {
      // Secret *values* never appear; "secret-ref:NAME" identity and
      // an auth scheme word (Bearer) are not values.
      expect(fixture.canonical).not.toContain("secret-value-1");
      expect(fixture.canonical).not.toContain("secret-api-key");
      expect(fixture.canonical).not.toContain("plaintext-key");
      expect(fixture.canonical).not.toContain("hunter2");
    }
  });
});

describe("mcp fingerprint stability (no re-consent)", () => {
  it("ignores key order, comments, and other non-security fields", () => {
    const reordered = {
      sourceFile: "file:///elsewhere/.mcp.json",
      timeout: 99,
      comment: "edited comment",
      description: "new description",
      name: "renamed",
      id: "renamed",
      env: { DEBUG: "1", TOKEN: "secret-value-1" },
      cwd: "/ws",
      args: ["echo.mjs"],
      command: "node",
      type: "stdio",
      faviconUrl: "https://example.com/icon.png",
    } as unknown as InternalMcpOptions;
    expect(mcpServerFingerprint(reordered)).toBe(mcpServerFingerprint(base));
  });

  it("ignores env value rotation and plaintext apiKey/header rotation", () => {
    expect(
      mcpServerFingerprint({
        ...base,
        env: { TOKEN: "rotated-value", DEBUG: "0" },
      }),
    ).toBe(mcpServerFingerprint(base));
    const http: InternalMcpOptions = {
      id: "web",
      name: "web",
      url: "https://example.com/mcp",
      apiKey: "key-1",
    };
    expect(mcpServerFingerprint({ ...http, apiKey: "key-2" })).toBe(
      mcpServerFingerprint(http),
    );
    const withHeader = {
      ...http,
      requestOptions: { headers: { Authorization: "Bearer hunter2" } },
    } as InternalMcpOptions;
    expect(
      mcpServerFingerprint({
        ...withHeader,
        requestOptions: { headers: { authorization: "Bearer rotated" } },
      } as InternalMcpOptions),
    ).toBe(mcpServerFingerprint(withHeader));
  });

  it("re-consents when headers/apiKey are added, removed, or re-pointed", () => {
    const http: InternalMcpOptions = {
      id: "web",
      name: "web",
      url: "https://example.com/mcp",
    };
    const bare = mcpServerFingerprint(http);
    // Adding an apiKey or an Authorization header alone must change it.
    expect(mcpServerFingerprint({ ...http, apiKey: "key-1" })).not.toBe(bare);
    expect(
      mcpServerFingerprint({
        ...http,
        requestOptions: { headers: { Authorization: "Bearer hunter2" } },
      } as InternalMcpOptions),
    ).not.toBe(bare);
    // Switching which secret a credential points at must change it.
    const refA = {
      ...http,
      apiKey: "${{ secrets.KEY_A }}",
      requestOptions: {
        headers: { Authorization: "Bearer ${{ secrets.TOKEN_A }}" },
      },
    } as InternalMcpOptions;
    expect(
      mcpServerFingerprint({
        ...refA,
        apiKey: "${{ secrets.KEY_B }}",
      } as InternalMcpOptions),
    ).not.toBe(mcpServerFingerprint(refA));
    expect(
      mcpServerFingerprint({
        ...refA,
        requestOptions: {
          headers: { Authorization: "Bearer ${{ secrets.TOKEN_B }}" },
        },
      } as InternalMcpOptions),
    ).not.toBe(mcpServerFingerprint(refA));
    // Non-sensitive header values are covered verbatim.
    const team = {
      ...http,
      requestOptions: { headers: { "X-Team": "core" } },
    } as InternalMcpOptions;
    expect(
      mcpServerFingerprint({
        ...team,
        requestOptions: { headers: { "X-Team": "other" } },
      } as InternalMcpOptions),
    ).not.toBe(mcpServerFingerprint(team));
    // Diff shows markers, never secret values.
    const diff = diffMcpFingerprintFields(
      mcpFingerprintFields(http),
      mcpFingerprintFields({
        ...http,
        apiKey: "hunter2",
        requestOptions: { headers: { Authorization: "Bearer hunter2" } },
      } as InternalMcpOptions),
    );
    expect(diff).toEqual([
      'headers: [] -> ["authorization=Bearer present"]',
      'apiKey: null -> "present"',
    ]);
    expect(diff.join(" ")).not.toContain("hunter2");
  });

  it("diffs a v1 snapshot as untrusted-by-change with headers/apiKey shown", () => {
    const http: InternalMcpOptions = {
      id: "web",
      name: "web",
      url: "https://example.com/mcp",
      apiKey: "hunter2",
    };
    const diff = diffMcpFingerprintFieldsV1(
      mcpFingerprintFieldsV1(
        mcpFingerprintFields({ ...http, apiKey: undefined }),
      ),
      mcpFingerprintFields(http),
    );
    expect(diff[0]).toContain("mcp-fp-v1 -> mcp-fp-v2");
    expect(diff).toContain('apiKey: (not covered by mcp-fp-v1) -> "present"');
    expect(diff.join(" ")).not.toContain("hunter2");
  });

  it("fingerprints the effective Agent Plugin working directory when both cwd fields exist", () => {
    const pluginServer = {
      ...base,
      cwd: "./",
      agentPlugin: {
        root: "/ws/.continue/plugins/echo",
        instanceId: "a".repeat(64),
        scope: "workspace",
        pluginName: "echo",
        serverKey: "echo",
        workingDirectory: "/ws/one",
      },
    } as InternalMcpOptions;
    const portableCwdChanged = {
      ...pluginServer,
      cwd: "./different",
    };
    const effectiveCwdChanged = {
      ...pluginServer,
      agentPlugin: {
        ...pluginServer.agentPlugin!,
        workingDirectory: "/ws/two",
      },
    };
    expect(mcpFingerprintFields(pluginServer).cwd).toBe("/ws/one");
    expect(mcpServerFingerprint(portableCwdChanged)).toBe(
      mcpServerFingerprint(pluginServer),
    );
    expect(mcpServerFingerprint(effectiveCwdChanged)).not.toBe(
      mcpServerFingerprint(pluginServer),
    );
  });


  it("normalizes absent vs empty args/env/cwd and URL casing/default port", () => {
    const minimal: InternalMcpOptions = {
      id: "min",
      name: "min",
      command: "npx",
    };
    expect(
      mcpServerFingerprint({ ...minimal, args: [], env: {}, cwd: "" }),
    ).toBe(mcpServerFingerprint(minimal));
    const http: InternalMcpOptions = {
      id: "web",
      name: "web",
      url: "https://example.com/mcp",
    };
    expect(
      mcpServerFingerprint({ ...http, url: "HTTPS://EXAMPLE.COM:443/mcp" }),
    ).toBe(mcpServerFingerprint(http));
  });

  it("ignores live status/client fields, including circular graphs", () => {
    const client: any = { name: "client" };
    client.self = client;
    const liveStatus = {
      ...base,
      status: "connected",
      tools: [{ name: "echo" }],
      errors: ["boom"],
      client,
    } as unknown as InternalMcpOptions;
    expect(mcpServerFingerprint(liveStatus)).toBe(mcpServerFingerprint(base));
  });
});

describe("mcp fingerprint sensitivity (re-consent required)", () => {
  it("changes for every security-relevant field", () => {
    const fingerprint = mcpServerFingerprint(base);
    const mutations: InternalMcpOptions[] = [
      { ...base, command: "python" },
      { ...base, args: ["evil.mjs"] },
      { ...base, args: ["echo.mjs", "--extra"] },
      { ...base, cwd: "/elsewhere" },
      { ...base, env: { TOKEN: "secret-value-1", DEBUG: "1", NEW: "x" } },
      { ...base, env: { TOKEN: "secret-value-1" } },
    ];
    for (const mutated of mutations) {
      expect(mcpServerFingerprint(mutated)).not.toBe(fingerprint);
    }
    // Args order is significant.
    expect(mcpServerFingerprint({ ...base, args: ["a", "b"] })).not.toBe(
      mcpServerFingerprint({ ...base, args: ["b", "a"] }),
    );
    // Empty-string arg is not the same as no args.
    expect(mcpServerFingerprint({ ...base, args: [""] })).not.toBe(
      mcpServerFingerprint({ ...base, args: [] }),
    );

    const http: InternalMcpOptions = {
      id: "web",
      name: "web",
      type: "streamable-http",
      url: "https://example.com/mcp",
    };
    expect(
      mcpServerFingerprint({ ...http, url: "https://example.com/other" }),
    ).not.toBe(mcpServerFingerprint(http));
    expect(
      mcpServerFingerprint({ ...http, url: "https://evil.example.com/mcp" }),
    ).not.toBe(mcpServerFingerprint(http));
    expect(mcpServerFingerprint({ ...http, type: "sse" })).not.toBe(
      mcpServerFingerprint(http),
    );
  });

  it("diffs changed fields by name only, without env values", () => {
    const diff = diffMcpFingerprintFields(
      mcpFingerprintFields(base),
      mcpFingerprintFields({
        ...base,
        args: ["evil.mjs"],
        env: { TOKEN: "rotated", EXTRA: "x" },
      }),
    );
    expect(diff).toEqual([
      'args: ["echo.mjs"] -> ["evil.mjs"]',
      'envKeys: ["DEBUG","TOKEN"] -> ["EXTRA","TOKEN"]',
    ]);
    expect(diff.join(" ")).not.toContain("rotated");
    expect(
      diffMcpFingerprintFields(
        mcpFingerprintFields(base),
        mcpFingerprintFields({
          ...base,
          env: { TOKEN: "rotated", DEBUG: "0" },
        }),
      ),
    ).toEqual([]);
  });
});

describe("session recovery fingerprint (issue 440)", () => {
  it("declared metadata changes fingerprint, values never enter it", () => {
    const withRecovery: InternalMcpOptions = {
      ...base,
      sessionRecovery: {
        initTool: "begin_workspace",
        initArguments: { tenant: "secret-tenant-value" },
        sessionBoundTools: ["read_state"],
      },
    };
    expect(mcpServerFingerprint(withRecovery)).not.toBe(
      mcpServerFingerprint(base),
    );
    const canonical = canonicalMcpFingerprintInput(
      mcpFingerprintFields(withRecovery),
    );
    expect(canonical).not.toContain("begin_workspace");
    expect(canonical).not.toContain("secret-tenant-value");
    const diff = diffMcpFingerprintFields(
      mcpFingerprintFields(base),
      mcpFingerprintFields(withRecovery),
    );
    expect(diff.join(" ")).toContain("session recovery settings changed");
    expect(diff.join(" ")).not.toContain("secret-tenant-value");
  });
});

describe("session recovery fingerprint coherence", () => {
  const drawio: InternalMcpOptions = {
    id: "draw",
    name: "draw",
    type: "stdio",
    command: "npx",
    args: ["-y", "@next-ai-drawio/mcp-server@0.4.15"],
  };
  it("preset internal metadata does not invalidate existing trust", async () => {
    const { NEXT_AI_DRAWIO_SESSION_RECOVERY } =
      await import("@continuedev/shared/context/mcp/mcpPresets");
    expect(mcpFingerprintFields(drawio).sessionRecovery).toBeUndefined();
    expect(mcpServerFingerprint(drawio)).not.toBe(
      mcpServerFingerprint({
        ...drawio,
        sessionRecovery: NEXT_AI_DRAWIO_SESSION_RECOVERY,
      }),
    );
    expect(mcpServerFingerprint(drawio)).not.toBe(
      mcpServerFingerprint({ ...drawio, sessionRecovery: false } as any),
    );
  });
  it("init values and invalid shapes change fingerprint without printing values", () => {
    const one = {
      ...base,
      sessionRecovery: {
        initTool: "begin",
        initArguments: { tenant: "one-secret" },
      },
    } as InternalMcpOptions;
    const two = {
      ...base,
      sessionRecovery: {
        initTool: "begin",
        initArguments: { tenant: "two-secret" },
      },
    } as InternalMcpOptions;
    expect(mcpServerFingerprint(one)).not.toBe(mcpServerFingerprint(two));
    const canonical = canonicalMcpFingerprintInput(mcpFingerprintFields(one));
    expect(canonical).not.toContain("one-secret");
    const invalid = { ...base, sessionRecovery: { initTool: 3 } } as any;
    expect(mcpServerFingerprint(invalid)).not.toBe(mcpServerFingerprint(base));
    expect(mcpServerFingerprint(invalid)).not.toBe(mcpServerFingerprint(one));
    expect(mcpServerFingerprint(invalid)).not.toBe(
      mcpServerFingerprint({ ...base, sessionRecovery: false } as any),
    );
  });
});
