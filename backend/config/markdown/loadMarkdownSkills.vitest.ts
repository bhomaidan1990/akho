import { describe, expect, it, vi } from "vitest";

import type { FileType, IDE } from "../..";
import { readSkillImpl } from "../../tools/implementations/readSkill";
import {
  getSkillDiscoveryDirs,
  loadMarkdownSkills,
  readSkillResource,
  resolveSkillResourceUri,
  skillResourceRelativePaths,
} from "./loadMarkdownSkills";

const WS = "file:///ws";
const HOME = "file:///home/u";
const OPTIONS = {
  homeDirUri: HOME,
  continueGlobalSkillsDirUri: `${HOME}/.continue/skills`,
};

function skillMd(frontmatter: string, body = "Do the thing."): string {
  return `---\n${frontmatter}\n---\n\n${body}\n`;
}

function validSkill(name: string, extra = ""): string {
  return skillMd(
    `name: ${name}\ndescription: Use ${name} when testing.${extra ? `\n${extra}` : ""}`,
  );
}

/** Minimal in-memory IDE over file:// URIs. */
function makeIde(
  files: Record<string, string>,
  symlinks: string[] = [],
  workspaceDirs: string[] = [WS],
): IDE {
  const fileUris = Object.keys(files);
  const allPaths = [...fileUris, ...symlinks];
  const isDir = (uri: string) => allPaths.some((p) => p.startsWith(`${uri}/`));
  return {
    getWorkspaceDirs: async () => workspaceDirs,
    fileExists: async (uri: string) =>
      uri in files || symlinks.includes(uri) || isDir(uri),
    readFile: async (uri: string) => {
      if (!(uri in files)) {
        throw new Error(`no such file: ${uri}`);
      }
      return files[uri];
    },
    listDir: async (uri: string) => {
      const children = new Map<string, FileType>();
      for (const p of allPaths) {
        if (!p.startsWith(`${uri}/`)) {
          continue;
        }
        const rest = p.slice(uri.length + 1);
        const [name, ...tail] = rest.split("/");
        if (tail.length > 0) {
          if (!children.has(name)) {
            children.set(name, 2 as FileType);
          }
        } else if (symlinks.includes(p)) {
          children.set(name, 64 as FileType);
        } else {
          children.set(name, 1 as FileType);
        }
      }
      return [...children.entries()];
    },
  } as unknown as IDE;
}

