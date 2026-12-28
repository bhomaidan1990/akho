import { describe, expect, it } from "vitest";
import {
  agentPluginServerDisplayName,
  agentPluginServerId,
  AGENT_PLUGIN_MANIFEST_SCHEMA,
  AGENT_PLUGIN_MCP_SCHEMA,
  createAgentPluginPackage,
  createAgentPluginServerConfig,
  getAgentPluginInstanceId,
  loadAgentPluginMcpServers,
  validateManifest,
  validateServer,
  validateAkhoExtension,
} from "./agentPlugins";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { IDE, FileType } from "../..";

function makePluginIde(workspaceDir: string): IDE {
  return {
    getWorkspaceDirs: async () => [pathToFileURL(workspaceDir).toString()],
    fileExists: async (uri: string) => fs.existsSync(fileURLToPath(uri)),
    readFile: async (uri: string) =>
      fs.readFileSync(fileURLToPath(uri), "utf8"),
    listDir: async (uri: string) =>
      fs.readdirSync(fileURLToPath(uri)).map((name) => {
        const stat = fs.lstatSync(path.join(fileURLToPath(uri), name));
        const type = stat.isSymbolicLink() ? 64 : stat.isDirectory() ? 2 : 1;
        return [name, type as FileType];
      }),
  } as unknown as IDE;
}

