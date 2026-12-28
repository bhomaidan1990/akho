import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FileType, IDE, InternalMcpOptions } from "../..";
import { DurableAuditLog } from "../../audit/durableAuditLog";
import { applyAuditGate } from "@continuedev/shared/tools/permissions/autonomyPolicy";
import {
  decidePermission,
  makeAuditEntry,
  outcomeForPolicy,
} from "@continuedev/shared/tools/permissions/permissionModes";
import { loadJsonMcpConfigs } from "./json/loadJsonMcpConfigs";
import { isMcpServerDisabled } from "./mcpDisabledStore";
import { mcpServerFingerprint } from "./mcpFingerprint";
import { addMcpServers, setMcpServerTrust } from "./mcpManager";
import { MCPManagerSingleton } from "./MCPManagerSingleton";
import {
  filterUntrustedWorkspaceServers,
  getMcpTrustDiff,
  getMcpTrustState,
  getUntrustedWorkspaceServers,
} from "./workspaceTrust";

/**
 * Stream C integration regressions: the seams between modules, exercised
 * through the real on-disk artefacts (.mcp.json, trust store, disabled
 * store, durable audit log) rather than each unit alone.
 * Unit behaviour (fingerprint fields, mode matrix) stays covered by
 * the per-module suites.
 */

let counter = 0;