describe("loadMarkdownSkills discovery", () => {
  it("discovers workspace .continue/.agents/.claude and user .continue/.agents locations with scope", async () => {
    const ide = makeIde({
      [`${WS}/.continue/skills/alpha/SKILL.md`]: validSkill("alpha"),
      [`${WS}/.agents/skills/beta/SKILL.md`]: validSkill("beta"),
      [`${WS}/.claude/skills/gamma/SKILL.md`]: validSkill("gamma"),
      [`${HOME}/.continue/skills/delta/SKILL.md`]: validSkill("delta"),
      [`${HOME}/.agents/skills/epsilon/SKILL.md`]: validSkill("epsilon"),
      [`${HOME}/.claude/skills/zeta/SKILL.md`]: validSkill("zeta"),
    });
    const { skills, errors } = await loadMarkdownSkills(ide, OPTIONS);
    expect(errors).toEqual([]);
    expect(skills.map((s) => [s.name, s.scope])).toEqual([
      ["alpha", "workspace"],
      ["beta", "workspace"],
      ["gamma", "workspace"],
      ["delta", "user"],
      ["epsilon", "user"],
    ]);
    expect(skills[0].path).toBe(".continue/skills/alpha/SKILL.md");
    expect(skills[0].directory).toBe(`${WS}/.continue/skills/alpha`);
    expect(skills[0].content).toContain("Do the thing.");
  });

  it("discovers Skills from Agent Plugin packages using the standard skills location", async () => {
    const pluginRoot = `${WS}/.continue/plugins/code-review`;
    const ide = makeIde({
      [`${pluginRoot}/plugin.json`]: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name: "code-review",
      }),
      [`${pluginRoot}/mcp.json`]: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
        mcpServers: {},
      }),
      [`${pluginRoot}/skills/review/SKILL.md`]: validSkill("review"),
      [`${pluginRoot}/skills/group/not-discovered/SKILL.md`]:
        validSkill("not-discovered"),
      [`${WS}/.continue/plugins/invalid/plugin.json`]: JSON.stringify({
        $schema: "https://example.com/plugin.schema.json",
        name: "invalid",
      }),
      [`${WS}/.continue/plugins/invalid/skills/ignored/SKILL.md`]:
        validSkill("ignored"),
    });
    const { skills, errors } = await loadMarkdownSkills(ide, OPTIONS);
    expect(skills.map((skill) => skill.name)).toContain("review");
    expect(skills.find((skill) => skill.name === "review")).toMatchObject({
      scope: "workspace",
      directory: `${pluginRoot}/skills/review`,
    });
    expect(skills.map((skill) => skill.name)).not.toContain("ignored");
    expect(skills.map((skill) => skill.name)).not.toContain("not-discovered");
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("Invalid Agent Plugin manifest");
  });

  it("uses the dedicated filesystem only for user skills and their resources", async () => {
    const workspace = `${WS}/.agents/skills/local`;
    const user = `${HOME}/.continue/skills/personal`;
    const ide = {
      ...makeIde({
        [`${workspace}/SKILL.md`]: validSkill("local"),
        [`${workspace}/guide.md`]: "workspace guide",
      }),
      userSkillFs: makeIde({
        [`${HOME}/.agents/skills/shared/SKILL.md`]: validSkill("shared"),
        [`${user}/SKILL.md`]: validSkill("personal"),
        [`${user}/guide.md`]: "user guide",
      }),
    };
    const { skills, errors } = await loadMarkdownSkills(ide, OPTIONS);
    expect(errors).toEqual([]);
    expect(skills.map((s) => s.name)).toEqual(["local", "personal", "shared"]);
    await expect(readSkillResource(ide, skills[0], "guide.md")).resolves.toBe(
      "workspace guide",
    );
    await expect(readSkillResource(ide, skills[1], "guide.md")).resolves.toBe(
      "user guide",
    );
    await expect(ide.fileExists(`${user}/guide.md`)).resolves.toBe(false);
  });

  it("orders discovery dirs deterministically and dedupes identical roots", () => {
    const dirs = getSkillDiscoveryDirs(
      [WS, HOME],
      HOME,
      `${HOME}/.continue/skills`,
    );
    expect(dirs.map((d) => d.uri)).toEqual([
      `${WS}/.continue/skills`,
      `${HOME}/.continue/skills`,
      `${WS}/.agents/skills`,
      `${HOME}/.agents/skills`,
      `${WS}/.claude/skills`,
      `${HOME}/.claude/skills`,
    ]);
  });

  it("tolerates grouping directories between skills root and skill", async () => {
    const ide = makeIde({
      [`${WS}/.agents/skills/group/nested-skill/SKILL.md`]:
        validSkill("nested-skill"),
    });
    const { skills, errors } = await loadMarkdownSkills(ide, OPTIONS);
    expect(errors).toEqual([]);
    expect(skills.map((s) => s.name)).toEqual(["nested-skill"]);
  });

  it("reports a misplaced root SKILL.md and still discovers child skills", async () => {
    const root = `${WS}/.continue/skills`;
    const ide = makeIde({
      [`${root}/SKILL.md`]: validSkill("skills"),
      [`${root}/child/SKILL.md`]: validSkill("child"),
    });
    const { skills, errors } = await loadMarkdownSkills(ide, {
      ...OPTIONS,
      includeContent: false,
    });
    expect(skills.map((s) => s.name)).toEqual(["child"]);
    expect(errors).toEqual([
      { fatal: false, message: expect.stringContaining(`${root}/SKILL.md`) },
    ]);
    expect(errors[0].message).toContain("<name>/SKILL.md");
  });

  it("resolves duplicates deterministically: workspace .continue wins, rest reported", async () => {
    const ide = makeIde({
      [`${HOME}/.agents/skills/dup/SKILL.md`]: validSkill("dup"),
      [`${WS}/.agents/skills/dup/SKILL.md`]: validSkill("dup"),
      [`${WS}/.continue/skills/dup/SKILL.md`]: skillMd(
        "name: dup\ndescription: The winner.",
      ),
    });
    const { skills, errors } = await loadMarkdownSkills(ide, OPTIONS);
    expect(skills).toHaveLength(1);
    expect(skills[0].description).toBe("The winner.");
    expect(skills[0].scope).toBe("workspace");
    expect(errors).toHaveLength(2);
    expect(
      errors.every((e) => e.message.includes('Duplicate skill name "dup"')),
    ).toBe(true);
  });

  it("does not follow symlinked skill directories", async () => {
    const ide = makeIde(
      { [`${WS}/.agents/skills/real/SKILL.md`]: validSkill("real") },
      [`${WS}/.agents/skills/linked`],
    );
    const { skills, errors } = await loadMarkdownSkills(ide, OPTIONS);
    expect(errors).toEqual([]);
    expect(skills.map((s) => s.name)).toEqual(["real"]);
  });
});

