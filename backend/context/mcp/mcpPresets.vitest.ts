import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IDE } from "../..";
import {
  CHROME_DEVTOOLS_ALLOWED_TOOLS,
  CHROME_DEVTOOLS_READ_ONLY_TOOLS,
  CODE_REVIEW_GRAPH_ALLOWED_TOOLS,
  CODE_REVIEW_GRAPH_MAX_TOOL_OUTPUT_CHARS,
  CRAWL4AI_ALLOWED_TOOLS,
  CRAWL4AI_MAX_TOOL_OUTPUT_CHARS,
  CRAWL4AI_MCP_URL,
  findMcpPreset,
  GITHUB_MCP_TOOLSETS,
  GITHUB_MCP_URL,
  isMcpPresetAdded,
  MCP_PRESETS,
  mcpPresetToolModalities,
  mcpPresetToolPolicy,
  PENPOT_MCP_SECRET_NAME,
  PENPOT_MCP_URL,
} from "@continuedev/shared/context/mcp/mcpPresets";
import { normalizeMcpServerInput } from "@continuedev/shared/context/mcp/mcpServerInput";
import {
  mcpSecretLookup,
  resolveMcpSecretRefs,
  resolveMcpUrlSecrets,
} from "./resolveMcpSecrets";
import { addMcpServers } from "./mcpManager";
import {
  isMcpServerDisabled,
  readDisabledMcpServers,
  setMcpServerDisabled,
} from "./mcpDisabledStore";
import { MCPManagerSingleton } from "./MCPManagerSingleton";

