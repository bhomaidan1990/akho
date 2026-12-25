import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { FileType, IDE } from "../..";
import { readSkillImpl } from "./readSkill";
import { rankSkills, searchSkillsImpl } from "./searchSkills";

const skills = [
  {
    name: "typescript-debugging",
    description: "Debug TypeScript compiler and runtime failures.",
  },
  {
    name: "react-testing",
    description: "Write focused component and integration tests.",
  },
  {
    name: "database-migrations",
    description: "Plan and validate database schema migrations.",
  },
  {
    name: "repository-onboarding",
    description: "Understand repository structure and important entry points.",
  },
  {
    name: "security-review",
    description: "Review code for security and authorization defects.",
  },
  {
    name: "build-ci",
    description:
      "Diagnose build, formatting, and continuous integration failures.",
  },
];

describe("rankSkills", () => {
  it("searches and reads the shipped LFM3 skill for an image/file task", async () => {
    const files: Record<string, string> = {
      "file:///ws/.continue/skills/lfm3/SKILL.md": readFileSync(
        new URL("../../../desktop/skills/lfm3/SKILL.md", import.meta.url),
        "utf8",
      ),
      "file:///ws/.continue/skills/plan-eng-review/SKILL.md": readFileSync(
        new URL(
          "../../../.continue/skills/plan-eng-review/SKILL.md",
          import.meta.url,
        ),
        "utf8",
      ),
    };
    const ide = {
      getWorkspaceDirs: async () => ["file:///ws"],
      fileExists: async (uri: string) =>
        uri in files ||
        Object.keys(files).some((path) => path.startsWith(`${uri}/`)),
      readFile: async (uri: string) => files[uri],
      listDir: async (uri: string) => {
        const children = new Map<string, FileType>();
        for (const path of Object.keys(files)) {
          if (!path.startsWith(`${uri}/`)) continue;
          const [name, ...tail] = path.slice(uri.length + 1).split("/");
          children.set(name, (tail.length > 0 ? 2 : 1) as FileType);
        }
        return [...children.entries()];
      },
    } as unknown as IDE;

    const extras = { ide } as Parameters<typeof searchSkillsImpl>[1];
    const searchResults = await searchSkillsImpl(
      { query: "rename images one file at a time using vision" },
      extras,
    );
    expect(searchResults).toHaveLength(1);
    expect(searchResults[0].content).toContain('"name":"lfm3"');
    expect(searchResults[0].content).toContain('"skillName":"lfm3"');
    expect(searchResults[0].content).toContain("edit_existing_file directly");
    await expect(readSkillImpl({ skillName: "  " }, extras)).rejects.toThrow(
      /non-empty skillName.*search_skills/s,
    );

    const readResults = await readSkillImpl({ skillName: "lfm3" }, extras);
    expect(readResults[0].content).toContain("rename_file");
    expect(readResults[0].content).toContain("one tool call at a time");
  });

  it("ranks direct skill-name matches ahead of description-only matches", () => {
    const matches = rankSkills(skills, "typescript debugging");

    expect(matches[0].skill.name).toBe("typescript-debugging");
    expect(matches[0].reason).toContain("Skill name matches");
  });

  it("returns at most three matches by default", () => {
    expect(
      rankSkills(skills, "review testing debugging migration"),
    ).toHaveLength(3);
  });

  it("allows an explicit maximum of five matches", () => {
    expect(
      rankSkills(skills, "review testing debugging migration ci", 5),
    ).toHaveLength(5);
  });

  it("rejects limits outside the supported range", () => {
    expect(() => rankSkills(skills, "testing", 6)).toThrow(
      "Skill search limit must be an integer from 1 to 5",
    );
  });

  it("returns no matches for unrelated or empty queries", () => {
    expect(rankSkills(skills, "quantum entanglement")).toEqual([]);
    expect(rankSkills(skills, "   ")).toEqual([]);
  });

  it("uses a stable name tie-breaker", () => {
    const tied = [
      { name: "zeta", description: "Build and test code." },
      { name: "alpha", description: "Build and test code." },
    ];

    expect(
      rankSkills(tied, "build test").map((match) => match.skill.name),
    ).toEqual(["alpha", "zeta"]);
  });
});
