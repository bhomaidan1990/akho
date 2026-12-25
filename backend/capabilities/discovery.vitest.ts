import { describe, expect, it, vi } from "vitest";

import type { FileType, IDE } from "..";
import { localPathToUri } from "../util/pathToUri";
import { getContinueGlobalPath } from "../util/paths";
import { discoverMcpServers, discoverSkills, discoverTools } from "./discovery";
import { makeCapabilityId } from "./types";

describe("discoverMcpServers (Grok contribution, adapted)", () => {
  it("maps connection status without granting trust", () => {
    const servers = discoverMcpServers(
      new Map([
        ["ok", { status: "connected" }],
        ["bad", { status: "error" }],
        ["off", { status: "disabled" }],
        ["idle", { status: "not-connected" }],
      ]),
    );
    expect(servers.map((s) => [s.name, s.status, s.validation.state])).toEqual([
      ["ok", "enabled", "valid"],
      ["bad", "enabled", "invalid"],
      ["off", "disabled", "unknown"],
      ["idle", "enabled", "unknown"],
    ]);
    expect(servers[0].id).toBe("mcp-server:mcp-server:ok");
  });
});

describe("discoverSkills / discoverTools", () => {
  const ide = {
    getWorkspaceDirs: async () => ["file:///ws"],
    fileExists: async () => false,
    readFile: async () => "",
    listDir: async () => [],
  } as unknown as IDE;

  it("returns no skills when no skill dirs exist", async () => {
    await expect(discoverSkills(ide)).resolves.toEqual([]);
  });

  it("uses loader scope, directory and precedence without walking resources", async () => {
    const root = localPathToUri(getContinueGlobalPath());
    const workspace = `${root}/.continue/skills`;
    const user = `${root}/skills`;
    const listDir = vi.fn(
      async (uri: string): Promise<[string, FileType][]> => {
        if (uri === workspace) return [["review", 2]];
        if (uri === user)
          return [
            ["review", 2],
            ["plan", 2],
          ];
        if (uri.endsWith("/references")) return [];
        return [
          ["SKILL.md", 1],
          ["references", 2],
        ];
      },
    );
    const skills = await discoverSkills({
      ...ide,
      getWorkspaceDirs: async () => [root],
      fileExists: async (uri) => uri === workspace || uri === user,
      listDir,
      readFile: async (uri) =>
        `---\nname: ${uri.split("/").at(-2)}\ndescription: Test\n---\nBody`,
    });
    expect(listDir).not.toHaveBeenCalledWith(
      expect.stringMatching(/\/references$/),
    );
    expect(skills).toMatchObject([
      {
        id: makeCapabilityId("skill", "workspace", `${workspace}/review`),
        provenance: { source: "workspace", location: `${workspace}/review` },
        scope: { type: "workspace" },
      },
      {
        id: makeCapabilityId("skill", "user", `${user}/plan`),
        provenance: { source: "user", location: `${user}/plan` },
        scope: { type: "global" },
      },
      {
        validation: { state: "invalid" },
        description: expect.stringContaining("Duplicate skill"),
      },
    ]);
  });

  it("projects base + config-dependent tools without executing them", async () => {
    const tools = await discoverTools({
      ide,
      rules: [],
      enableExperimentalTools: false,
      isRemote: false,
      modelName: undefined,
    });
    expect(tools.length).toBeGreaterThan(5);
    expect(tools.every((t) => t.kind === "tool")).toBe(true);
    // Skill tools are only exposed when enabled skills are present;
    // this IDE has no skill dirs, so neither may be projected.
    expect(tools.some((t) => t.name === "read_skill")).toBe(false);
    expect(tools.some((t) => t.name === "search_skills")).toBe(false);
    expect(new Set(tools.map((t) => t.id)).size).toBe(tools.length);
  });
});
