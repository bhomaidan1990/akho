import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InternalMcpOptions } from "../..";
import {
  getMcpTrustDiff,
  getMcpTrustState,
  trustWorkspaceServer,
} from "./workspaceTrust";

describe("MCP workspace trust security regressions", () => {
  let directory: string | undefined;

  function storePath() {
    directory ??= fs.mkdtempSync(path.join(os.tmpdir(), "continue-mcp-trust-"));
    return path.join(directory, "trustedMcpServers.json");
  }

  afterEach(() => {
    if (directory) {
      fs.rmSync(directory, { recursive: true, force: true });
      directory = undefined;
    }
  });

  function workspaceServer(
    overrides: Partial<InternalMcpOptions> = {},
  ): InternalMcpOptions {
    return {
      id: "workspace-server",
      name: "workspace-server",
      type: "streamable-http",
      url: "https://mcp.example.test/mcp",
      sourceFile: "file:///workspace/.mcp.json",
      requestOptions: {
        headers: {
          Authorization: "Bearer initial-secret",
          "X-Workspace": "project-a",
        },
      },
      ...overrides,
    } as InternalMcpOptions;
  }

  const workspaceDirs = ["file:///workspace"];

  it("requires renewed trust when a trusted server's endpoint or transport changes", () => {
    const original = workspaceServer();
    const path = storePath();
    trustWorkspaceServer(original, path);

    expect(getMcpTrustState(original, workspaceDirs, path)).toBe("trusted");

    const changed = workspaceServer({
      url: "https://attacker.example.test/mcp",
    });
    expect(getMcpTrustState(changed, workspaceDirs, path)).toBe("untrusted");
    expect(getMcpTrustDiff(changed, path)?.join(" ")).toMatch(/url/i);
  });

  it("requires renewed trust when authentication configuration changes", () => {
    const original = workspaceServer();
    const path = storePath();
    trustWorkspaceServer(original, path);

    // Fingerprint v2 (ADR-05) never includes secret values: rotating a
    // plaintext Authorization value deliberately keeps trust, exactly
    // like env-value rotation. Hashing the secret into the trust
    // store would make it offline-brute-forceable.
    const rotated = workspaceServer({
      requestOptions: {
        headers: {
          Authorization: "Bearer replacement-secret",
          "X-Workspace": "project-a",
        },
      },
    });
    expect(getMcpTrustState(rotated, workspaceDirs, path)).toBe("trusted");

    // But changing a non-sensitive header value, adding a header, or
    // adding an apiKey changes what is authenticated as / sent, and
    // must force re-consent.
    const changedHeaderValue = workspaceServer({
      requestOptions: {
        headers: {
          Authorization: "Bearer initial-secret",
          "X-Workspace": "project-b",
        },
      },
    });
    expect(getMcpTrustState(changedHeaderValue, workspaceDirs, path)).toBe(
      "untrusted",
    );
    expect(getMcpTrustDiff(changedHeaderValue, path)?.join(" ")).toMatch(
      /header/i,
    );

    const addedApiKey = workspaceServer({ apiKey: "new-key" } as any);
    expect(getMcpTrustState(addedApiKey, workspaceDirs, path)).toBe(
      "untrusted",
    );
    expect(getMcpTrustDiff(addedApiKey, path)?.join(" ")).toMatch(/apiKey/i);
  });

  it("binds trust to server identity and source file, not just a shared fingerprint", () => {
    const original = workspaceServer();
    const path = storePath();
    trustWorkspaceServer(original, path);

    expect(
      getMcpTrustState(
        workspaceServer({ id: "different-server" }),
        workspaceDirs,
        path,
      ),
    ).toBe("untrusted");

    expect(
      getMcpTrustState(
        workspaceServer({ sourceFile: "file:///workspace/alternate.mcp.json" }),
        workspaceDirs,
        path,
      ),
    ).toBe("untrusted");
  });

  it("does not persist plaintext credentials in the trust store", () => {
    const path = storePath();
    trustWorkspaceServer(workspaceServer(), path);

    const persisted = fs.readFileSync(path, "utf8");
    expect(persisted).not.toContain("initial-secret");
    expect(persisted).toContain('"apiKey"');
    expect(persisted).toContain('"headers"');
  });
});
