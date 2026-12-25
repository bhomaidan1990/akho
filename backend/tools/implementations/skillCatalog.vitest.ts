import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FileType, IDE, ToolExtras } from "../..";
import { getSkillCatalogSqlitePath } from "../../util/paths";
import { getConfigDependentToolDefinitions } from "../index";
import { searchSkillsImpl } from "./searchSkills";
import { SKILL_CATALOG, searchSkillCatalog } from "./skillCatalog";

const entry = (name: string, description: string, risk = "safe") => ({
  name,
  description,
  path: `skills/${name}`,
  license: "MIT",
  risk,
});
const catalog = JSON.stringify([
  entry("docker-expert", "Build and optimize container images."),
  entry("sql-tuning", "Optimize slow database queries.", "critical"),
  entry("notes", "Write notes. One of them mentions docker."),
  entry("long-text", `First line\nsecond line ${"x".repeat(400)}`),
]);
const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const serve = (body: string, status = 200) =>
  vi.fn(async () => new Response(body, { status }));

const pinned = { ...SKILL_CATALOG };
const removeIndex = () =>
  fs.rmSync(getSkillCatalogSqlitePath(), { force: true });

beforeEach(() => {
  removeIndex();
  SKILL_CATALOG.sha256 = sha256(catalog);
});
afterEach(() => {
  removeIndex();
  Object.assign(SKILL_CATALOG, pinned);
});

const names = (matches: { name: string }[]) => matches.map(({ name }) => name);

describe("searchSkillCatalog", () => {
  it("downloads the pinned catalog once and never sends the query", async () => {
    const fetch = serve(catalog);
    const first = await searchSkillCatalog("docker image", 5, [], fetch);
    expect(first).toEqual([
      {
        name: "docker-expert",
        description: "Build and optimize container images.",
        source: `https://github.com/${pinned.repository}/tree/${pinned.commit}/skills/docker-expert`,
        license: "MIT",
        risk: "safe",
      },
      expect.objectContaining({ name: "notes" }),
    ]);
    await searchSkillCatalog("database", 5, [], fetch);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0])).toContain(pinned.commit);
    expect(JSON.stringify(fetch.mock.calls)).not.toContain("docker");
  });

  it("matches word forms, applies the limit and leaves out installed skills", async () => {
    const fetch = serve(catalog);
    expect(
      names(await searchSkillCatalog("optimizing", 5, [], fetch)).sort(),
    ).toEqual(["docker-expert", "sql-tuning"]);
    expect(await searchSkillCatalog("optimizing", 1, [], fetch)).toHaveLength(
      1,
    );
    expect(
      names(await searchSkillCatalog("docker", 5, ["docker-expert"], fetch)),
    ).toEqual(["notes"]);
  });

  it("treats search syntax as plain words", async () => {
    const fetch = serve(catalog);
    expect(
      names(await searchSkillCatalog('docker" OR name:* NEAR(', 1, [], fetch)),
    ).toEqual(["docker-expert"]);
    expect(await searchSkillCatalog("!!!", 5, [], fetch)).toEqual([]);
  });

  it("ignores filler words that also appear in skill names", async () => {
    const filler = JSON.stringify([
      entry("draft-my-comments", "Draft comments."),
      entry("react-speed", "Speed up React apps."),
    ]);
    SKILL_CATALOG.sha256 = sha256(filler);
    expect(
      names(
        await searchSkillCatalog("make my react app", 5, [], serve(filler)),
      ),
    ).toEqual(["react-speed"]);
  });

  it("rejects changed content and failed downloads, then recovers", async () => {
    await expect(
      searchSkillCatalog("docker", 5, [], serve(`${catalog} `)),
    ).rejects.toThrow(/checksum/);
    await expect(
      searchSkillCatalog("docker", 5, [], serve("busy", 503)),
    ).rejects.toThrow(/503/);
    expect(
      names(await searchSkillCatalog("docker", 1, [], serve(catalog))),
    ).toEqual(["docker-expert"]);
  });

  it("replaces the index when the pinned catalog changes", async () => {
    await searchSkillCatalog("docker", 5, [], serve(catalog));
    const next = JSON.stringify([entry("docker-next", "New.")]);
    SKILL_CATALOG.sha256 = sha256(next);
    expect(
      names(await searchSkillCatalog("docker", 5, [], serve(next))),
    ).toEqual(["docker-next"]);
  });

  it("handles two first searches at the same time", async () => {
    const fetch = serve(catalog);
    const results = await Promise.all([
      searchSkillCatalog("notes", 5, [], fetch),
      searchSkillCatalog("notes", 5, [], fetch),
    ]);
    expect(results.map(names)).toEqual([["notes"], ["notes"]]);
  });
});

