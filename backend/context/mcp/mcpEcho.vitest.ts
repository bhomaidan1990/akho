import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import FileSystemIde from "../../util/filesystem";
import * as paths from "../../util/paths";
import MCPConnection from "./MCPConnection";
import { MCPManagerSingleton } from "./MCPManagerSingleton";
import { loadJsonMcpConfigs } from "./json/loadJsonMcpConfigs";
import {
  addMcpServers,
  listManagedMcpServers,
  removeMcpServer,
  setMcpServerTrust,
  updateMcpServer,
} from "./mcpManager";
import { filterUntrustedWorkspaceServers } from "./workspaceTrust";

/**
 * Acceptance-level checks against the desktop echo fixture:
 * a GUI-added stdio server connects, its tool is callable, disabling
 * removes its tools, and a broken command surfaces error + stderr
 * instead of crashing.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const echoFixtureSource = path.join(
  here,
  "..",
  "..",
  "..",
  "desktop",
  "test",
  "fixtures",
  "mcp-echo.mjs",
);

// The fixture imports @modelcontextprotocol/sdk and zod. In the desktop
// app those resolve from desktop/node_modules; here, run a copy next
// to a symlink to the workspace node_modules so the test is self-contained.
const fixtureDirs: string[] = [];
function stagedEchoFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-echo-"));
  fixtureDirs.push(dir);
  const fixture = path.join(dir, "mcp-echo.mjs");
  fs.copyFileSync(echoFixtureSource, fixture);
  fs.symlinkSync(
    path.join(here, "..", "..", "..", "node_modules"),
    path.join(dir, "node_modules"),
    "dir",
  );
  return fixture;
}

describe("MCP echo server (manager acceptance)", () => {
  afterEach(async () => {
    const manager = MCPManagerSingleton.getInstance();
    manager.onConnectionsRefreshed = undefined;
    await manager.shutdown();
    vi.restoreAllMocks();
    for (const dir of fixtureDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adds, gates, starts, calls, restarts, disables, reconsents and removes workspace echo", async () => {
    const fixture = stagedEchoFixture();
    const dir = path.dirname(fixture);
    const ide = new FileSystemIde(pathToFileURL(dir).toString());
    vi.spyOn(paths, "getContinueGlobalPath").mockReturnValue(
      path.join(dir, "profile"),
    );
    const manager = MCPManagerSingleton.getInstance();
    const reload = async () => {
      const { mcpServers, errors } = await loadJsonMcpConfigs(ide, false);
      expect(errors).toEqual([]);
      manager.setConnections(
        await filterUntrustedWorkspaceServers(ide, mcpServers, errors),
        false,
        { ide },
      );
    };
    const server = { name: "echo", command: process.execPath, args: [fixture] };
    await addMcpServers(ide, [server], "workspace");
    await reload();
    expect(manager.getStatuses()).toEqual([]);
    const [reviewed] = await listManagedMcpServers(ide);
    expect(reviewed).toMatchObject({ status: "untrusted", errors: [] });
    const approval = {
      id: reviewed.id,
      sourceFile: reviewed.sourceFile!,
      fingerprint: reviewed.fingerprint!,
      trusted: true,
    };
    await setMcpServerTrust(approval);
    await reload();
    await vi.waitFor(
      () => expect(manager.getStatuses()[0].status).toBe("connected"),
      { timeout: 15000 },
    );
    expect(manager.getStatuses()[0].tools.map((tool) => tool.name)).toContain(
      "echo",
    );
    const result = await manager
      .getConnection(reviewed.id)!
      .callTool("echo", { text: "hello" });
    expect(JSON.stringify(result)).toContain("echo: hello");
    await manager.shutdown();
    await reload();
    await vi.waitFor(
      () => expect(manager.getStatuses()[0].status).toBe("connected"),
      { timeout: 15000 },
    );
    await manager.setEnabled("echo", false);
    await reload();
    expect(manager.getStatuses()[0]).toMatchObject({
      status: "disabled",
      tools: [],
    });
    await manager.setEnabled("echo", true);
    expect(manager.getStatuses()[0].status).toBe("connected");
    await updateMcpServer(ide, "echo", {
      ...server,
      args: [fixture, "changed"],
    });
    await reload();
    expect(manager.getStatuses()).toEqual([]);
    const [changed] = await listManagedMcpServers(ide);
    expect(changed).toMatchObject({
      status: "untrusted",
      errors: [],
      trustDiff: [expect.stringContaining("args")],
    });
    await expect(setMcpServerTrust(approval)).rejects.toThrow(
      /definition changed/,
    );
    await reload();
    expect(manager.getStatuses()).toEqual([]);
    await setMcpServerTrust({ ...approval, fingerprint: changed.fingerprint! });
    await reload();
    await vi.waitFor(
      () => expect(manager.getStatuses()[0].status).toBe("connected"),
      { timeout: 15000 },
    );
    await removeMcpServer(ide, "echo");
    await reload();
    expect(await listManagedMcpServers(ide)).toEqual([]);
  }, 30000);

  it("withdraws tools after an unexpected exit and recovers on explicit retry", async () => {
    const manager = MCPManagerSingleton.getInstance();
    const fixture = stagedEchoFixture();
    const trigger = `${fixture}.stop`;
    fs.appendFileSync(
      fixture,
      `
      import { watchFile } from "node:fs";
      watchFile(${JSON.stringify(trigger)}, { persistent: false, interval: 25 }, (stat) => {
        if (stat.size) process.exit(1);
      });
    `,
    );
    const connection = manager.createConnection("echo", {
      id: "echo",
      name: "echo",
      type: "stdio",
      command: process.execPath,
      args: [fixture],
    });
    await manager.refreshConnection("echo");
    expect(connection.status).toBe("connected");
    const refreshed = vi.fn();
    manager.onConnectionsRefreshed = refreshed;
    fs.writeFileSync(trigger, "stop");
    await vi.waitFor(() => expect(connection.status).toBe("error"));
    expect(refreshed).toHaveBeenCalledOnce();
    expect(connection.tools).toEqual([]);
    expect(connection.errors).toEqual([
      expect.stringMatching(/process exited/i),
    ]);
    fs.unlinkSync(trigger);
    await manager.refreshConnections(false);
    expect(connection.status).toBe("error");
    await manager.refreshConnection("echo");
    expect(connection.errors).toEqual([]);
    expect(
      JSON.stringify(await connection.callTool("echo", { text: "again" })),
    ).toContain("echo: again");
  }, 30000);

  it("reports early process exit without exposing stderr or throwing", async () => {
    const connection = new MCPConnection({
      id: "broken",
      name: "broken",
      type: "stdio",
      command: process.execPath,
      args: ["-e", "console.error('boom from broken server'); process.exit(1)"],
      timeout: 15000,
    });
    await connection.connectClient(false, new AbortController().signal);
    expect(connection.status).toBe("error");
    expect(connection.errors.join("\n")).toContain("Failed to connect");
    expect(connection.errors).toEqual([
      expect.stringMatching(/process exited/i),
    ]);
    expect(connection.getStatus().lastStderr).toBeUndefined();
  }, 30000);

  it("missing command reports not found", async () => {
    const connection = new MCPConnection({
      id: "missing",
      name: "missing",
      type: "stdio",
      command: "continue-definitely-not-a-real-command",
      timeout: 15000,
    });
    await connection.connectClient(false, new AbortController().signal);
    expect(connection.status).toBe("error");
    expect(connection.errors.join("\n")).toMatch(/not found|ENOENT/i);
  }, 30000);
});
