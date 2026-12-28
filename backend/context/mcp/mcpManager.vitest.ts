import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as YAML from "yaml";
import { FileType, IDE, InternalMcpOptions } from "../..";
import { MCPManagerSingleton } from "./MCPManagerSingleton";
import { loadAgentPluginMcpServers } from "./agentPlugins";
import { loadMarkdownSkills } from "../../config/markdown/loadMarkdownSkills";
import {
  addMcpServers,
  listManagedMcpServers,
  removeMcpServer,
  setMcpServerTrust,
  updateMcpServer,
} from "./mcpManager";
import { MASKED_MCP_VALUE } from "@continuedev/shared/context/mcp/mcpServerInput";
import {
  filterUntrustedWorkspaceServers,
  getMcpTrustDiff,
  getMcpTrustState,
  legacyMcpServerTrustHashV1,
  revokeWorkspaceServerTrust,
  trustWorkspaceServer,
} from "./workspaceTrust";
import { isMcpServerDisabled, setMcpServerDisabled } from "./mcpDisabledStore";
import {
  mcpFingerprintFields,
  mcpFingerprintFieldsV1,
  mcpFingerprintFromFieldsV1,
  mcpServerFingerprint,
} from "./mcpFingerprint";
import {
  mcpSecretLookup,
  resolveMcpSecretRecord,
  resolveMcpSecretRefs,
} from "./resolveMcpSecrets";