describe("loadMarkdownSkills frontmatter", () => {
  it("preserves optional and unknown metadata; allowed-tools is declarative", async () => {
    const ide = makeIde({
      [`${WS}/.agents/skills/full/SKILL.md`]: skillMd(
        [
          "name: full",
          "description: A full skill. Use when testing metadata.",
          "license: Apache-2.0",
          "compatibility: Requires git and network access",
          "metadata:",
          "  author: example-org",
          "  version: 1.2",
          "allowed-tools: Bash(git:*) Read",
          "x-custom:",
          "  nested: [1, 2]",
        ].join("\n"),
      ),
    });
    const { skills, errors } = await loadMarkdownSkills(ide, OPTIONS);
    expect(errors).toEqual([]);
    const [skill] = skills;
    expect(skill.license).toBe("Apache-2.0");
    expect(skill.compatibility).toBe("Requires git and network access");
    expect(skill.metadata).toEqual({ author: "example-org", version: "1.2" });
    expect(skill.allowedTools).toBe("Bash(git:*) Read");
    expect(skill.frontmatter?.["x-custom"]).toEqual({ nested: [1, 2] });
    expect(skill.frontmatter?.["allowed-tools"]).toBe("Bash(git:*) Read");
  });

  it("normalizes a YAML list allowed-tools to the spec string form", async () => {
    const ide = makeIde({
      [`${WS}/.claude/skills/listed/SKILL.md`]: validSkill(
        "listed",
        "allowed-tools:\n  - Read\n  - Grep",
      ),
    });
    const { skills, errors } = await loadMarkdownSkills(ide, OPTIONS);
    expect(errors).toEqual([]);
    expect(skills[0].allowedTools).toBe("Read Grep");
    expect(skills[0].frontmatter?.["allowed-tools"]).toEqual(["Read", "Grep"]);
  });

  it.each([
    ["missing description", "name: bad", /"description" is required/],
    ["missing name", "description: No name.", /"name" is required/],
    [
      "uppercase name",
      "name: Bad\ndescription: Uppercase.",
      /lowercase letters/,
    ],
    [
      "consecutive hyphens",
      "name: bad--name\ndescription: Double hyphen.",
      /lowercase letters/,
    ],
    [
      "name/dir mismatch",
      "name: other\ndescription: Mismatch.",
      /must match the skill directory name "bad"/,
    ],
    [
      "overlong description",
      `name: bad\ndescription: ${"x".repeat(1025)}`,
      /at most 1024/,
    ],
    [
      "overlong compatibility",
      `name: bad\ndescription: Ok.\ncompatibility: ${"x".repeat(501)}`,
      /at most 500/,
    ],
    [
      "nested metadata value",
      "name: bad\ndescription: Ok.\nmetadata:\n  a:\n    b: c",
      /metadata\.a/,
    ],
    [
      "non-string allowed-tools",
      "name: bad\ndescription: Ok.\nallowed-tools: 42",
      /allowed-tools/,
    ],
    [
      "non-string license",
      "name: bad\ndescription: Ok.\nlicense: 42",
      /license/,
    ],
  ])("rejects malformed frontmatter: %s", async (_label, fm, pattern) => {
    const ide = makeIde({
      [`${WS}/.agents/skills/bad/SKILL.md`]: skillMd(fm),
      [`${WS}/.agents/skills/good/SKILL.md`]: validSkill("good"),
    });
    const { skills, errors } = await loadMarkdownSkills(ide, OPTIONS);
    expect(skills.map((s) => s.name)).toEqual(["good"]);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(pattern);
    expect(errors[0].message).toContain(`${WS}/.agents/skills/bad/SKILL.md`);
  });

  it("rejects SKILL.md without frontmatter and with invalid YAML", async () => {
    const ide = makeIde({
      [`${WS}/.agents/skills/plain/SKILL.md`]: "# No frontmatter\n",
      [`${WS}/.agents/skills/broken/SKILL.md`]:
        "---\nname: [unclosed\ndescription: x\n---\nBody\n",
    });
    const { skills, errors } = await loadMarkdownSkills(ide, OPTIONS);
    expect(skills).toEqual([]);
    expect(errors).toHaveLength(2);
  });
});

