import { expect, it } from "vitest";
import { mcpFingerprintFields, redactMcpSecrets } from "./mcpFingerprint";

const server = {
  id: "s",
  name: "s",
  command: "npx",
  args: [
    "server",
    "--api-key",
    "literal-arg-secret",
    "--token=assigned-secret",
  ],
  env: { GITHUB_TOKEN: "env-secret-value", DEBUG: "mcp-server" },
  url: "https://example.com/mcp?token=query-secret&page=2",
} as any;

it("keeps literal secrets out of fingerprint fields", () => {
  const fields = mcpFingerprintFields(server);

  expect(JSON.stringify(fields)).not.toMatch(/-secret/);
  expect(fields.args).toEqual([
    "server",
    "--api-key",
    "present",
    "--token=present",
  ]);
  expect(fields.url).toContain("page=2");
});

it("redacts configured secrets from status messages", () => {
  expect(
    redactMcpSecrets(
      "mcp-server failed: env-secret-value literal-arg-secret",
      server,
    ),
  ).toBe("mcp-server failed: [redacted] [redacted]");
});