function makeIde(workspaceDir: string): IDE {
  return {
    getWorkspaceDirs: async () => [pathToFileURL(workspaceDir).toString()],
    fileExists: async (uri: string) => {
      const target = fileURLToPath(uri);
      const relativePath = path.relative(workspaceDir, target);
      const insideWorkspace =
        relativePath === "" ||
        (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
      return insideWorkspace && fs.existsSync(target);
    },
    readFile: async (uri: string) => fs.readFileSync(new URL(uri), "utf8"),
    listDir: async (uri: string) =>
      fs.readdirSync(new URL(uri)).map((name) => {
        const childUri = `${uri.replace(/\/$/, "")}/${name}`;
        const stat = fs.lstatSync(new URL(childUri));
        return [
          name,
          (stat.isSymbolicLink() ? 64 : stat.isDirectory() ? 2 : 1) as FileType,
        ];
      }),
    writeFile: async (uri: string, contents: string) =>
      fs.writeFileSync(new URL(uri), contents),
    removeFile: async (uri: string) => fs.unlinkSync(new URL(uri)),
    showToast: async () => "Don't allow",
  } as unknown as IDE;
}

describe("mcpManager", () => {
  let workspaceDir: string;
  let ide: IDE;

  beforeEach(() => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-manager-"));
    ide = makeIde(workspaceDir);
    (MCPManagerSingleton as any).instance = undefined;
  });

  afterEach(async () => {
    await filterUntrustedWorkspaceServers(ide, [], []);
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("preflights every definition and loaded filename before writing any files", async () => {
    const first = { name: "a b", command: "node" };
    for (const second of [
      { name: "a-b", command: "node" },
      { name: "draft", command: "npx", args: ["-y", "<your-mcp-server>"] },
      {
        name: "remote",
        url: "https://localhost",
        apiKey: "x",
        headers: { Authorization: "y" },
      },
    ]) {
      await expect(
        addMcpServers(ide, [first, second], "workspace"),
      ).rejects.toThrow();
      expect(fs.existsSync(path.join(workspaceDir, ".continue"))).toBe(false);
    }
  });

  it("withholds even approved templates without mutating trust, and permits explicit correction or removal", async () => {
    const file = path.join(workspaceDir, "new-mcp-server.yaml");
    const name = "New MCP server";
    const entry = {
      name,
      command: "npx",
      args: ["-y", "<your-mcp-server>"],
      env: {},
    };
    const other = { name: "keep", command: "other" };
    const content = YAML.stringify({
      name,
      version: "0.0.1",
      schema: "v1",
      mcpServers: [entry, other],
    });
    fs.writeFileSync(file, content);
    const draft = {
      ...entry,
      id: name,
      sourceFile: pathToFileURL(file).toString(),
    };
    const trustStorePath = path.join(workspaceDir, "trust.json");
    const disabledStorePath = path.join(workspaceDir, "disabled.json");
    const stores = { trustStorePath, disabledStorePath };
    const toast = vi.spyOn(ide, "showToast");
    expect(
      await filterUntrustedWorkspaceServers(ide, [draft], [], trustStorePath),
    ).toEqual([]);
    expect(toast).not.toHaveBeenCalled();
    expect(await listManagedMcpServers(ide)).toMatchObject([
      { name, enabled: false, editable: true },
    ]);
    await expect(
      setMcpServerTrust(
        {
          id: name,
          sourceFile: draft.sourceFile,
          fingerprint: mcpServerFingerprint(draft),
          trusted: true,
        },
        stores,
      ),
    ).rejects.toThrow(/incomplete/i);
    expect(fs.existsSync(trustStorePath)).toBe(false);
    trustWorkspaceServer(draft, trustStorePath);
    const originalTrust = fs.readFileSync(trustStorePath, "utf8");
    expect(
      await filterUntrustedWorkspaceServers(ide, [draft], [], trustStorePath),
    ).toEqual([]);
    expect(fs.readFileSync(trustStorePath, "utf8")).toBe(originalTrust);
    expect(fs.readFileSync(file, "utf8")).toBe(content);
    const updated = await updateMcpServer(
      ide,
      name,
      { name, command: "node", args: ["echo.mjs"] },
      stores,
    );
    expect(updated.requiresReconsent).toBe(true);
    expect(YAML.parse(fs.readFileSync(file, "utf8")).mcpServers).toEqual([
      { name, command: "node", args: ["echo.mjs"], type: "stdio" },
      other,
    ]);
    await expect(removeMcpServer(ide, name, stores)).rejects.toThrow(/changed/);
    fs.writeFileSync(file, content);
    await removeMcpServer(ide, name, stores);
    expect(YAML.parse(fs.readFileSync(file, "utf8")).mcpServers).toEqual([
      other,
    ]);
  });

  it("adds a workspace Agent Plugin package without starting its MCP server", async () => {
    const written = await addMcpServers(
      ide,
      [
        {
          name: "echo",
          command: "node",
          args: ["echo.mjs"],
          env: { TOKEN: "${{ secrets.MY_TOKEN }}" },
        },
      ],
      "workspace",
    );
    expect(written).toHaveLength(1);
    const pluginDir = path.join(workspaceDir, ".continue", "plugins", "echo");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"),
    );
    const config = JSON.parse(
      fs.readFileSync(path.join(pluginDir, "mcp.json"), "utf8"),
    );
    expect(manifest).toMatchObject({
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: "echo",
      extensions: {
        "com.akho.desktop": { managedBy: "mcp-manager" },
      },
    });
    expect(config.$schema).toBe(
      "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
    );
    expect(config.mcpServers.echo).toMatchObject({
      type: "stdio",
      command: "node",
      args: ["echo.mjs"],
      extensions: {
        "com.akho.desktop": {
          secretEnv: { TOKEN: "${{ secrets.MY_TOKEN }}" },
          workingDirectory: pathToFileURL(workspaceDir).toString(),
        },
      },
    });
    expect(config.mcpServers.echo.env).toBeUndefined();
    expect(MCPManagerSingleton.getInstance().connections.size).toBe(0);
  });

  it("preserves single-server HTTP identity, edits credentials, and refuses package rename", async () => {
    await addMcpServers(
      ide,
      [
        {
          name: "remote-api",
          url: "https://example.com/mcp",
          apiKey: "${{ secrets.REMOTE_API_KEY }}",
        },
      ],
      "workspace",
    );
    const loaded = await loadAgentPluginMcpServers(ide, undefined, false);
    expect(loaded.errors).toEqual([]);
    const [server] = loaded.mcpServers;
    expect(server).toMatchObject({
      id: "remote-api",
      name: "remote-api",
      type: "streamable-http",
    });
    MCPManagerSingleton.getInstance().createConnection(server.id, server);

    await updateMcpServer(ide, server.id, {
      name: server.name,
      url: "https://example.com/mcp",
      apiKey: "${{ secrets.REMOTE_API_KEY }}",
    });
    const packageDir = path.join(
      workspaceDir,
      ".continue",
      "plugins",
      "remote-api",
    );
    const configPath = path.join(packageDir, "mcp.json");
    const updated = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(
      updated.mcpServers["remote-api"].extensions["com.akho.desktop"].apiKey,
    ).toBe("${{ secrets.REMOTE_API_KEY }}");

    await expect(
      updateMcpServer(ide, server.id, {
        name: "renamed-api",
        url: "https://example.com/mcp",
        apiKey: "${{ secrets.REMOTE_API_KEY }}",
      }),
    ).rejects.toThrow(/Renaming an Agent Plugin MCP server is not supported/);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(packageDir, "plugin.json"), "utf8"),
    );
    expect(manifest.name).toBe("remote-api");
    expect(fs.existsSync(path.join(packageDir, "mcp.json"))).toBe(true);
  });

  it("clears an Agent Plugin workingDirectory when cwd is explicitly emptied", async () => {
    await addMcpServers(
      ide,
      [{ name: "working-dir", command: "node" }],
      "workspace",
    );
    const loaded = await loadAgentPluginMcpServers(ide, undefined, false);
    const [server] = loaded.mcpServers;
    expect(server.agentPlugin?.workingDirectory).toBe(
      pathToFileURL(workspaceDir).toString(),
    );
    MCPManagerSingleton.getInstance().createConnection(server.id, server);

    const result = await updateMcpServer(ide, server.id, {
      name: server.name,
      command: "node",
      cwd: "",
    });
    expect(result.fingerprintChanged).toBe(true);
    const configPath = path.join(
      workspaceDir,
      ".continue",
      "plugins",
      "working-dir",
      "mcp.json",
    );
    const updated = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(
      updated.mcpServers["working-dir"].extensions?.["com.akho.desktop"]
        ?.workingDirectory,
    ).toBeUndefined();
    const reloaded = await loadAgentPluginMcpServers(ide, undefined, false);
    expect(
      reloaded.mcpServers[0].agentPlugin?.workingDirectory,
    ).toBeUndefined();
  });

  it("removing the last MCP server deletes a manager-owned package and its bundled Skills", async () => {
    await addMcpServers(
      ide,
      [{ name: "managed-tools", command: "node" }],
      "workspace",
    );
    const packageDir = path.join(
      workspaceDir,
      ".continue",
      "plugins",
      "managed-tools",
    );
    const skillDir = path.join(packageDir, "skills", "managed-review");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: managed-review\ndescription: Review code.\n---\n\nReview.\n",
    );
    const before = await loadMarkdownSkills(ide);
    expect(before.skills.map((skill) => skill.name)).toContain(
      "managed-review",
    );

    const loaded = await loadAgentPluginMcpServers(ide, undefined, false);
    const [server] = loaded.mcpServers;
    MCPManagerSingleton.getInstance().createConnection(server.id, server);
    await removeMcpServer(ide, server.id);

    expect(fs.existsSync(path.join(packageDir, "plugin.json"))).toBe(false);
    expect(fs.existsSync(path.join(packageDir, "mcp.json"))).toBe(false);
    expect(fs.existsSync(path.join(skillDir, "SKILL.md"))).toBe(false);
    const after = await loadMarkdownSkills(ide);
    expect(after.skills.map((skill) => skill.name)).not.toContain(
      "managed-review",
    );
  });

  it("preserves third-party plugin files and Skills when removing its last MCP server", async () => {
    await addMcpServers(
      ide,
      [{ name: "third-party", command: "node" }],
      "workspace",
    );
    const packageDir = path.join(
      workspaceDir,
      ".continue",
      "plugins",
      "third-party",
    );
    const manifestPath = path.join(packageDir, "plugin.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    delete manifest.extensions;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const skillDir = path.join(packageDir, "skills", "third-party-help");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: third-party-help\ndescription: Help.\n---\n\nHelp.\n",
    );

    const loaded = await loadAgentPluginMcpServers(ide, undefined, false);
    const [server] = loaded.mcpServers;
    MCPManagerSingleton.getInstance().createConnection(server.id, server);
    await removeMcpServer(ide, server.id);

    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(fs.existsSync(path.join(skillDir, "SKILL.md"))).toBe(true);
    expect(
      JSON.parse(fs.readFileSync(path.join(packageDir, "mcp.json"), "utf8"))
        .mcpServers,
    ).toEqual({});
    const after = await loadMarkdownSkills(ide);
    expect(after.skills.map((skill) => skill.name)).toContain(
      "third-party-help",
    );
  });

  it("rejects normalized legacy MCP name collisions before creating a plugin", async () => {
    fs.writeFileSync(
      path.join(workspaceDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "My-Echo": { command: "node", args: ["legacy.mjs"] },
        },
      }),
    );
    await expect(
      addMcpServers(ide, [{ name: "My Echo", command: "node" }], "workspace"),
    ).rejects.toThrow(/conflicts with existing "My-Echo"/);
    expect(
      fs.existsSync(
        path.join(
          workspaceDir,
          ".continue",
          "plugins",
          "my-echo",
          "plugin.json",
        ),
      ),
    ).toBe(false);
  });

  it("refuses to overwrite an existing server file or duplicate names", async () => {
    await addMcpServers(ide, [{ name: "echo", command: "node" }], "workspace");
    await expect(
      addMcpServers(ide, [{ name: "echo", command: "node" }], "workspace"),
    ).rejects.toThrow(/conflicts with existing/);
    await expect(
      addMcpServers(
        ide,
        [
          { name: "a", command: "node" },
          { name: "a", command: "node" },
        ],
        "workspace",
      ),
    ).rejects.toThrow(/Duplicate/);
  });

  it("edits env/headers in an mcpServers record, preserving other servers and masked secrets", async () => {
    const file = path.join(workspaceDir, ".mcp.json");
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          mcpServers: {
            echo: {
              command: "node",
              args: ["echo.mjs"],
              env: { API_KEY: "on-disk-value", DEBUG: "1" },
              customField: true,
            },
            other: { command: "other-cmd" },
          },
        },
        null,
        2,
      ),
    );
    const options: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      type: "stdio",
      command: "node",
      args: ["echo.mjs"],
      env: { API_KEY: "on-disk-value", DEBUG: "1" },
      sourceFile: pathToFileURL(file).toString(),
    };
    MCPManagerSingleton.getInstance().createConnection("echo", options);

    await updateMcpServer(ide, "echo", {
      name: "echo",
      command: "node",
      args: ["echo-v2.mjs"],
      env: { API_KEY: MASKED_MCP_VALUE, TOKEN: "${{ secrets.NEW }}" },
    });

    const updated = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(updated.mcpServers.other).toEqual({ command: "other-cmd" });
    expect(updated.mcpServers.echo.customField).toBe(true);
    expect(updated.mcpServers.echo.args).toEqual(["echo-v2.mjs"]);
    expect(updated.mcpServers.echo.env).toEqual({
      API_KEY: "on-disk-value",
      TOKEN: "${NEW}",
    });
  });

  it("removes a record entry and a single-server file", async () => {
    const file = path.join(workspaceDir, ".mcp.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        mcpServers: { echo: { command: "node" }, keep: { command: "k" } },
      }),
    );
    MCPManagerSingleton.getInstance().createConnection("echo", {
      id: "echo",
      name: "echo",
      command: "node",
      sourceFile: pathToFileURL(file).toString(),
    });
    await removeMcpServer(ide, "echo");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers).toEqual({
      keep: { command: "k" },
    });

    const single = path.join(workspaceDir, "single.json");
    fs.writeFileSync(single, JSON.stringify({ command: "node" }));
    MCPManagerSingleton.getInstance().createConnection("single", {
      id: "single",
      name: "single",
      command: "node",
      sourceFile: pathToFileURL(single).toString(),
    });
    await removeMcpServer(ide, "single");
    expect(fs.existsSync(single)).toBe(false);
  });

  it("lists untrusted workspace servers instead of hiding them, with masked secrets", async () => {
    const sourceFile = pathToFileURL(
      path.join(workspaceDir, ".mcp.json"),
    ).toString();
    const server: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      type: "stdio",
      command: "node",
      args: ["echo.mjs"],
      env: { API_KEY: "plaintext", TOKEN: "${{ secrets.MY_TOKEN }}" },
      sourceFile,
    };
    const errors: any[] = [];
    const allowed = await filterUntrustedWorkspaceServers(
      ide,
      [server],
      errors,
    );
    expect(allowed).toEqual([]);
    expect(errors).toEqual([]);

    const listed = await listManagedMcpServers(ide);
    const echo = listed.find((entry) => entry.name === "echo");
    expect(echo?.status).toBe("untrusted");
    expect(echo?.errors).toEqual([]);
    expect(echo?.trust).toBe("untrusted");
    expect(echo?.origin).toBe("workspace-mcp-json");
    expect(echo?.env?.API_KEY).toBe(MASKED_MCP_VALUE);
    expect(echo?.env?.TOKEN).toBe("${{ secrets.MY_TOKEN }}");
  });

  it("rejects approval after a source change even when id and fingerprint match", async () => {
    const stores = {
      trustStorePath: path.join(workspaceDir, "trust.json"),
      disabledStorePath: path.join(workspaceDir, "disabled.json"),
    };
    const server = {
      id: "echo",
      name: "echo",
      command: "node",
      sourceFile: pathToFileURL(
        path.join(workspaceDir, ".mcp.json"),
      ).toString(),
    };
    await filterUntrustedWorkspaceServers(
      ide,
      [server],
      [],
      stores.trustStorePath,
    );
    const approval = {
      id: server.id,
      sourceFile: server.sourceFile,
      fingerprint: mcpServerFingerprint(server),
      trusted: true,
    };
    const moved = {
      ...server,
      sourceFile: pathToFileURL(
        path.join(workspaceDir, ".cursor", "mcp.json"),
      ).toString(),
    };
    await filterUntrustedWorkspaceServers(
      ide,
      [moved],
      [],
      stores.trustStorePath,
    );
    setMcpServerDisabled(server.id, true, stores.disabledStorePath);
    await expect(setMcpServerTrust(approval, stores)).rejects.toThrow(
      /definition changed/,
    );
    expect(fs.existsSync(stores.trustStorePath)).toBe(false);
    expect(isMcpServerDisabled(server.id, stores.disabledStorePath)).toBe(true);
  });
});