describe("MCP presets", () => {
  it("every preset is workspace-scoped and valid; only code-review-graph starts enabled", () => {
    expect(MCP_PRESETS.length).toBeGreaterThan(0);
    for (const preset of MCP_PRESETS) {
      expect(preset.scope).toBe("workspace");
      expect(preset.startDisabled).toBe(preset.id !== "code-review-graph");
      expect(preset.description.length).toBeGreaterThan(20);
      expect(preset.setupNote.length).toBeGreaterThan(20);
      expect(() => normalizeMcpServerInput(preset.server)).not.toThrow();
    }
  });

  it("offers no REA preset", () => {
    expect(findMcpPreset("rea")).toBeUndefined();
  });

  it("offers only the official Blender Lab preset for Blender", () => {
    expect(findMcpPreset("blender")).toBeUndefined();
    const blenderPresets = MCP_PRESETS.filter((preset) =>
      preset.title.toLowerCase().includes("blender"),
    );
    expect(blenderPresets.map((preset) => preset.id)).toEqual(["blender-lab"]);
  });

  it("Blender Lab preset pins the official server to a commit", () => {
    const lab = findMcpPreset("blender-lab");
    expect(lab?.startDisabled).toBe(true);
    expect(lab?.server.command).toBe("uvx");
    expect(lab?.server.args?.[1]).toMatch(
      /^git\+https:\/\/projects\.blender\.org\/lab\/blender_mcp\.git@[0-9a-f]{40}#subdirectory=mcp$/,
    );
    expect(lab?.setupNote).toMatch(/Blender 5\.1/);
    expect(isMcpPresetAdded(lab!, [{ name: "other" }])).toBe(false);
  });

  it("Next AI Draw.io preset pins the server and names the npx requirement", () => {
    const drawio = findMcpPreset("next-ai-draw-io");
    expect(drawio?.startDisabled).toBe(true);
    expect(drawio?.scope).toBe("workspace");
    expect(drawio?.server).toMatchObject({
      name: "next-ai-draw-io",
      type: "stdio",
      command: "npx",
      args: ["-y", "@next-ai-drawio/mcp-server@0.4.15"],
    });
    expect(
      typeof drawio?.server.sessionRecovery === "object"
        ? drawio.server.sessionRecovery.initTool
        : undefined,
    ).toBe("start_session");
    expect(drawio?.setupNote).toMatch(/Node\.js 18/);
    expect(drawio?.setupNote).toMatch(/127\.0\.0\.1:6002/);
    expect(drawio?.setupNote).toMatch(/BROWSER=none/);
    expect(drawio?.description).toMatch(/not the official draw\.io MCP/);
    expect(isMcpPresetAdded(drawio!, [{ name: "other" }])).toBe(false);
    expect(
      isMcpPresetAdded(drawio!, [
        { name: "mine", command: "npx", args: drawio!.server.args },
      ]),
    ).toBe(true);
  });

  it("Chrome DevTools preset is pinned, isolated and telemetry-free", () => {
    const preset = findMcpPreset("chrome-devtools")!;
    expect(preset.startDisabled).toBe(true);
    expect(preset.server).toEqual({
      name: "chrome-devtools",
      type: "stdio",
      command: "npx",
      args: [
        "-y",
        "chrome-devtools-mcp@1.17.0",
        "--isolated",
        "--no-usage-statistics",
        "--no-performance-crux",
        "--no-javascript-evaluation",
        "--redact-network-headers",
      ],
      env: { CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1" },
    });
    expect(preset.server.args).not.toContain("--autoConnect");
    expect(preset.server.args).not.toContain("--browserUrl");
    expect(preset.setupNote).toMatch(/isolated throwaway Chrome profile/);
    expect(preset.setupNote).toMatch(/never silently switch/);
    expect(preset.description).toMatch(/bundled chrome-devtools skill/);
    expect(preset.description).toMatch(/Chrome extension/);
    expect(preset.description).toMatch(/JavaScript evaluation.*withheld/);
    for (const denied of [
      "evaluate_script",
      "set_logpoints",
      "upload_file",
      "take_heapsnapshot",
      "screencast_start",
      "screencast_stop",
    ]) {
      expect(CHROME_DEVTOOLS_ALLOWED_TOOLS).not.toContain(denied);
    }
    expect(CHROME_DEVTOOLS_READ_ONLY_TOOLS).toContain("list_pages");
    expect(CHROME_DEVTOOLS_READ_ONLY_TOOLS).not.toContain("click");
    // Recognized invocations keep the policy even if safety flags
    // are edited out; unrelated wrappers carry no preset guarantee.
    for (const server of [
      preset.server,
      { command: "npx", args: ["chrome-devtools-mcp"] },
      { command: "C:\\tools\\npx.cmd", args: ["-y", "chrome-devtools-mcp@9"] },
      { command: "/usr/local/bin/chrome-devtools-mcp", args: [] },
    ]) {
      const policy = mcpPresetToolPolicy(server);
      expect(policy?.id).toBe("chrome-devtools");
      expect(policy?.allowedTools).toEqual(CHROME_DEVTOOLS_ALLOWED_TOOLS);
    }
    expect(
      mcpPresetToolPolicy({
        command: "npx",
        args: ["other-server", "chrome-devtools-mcp"],
      }),
    ).toBeUndefined();
    expect(
      mcpPresetToolPolicy({ command: "my-wrapper", args: ["serve"] }),
    ).toBeUndefined();
  });

  it("FFmpeg preset pins ffmpeg-skill and names the doctor check", () => {
    const preset = findMcpPreset("ffmpeg")!;
    expect(preset.startDisabled).toBe(true);
    expect(preset.scope).toBe("workspace");
    expect(preset.homepage).toBe("https://github.com/kajisho5/ffmpeg-skill");
    expect(preset.server).toEqual({
      name: "ffmpeg",
      type: "stdio",
      command: "npx",
      args: ["-y", "ffmpeg-skill@5.5.0", "mcp"],
    });
    expect(preset.setupNote).toMatch(/FFmpeg 6\.1 or newer/);
    expect(preset.setupNote).toMatch(/libx264/);
    expect(preset.setupNote).toMatch(/ffmpeg-skill@5\.5\.0 doctor/);
    expect(preset.setupNote).toMatch(/nothing is installed/);
    expect(preset.setupNote).toMatch(/workspace trust/);
    expect(preset.description).toMatch(/bundled ffmpeg skill/);
    // No Akho-side allowlist: trust and per-call approval are the boundary.
    expect(mcpPresetToolPolicy(preset.server)).toBeUndefined();
    expect(isMcpPresetAdded(preset, [{ name: "other" }])).toBe(false);
    expect(
      isMcpPresetAdded(preset, [
        { name: "mine", command: "npx", args: preset.server.args },
      ]),
    ).toBe(true);
  });

  it("isMcpPresetAdded matches by name or by command+args", () => {
    const blender = findMcpPreset("blender-lab")!;
    expect(isMcpPresetAdded(blender, [])).toBe(false);
    expect(isMcpPresetAdded(blender, [{ name: "blender-lab" }])).toBe(true);
    expect(
      isMcpPresetAdded(blender, [
        { name: "scene", command: "uvx", args: blender.server.args },
      ]),
    ).toBe(true);
    expect(
      isMcpPresetAdded(blender, [
        { name: "other", command: "uvx", args: ["x"] },
      ]),
    ).toBe(false);
  });
});

describe("adding a preset disabled", () => {
  let workspaceDir: string;
  let ide: IDE;

  beforeEach(() => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-preset-"));
    ide = {
      getWorkspaceDirs: async () => [pathToFileURL(workspaceDir).toString()],
      fileExists: async (uri: string) => fs.existsSync(new URL(uri)),
      writeFile: async (uri: string, contents: string) =>
        fs.writeFileSync(new URL(uri), contents),
      removeFile: async (uri: string) => fs.rmSync(new URL(uri)),
    } as unknown as IDE;
  });

  afterEach(() => {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  it("writes a standard Agent Plugin package and persists its server disabled", async () => {
    const blender = findMcpPreset("blender-lab")!;
    const disabledStorePath = path.join(workspaceDir, "disabled.json");
    await addMcpServers(ide, [blender.server], blender.scope, {
      disabled: blender.startDisabled,
      disabledStorePath,
    });
    const pluginDir = path.join(
      workspaceDir,
      ".continue",
      "plugins",
      "blender-lab",
    );
    const manifest = JSON.parse(
      fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"),
    );
    const content = JSON.parse(
      fs.readFileSync(path.join(pluginDir, "mcp.json"), "utf8"),
    );
    expect(manifest).toMatchObject({
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: "blender-lab",
    });
    expect(content).toEqual({
      $schema: "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
      mcpServers: {
        "blender-lab": {
          type: "stdio",
          command: "uvx",
          args: blender.server.args,
          extensions: {
            "com.akho.desktop": {
              workingDirectory: pathToFileURL(workspaceDir).toString(),
            },
          },
        },
      },
    });
    expect(isMcpServerDisabled("blender-lab", disabledStorePath)).toBe(true);
  });

  it("disabled state is read back from disk (survives reload/restart)", async () => {
    const blender = findMcpPreset("blender-lab")!;
    const disabledStorePath = path.join(workspaceDir, "disabled.json");
    await addMcpServers(ide, [blender.server], blender.scope, {
      disabled: blender.startDisabled,
      disabledStorePath,
    });
    // A fresh read of the persisted store, as config load does after a
    // restart, still reports the preset disabled.
    expect(readDisabledMcpServers(disabledStorePath)).toContain("blender-lab");
    expect(isMcpServerDisabled("blender-lab", disabledStorePath)).toBe(true);
  });

  it("adding a preset never starts the server", async () => {
    const blender = findMcpPreset("blender-lab")!;
    const disabledStorePath = path.join(workspaceDir, "disabled.json");
    await addMcpServers(ide, [blender.server], blender.scope, {
      disabled: blender.startDisabled,
      disabledStorePath,
    });
    // addMcpServers only writes the definition + disabled flag; no
    // connection is created, so nothing can start or inject tools
    // until the user enables it through trust on a later load.
    expect(
      MCPManagerSingleton.getInstance().getConnection("blender-lab"),
    ).toBeUndefined();
  });

  it("rolls back the written definition if persisting disabled fails", async () => {
    const blender = findMcpPreset("blender-lab")!;
    // A directory as the store path makes the disabled-state write fail
    // after the server JSON has already been written.
    await expect(
      addMcpServers(ide, [blender.server], blender.scope, {
        disabled: true,
        disabledStorePath: workspaceDir,
      }),
    ).rejects.toThrow();
    expect(
      fs.existsSync(
        path.join(
          workspaceDir,
          ".continue",
          "plugins",
          "blender-lab",
          "mcp.json",
        ),
      ),
    ).toBe(false);
  });
});

describe("Crawl4AI preset", () => {
  const preset = findMcpPreset("crawl4ai")!;

  it("holds a secret reference, never a key", () => {
    expect(preset.server.headers).toEqual({
      Authorization: "Bearer ${{ secrets.CRAWL4AI_API_KEY }}",
    });
  });

  it("exposes only search and caps output; scraping remains disabled", () => {
    expect(preset.startDisabled).toBe(true);
    expect(preset.scope).toBe("workspace");
    expect(preset.server).toMatchObject({
      name: "crawl4ai",
      type: "streamable-http",
      url: CRAWL4AI_MCP_URL,
    });
    expect(CRAWL4AI_ALLOWED_TOOLS).toEqual(["search"]);
    const policy = mcpPresetToolPolicy({ url: CRAWL4AI_MCP_URL });
    expect(policy?.allowedTools).toEqual(["search"]);
    expect(policy?.maxOutputChars).toBe(CRAWL4AI_MAX_TOOL_OUTPUT_CHARS);
    for (const denied of [
      "scrape",
      "run_tool",
      "find_tool",
      "extract",
      "site",
      "scan",
      "watch",
      "batch",
      "jobs_submit",
      "topup",
      "spend_cap",
      "recharge",
      "execute_js",
    ]) {
      expect(policy?.allowedTools).not.toContain(denied);
    }
    expect(preset.setupNote).toMatch(/Web page reader/);
    expect(preset.setupNote).toMatch(/secret reference/);
  });

  it("policy fails closed for every hosted HTTPS URL variant", () => {
    expect(
      mcpPresetToolPolicy({ url: "https://api.crawl4ai.com/mcp/" }),
    ).toBeDefined();
    expect(
      mcpPresetToolPolicy({ url: "https://api.crawl4ai.com./mcp" }),
    ).toBeDefined();
    expect(
      mcpPresetToolPolicy({ url: "http://api.crawl4ai.com/mcp" }),
    ).toBeUndefined();
    expect(
      mcpPresetToolPolicy({ url: "https://example.com/mcp" }),
    ).toBeUndefined();
    expect(
      mcpPresetToolPolicy({ url: "https://api.crawl4ai.com/other" }),
    ).toBeDefined();
    expect(
      mcpPresetToolPolicy({ url: "https://api.crawl4ai.com/mcp?debug=1" }),
    ).toBeDefined();
    expect(
      mcpPresetToolPolicy({ url: "https://api.crawl4ai.com/mcp#fragment" }),
    ).toBeDefined();
    expect(mcpPresetToolPolicy({})).toBeUndefined();
  });

  it("header secret reference resolves only from the lookup", () => {
    const header = preset.server.headers!.Authorization;
    expect(
      resolveMcpSecretRefs(header, (name) =>
        name === "CRAWL4AI_API_KEY" ? "dummy-test-key" : undefined,
      ),
    ).toEqual({ value: "Bearer dummy-test-key", unresolved: [] });
    expect(resolveMcpSecretRefs(header, () => undefined).unresolved).toEqual([
      "CRAWL4AI_API_KEY",
    ]);
  });

  it("desktop-injected key wins over a stale .env entry", () => {
    const globalDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-secret-"));
    try {
      fs.writeFileSync(
        path.join(globalDir, ".env"),
        "CRAWL4AI_API_KEY=stale-file-key\n",
      );
      const lookup = mcpSecretLookup(globalDir, {
        CRAWL4AI_API_KEY: "keychain-key",
      });
      expect(lookup("CRAWL4AI_API_KEY")).toBe("keychain-key");
      expect(
        resolveMcpSecretRefs(preset.server.headers!.Authorization, lookup),
      ).toEqual({ value: "Bearer keychain-key", unresolved: [] });
    } finally {
      fs.rmSync(globalDir, { recursive: true, force: true });
    }
  });

  it("is matched by URL, not by the missing command of other URL servers", () => {
    expect(
      isMcpPresetAdded(preset, [
        { name: "other", url: "https://example.com/mcp" },
      ]),
    ).toBe(false);
    expect(
      isMcpPresetAdded(preset, [{ name: "mine", url: preset.server.url }]),
    ).toBe(true);
  });
});

describe("GitHub preset", () => {
  const preset = findMcpPreset("github")!;

  it("asks for read/write toolsets and holds a secret reference, never a token", () => {
    expect(preset.title).toBe("GitHub (read/write)");
    expect(preset.server.url).toBe(GITHUB_MCP_URL);
    expect(preset.server.headers).toEqual({
      Authorization: "Bearer ${{ secrets.GITHUB_MCP_TOKEN }}",
      "X-MCP-Toolsets": GITHUB_MCP_TOOLSETS,
    });
    expect(GITHUB_MCP_TOOLSETS).toBe("all");
    expect(preset.server.headers).not.toHaveProperty("X-MCP-Readonly");
    expect(preset.server.headers).not.toHaveProperty("X-MCP-Tools");
  });

  it("imposes no allowlist or output cap, only the untrusted notice", () => {
    for (const url of [
      GITHUB_MCP_URL,
      "https://api.githubcopilot.com./mcp/",
      "https://api.githubcopilot.com/mcp/x/all",
      "https://api.githubcopilot.com/mcp/?toolsets=all#x",
    ]) {
      const policy = mcpPresetToolPolicy({ url });
      expect(policy?.allowedTools).toBeUndefined();
      expect(policy?.maxOutputChars).toBeUndefined();
      expect(policy?.outputNotice).toMatch(/^\[UNTRUSTED GITHUB CONTENT/);
    }
    expect(
      mcpPresetToolPolicy({ url: "https://githubcopilot.com/mcp/" }),
    ).toBeUndefined();
  });
});

describe("Penpot preset", () => {
  const preset = findMcpPreset("penpot")!;

  it("defaults to self-hosted Penpot and holds a secret reference, never a key", () => {
    expect(preset.startDisabled).toBe(true);
    expect(preset.scope).toBe("workspace");
    expect(preset.server).toEqual({
      name: "penpot",
      type: "streamable-http",
      url: PENPOT_MCP_URL,
    });
    expect(PENPOT_MCP_URL).toBe(
      `http://localhost:9001/mcp/stream?userToken=\${{ secrets.${PENPOT_MCP_SECRET_NAME} }}`,
    );
    expect(preset.setupNote).toMatch(/enable-mcp/);
    expect(preset.setupNote).toMatch(/design\.penpot\.app/);
    expect(preset.setupNote).toMatch(/File > MCP Server > Connect/);
    expect(preset.description).toMatch(/bundled penpot skill/);
  });

  it("URL secret reference resolves encoded at connect time only", () => {
    expect(
      resolveMcpUrlSecrets(PENPOT_MCP_URL, (name) =>
        name === PENPOT_MCP_SECRET_NAME ? "a+b&c=d" : undefined,
      ),
    ).toEqual({
      value: "http://localhost:9001/mcp/stream?userToken=a%2Bb%26c%3Dd",
      unresolved: [],
    });
    expect(resolveMcpUrlSecrets(PENPOT_MCP_URL, () => undefined)).toEqual({
      value: PENPOT_MCP_URL,
      unresolved: [PENPOT_MCP_SECRET_NAME],
    });
  });
});

describe("code-review-graph preset", () => {
  const preset = findMcpPreset("code-review-graph")!;

  it("is workspace-scoped, enabled by default and runs the six read-only tools", () => {
    expect(preset.scope).toBe("workspace");
    expect(preset.startDisabled).toBe(false);
    expect(preset.homepage).toBe(
      "https://github.com/tirth8205/code-review-graph",
    );
    expect(preset.server).toEqual({
      name: "code-review-graph",
      type: "stdio",
      command: "code-review-graph",
      args: [
        "serve",
        "--auto-watch",
        "--tools",
        "get_minimal_context_tool,detect_changes_tool,get_impact_radius_tool,get_review_context_tool,query_graph_tool,list_graph_stats_tool",
      ],
    });
    expect(CODE_REVIEW_GRAPH_ALLOWED_TOOLS).toEqual([
      "get_minimal_context_tool",
      "detect_changes_tool",
      "get_impact_radius_tool",
      "get_review_context_tool",
      "query_graph_tool",
      "list_graph_stats_tool",
    ]);
  });

  it("setup note covers install, graph build, gitignore, default-on and trust", () => {
    expect(preset.setupNote).toMatch(/Python 3\.10/);
    expect(preset.setupNote).not.toMatch(/Python 3\.11/);
    expect(preset.setupNote).toMatch(
      /uv tool install code-review-graph==2\.4\.0\.1/,
    );
    expect(preset.setupNote).toMatch(/code-review-graph build/);
    expect(preset.setupNote).toMatch(/code-review-graph status/);
    expect(preset.setupNote).toMatch(/\.code-review-graph\//);
    expect(preset.setupNote).toMatch(/installs nothing/);
    expect(preset.setupNote).toMatch(/Enabled by default/);
    expect(preset.setupNote).toMatch(/workspace trust/);
    expect(preset.setupNote).toMatch(/never overridden by re-adding/);
    expect(preset.setupNote).toMatch(/--auto-watch/);
    expect(preset.description).toMatch(/get_minimal_context_tool/);
    expect(preset.description).toMatch(/not proof/);
  });

  it("policy exposes only the six tools and cannot be widened by args", () => {
    for (const command of [
      "code-review-graph",
      "/home/user/.local/bin/code-review-graph",
      "C:\\tools\\code-review-graph.exe",
    ]) {
      const policy = mcpPresetToolPolicy({ command });
      expect(policy?.allowedTools).toEqual(CODE_REVIEW_GRAPH_ALLOWED_TOOLS);
      expect(policy?.maxOutputChars).toBe(
        CODE_REVIEW_GRAPH_MAX_TOOL_OUTPUT_CHARS,
      );
      for (const denied of [
        "build_or_update_graph_tool",
        "run_postprocess_tool",
        "embed_graph_tool",
        "refactor_tool",
        "apply_refactor_tool",
        "generate_wiki_tool",
        "semantic_search_nodes_tool",
      ]) {
        expect(policy?.allowedTools).not.toContain(denied);
      }
    }
    // Recognized wrapper invocations carry the same policy, so
    // widening --tools there cannot expose withheld tools either.
    for (const server of [
      { command: "uvx", args: ["code-review-graph==2.4.0.1", "serve"] },
      {
        command: "uvx",
        args: ["code-review-graph", "serve", "--tools", "all"],
      },
      {
        command: "/home/user/.local/bin/uvx",
        args: [
          "--from",
          "code-review-graph==2.4.0.1",
          "code-review-graph",
          "serve",
        ],
      },
      {
        command: "uv",
        args: ["tool", "run", "code-review-graph@2.4.0.1", "serve"],
      },
      { command: "python3", args: ["-m", "code_review_graph", "serve"] },
      { command: "/usr/bin/python3.11", args: ["-m", "code_review_graph.cli"] },
    ]) {
      const policy = mcpPresetToolPolicy(server);
      expect(policy?.id).toBe("code-review-graph");
      expect(policy?.allowedTools).toEqual(CODE_REVIEW_GRAPH_ALLOWED_TOOLS);
    }
    // Other stdio servers keep no preset policy. Replacing the
    // recognized invocation with an arbitrary wrapper is explicitly
    // outside the policy guarantee: it is a hand-written server
    // definition, not a widened preset.
    expect(mcpPresetToolPolicy({ command: "uvx" })).toBeUndefined();
    expect(
      mcpPresetToolPolicy({
        command: "uvx",
        args: ["some-other-server@1.0.0"],
      }),
    ).toBeUndefined();
    expect(
      mcpPresetToolPolicy({
        command: "uvx",
        args: ["some-server", "--note", "code-review-graph"],
      }),
    ).toBeUndefined();
    expect(
      mcpPresetToolPolicy({ command: "python3", args: ["-m", "other_module"] }),
    ).toBeUndefined();
    expect(
      mcpPresetToolPolicy({ command: "my-wrapper", args: ["serve"] }),
    ).toBeUndefined();
    expect(
      mcpPresetToolPolicy({ command: "code-review-graph-fork" }),
    ).toBeUndefined();
    expect(isMcpPresetAdded(preset, [{ name: "other" }])).toBe(false);
    expect(
      isMcpPresetAdded(preset, [
        {
          name: "mine",
          command: "code-review-graph",
          args: preset.server.args,
        },
      ]),
    ).toBe(true);
  });

  it("adding it writes the workspace definition enabled by default", async () => {
    const workspaceDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "mcp-preset-crg-"),
    );
    try {
      const ide = {
        getWorkspaceDirs: async () => [pathToFileURL(workspaceDir).toString()],
        fileExists: async (uri: string) => fs.existsSync(new URL(uri)),
        writeFile: async (uri: string, contents: string) =>
          fs.writeFileSync(new URL(uri), contents),
        removeFile: async (uri: string) => fs.rmSync(new URL(uri)),
      } as unknown as IDE;
      const disabledStorePath = path.join(workspaceDir, "disabled.json");
      await addMcpServers(ide, [preset.server], preset.scope, {
        disabled: preset.startDisabled,
        disabledStorePath,
      });
      const content = JSON.parse(
        fs.readFileSync(
          path.join(
            workspaceDir,
            ".continue",
            "plugins",
            "code-review-graph",
            "mcp.json",
          ),
          "utf8",
        ),
      );
      expect(content).toEqual({
        $schema: "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
        mcpServers: {
          "code-review-graph": {
            type: "stdio",
            command: "code-review-graph",
            args: preset.server.args,
            extensions: {
              "com.akho.desktop": {
                workingDirectory: pathToFileURL(workspaceDir).toString(),
              },
            },
          },
        },
      });
      // Enabled by default: no persisted disable is written on add.
      // Starting still goes through workspace trust on config load;
      // adding alone creates no connection.
      expect(isMcpServerDisabled("code-review-graph", disabledStorePath)).toBe(
        false,
      );
      expect(
        MCPManagerSingleton.getInstance().getConnection("code-review-graph"),
      ).toBeUndefined();
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it("an explicit user disable is preserved when the preset is added", async () => {
    const workspaceDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "mcp-preset-crg-disabled-"),
    );
    try {
      const ide = {
        getWorkspaceDirs: async () => [pathToFileURL(workspaceDir).toString()],
        fileExists: async (uri: string) => fs.existsSync(new URL(uri)),
        writeFile: async (uri: string, contents: string) =>
          fs.writeFileSync(new URL(uri), contents),
        removeFile: async (uri: string) => fs.rmSync(new URL(uri)),
      } as unknown as IDE;
      const disabledStorePath = path.join(workspaceDir, "disabled.json");
      // The user explicitly disabled it earlier; the default-on preset
      // must not flip that choice.
      setMcpServerDisabled("code-review-graph", true, disabledStorePath);
      await addMcpServers(ide, [preset.server], preset.scope, {
        disabled: preset.startDisabled,
        disabledStorePath,
      });
      expect(isMcpServerDisabled("code-review-graph", disabledStorePath)).toBe(
        true,
      );
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});

describe("preset tool modality declarations (issue 446)", () => {
  it("declares Chrome screenshot image and snapshot text only for recognized invocations", () => {
    const chrome = {
      command: "npx",
      args: ["-y", "chrome-devtools-mcp@1.17.0"],
    };
    expect(mcpPresetToolModalities(chrome, "take_screenshot")?.output).toEqual([
      "image",
      "text",
    ]);
    expect(mcpPresetToolModalities(chrome, "take_snapshot")?.output).toEqual([
      "text",
    ]);
    expect(mcpPresetToolModalities(chrome, "click")).toBeUndefined();
    // A user-chosen name or unrelated command selects nothing.
    expect(
      mcpPresetToolModalities(
        { command: "npx", args: ["some-other-server"] },
        "take_screenshot",
      ),
    ).toBeUndefined();
  });

  it("declares Draw.io screenshot image and get_diagram text only for recognized invocations", () => {
    const drawio = {
      command: "npx",
      args: ["-y", "@next-ai-drawio/mcp-server@0.4.15"],
    };
    expect(
      mcpPresetToolModalities(drawio, "screenshot_diagram")?.output,
    ).toEqual(["image", "text"]);
    expect(mcpPresetToolModalities(drawio, "get_diagram")?.output).toEqual([
      "text",
    ]);
    expect(
      mcpPresetToolModalities(drawio, "create_new_diagram"),
    ).toBeUndefined();
  });
});