describe("search_skills with the catalog", () => {
  const files: Record<string, string> = {
    "file:///ws/.continue/skills/docker-local/SKILL.md":
      "---\nname: docker-local\ndescription: Local docker steps.\n---\n\nSteps.",
  };
  const ide = (installed: Record<string, string>) =>
    ({
      getWorkspaceDirs: async () => ["file:///ws"],
      fileExists: async (uri: string) =>
        Object.keys(installed).some(
          (path) => path === uri || path.startsWith(`${uri}/`),
        ),
      readFile: async (uri: string) => installed[uri],
      listDir: async (uri: string) => {
        const children = new Map<string, FileType>();
        for (const path of Object.keys(installed)) {
          if (!path.startsWith(`${uri}/`)) continue;
          const [name, ...tail] = path.slice(uri.length + 1).split("/");
          children.set(name, (tail.length > 0 ? 2 : 1) as FileType);
        }
        return [...children.entries()];
      },
    }) as unknown as IDE;
  const search = async (
    query: string,
    enableSkillCatalog: boolean | undefined,
    fetch: ReturnType<typeof serve>,
    installed = files,
  ) => {
    const [item] = await searchSkillsImpl({ query }, {
      ide: ide(installed),
      fetch,
      config: { experimental: { enableSkillCatalog } },
    } as unknown as ToolExtras);
    return item.content;
  };

  it("does not touch the network while the setting is off", async () => {
    const fetch = serve(catalog);
    const content = JSON.parse(await search("docker", undefined, fetch));
    expect(names(content.matches)).toEqual(["docker-local"]);
    expect(content).not.toHaveProperty("catalogMatches");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("lists installed and catalog skills apart, each on one line", async () => {
    const fetch = serve(catalog);
    const content = JSON.parse(await search("docker", true, fetch));
    expect(names(content.matches)).toEqual(["docker-local"]);
    expect(names(content.catalogMatches)).toEqual(["docker-expert", "notes"]);
    expect(content.catalogMatches[0]).toMatchObject({
      license: "MIT",
      risk: "safe",
    });

    const long = JSON.parse(await search("second line", true, fetch));
    expect(long.matches).toEqual([]);
    expect(long.catalogMatches[0].summary).toMatch(/^First line second line/);
    expect(long.catalogMatches[0].summary.length).toBeLessThanOrEqual(120);
  });

  it("still returns installed skills when the catalog is unavailable", async () => {
    const content = JSON.parse(
      await search("docker", true, serve("busy", 503)),
    );
    expect(names(content.matches)).toEqual(["docker-local"]);
    expect(content.catalogError).toMatch(/503/);
  });

  it("reports the catalog failure when nothing is installed", async () => {
    expect(await search("docker", true, serve("busy", 503), {})).toMatch(/503/);
  });

  it("offers the skill tools without installed skills only when enabled", async () => {
    const tools = async (enableSkillCatalog: boolean) =>
      (
        await getConfigDependentToolDefinitions({
          rules: [],
          enableExperimentalTools: false,
          enableSkillCatalog,
          isRemote: false,
          modelName: "a model",
          ide: ide({}),
        })
      ).map((tool) => tool.function.name);
    expect(await tools(false)).not.toContain("search_skills");
    expect(await tools(false)).not.toContain("install_skill");
    expect(await tools(true)).toContain("search_skills");
    expect(await tools(true)).toContain("read_skill");
    expect(await tools(true)).toContain("install_skill");
  });
});