describe("MCP trust integration (workspace .mcp.json lifecycle)", () => {
  let workspaceDir: string;
  let trustStore: string;
  let disabledStore: string;
  let toasts: string[];
  let toastChoice: string;
  let toastGate: Promise<void> | undefined;
  let baseArg: string;
  let ide: IDE;
  let serverName: string;

  const flushPrompts = async () => {
    // askToTrust is fire-and-forget from the filter; let it settle.
    await vi.waitFor(() => expect(toasts.length).toBeGreaterThan(0));
    await new Promise((resolve) => setImmediate(resolve));
  };

  function writeMcpJson(definition: Record<string, unknown>) {
    fs.writeFileSync(
      path.join(workspaceDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { [serverName]: definition } }, null, 2),
    );
  }

  /** Load exactly as config load does, then apply the trust filter. */
  async function loadAndFilter(): Promise<{
    allowed: InternalMcpOptions[];
    errors: { message: string }[];
    loaded: InternalMcpOptions[];
  }> {
    const { mcpServers, errors: loadErrors } = await loadJsonMcpConfigs(
      ide,
      false,
    );
    expect(loadErrors).toEqual([]);
    const errors: { message: string }[] = [];
    const allowed = await filterUntrustedWorkspaceServers(
      ide,
      mcpServers,
      errors as never,
      trustStore,
    );
    return { allowed, errors, loaded: mcpServers };
  }

  beforeEach(() => {
    counter += 1;
    serverName = `echo-${counter}`;
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-trust-it-"));
    trustStore = path.join(workspaceDir, "trustedMcpServers.json");
    disabledStore = path.join(workspaceDir, "disabledMcpServers.json");
    toasts = [];
    toastChoice = "Not now";
    toastGate = undefined;
    // Unique per test so prompt-suppression state cannot leak across
    // tests (keyed by server identity + source + fingerprint).
    baseArg = `echo-${counter}.mjs`;
    ide = {
      getWorkspaceDirs: async () => [pathToFileURL(workspaceDir).toString()],
      fileExists: async (uri: string) => fs.existsSync(new URL(uri)),
      listDir: async (uri: string) =>
        fs.readdirSync(new URL(uri)).map((name) => {
          const childUri = `${uri.replace(/\/$/, "")}/${name}`;
          const stat = fs.lstatSync(new URL(childUri));
          return [
            name,
            (stat.isSymbolicLink()
              ? 64
              : stat.isDirectory()
                ? 2
                : 1) as FileType,
          ];
        }),
      readFile: async (uri: string) => fs.readFileSync(new URL(uri), "utf8"),
      writeFile: async (uri: string, contents: string) =>
        fs.writeFileSync(new URL(uri), contents),
      removeFile: async (uri: string) => fs.unlinkSync(new URL(uri)),
      showToast: async (_type: string, message: string, ...rest: any[]) => {
        toasts.push(
          [message, ...rest.map((item) => JSON.stringify(item))].join(" "),
        );
        if (toastGate) {
          await toastGate;
        }
        return toastChoice;
      },
    } as unknown as IDE;
    (MCPManagerSingleton as any).instance = undefined;
  });

  afterEach(async () => {
    // Clear the module-global untrusted cache for the next test.
    await filterUntrustedWorkspaceServers(ide, [], [], trustStore);
    (MCPManagerSingleton as any).instance = undefined;
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("does not load a plugin server that duplicates a legacy MCP identity", async () => {
    writeMcpJson({ command: "node", args: [baseArg] });
    const pluginRoot = path.join(
      workspaceDir,
      ".continue",
      "plugins",
      serverName,
    );
    fs.mkdirSync(pluginRoot, { recursive: true });
    fs.writeFileSync(
      path.join(pluginRoot, "plugin.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name: serverName,
      }),
    );
    fs.writeFileSync(
      path.join(pluginRoot, "mcp.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
        mcpServers: {
          [serverName]: {
            type: "stdio",
            command: "node",
            args: ["plugin-server.mjs"],
          },
        },
      }),
    );

    const { mcpServers, errors } = await loadJsonMcpConfigs(ide, false);
    expect(mcpServers).toHaveLength(1);
    expect(mcpServers[0].sourceFile).toContain(".mcp.json");
    expect("args" in mcpServers[0] && mcpServers[0].args).toEqual([baseArg]);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("legacy MCP source");
  });

  it("untrusted workspace .mcp.json server never starts; declining is not re-prompted for the same fingerprint", async () => {
    writeMcpJson({ command: "node", args: [baseArg] });

    const first = await loadAndFilter();
    await flushPrompts();
    expect(first.loaded.map((s) => s.name)).toEqual([serverName]);
    expect(first.allowed).toEqual([]);
    expect(first.errors).toEqual([]);
    expect(getUntrustedWorkspaceServers().map((s) => s.name)).toEqual([
      serverName,
    ]);
    // Never started: no connection was created for it.
    expect(MCPManagerSingleton.getInstance().connections.size).toBe(0);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toContain(
      `This workspace defines ${serverName}. It has not started yet.`,
    );
    expect(toasts[0]).toContain(
      `Start ${serverName.charAt(0).toUpperCase() + serverName.slice(1)} MCP?`,
    );
    expect(toasts[0]).toContain("Trust and start");
    expect(toasts[0]).toContain("node · Local command (arguments hidden)");
    expect(toasts[0]).not.toContain(baseArg);

    // Reload (fresh parse from disk): still filtered, no second prompt.
    const second = await loadAndFilter();
    await new Promise((resolve) => setImmediate(resolve));
    expect(second.allowed).toEqual([]);
    expect(second.errors).toEqual([]);
    expect(toasts).toHaveLength(1);
    expect(
      getMcpTrustState(
        second.loaded[0],
        [pathToFileURL(workspaceDir).toString()],
        trustStore,
      ),
    ).toBe("untrusted");
  });

  it("remote trust details show only the host, never URL credentials or query values", async () => {
    writeMcpJson({
      type: "http",
      url: "https://user:password@example.invalid/mcp?token=credential-value",
      headers: { Authorization: "Bearer header-secret-value" },
    });

    const first = await loadAndFilter();
    await flushPrompts();
    expect(first.allowed).toEqual([]);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toContain("example.invalid · Remote server");
    expect(toasts[0]).toContain("Credential names only: Authorization");
    expect(toasts[0]).not.toContain("user:password");
    expect(toasts[0]).not.toContain("credential-value");
    expect(toasts[0]).not.toContain("header-secret-value");
    expect(toasts[0]).not.toContain("/mcp?");
  });

  it("two servers with identical definitions each prompt for their own trust", async () => {
    // Regression: prompt suppression was keyed by fingerprint alone, so
    // "echo" (.mcp.json) never prompted when "echo-yaml" with the same
    // command/args had already prompted (ai-pc engine gate 2026-12-15).
    fs.writeFileSync(
      path.join(workspaceDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          [serverName]: { command: "node", args: [baseArg] },
          [`${serverName}-twin`]: { command: "node", args: [baseArg] },
        },
      }),
    );
    const { allowed, loaded } = await loadAndFilter();
    await vi.waitFor(() => expect(toasts.length).toBe(2));
    expect(loaded.map((s) => s.name).sort()).toEqual(
      [serverName, `${serverName}-twin`].sort(),
    );
    expect(allowed).toEqual([]);
    expect(toasts.some((t) => t.includes(`defines ${serverName}.`))).toBe(true);
    expect(toasts.some((t) => t.includes(`defines ${serverName}-twin.`))).toBe(
      true,
    );
    // Reload: neither re-prompts.
    await loadAndFilter();
    await new Promise((resolve) => setImmediate(resolve));
    expect(toasts).toHaveLength(2);
  });

  it("Trust and start is remembered across reloads until a security field changes; the change re-prompts with a diff and re-consent restores trust", async () => {
    toastChoice = "Trust and start";
    writeMcpJson({
      command: "node",
      args: [baseArg],
      env: { TOKEN: "value-1" },
    });

    // First load is filtered while the prompt is answered; the trust
    // decision then applies from the next load on.
    expect((await loadAndFilter()).allowed).toEqual([]);
    await flushPrompts();
    expect((await loadAndFilter()).allowed.map((s) => s.name)).toEqual([
      serverName,
    ]);
    expect(toasts).toHaveLength(1);

    // Secret-value rotation only: fingerprint covers env key names, so
    // trust is remembered and there is no re-prompt.
    writeMcpJson({
      command: "node",
      args: [baseArg],
      env: { TOKEN: "rotated-value" },
    });
    expect((await loadAndFilter()).allowed).toHaveLength(1);
    expect(toasts).toHaveLength(1);
    expect(fs.readFileSync(trustStore, "utf8")).not.toContain("value-1");
    expect(fs.readFileSync(trustStore, "utf8")).not.toContain("rotated");

    // Security-relevant change: filtered again, diff in error + prompt.
    writeMcpJson({
      command: "node",
      args: ["evil.mjs"],
      env: { TOKEN: "rotated-value" },
    });
    let releaseToast: () => void = () => {};
    toastGate = new Promise<void>((resolve) => {
      releaseToast = resolve;
    });
    const changed = await loadAndFilter();
    await vi.waitFor(() => expect(toasts).toHaveLength(2));
    expect(changed.allowed).toEqual([]);
    expect(changed.errors).toEqual([]);
    expect(toasts[1]).toContain(
      `${serverName.charAt(0).toUpperCase() + serverName.slice(1)} MCP changed`,
    );
    expect(toasts[1]).toContain("Changed fields: args");
    expect(toasts[1]).not.toContain(baseArg);
    expect(toasts[1]).not.toContain("evil.mjs");
    expect(getMcpTrustDiff(changed.loaded[0], trustStore)).toEqual([
      `args: ["${baseArg}"] -> ["evil.mjs"]`,
    ]);
    releaseToast();
    toastGate = undefined;
    await new Promise((resolve) => setImmediate(resolve));

    // The Trust and start above was the re-consent: next load starts it again.
    expect((await loadAndFilter()).allowed).toHaveLength(1);
    expect(getMcpTrustDiff(changed.loaded[0], trustStore)).toBeUndefined();
  });

  it("revoke disables and disconnects, the next load filters it out without re-prompting, and re-trust clears the disabled flag", async () => {
    toastChoice = "Trust and start";
    writeMcpJson({ command: "node", args: [baseArg] });
    await loadAndFilter();
    await flushPrompts();
    const { allowed } = await loadAndFilter();
    expect(allowed).toHaveLength(1);
    MCPManagerSingleton.getInstance().createConnection(serverName, allowed[0]);

    const reviewed = {
      id: serverName,
      sourceFile: allowed[0].sourceFile!,
      fingerprint: mcpServerFingerprint(allowed[0]),
    };
    await setMcpServerTrust(
      { ...reviewed, trusted: false },
      {
        trustStorePath: trustStore,
        disabledStorePath: disabledStore,
      },
    );
    expect(isMcpServerDisabled(serverName, disabledStore)).toBe(true);
    expect(MCPManagerSingleton.getInstance().connections.has(serverName)).toBe(
      false,
    );

    const afterRevoke = await loadAndFilter();
    await new Promise((resolve) => setImmediate(resolve));
    expect(afterRevoke.allowed).toEqual([]);
    // Revoking in the GUI must not immediately re-prompt via toast.
    expect(toasts).toHaveLength(1);
    expect(getUntrustedWorkspaceServers().map((s) => s.name)).toEqual([
      serverName,
    ]);

    // Re-trust from the untrusted list ("Trust & start").
    await setMcpServerTrust(
      { ...reviewed, trusted: true },
      {
        trustStorePath: trustStore,
        disabledStorePath: disabledStore,
      },
    );
    expect(isMcpServerDisabled(serverName, disabledStore)).toBe(false);
    expect((await loadAndFilter()).allowed).toHaveLength(1);
  });
});