describe("progressive disclosure and resources", () => {
  const files = {
    [`${WS}/.agents/skills/res/SKILL.md`]: validSkill("res"),
    [`${WS}/.agents/skills/res/references/guide.md`]: "guide",
    [`${WS}/.agents/skills/res/references/deep/nested.txt`]: "nested",
    [`${WS}/.agents/skills/res/scripts/run.sh`]: "echo hi",
    [`${WS}/.agents/skills/res/assets/logo.png`]: "png",
    // A nested SKILL.md is a resource of res, not a separate skill.
    [`${WS}/.agents/skills/res/examples/inner/SKILL.md`]: validSkill("inner"),
  };

  it("metadata-only load skips content and resource listing", async () => {
    const { skills, errors } = await loadMarkdownSkills(makeIde(files), {
      ...OPTIONS,
      includeContent: false,
    });
    expect(errors).toEqual([]);
    expect(skills).toHaveLength(1);
    expect(skills[0].content).toBe("");
    expect(skills[0].files).toEqual([]);
    expect(skills[0].description).toContain("Use res");
  });

  it("lists nested resources sorted, excluding top SKILL.md and symlinks", async () => {
    const ide = makeIde(files, [
      `${WS}/.agents/skills/res/linked-secret.txt`,
      `${WS}/.agents/skills/res/linked-dir`,
    ]);
    const { skills, errors } = await loadMarkdownSkills(ide, OPTIONS);
    expect(errors).toEqual([]);
    expect(skills.map((s) => s.name)).toEqual(["res"]);
    expect(skills[0].files).toEqual([
      `${WS}/.agents/skills/res/assets/logo.png`,
      `${WS}/.agents/skills/res/examples/inner/SKILL.md`,
      `${WS}/.agents/skills/res/references/deep/nested.txt`,
      `${WS}/.agents/skills/res/references/guide.md`,
      `${WS}/.agents/skills/res/scripts/run.sh`,
    ]);
  });

  it("readSkillResource reads in-directory files only", async () => {
    const ide = makeIde(files, [`${WS}/.agents/skills/res/escape.txt`]);
    const { skills } = await loadMarkdownSkills(ide, OPTIONS);
    await expect(
      readSkillResource(ide, skills[0], "references/guide.md"),
    ).resolves.toBe("guide");
    await expect(
      readSkillResource(ide, skills[0], "./references/deep/nested.txt"),
    ).resolves.toBe("nested");
    for (const bad of [
      "../guide.md",
      "references/../../secret",
      "/etc/passwd",
      "file:///etc/passwd",
      "escape.txt", // symlink: not a listed resource
      "references/missing.md",
      "SKILL.md", // not a supporting resource
    ]) {
      await expect(readSkillResource(ide, skills[0], bad)).rejects.toThrow();
    }
  });
});

