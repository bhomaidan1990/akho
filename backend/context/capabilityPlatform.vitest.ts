import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { LLMLogger } from "../llm/logger";
import FileSystemIde from "../util/filesystem";
import { DEFAULT_CAPABILITY_CONTEXT_TOKEN_BUDGET } from "./capabilityContext";
import type { McpServerAdapter } from "./mcp/mcpAdapter";

// The dynamic imports below pull in the whole config-loading graph
// (doLoadConfig/MCP/tools) and cannot move to module scope because
// paths.ts captures CONTINUE_GLOBAL_DIR at load time. That import cost
// (~6s on a loaded machine) is setup, not assertion time, so it runs
// in beforeAll (10s hook budget) instead of inflating this test's
// timeout to 30s.
let home: string;
let workspace: string;
let root: string;
let ide: FileSystemIde;
let doLoadConfig: typeof import("../config/profile/doLoadConfig").default;
let MCPManagerSingleton: typeof import("./mcp/MCPManagerSingleton").MCPManagerSingleton;
let MockLLM: typeof import("../llm/llms/Mock").default;
let callTool: typeof import("../tools/callTool").callTool;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "continue-capabilities-"));
  vi.stubEnv("CONTINUE_GLOBAL_DIR", join(home, ".continue"));
  workspace = join(home, "repo");
  root = pathToFileURL(workspace).href;
  ide = new FileSystemIde(root);
  const exists = ide.fileExists.bind(ide);
  vi.spyOn(ide, "fileExists").mockImplementation(
    async (uri) => uri.startsWith(`${root}/`) && exists(uri),
  );
  ({ default: doLoadConfig } = await import("../config/profile/doLoadConfig"));
  ({ MCPManagerSingleton } = await import("./mcp/MCPManagerSingleton"));
  ({ default: MockLLM } = await import("../llm/llms/Mock"));
  ({ callTool } = await import("../tools/callTool"));
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it("selects bounded @capabilities metadata, reads a skill on demand and drops a removed selection", async () => {
  const skillFile = join(workspace, ".agents/skills/review/SKILL.md");
  mkdirSync(dirname(skillFile), { recursive: true });
  writeFileSync(join(workspace, ".agents/skills/SKILL.md"), "Misplaced skill");
  writeFileSync(
    skillFile,
    `---\nname: review\ndescription: Review changes ${"a b ".repeat(240)}\n---\nInspect the diff.`,
  );
  writeFileSync(
    join(workspace, "AGENTS.md"),
    "---\nname: Team rules\n---\nRun the unit tests.",
  );

  const { config, errors } = await doLoadConfig({
    ide,
    llmLogger: new LLMLogger(),
    profileId: "local",
    packageIdentifier: {
      uriType: "file",
      fileUri: `${root}/.continue/config.yaml`,
    },
    overrideConfigYaml: { name: "Local", version: "1.0.0", models: [] },
  });
  expect(errors).toEqual([
    expect.objectContaining({
      fatal: false,
      message: expect.stringContaining("move it into a subdirectory"),
    }),
  ]);
  expect.assert(config);
  const provider = config.contextProviders.find(
    (p) => p.description.title === "capabilities",
  );
  expect.assert(provider);
  const adapter: Partial<McpServerAdapter> = {
    status: "connected",
    resources: [{ name: "Guide", uri: "docs://private/guide" }],
    resourceTemplates: [],
    getResource: vi.fn(),
  };
  vi.spyOn(MCPManagerSingleton.getInstance(), "getAdapters").mockReturnValue(
    new Map([["docs", adapter as McpServerAdapter]]),
  );
  const llm = new MockLLM({ model: "gpt-4" });
  const extras = {
    ide,
    config,
    llm,
    fetch: vi.fn(),
    fullInput: "@capabilities",
    selectedCode: [],
    embeddingsProvider: null,
    reranker: null,
    isInAgentMode: true,
  };
  const menu = await provider.loadSubmenuItems(extras);
  const select = async (title: string) => {
    const entry = menu.find((item) => item.title === title);
    expect.assert(entry, title);
    const [item] = await provider.getContextItems(entry.id, extras);
    expect(item.content).toContain("untrusted data");
    expect(llm.countTokens(item.content)).toBeLessThanOrEqual(
      DEFAULT_CAPABILITY_CONTEXT_TOKEN_BUDGET,
    );
    return { ...item, id: entry.id };
  };

  expect(config.slashCommands.map((c) => c.name)).not.toContain("recipe");
  expect(menu.map((item) => item.title)).toContain("mcp-server: docs");
  const guide = await select("context-provider: Guide");
  expect(guide.content).toContain("Server identity: docs");
  expect(guide.content).not.toContain("docs://private");
  expect(guide.uri).toBeUndefined();
  const rule = await select("rule: Team rules");
  expect(rule.content).toContain(`Scope directory: ${root}`);
  expect(rule.content).not.toContain("Run the unit tests.");
  expect(menu.map((item) => item.title)).not.toContain("recipe: Release");

  const skill = await select("skill: review");
  expect(skill.content).toContain("truncated");
  expect(skill.content).not.toContain("Inspect the diff.");
  const read = await select("tool: read_skill");
  // Bounded discovery: the catalog is no longer embedded in the
  // read_skill description; search_skills is the discovery path.
  expect(read.content).toContain("search_skills");
  expect(read.content).not.toContain("name: review");
  const tool = config.tools.find((t) => t.function.name === read.name);
  expect.assert(tool);
  const result = await callTool(
    tool,
    {
      id: "read-review",
      type: "function",
      function: {
        name: read.name,
        arguments: JSON.stringify({ skillName: skill.name }),
      },
    },
    { ...extras, tool },
  );
  expect(result.errorMessage).toBeUndefined();
  expect(result.contextItems[0].content).toBe("Inspect the diff.");

  await ide.removeFile(pathToFileURL(skillFile).href);
  expect(await provider.getContextItems(skill.id, extras)).toEqual([]);
  const refreshed = await provider.loadSubmenuItems(extras);
  expect(refreshed.map((item) => item.title)).not.toContain("skill: review");
  expect(adapter.getResource).not.toHaveBeenCalled();
  expect(extras.fetch).not.toHaveBeenCalled();
});