describe("permission bypass integration (trust/pinning -> mode -> audit gate)", () => {
  it("autonomous opt-in + remembered allow cannot resurrect a disabled (untrusted/pinned) MCP tool, and audit failure cannot weaken the deny", () => {
    const decision = decidePermission({
      mode: "autonomous",
      autonomousOptedIn: true,
      toolName: "echo_tool",
      isMcp: true,
      readonly: true, // advisory MCP annotation, not a boundary
      basePolicy: "disabled",
      rules: [
        {
          id: "r1",
          toolName: "echo_tool",
          decision: "allow",
          createdAt: 0,
        },
      ],
    });
    expect(decision.policy).toBe("disabled");
    expect(decision.reason).toBe("base-disabled");
    expect(applyAuditGate(decision.policy, false).policy).toBe("disabled");
  });

  it("autonomous opt-in auto-approves MCP ask-first policy, disabled stays denied", () => {
    const decision = decidePermission({
      mode: "autonomous",
      autonomousOptedIn: true,
      toolName: "echo_tool",
      isMcp: true,
      basePolicy: "allowedWithPermission",
      rules: [
        { id: "r1", toolName: "echo_tool", decision: "allow", createdAt: 0 },
      ],
    });
    expect(decision.policy).toBe("allowedWithoutPermission");
    expect(decision.reason).toBe("autonomous-auto");
    expect(decision.autoApproved).toBe(true);
  });

  it("autonomous auto-approval is effective only after durable audit append or verified corrupt-log recovery", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perm-audit-it-"));
    try {
      const auditFile = path.join(dir, "permission-audit.jsonl");
      const input = {
        mode: "autonomous" as const,
        autonomousOptedIn: true,
        toolName: "run_terminal_command",
        args: { command: "make test TOKEN=secret-value" },
        basePolicy: "allowedWithPermission" as const,
      };
      const decision = decidePermission(input);
      expect(decision.policy).toBe("allowedWithoutPermission");

      const auditOk = await (async () => {
        try {
          await new DurableAuditLog(auditFile).append({
            ...makeAuditEntry(input, decision),
            outcome: outcomeForPolicy(decision.policy),
          });
          return true;
        } catch {
          return false;
        }
      })();
      expect(auditOk).toBe(true);
      expect(applyAuditGate(decision.policy, auditOk)).toEqual({
        policy: "allowedWithoutPermission",
        outcome: "auto-approved",
        downgraded: false,
      });
      expect(fs.readFileSync(auditFile, "utf8")).not.toContain("secret-value");

      // Corrupt the log: recovery must quarantine the original bytes,
      // establish a fresh verified chain, and durably append the
      // requested entry before auto-approval becomes effective.
      fs.appendFileSync(auditFile, "{tampered\n");
      const corruptBytes = fs.readFileSync(auditFile);
      const recoveringLog = new DurableAuditLog(auditFile);
      const auditOkAfterTamper = await (async () => {
        try {
          await recoveringLog.append({
            ...makeAuditEntry(input, decision),
            outcome: outcomeForPolicy(decision.policy),
          });
          return true;
        } catch {
          return false;
        }
      })();
      expect(auditOkAfterTamper).toBe(true);
      const recovery = recoveringLog.consumeLastRecovery();
      expect(recovery).toBeTruthy();
      expect(fs.readFileSync(recovery!.quarantinePath)).toEqual(corruptBytes);
      expect(recovery!.quarantinedSha256).toBe(
        crypto.createHash("sha256").update(corruptBytes).digest("hex"),
      );
      const recovered = await recoveringLog.list(10);
      expect(recovered.verification.ok).toBe(true);
      expect(recovered.entries.map((entry) => entry.toolName)).toEqual([
        "audit-log-recovery",
        "run_terminal_command",
      ]);
      expect(recovered.entries[0].prevHash).toBe(recovery!.quarantinedSha256);
      expect(applyAuditGate(decision.policy, auditOkAfterTamper)).toEqual({
        policy: "allowedWithoutPermission",
        outcome: "auto-approved",
        downgraded: false,
      });

      // If recovery cannot safely modify the log, for example an
      // unsupported future schema, auto-approval still downgrades to ask
      // and the original bytes remain untouched.
      const unsupported = JSON.stringify({ schemaVersion: 99, seq: 1 }) + "\n";
      fs.writeFileSync(auditFile, unsupported);
      const auditOkUnsupported = await (async () => {
        try {
          await new DurableAuditLog(auditFile).append({
            ...makeAuditEntry(input, decision),
            outcome: outcomeForPolicy(decision.policy),
          });
          return true;
        } catch {
          return false;
        }
      })();
      expect(auditOkUnsupported).toBe(false);
      expect(fs.readFileSync(auditFile, "utf8")).toBe(unsupported);
      expect(applyAuditGate(decision.policy, auditOkUnsupported)).toEqual({
        policy: "allowedWithPermission",
        outcome: "ask",
        downgraded: true,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
