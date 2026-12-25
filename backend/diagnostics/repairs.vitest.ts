import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runHealthChecks } from "./healthChecks";
import { applyRepair, previewRepair, type RepairServices } from "./repairs";

describe("safe repairs (#396)", () => {
  let dir: string;
  let services: RepairServices;
  let statuses: Record<string, string>;
  let ledger: string[];
  let audit: string[];
  let mode: "monitor" | "safe-repairs";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "repairs-"));
    statuses = { echo: "error" };
    ledger = [];
    audit = [];
    mode = "safe-repairs";
    services = {
      mode: () => mode,
      mcpStatus: (id) => statuses[id],
      mcpReconnect: async (id) => {
        statuses[id] = "connected";
      },
      mcpSetEnabled: async (id, enabled) => {
        statuses[id] = enabled ? "not-connected" : "disabled";
        const store = services.mcpDisabledStorePath;
        const current = fs.existsSync(store)
          ? (JSON.parse(fs.readFileSync(store, "utf8")) as string[])
          : [];
        const next = enabled
          ? current.filter((entry) => entry !== id)
          : [...new Set([...current, id])];
        fs.mkdirSync(path.dirname(store), { recursive: true });
        fs.writeFileSync(store, JSON.stringify(next, null, 2));
      },
      mcpDisabledStorePath: path.join(dir, "mcpDisabledServers.json"),
      sessionsDir: path.join(dir, "sessions"),
      quarantineDir: path.join(dir, "quarantine"),
      speechStorePath: path.join(dir, "speechBackend.json"),
      speechPresent: (backend) => backend === "espeak-ng",
      writeSpeechBackend: (backend) => {
        fs.writeFileSync(
          services.speechStorePath,
          JSON.stringify({ backend }, null, 2),
        );
      },
      backupDir: path.join(dir, "backups"),
      recordLedger: (repairId, outcome) => {
        ledger.push(`${repairId}:${outcome}`);
      },
      recordAudit: async (repairId, outcome) => {
        audit.push(`${repairId}:${outcome}`);
      },
    };
    fs.mkdirSync(services.sessionsDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const approve = (repairId: string, params: Record<string, string>) => {
    const preview = previewRepair(services, { repairId, params });
    return {
      repairId,
      params,
      approved: true as const,
      previewToken: preview.previewToken,
      preview,
    };
  };

  it("rejects unknown repair id and unsafe params before mutation", async () => {
    expect(() =>
      previewRepair(services, { repairId: "rm-rf", params: {} }),
    ).toThrow(/Unknown repair id/);
    expect(() =>
      previewRepair(services, {
        repairId: "mcp-reconnect",
        params: { serverId: "../etc/passwd" },
      }),
    ).toThrow(/invalid/);
    expect(() =>
      previewRepair(services, {
        repairId: "mcp-reconnect",
        params: { serverId: "" },
      }),
    ).toThrow(/serverId is invalid/);
    expect(() =>
      previewRepair(services, {
        repairId: "speech-backend-select",
        params: { backend: "espeak; rm -rf /" },
      }),
    ).toThrow(/must be one of/);
    const result = await applyRepair(services, {
      repairId: "mcp-reconnect",
      params: { serverId: "echo", command: "id" },
      approved: true,
      previewToken: "x",
    });
    expect(result.outcome).toBe("rejected");
    expect(statuses.echo).toBe("error");
  });

  it("requires specific preview approval and safe repairs mode", async () => {
    const input = approve("mcp-reconnect", { serverId: "echo" });
    const wrong = await applyRepair(services, {
      ...input,
      previewToken: "blanket-consent",
    });
    expect(wrong.outcome).toBe("rejected");
    mode = "monitor";
    const off = await applyRepair(services, input);
    expect(off.outcome).toBe("rejected");
    expect(off.detail).toMatch(/Safe repairs are off/);
    expect(statuses.echo).toBe("error");
  });

  it("mcp-reconnect applies, health passes, outcome recorded", async () => {
    const input = approve("mcp-reconnect", { serverId: "echo" });
    expect(input.preview.preview).toContain('"echo"');
    const result = await applyRepair(services, input);
    expect(result.outcome).toBe("applied");
    expect(result.health?.status).toBe("PASS");
    expect(statuses.echo).toBe("connected");
    expect(ledger).toContain("mcp-reconnect:applied");
    expect(audit).toContain("mcp-reconnect:applied");
  });

  it("mcp-disable rolls back byte for byte on health failure", async () => {
    const original = '[\n  "other"\n]\n';
    fs.writeFileSync(services.mcpDisabledStorePath, original);
    services.mcpSetEnabled = async () => {
      // Broken apply: rewrites store but server stays in error.
      fs.writeFileSync(services.mcpDisabledStorePath, '["echo"]');
    };
    const result = await applyRepair(
      services,
      approve("mcp-disable", { serverId: "echo" }),
    );
    expect(result.outcome).toBe("rolled-back");
    expect(fs.readFileSync(services.mcpDisabledStorePath, "utf8")).toBe(
      original,
    );
    expect(ledger).toContain("mcp-disable:rolled-back");
    expect(audit).toContain("mcp-disable:rolled-back");
  });

  it("backup failure blocks repair before mutation", async () => {
    fs.writeFileSync(services.speechStorePath, '{"backend":"espeak"}');
    services.backupDir = path.join(dir, "a-file");
    fs.writeFileSync(services.backupDir, "not a dir");
    const result = await applyRepair(
      services,
      approve("speech-backend-select", { backend: "espeak-ng" }),
    );
    expect(result.outcome).toBe("failed");
    expect(result.detail).toMatch(/Backup failed/);
    expect(fs.readFileSync(services.speechStorePath, "utf8")).toBe(
      '{"backend":"espeak"}',
    );
  });

  it("speech select rolls back when backend absent", async () => {
    const original = '{"backend":"espeak-ng"}';
    fs.writeFileSync(services.speechStorePath, original);
    const result = await applyRepair(
      services,
      approve("speech-backend-select", { backend: "spd-say" }),
    );
    expect(result.outcome).toBe("rolled-back");
    expect(fs.readFileSync(services.speechStorePath, "utf8")).toBe(original);
  });

  it("corrupt session quarantine preserves bytes and refuses valid session", async () => {
    const corrupt = "{not json\x00bytes";
    const file = path.join(services.sessionsDir, "bad1.json");
    fs.writeFileSync(file, corrupt);
    const result = await applyRepair(
      services,
      approve("corrupt-session-quarantine", { sessionId: "bad1" }),
    );
    expect(result.outcome).toBe("applied");
    expect(fs.existsSync(file)).toBe(false);
    const quarantined = fs.readdirSync(services.quarantineDir);
    expect(quarantined).toHaveLength(1);
    expect(
      fs.readFileSync(
        path.join(services.quarantineDir, quarantined[0]),
        "utf8",
      ),
    ).toBe(corrupt);

    fs.writeFileSync(
      path.join(services.sessionsDir, "good1.json"),
      '{"ok":true}',
    );
    expect(() =>
      previewRepair(services, {
        repairId: "corrupt-session-quarantine",
        params: { sessionId: "good1" },
      }),
    ).toThrow(/valid JSON/);
  });

  it("health registry distinguishes PASS FAIL SKIPPED NOT RUN", async () => {
    const checks = await runHealthChecks({
      checkConfig: async () => [],
      sessionsDir: services.sessionsDir,
      verifyAudit: async () => ({ ok: true }),
      mcpStatuses: () => [],
      presentSpeechBackends: () => [],
      preferredSpeechBackend: () => undefined,
      workspaceDirs: async () => [],
    });
    const byId = Object.fromEntries(checks.map((c) => [c.id, c.status]));
    expect(byId["engine"]).toBe("PASS");
    expect(byId["config-parse"]).toBe("PASS");
    expect(byId["audit-chain"]).toBe("PASS");
    expect(byId["mcp-status"]).toBe("SKIPPED");
    expect(byId["speech-backend"]).toBe("FAIL");
    expect(byId["secret-store"]).toBe("NOT RUN");
    expect(byId["workspace-writable"]).toBe("NOT RUN");
    expect(byId["provider-ssh-probe"]).toBe("NOT RUN");
  });
});