describe("workspace trust store", () => {
  it("trust is pinned to the exact definition and can be revoked", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-trust-"));
    const store = path.join(dir, "trusted.json");
    const workspaceDirs = ["file:///ws"];
    const server: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      command: "node",
      args: ["echo.mjs"],
      sourceFile: "file:///ws/.mcp.json",
    };
    expect(getMcpTrustState(server, workspaceDirs, store)).toBe("untrusted");
    trustWorkspaceServer(server, store);
    expect(getMcpTrustState(server, workspaceDirs, store)).toBe("trusted");
    // Editing the definition invalidates the trust decision.
    expect(
      getMcpTrustState({ ...server, args: ["evil.mjs"] }, workspaceDirs, store),
    ).toBe("untrusted");
    revokeWorkspaceServerTrust(server, store);
    expect(getMcpTrustState(server, workspaceDirs, store)).toBe("untrusted");
    // Global servers never need trust.
    expect(
      getMcpTrustState(
        {
          ...server,
          sourceFile: "file:///home/user/.continue/mcpServers/echo.json",
        },
        workspaceDirs,
        store,
      ),
    ).toBe("not-required");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("trust hash ignores live status/client fields on connected servers", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-trust-"));
    const store = path.join(dir, "trusted.json");
    const workspaceDirs = ["file:///ws"];
    const server: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      command: "node",
      args: ["echo.mjs"],
      sourceFile: "file:///ws/.mcp.json",
    };
    trustWorkspaceServer(server, store);
    // listManagedMcpServers passes the live status object (incl. the MCP
    // client, whose graph is circular) through getMcpTrustState.
    const client: any = { name: "client" };
    client.self = client;
    const liveStatus = {
      ...server,
      status: "connected",
      tools: [{ name: "echo" }],
      errors: [],
      client,
    } as unknown as InternalMcpOptions;
    expect(getMcpTrustState(liveStatus, workspaceDirs, store)).toBe("trusted");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does not re-prompt for comment/cosmetic or env-value-only changes, but diffs security changes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-trust-"));
    const store = path.join(dir, "trusted.json");
    const workspaceDirs = ["file:///ws"];
    const server: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      command: "node",
      args: ["echo.mjs"],
      env: { TOKEN: "secret-value-1" },
      timeout: 30,
      sourceFile: "file:///ws/.mcp.json",
    };
    trustWorkspaceServer(server, store);
    // The stored snapshot must not contain the env value.
    expect(fs.readFileSync(store, "utf8")).not.toContain("secret-value-1");
    const cosmetic = {
      ...server,
      timeout: 60,
      comment: "edited comment",
      env: { TOKEN: "rotated-value" },
    } as InternalMcpOptions;
    expect(getMcpTrustState(cosmetic, workspaceDirs, store)).toBe("trusted");
    expect(getMcpTrustDiff(cosmetic, store)).toBeUndefined();

    const changed = { ...server, args: ["evil.mjs"] };
    expect(getMcpTrustState(changed, workspaceDirs, store)).toBe("untrusted");
    expect(getMcpTrustDiff(changed, store)).toEqual([
      'args: ["echo.mjs"] -> ["evil.mjs"]',
    ]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("migrates a v1 store entry to v2 without re-prompting, preserving other legacy entries", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-trust-"));
    const store = path.join(dir, "trusted.json");
    const workspaceDirs = ["file:///ws"];
    const server: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      command: "node",
      args: ["echo.mjs"],
      env: { TOKEN: "secret-value-1" },
      sourceFile: "file:///ws/.mcp.json",
    };
    const otherLegacy = "0".repeat(64);
    fs.writeFileSync(
      store,
      JSON.stringify([legacyMcpServerTrustHashV1(server), otherLegacy]),
    );
    // Comment-only edit on top of the legacy-trusted definition: the
    // legacy hash never covered comments, so this migrates silently
    // instead of causing a re-trust storm.
    const commented = {
      ...server,
      comment: "just a comment",
    } as InternalMcpOptions;
    expect(getMcpTrustState(commented, workspaceDirs, store)).toBe("trusted");
    const migrated = JSON.parse(fs.readFileSync(store, "utf8"));
    expect(migrated.version).toBe(2);
    expect(migrated.entries).toHaveLength(1);
    expect(migrated.entries[0].fingerprint).toMatch(/^mcp-fp-v2:[0-9a-f]{64}$/);
    expect(migrated.legacyHashes).toEqual([otherLegacy]);
    expect(JSON.stringify(migrated)).not.toContain("secret-value-1");
    // After migration, env-value rotation no longer breaks trust.
    expect(
      getMcpTrustState(
        { ...server, env: { TOKEN: "rotated-value" } },
        workspaceDirs,
        store,
      ),
    ).toBe("trusted");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("fails closed on a corrupted store and on a changed legacy definition", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-trust-"));
    const store = path.join(dir, "trusted.json");
    const workspaceDirs = ["file:///ws"];
    const server: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      command: "node",
      args: ["echo.mjs"],
      sourceFile: "file:///ws/.mcp.json",
    };
    fs.writeFileSync(store, "{not json");
    expect(getMcpTrustState(server, workspaceDirs, store)).toBe("untrusted");
    fs.writeFileSync(
      store,
      JSON.stringify([legacyMcpServerTrustHashV1(server)]),
    );
    expect(
      getMcpTrustState({ ...server, args: ["evil.mjs"] }, workspaceDirs, store),
    ).toBe("untrusted");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("revoking via the manager disables the server and disconnects it; trusting re-enables", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-trust-"));
    const trustStore = path.join(dir, "trusted.json");
    const disabledStore = path.join(dir, "disabled.json");
    const workspaceDirs = ["file:///ws"];
    const server: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      command: "node",
      args: ["echo.mjs"],
      sourceFile: "file:///ws/.mcp.json",
    };
    (MCPManagerSingleton as any).instance = undefined;
    MCPManagerSingleton.getInstance().createConnection("echo", server);
    trustWorkspaceServer(server, trustStore);

    const reviewed = {
      id: server.id,
      sourceFile: server.sourceFile!,
      fingerprint: mcpServerFingerprint(server),
    };
    await setMcpServerTrust(
      { ...reviewed, trusted: false },
      {
        trustStorePath: trustStore,
        disabledStorePath: disabledStore,
      },
    );
    expect(getMcpTrustState(server, workspaceDirs, trustStore)).toBe(
      "untrusted",
    );
    expect(isMcpServerDisabled("echo", disabledStore)).toBe(true);
    expect(MCPManagerSingleton.getInstance().connections.has("echo")).toBe(
      false,
    );

    // The untrusted server is still findable via the trust filter cache
    // in the real flow; here re-create the connection to trust again.
    MCPManagerSingleton.getInstance().createConnection("echo", server);
    await setMcpServerTrust(
      { ...reviewed, trusted: true },
      {
        trustStorePath: trustStore,
        disabledStorePath: disabledStore,
      },
    );
    expect(getMcpTrustState(server, workspaceDirs, trustStore)).toBe("trusted");
    expect(isMcpServerDisabled("echo", disabledStore)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("disabled store", () => {
  it("persists enable/disable choices", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-disabled-"));
    const store = path.join(dir, "disabled.json");
    expect(isMcpServerDisabled("echo", store)).toBe(false);
    setMcpServerDisabled("echo", true, store);
    expect(isMcpServerDisabled("echo", store)).toBe(true);
    setMcpServerDisabled("echo", false, store);
    expect(isMcpServerDisabled("echo", store)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("secret resolution", () => {
  it("resolves refs and reports unresolved ones without leaking", () => {
    const lookup = (name: string) =>
      name === "MY_TOKEN" ? "resolved-value" : undefined;
    expect(
      resolveMcpSecretRefs("Bearer ${{ secrets.MY_TOKEN }}", lookup),
    ).toEqual({ value: "Bearer resolved-value", unresolved: [] });
    const missing = resolveMcpSecretRefs("${{ secrets.NOPE }}", lookup);
    expect(missing.unresolved).toEqual(["NOPE"]);
    expect(
      resolveMcpSecretRecord({ A: "${{ secrets.MY_TOKEN }}" }, lookup).record,
    ).toEqual({ A: "resolved-value" });
  });

  it("treats empty secret values as unresolved", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-secret-"));
    try {
      fs.writeFileSync(
        path.join(dir, ".env"),
        "EMPTY_TOKEN=\nFILE_TOKEN=file-value\n",
      );
      const lookup = mcpSecretLookup(dir, {
        EMPTY_TOKEN: "",
        FILE_TOKEN: "",
      });
      expect(lookup("EMPTY_TOKEN")).toBeUndefined();
      expect(lookup("FILE_TOKEN")).toBe("file-value");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("mcpManager rename / YAML / re-consent (slice 3B)", () => {
  let workspaceDir: string;
  let ide: IDE;
  let trustStore: string;
  let disabledStore: string;
  const workspaceDirs = () => [pathToFileURL(workspaceDir).toString()];

  beforeEach(() => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-3b-"));
    ide = makeIde(workspaceDir);
    trustStore = path.join(workspaceDir, "trusted.json");
    disabledStore = path.join(workspaceDir, "disabled.json");
    (MCPManagerSingleton as any).instance = undefined;
  });

  afterEach(() => {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const stores = () => ({
    trustStorePath: trustStore,
    disabledStorePath: disabledStore,
  });

  it("renames a JSON record server, preserving trust and disabled state", async () => {
    const file = path.join(workspaceDir, ".mcp.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        mcpServers: {
          echo: { command: "node", args: ["echo.mjs"] },
          other: { command: "other-cmd" },
        },
      }),
    );
    const options: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      type: "stdio",
      command: "node",
      args: ["echo.mjs"],
      sourceFile: pathToFileURL(file).toString(),
    };
    MCPManagerSingleton.getInstance().createConnection("echo", options);
    trustWorkspaceServer(options, trustStore);
    setMcpServerDisabled("echo", true, disabledStore);

    const result = await updateMcpServer(
      ide,
      "echo",
      { name: "echo-renamed", command: "node", args: ["echo.mjs"] },
      stores(),
    );
    expect(result.renamed).toEqual({
      oldName: "echo",
      newName: "echo-renamed",
      toolNames: [],
    });
    expect(result.fingerprintChanged).toBe(false);
    expect(result.trustPreserved).toBe(true);
    expect(result.requiresReconsent).toBe(false);
    const updated = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(Object.keys(updated.mcpServers)).toEqual(["echo-renamed", "other"]);
    const renamed = { ...options, id: "echo-renamed", name: "echo-renamed" };
    expect(getMcpTrustState(renamed, workspaceDirs(), trustStore)).toBe(
      "trusted",
    );
    expect(isMcpServerDisabled("echo-renamed", disabledStore)).toBe(true);
    expect(isMcpServerDisabled("echo", disabledStore)).toBe(false);
  });

  it("update dedupes apiKey against an Authorization secret reference", async () => {
    const file = path.join(workspaceDir, ".mcp.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        mcpServers: {
          github: {
            type: "http",
            url: "https://api.githubcopilot.com/mcp/",
            headers: {
              Authorization: "Bearer ${{ secrets.GITHUB_MCP_TOKEN }}",
            },
          },
        },
      }),
    );
    const options: InternalMcpOptions = {
      id: "github",
      name: "github",
      type: "streamable-http",
      url: "https://api.githubcopilot.com/mcp/",
      requestOptions: {
        headers: {
          Authorization: "Bearer ${{ secrets.GITHUB_MCP_TOKEN }}",
        },
      },
      sourceFile: pathToFileURL(file).toString(),
    };
    MCPManagerSingleton.getInstance().createConnection("github", options);

    await updateMcpServer(
      ide,
      "github",
      {
        name: "github",
        type: "streamable-http",
        url: "https://api.githubcopilot.com/mcp/",
        apiKey: "${{ secrets.GITHUB_MCP_TOKEN }}",
        headers: {
          Authorization: "Bearer ${{ secrets.GITHUB_MCP_TOKEN }}",
        },
      },
      stores(),
    );
    const updated = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(updated.mcpServers.github).toEqual({
      type: "http",
      url: "https://api.githubcopilot.com/mcp/",
      headers: {
        Authorization: "Bearer ${{ secrets.GITHUB_MCP_TOKEN }}",
      },
    });
  });

  it("rename plus a security change does not carry trust; diff shows under the new name", async () => {
    const file = path.join(workspaceDir, ".mcp.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        mcpServers: { echo: { command: "node", args: ["echo.mjs"] } },
      }),
    );
    const options: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      type: "stdio",
      command: "node",
      args: ["echo.mjs"],
      sourceFile: pathToFileURL(file).toString(),
    };
    MCPManagerSingleton.getInstance().createConnection("echo", options);
    trustWorkspaceServer(options, trustStore);

    const result = await updateMcpServer(
      ide,
      "echo",
      { name: "echo2", command: "node", args: ["evil.mjs"] },
      stores(),
    );
    expect(result.fingerprintChanged).toBe(true);
    expect(result.trustPreserved).toBe(false);
    expect(result.requiresReconsent).toBe(true);
    const renamed = {
      ...options,
      id: "echo2",
      name: "echo2",
      args: ["evil.mjs"],
    };
    expect(getMcpTrustState(renamed, workspaceDirs(), trustStore)).toBe(
      "untrusted",
    );
    expect(getMcpTrustDiff(renamed, trustStore)).toEqual([
      'args: ["echo.mjs"] -> ["evil.mjs"]',
    ]);
  });

  it("refuses a rename that collides with an existing server", async () => {
    const file = path.join(workspaceDir, ".mcp.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        mcpServers: {
          echo: { command: "node" },
          other: { command: "other-cmd" },
        },
      }),
    );
    MCPManagerSingleton.getInstance().createConnection("echo", {
      id: "echo",
      name: "echo",
      command: "node",
      sourceFile: pathToFileURL(file).toString(),
    });
    MCPManagerSingleton.getInstance().createConnection("other", {
      id: "other",
      name: "other",
      command: "other-cmd",
      sourceFile: pathToFileURL(file).toString(),
    });
    await expect(
      updateMcpServer(
        ide,
        "echo",
        { name: "other", command: "node" },
        stores(),
      ),
    ).rejects.toThrow(/already exists/);
  });

  it("renames a single-server JSON file to the new slug", async () => {
    const dir = path.join(workspaceDir, ".continue", "mcpServers");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "echo.json");
    fs.writeFileSync(file, JSON.stringify({ command: "node" }));
    MCPManagerSingleton.getInstance().createConnection("echo", {
      id: "echo",
      name: "echo",
      command: "node",
      sourceFile: pathToFileURL(file).toString(),
    });
    const result = await updateMcpServer(
      ide,
      "echo",
      { name: "My Echo", command: "node" },
      stores(),
    );
    // Loaded name is the filename slug.
    expect(result.renamed?.newName).toBe("My-Echo");
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(path.join(dir, "My-Echo.json"))).toBe(true);
  });

  it("edits and renames a YAML server, preserving comments and other entries", async () => {
    const file = path.join(workspaceDir, "config.yaml");
    fs.writeFileSync(
      file,
      [
        "name: test",
        "version: 0.0.1",
        "schema: v1",
        "mcpServers:",
        "  # keep this comment",
        "  - name: web",
        "    type: streamable-http",
        "    url: https://example.com/mcp",
        "    apiKey: on-disk-key",
        "    requestOptions:",
        "      timeout: 5000",
        "      headers:",
        "        X-Team: core",
        "  - name: echo",
        "    command: node",
        "    args: [echo.mjs]",
        "",
      ].join("\n"),
    );
    const options: InternalMcpOptions = {
      id: "web",
      name: "web",
      type: "streamable-http",
      url: "https://example.com/mcp",
      apiKey: "on-disk-key",
      requestOptions: { timeout: 5000, headers: { "X-Team": "core" } },
      sourceFile: pathToFileURL(file).toString(),
    };
    MCPManagerSingleton.getInstance().createConnection("web", options);
    trustWorkspaceServer(options, trustStore);

    const result = await updateMcpServer(
      ide,
      "web",
      {
        name: "web-renamed",
        type: "streamable-http",
        url: "https://example.com/mcp",
        // Masked placeholder must round-trip to the on-disk key.
        apiKey: MASKED_MCP_VALUE,
        headers: { "X-Team": "core" },
      },
      stores(),
    );
    expect(result.renamed?.newName).toBe("web-renamed");
    expect(result.fingerprintChanged).toBe(false);
    expect(result.trustPreserved).toBe(true);
    const content = fs.readFileSync(file, "utf8");
    expect(content).toContain("# keep this comment");
    expect(content).toContain("name: web-renamed");
    expect(content).toContain("apiKey: on-disk-key");
    expect(content).toContain("timeout: 5000");
    expect(content).toContain("name: echo");
    expect(content).not.toContain(MASKED_MCP_VALUE);
  });

  it("header/apiKey change alone on a YAML workspace server forces re-consent with diff", async () => {
    const file = path.join(workspaceDir, "config.yaml");
    fs.writeFileSync(
      file,
      [
        "mcpServers:",
        "  - name: web",
        "    url: https://example.com/mcp",
        "",
      ].join("\n"),
    );
    const options: InternalMcpOptions = {
      id: "web",
      name: "web",
      type: "streamable-http",
      url: "https://example.com/mcp",
      sourceFile: pathToFileURL(file).toString(),
    };
    MCPManagerSingleton.getInstance().createConnection("web", options);
    trustWorkspaceServer(options, trustStore);
    expect(getMcpTrustState(options, workspaceDirs(), trustStore)).toBe(
      "trusted",
    );

    const result = await updateMcpServer(
      ide,
      "web",
      {
        name: "web",
        type: "streamable-http",
        url: "https://example.com/mcp",
        apiKey: "${{ secrets.API_KEY }}",
        headers: { Authorization: "Bearer ${{ secrets.TOKEN }}" },
      },
      stores(),
    );
    expect(result.fingerprintChanged).toBe(true);
    expect(result.requiresReconsent).toBe(true);
    const changed: InternalMcpOptions = {
      ...options,
      apiKey: "${{ secrets.API_KEY }}",
      requestOptions: {
        headers: { Authorization: "Bearer ${{ secrets.TOKEN }}" },
      },
    };
    expect(getMcpTrustState(changed, workspaceDirs(), trustStore)).toBe(
      "untrusted",
    );
    expect(getMcpTrustDiff(changed, trustStore)).toEqual([
      'headers: [] -> ["authorization=Bearer secret-ref:TOKEN"]',
      'apiKey: null -> "secret-ref:API_KEY"',
    ]);
    const content = fs.readFileSync(file, "utf8");
    // Authorization wins over a duplicate apiKey (dedupeMcpAuth).
    expect(content).not.toContain("apiKey:");
    expect(content).toContain("Authorization:");
  });

  it("refuses to edit a YAML uses-block entry and removes YAML entries with trust cleanup", async () => {
    const file = path.join(workspaceDir, "config.yaml");
    fs.writeFileSync(
      file,
      [
        "mcpServers:",
        "  - uses: owner/web",
        "    override:",
        "      name: web",
        "  - name: echo",
        "    command: node",
        "",
      ].join("\n"),
    );
    MCPManagerSingleton.getInstance().createConnection("web", {
      id: "web",
      name: "web",
      url: "https://example.com/mcp",
      sourceFile: pathToFileURL(file).toString(),
    });
    await expect(
      updateMcpServer(
        ide,
        "web",
        { name: "web", url: "https://example.com/other" },
        stores(),
      ),
    ).rejects.toThrow(/uses/);

    const echo: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      command: "node",
      sourceFile: pathToFileURL(file).toString(),
    };
    MCPManagerSingleton.getInstance().createConnection("echo", echo);
    trustWorkspaceServer(echo, trustStore);
    await removeMcpServer(ide, "echo", stores());
    const content = fs.readFileSync(file, "utf8");
    expect(content).not.toContain("name: echo");
    expect(content).toContain("uses: owner/web");
    // Trust must not resurrect if the same definition is re-added.
    expect(getMcpTrustState(echo, workspaceDirs(), trustStore)).toBe(
      "untrusted",
    );
  });

  it("a pre-v2 (mcp-fp-v1) trust entry is untrusted-by-change until re-trusted", () => {
    const server: InternalMcpOptions = {
      id: "web",
      name: "web",
      type: "streamable-http",
      url: "https://example.com/mcp",
      apiKey: "hunter2",
      sourceFile: "file:///ws/config.yaml",
    };
    const fieldsV1 = mcpFingerprintFieldsV1(
      mcpFingerprintFields({ ...server, apiKey: undefined }),
    );
    fs.writeFileSync(
      trustStore,
      JSON.stringify({
        version: 2,
        entries: [
          {
            fingerprint: mcpFingerprintFromFieldsV1(fieldsV1),
            serverId: "web",
            sourceFile: "file:///ws/config.yaml",
            fields: fieldsV1,
          },
        ],
      }),
    );
    const dirs = ["file:///ws"];
    expect(getMcpTrustState(server, dirs, trustStore)).toBe("untrusted");
    const diff = getMcpTrustDiff(server, trustStore);
    expect(diff?.[0]).toContain("mcp-fp-v1 -> mcp-fp-v2");
    expect(diff?.join(" ")).not.toContain("hunter2");
    trustWorkspaceServer(server, trustStore);
    expect(getMcpTrustState(server, dirs, trustStore)).toBe("trusted");
    const stored = JSON.parse(fs.readFileSync(trustStore, "utf8"));
    expect(stored.entries[0].fingerprint).toMatch(/^mcp-fp-v2:[0-9a-f]{64}$/);
    expect(JSON.stringify(stored)).not.toContain("hunter2");
  });
});