describe("Agent Plugins 1.1.0 packaging", () => {
  it("loads standard MCP packages and isolates invalid server entries", async () => {
    const workspace = fs.mkdtempSync(
      path.join(os.tmpdir(), "akho-agent-plugin-load-"),
    );
    const pluginRoot = path.join(
      workspace,
      ".continue",
      "plugins",
      "remote-tools",
    );
    fs.mkdirSync(pluginRoot, { recursive: true });
    fs.writeFileSync(
      path.join(pluginRoot, "plugin.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
        name: "remote-tools",
      }),
    );
    fs.writeFileSync(
      path.join(pluginRoot, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          api: {
            type: "streamable-http",
            url: "https://example.com/mcp",
            extensions: {
              "com.akho.desktop": {
                apiKey: "${{ secrets.REMOTE_API_KEY }}",
              },
            },
          },
          invalid: {
            type: "stdio",
            command: "../../outside",
          },
        },
      }),
    );
    try {
      const result = await loadAgentPluginMcpServers(
        makePluginIde(workspace),
        undefined,
        false,
      );
      expect(result.mcpServers).toHaveLength(1);
      expect(result.mcpServers[0]).toMatchObject({
        id: "agent-plugin:remote-tools/api",
        name: "remote-tools.api",
        type: "streamable-http",
        url: "https://example.com/mcp",
        apiKey: "${{ secrets.REMOTE_API_KEY }}",
        agentPlugin: {
          pluginName: "remote-tools",
          serverKey: "api",
        },
      });
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].message).toContain(
        "Skipped Agent Plugin MCP server remote-tools/invalid",
      );
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("keeps a legacy server id for one-server packages and namespaces multi-server packages", () => {
    expect(agentPluginServerId("blender-lab", "blender-lab")).toBe(
      "blender-lab",
    );
    expect(agentPluginServerId("acme.tools", "github")).toBe(
      "agent-plugin:acme.tools/github",
    );
  });

  it("preserves single-server names and qualifies multi-server names", () => {
    expect(agentPluginServerDisplayName("blender-lab", "blender-lab")).toBe(
      "blender-lab",
    );
    expect(agentPluginServerDisplayName("acme.tools", "github")).toBe(
      "acme.tools.github",
    );
  });

  it("writes the standard manifest and MCP config and keeps secrets in Akho extensions", () => {
    const pkg = createAgentPluginPackage({
      name: "GitHub",
      url: "https://api.githubcopilot.com/mcp/?tenant=public",
      type: "streamable-http",
      headers: {
        Authorization: "Bearer ${{ secrets.GITHUB_MCP_TOKEN }}",
        "X-MCP-Toolsets": "repos,issues,pull_requests",
      },
    });
    const manifest = JSON.parse(pkg.pluginJson);
    const mcp = JSON.parse(pkg.mcpJson);
    expect(manifest).toMatchObject({
      $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
      name: "github",
      displayName: "GitHub",
    });
    expect(mcp.$schema).toBe(AGENT_PLUGIN_MCP_SCHEMA);
    expect(mcp.mcpServers.GitHub).toMatchObject({
      type: "streamable-http",
      headers: { "X-MCP-Toolsets": "repos,issues,pull_requests" },
    });
    expect(
      JSON.stringify({
        url: mcp.mcpServers.GitHub.url,
        headers: mcp.mcpServers.GitHub.headers,
      }),
    ).not.toContain("GITHUB_MCP_TOKEN");
    expect(
      mcp.mcpServers.GitHub.extensions["com.akho.desktop"].secretHeaders
        .Authorization,
    ).toBe("Bearer ${{ secrets.GITHUB_MCP_TOKEN }}");
  });

  it("moves secret environment values into the Akho extension and supports plugin cwd placeholders", () => {
    const server = createAgentPluginServerConfig({
      name: "local-tool",
      command: "node",
      args: ["server.mjs", "${PLUGIN_ROOT}/config.json"],
      cwd: "${PLUGIN_ROOT}",
      env: {
        MODE: "read-only",
        API_TOKEN: "${{ secrets.API_TOKEN }}",
      },
    });
    expect(server).toMatchObject({
      type: "stdio",
      command: "node",
      cwd: "${PLUGIN_ROOT}",
      env: { MODE: "read-only" },
      extensions: {
        "com.akho.desktop": {
          secretEnv: { API_TOKEN: "${{ secrets.API_TOKEN }}" },
        },
      },
    });
    expect(JSON.stringify(server.env ?? {})).not.toContain("API_TOKEN");
  });

  it("keeps an MCP API key in the Akho extension and rejects insecure remote URLs", () => {
    const pkg = createAgentPluginPackage({
      name: "remote-api",
      url: "https://example.com/mcp",
      apiKey: "${{ secrets.REMOTE_API_KEY }}",
    });
    const server = JSON.parse(pkg.mcpJson).mcpServers["remote-api"];
    expect(server.extensions["com.akho.desktop"].apiKey).toBe(
      "${{ secrets.REMOTE_API_KEY }}",
    );
    expect(server.url).toBe("https://example.com/mcp");
    expect(() =>
      createAgentPluginPackage({
        name: "insecure",
        url: "http://example.com/mcp",
      }),
    ).toThrow(/HTTPS/);
  });

  it("validates the Akho extension secret boundary", () => {
    expect(
      validateAkhoExtension({
        secretEnv: { PLUGIN_ROOT: "${{ secrets.OVERRIDE }}" },
      }).extension,
    ).toBeUndefined();
    expect(
      validateAkhoExtension({
        secretHeaders: { "Bad Header": "${{ secrets.HEADER }}" },
      }).extension,
    ).toBeUndefined();
    expect(
      validateAkhoExtension({
        secretUrl: "http://example.com/mcp?token=${{ secrets.API_TOKEN }}",
      }).extension,
    ).toBeUndefined();
    expect(
      validateAkhoExtension({
        secretUrl: "https://example.com/mcp?token=${{ secrets.API_TOKEN }}",
      }).extension,
    ).toBeDefined();
  });

  it("keeps a non-portable local command in the Akho extension", () => {
    const server = createAgentPluginServerConfig({
      name: "local-node",
      command: "/opt/node/bin/node",
      args: ["server.mjs"],
    });
    expect(server).toMatchObject({
      type: "stdio",
      command: "node",
      extensions: {
        "com.akho.desktop": { localCommand: "/opt/node/bin/node" },
      },
    });
    expect(
      validateAkhoExtension({ localCommand: "/opt/node/bin/node" }).extension,
    ).toBeDefined();
    expect(
      validateAkhoExtension({ localCommand: "" }).extension,
    ).toBeUndefined();
  });

  it("rejects reserved plugin process variables and malformed HTTP headers", () => {
    expect(() =>
      createAgentPluginServerConfig({
        name: "reserved",
        command: "node",
        env: { PLUGIN_ROOT: "/tmp/override" },
      }),
    ).toThrow(/reserved by Agent Plugins/);
    expect(() =>
      createAgentPluginServerConfig({
        name: "headers",
        url: "https://example.com/mcp",
        headers: { "Bad Header": "value" },
      }),
    ).toThrow(/Invalid header/);
  });

  it("rejects plaintext credential arguments but accepts secret references", () => {
    const rejectedArgs = [
      ["--token", "plaintext-secret-value"],
      ["--auth", "plaintext-secret-value"],
      ["--key", "plaintext-secret-value"],
      ["--jwt", "plaintext-secret-value"],
      ["--api-key=plaintext-secret-value"],
      ["GITHUB_TOKEN=plaintext-secret-value"],
      ["--header", "Authorization: Bearer plaintext-secret-value"],
      ["--header=Authorization: Bearer plaintext-secret-value"],
      ["-H=Authorization: Bearer plaintext-secret-value"],
    ];
    for (const args of rejectedArgs) {
      expect(() =>
        createAgentPluginServerConfig({
          name: "argument-secret",
          command: "node",
          args,
        }),
      ).toThrow(/plaintext credential/);
    }

    expect(
      createAgentPluginServerConfig({
        name: "argument-secret",
        command: "node",
        args: [
          "--token",
          "${{ secrets.API_TOKEN }}",
          "--api-key=${{ secrets.API_KEY }}",
          "--header",
          "Authorization: Bearer ${{ secrets.HEADER_TOKEN }}",
        ],
      }).args,
    ).toEqual([
      "--token",
      "${{ secrets.API_TOKEN }}",
      "--api-key=${{ secrets.API_KEY }}",
      "--header",
      "Authorization: Bearer ${{ secrets.HEADER_TOKEN }}",
    ]);
  });

  it("gives same-name plugin packages distinct stable instance identities", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "akho-plugin-instance-"));
    try {
      const workspaceRoot = path.join(
        root,
        "workspace",
        ".continue",
        "plugins",
        "same-name",
      );
      const globalRoot = path.join(root, "global", "plugins", "same-name");
      const workspaceId = getAgentPluginInstanceId(
        workspaceRoot,
        "workspace",
      );
      const globalId = getAgentPluginInstanceId(globalRoot, "user");
      expect(workspaceId).not.toBe(globalId);
      expect(
        getAgentPluginInstanceId(workspaceRoot, "user"),
      ).not.toBe(workspaceId);
      expect(
        getAgentPluginInstanceId(workspaceRoot, "workspace"),
      ).toBe(workspaceId);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves the single-server HTTP identity when loading a plugin package", async () => {
    const workspace = fs.mkdtempSync(
      path.join(os.tmpdir(), "akho-agent-plugin-http-identity-"),
    );
    const pluginRoot = path.join(
      workspace,
      ".continue",
      "plugins",
      "github",
    );
    fs.mkdirSync(pluginRoot, { recursive: true });
    fs.writeFileSync(
      path.join(pluginRoot, "plugin.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
        name: "github",
      }),
    );
    fs.writeFileSync(
      path.join(pluginRoot, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          github: {
            type: "streamable-http",
            url: "https://example.com/mcp",
          },
        },
      }),
    );
    try {
      const result = await loadAgentPluginMcpServers(
        makePluginIde(workspace),
        undefined,
        false,
      );
      expect(result.errors).toEqual([]);
      expect(result.mcpServers).toHaveLength(1);
      expect(result.mcpServers[0]).toMatchObject({
        id: "github",
        name: "github",
        type: "streamable-http",
      });
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("does not package plaintext credentials", () => {
    expect(() =>
      createAgentPluginPackage({
        name: "unsafe",
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer plaintext-token" },
      }),
    ).toThrow(/secret reference/);
    expect(() =>
      createAgentPluginPackage({
        name: "unsafe",
        command: "node",
        env: { API_TOKEN: "plaintext-token" },
      }),
    ).toThrow(/secret reference/);
  });

  it("rejects non-object extension namespace values", () => {
    expect(
      validateManifest({
        $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
        name: "bad-extension",
        extensions: { "com.example.plugin": "not-an-object" },
      }).manifest,
    ).toBeUndefined();
    expect(
      validateManifest({
        $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
        name: "good-extension",
        extensions: { "com.example.plugin": { enabled: true } },
      }).manifest?.name,
    ).toBe("good-extension");
  });

  it("validates the manifest schema version and portable name", () => {
    expect(
      validateManifest({
        $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
        name: "acme.tools",
      }).manifest?.name,
    ).toBe("acme.tools");
    expect(
      validateManifest({
        $schema: "https://example.com/plugin.schema.json",
        name: "bad--name",
      }).manifest,
    ).toBeUndefined();
  });

  it("rejects credential-bearing arguments in third-party MCP packages", () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "akho-plugin-args-"),
    );
    try {
      expect(
        validateServer(
          {
            type: "stdio",
            command: "node",
            args: ["--token", "plaintext-secret-value"],
          },
          root,
        ).server,
      ).toBeUndefined();
      expect(
        validateServer(
          {
            type: "stdio",
            command: "node",
            args: ["--token", "${{ secrets.API_TOKEN }}"],
          },
          root,
        ).server,
      ).toBeDefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects escaping package commands and closed-schema violations", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "akho-agent-plugin-"));
    fs.mkdirSync(path.join(root, "bin"));
    fs.writeFileSync(path.join(root, "bin", "server"), "");
    expect(
      validateServer(
        {
          type: "stdio",
          command: "./bin/server",
        },
        root,
      ).server,
    ).toBeDefined();
    expect(
      validateServer(
        {
          type: "stdio",
          command: "./../../outside",
        },
        root,
      ).server,
    ).toBeUndefined();
    expect(
      validateServer(
        {
          type: "stdio",
          command: "node",
          unexpected: true,
        },
        root,
      ).server,
    ).toBeUndefined();
    fs.rmSync(root, { recursive: true, force: true });
  });
});
