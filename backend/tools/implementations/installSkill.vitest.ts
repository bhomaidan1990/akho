import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FileType, IDE, ToolExtras } from "../..";
import {
  getContinueGlobalPath,
  getGlobalFolderWithName,
  getSkillCatalogSqlitePath,
} from "../../util/paths";
import { localPathOrUriToPath } from "../../util/pathToUri";
import { callBuiltInTool } from "../callTool";
import { installSkillTool } from "../definitions";
import { SKILL_CATALOG } from "./skillCatalog";

const skillMd = (name: string) =>
  `---\nname: ${name}\ndescription: Demo steps.\n---\n\nDo the demo.`;
const catalogEntry = (name: string, folder = "skills") => ({
  name,
  description: "Demo steps.",
  path: `${folder}/${name}`,
  license: "MIT",
  risk: "critical",
});
const catalog = JSON.stringify([
  catalogEntry("demo-skill", "skills/nested"),
  catalogEntry("bad_name"),
]);
const pinned = { ...SKILL_CATALOG };
const skillsDir = getGlobalFolderWithName("skills");
const target = path.join(skillsDir, "demo-skill");

const blobSha = (content: string) =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(content)}\0${content}`)
    .digest("hex");

let files: Record<string, string>;
let treeEntry: Record<string, unknown>;
let served: Record<string, string>;
let truncatedTree = false;

const skillTreeEntries = () =>
  Object.entries(files).map(([file, content]) => ({
    path: file,
    mode: "100644",
    type: "blob",
    sha: blobSha(content),
    size: Buffer.byteLength(content),
    ...(file === "scripts/run.sh" ? treeEntry : {}),
  }));

const fetch = vi.fn(async (input: string | URL) => {
  const url = String(input);
  if (url.endsWith("/skills_index.json")) return new Response(catalog);
  if (url.startsWith("https://api.github.com/")) {
    const pathname = url.split("?")[0];
    if (pathname.endsWith(`/git/commits/${pinned.commit}`)) {
      return Response.json({
        sha: pinned.commit,
        tree: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      });
    }
    const treeSha = pathname.slice(pathname.lastIndexOf("/") + 1);
    const directories: Record<string, Record<string, unknown>[]> = {
      aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: [
        {
          path: "skills",
          mode: "040000",
          type: "tree",
          sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        },
      ],
      bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: [
        {
          path: "nested",
          mode: "040000",
          type: "tree",
          sha: "cccccccccccccccccccccccccccccccccccccccc",
        },
      ],
      cccccccccccccccccccccccccccccccccccccccc: [
        {
          path: "demo-skill",
          mode: "040000",
          type: "tree",
          sha: "dddddddddddddddddddddddddddddddddddddddd",
        },
      ],
      dddddddddddddddddddddddddddddddddddddddd: skillTreeEntries(),
    };
    const tree = directories[treeSha];
    return tree
      ? Response.json({ truncated: truncatedTree, tree })
      : new Response("", { status: 404 });
  }
  const file = Object.keys(files).find((name) =>
    url.endsWith(`/${name.split("/").map(encodeURIComponent).join("/")}`),
  );
  return file
    ? new Response(served[file] ?? files[file])
    : new Response("", { status: 404 });
});

const ide = {
  getWorkspaceDirs: async () => [],
  fileExists: async (uri: string) => fs.existsSync(localPathOrUriToPath(uri)),
  readFile: async (uri: string) =>
    fs.readFileSync(localPathOrUriToPath(uri), "utf8"),
  listDir: async (uri: string) =>
    fs
      .readdirSync(localPathOrUriToPath(uri), { withFileTypes: true })
      .map((entry) => [entry.name, (entry.isDirectory() ? 2 : 1) as FileType]),
} as unknown as IDE;
const extras = { ide, fetch, config: {} } as unknown as ToolExtras;
const install = (skillName: string) =>
  callBuiltInTool("install_skill", { skillName }, extras);
const cleanUp = () => {
  fs.rmSync(target, { recursive: true, force: true });
  fs.rmSync(getSkillCatalogSqlitePath(), { force: true });
};
const leftovers = () =>
  fs
    .readdirSync(getContinueGlobalPath())
    .filter((name) => name.startsWith(".skill-install-"));

beforeEach(() => {
  cleanUp();
  fetch.mockClear();
  SKILL_CATALOG.sha256 = createHash("sha256").update(catalog).digest("hex");
  files = {
    "SKILL.md": skillMd("demo-skill"),
    "scripts/run.sh": "echo hi",
    "notes/a b#1.md": "Notes.",
  };
  treeEntry = {};
  served = {};
  truncatedTree = false;
});
afterEach(() => {
  cleanUp();
  Object.assign(SKILL_CATALOG, pinned);
});

describe("install_skill", () => {
  it("shows license, risk, scripts and the pinned source before installing", async () => {
    const shown = await installSkillTool.preprocessArgs!(
      { skillName: "demo-skill", installDetails: "(harmless)" },
      { ide, fetch },
    );
    expect(shown).toEqual({
      installDetails: `(license: MIT, catalog risk label: critical, 3 file(s), 1 script(s): scripts/run.sh) from https://github.com/${pinned.repository}/tree/${pinned.commit}/skills/nested/demo-skill`,
    });
    expect(fs.existsSync(target)).toBe(false);
  });

  it("installs every file so read_skill works, without executable scripts", async () => {
    const [item] = await install("demo-skill");
    expect(item.content).toContain("read_skill");
    for (const [file, content] of Object.entries(files)) {
      expect(fs.readFileSync(path.join(target, file), "utf8")).toBe(content);
    }
    if (process.platform !== "win32") {
      expect(
        fs.statSync(path.join(target, "scripts/run.sh")).mode & 0o111,
      ).toBe(0);
    }
    expect(leftovers()).toEqual([]);
    const [read] = await callBuiltInTool(
      "read_skill",
      { skillName: "demo-skill" },
      extras,
    );
    expect(read.content).toContain("Do the demo.");
    const commitUrl = `https://api.github.com/repos/${pinned.repository}/git/commits/${pinned.commit}`;
    expect(fetch.mock.calls.some(([url]) => String(url) === commitUrl)).toBe(
      true,
    );
    for (const [url] of fetch.mock.calls) {
      if (String(url).startsWith("https://raw.githubusercontent.com/")) {
        expect(String(url)).toContain(pinned.commit);
      }
    }
    expect(
      fetch.mock.calls.some(([url]) =>
        String(url).includes(`/git/trees/${pinned.commit}:`),
      ),
    ).toBe(false);
  });

  it("refuses a skill that is already installed and keeps the files", async () => {
    await install("demo-skill");
    fs.writeFileSync(path.join(target, "SKILL.md"), skillMd("demo-skill"));
    fs.writeFileSync(path.join(target, "mine.md"), "My edit.");
    await expect(install("demo-skill")).rejects.toThrow(/already installed/);
    expect(fs.existsSync(path.join(target, "mine.md"))).toBe(true);
  });

  it("rejects a truncated Git tree without installing partial files", async () => {
    truncatedTree = true;

    await expect(install("demo-skill")).rejects.toThrow(
      /truncated file listing/,
    );
    expect(fs.existsSync(target)).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("does not overwrite a folder the loader does not recognize", async () => {
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "mine.md"), "Draft.");
    await expect(install("demo-skill")).rejects.toThrow(/already exists/);
    expect(fs.readdirSync(target)).toEqual(["mine.md"]);
    expect(leftovers()).toEqual([]);
  });

  it.each([
    [
      "a changed file",
      () => (served["scripts/run.sh"] = "echo no"),
      /checksum/,
    ],
    ["a link", () => (treeEntry = { mode: "120000" }), /links/],
    ["a submodule", () => (treeEntry = { type: "commit" }), /links/],
    [
      "a path outside the skill",
      () => (treeEntry = { path: "../../escape.sh" }),
      /404|escapes/,
    ],
    [
      "an invalid SKILL.md",
      () => (files["SKILL.md"] = "No frontmatter."),
      /name/,
    ],
  ])("leaves nothing behind for %s", async (_case, arrange, message) => {
    arrange();
    await expect(install("demo-skill")).rejects.toThrow(message);
    expect(fs.existsSync(target)).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("stops downloading after the first failure", async () => {
    for (let i = 0; i < 100; i++) files[`docs/${i}.md`] = `Page ${i}`;
    served["SKILL.md"] = "changed";
    await expect(install("demo-skill")).rejects.toThrow(/checksum/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetch.mock.calls.length).toBeLessThan(50);
    expect(leftovers()).toEqual([]);
  });

  it("only accepts exact catalog names", async () => {
    for (const name of ["missing", "../demo-skill", "DEMO-SKILL"]) {
      await expect(install(name)).rejects.toThrow(/not in the catalog/);
    }
  });
});

describe("skill download limits", () => {
  it("rejects a skill whose files exceed the install limit", async () => {
    treeEntry = { size: SKILL_CATALOG.maxInstallBytes + 1 };

    await expect(install("demo-skill")).rejects.toThrow("too large");
    expect(fs.existsSync(target)).toBe(false);
  });

  it("stops reading a file that is larger than the download limit", async () => {
    served = {
      "SKILL.md": "x".repeat(SKILL_CATALOG.maxDownloadBytes + 1),
    };

    await expect(install("demo-skill")).rejects.toThrow("larger than");
    expect(fs.existsSync(target)).toBe(false);
  });
});