describe("resolveSkillResourceUri", () => {
  const dir = `${WS}/.agents/skills/res`;
  it("resolves plain and ./-prefixed relative paths", () => {
    expect(resolveSkillResourceUri(dir, "references/guide.md")).toBe(
      `${dir}/references/guide.md`,
    );
    expect(resolveSkillResourceUri(dir, "./references//guide.md")).toBe(
      `${dir}/references/guide.md`,
    );
  });

  it.each([
    "../secret",
    "a/../../secret",
    "%2e%2e/secret",
    "..%2fsecret",
    "/abs/path",
    "https://example.com/x",
    "C:\\windows\\secret",
    "a\\..\\secret",
    "",
    ".",
  ])("rejects traversal/absolute path: %s", (bad) => {
    expect(() => resolveSkillResourceUri(dir, bad)).toThrow();
  });
});

describe("readSkill tool progressive disclosure", () => {
  const files = {
    [`${WS}/.continue/skills/tool-skill/SKILL.md`]: validSkill(
      "tool-skill",
      "allowed-tools: Bash(git:*)",
    ),
    [`${WS}/.continue/skills/tool-skill/references/guide.md`]: "guide-body",
    [`${WS}/.continue/skills/tool-skill/scripts/run.sh`]: "echo not-run",
  };

  it("lists relative resources, reads on demand, never executes scripts", async () => {
    const other = `${WS}/.agents/skills/other`;
    const ide = makeIde({
      ...files,
      [`${other}/SKILL.md`]: validSkill("other"),
      [`${other}/references/guide.md`]: "unrelated",
    });
    const { skills } = await loadMarkdownSkills(ide, OPTIONS);
    expect(skillResourceRelativePaths(skills[0])).toEqual([
      "references/guide.md",
      "scripts/run.sh",
    ]);

    const listDir = vi.spyOn(ide, "listDir");
    const extras = { ide } as never;
    const [main] = await readSkillImpl({ skillName: "tool-skill" }, extras);
    expect(main.uri).toEqual({
      type: "file",
      value: `${WS}/.continue/skills/tool-skill/SKILL.md`,
    });
    expect(main.content).toContain("references/guide.md");
    expect(main.content).not.toContain(`${WS}/.continue/skills`);
    expect(main.content).toContain("not a permission grant");

    const [guide] = await readSkillImpl(
      { skillName: "tool-skill", resourcePath: "./references/guide.md" },
      extras,
    );
    expect(guide.content).toBe("guide-body");
    expect(guide.uri).toEqual({
      type: "file",
      value: `${WS}/.continue/skills/tool-skill/references/guide.md`,
    });
    expect(listDir).not.toHaveBeenCalledWith(`${other}/references`);

    const [script] = await readSkillImpl(
      { skillName: "tool-skill", resourcePath: "scripts/run.sh" },
      extras,
    );
    expect(script.content).toBe("echo not-run"); // text only, not executed

    await expect(
      readSkillImpl(
        { skillName: "tool-skill", resourcePath: "../secret" },
        extras,
      ),
    ).rejects.toThrow();
  });
});
