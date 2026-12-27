import { beforeEach, describe, expect, test, vi } from "vitest";

import { readFileTool } from "@continuedev/shared/tools/definitions/readFile";
import { grepSearchTool } from "@continuedev/shared/tools/definitions/grepSearch";
import { readFileRangeTool } from "@continuedev/shared/tools/definitions/readFileRange";

import type { ToolExtras } from "../..";
import {
  buildMissingFileError,
  findPathSuggestions,
  MAX_PATH_SUGGESTIONS,
  rankPathSuggestions,
  resetMissingPathRecordsForTests,
} from "./missingFileRecovery";
import { readFileImpl } from "./readFile";

const EXISTING = [
  "shared/tools/definitions/readSkill.ts",
  "shared/tools/definitions/searchSkills.ts",
  "shared/tools/definitions/readFile.ts",
  "backend/tools/implementations/readSkill.ts",
  "backend/tools/implementations/searchSkills.ts",
];

function makeExtras(sessionId = "session-1") {
  const getFileResults = vi.fn(async (pattern: string) => {
    const token = pattern.replace(/\*\*\//g, "").replace(/\*/g, "");
    return EXISTING.filter((path) =>
      path.toLowerCase().includes(token.toLowerCase()),
    );
  });
  const ide = {
    getWorkspaceDirs: async () => ["file:///workspace"],
    fileExists: async (uri: string) => {
      const path = uri.replace("file:///workspace/", "");
      return (
        EXISTING.includes(path) ||
        path === "shared/tools/definitions" ||
        path === "shared/tools" ||
        path === "shared"
      );
    },
    getFileResults,
    listDir: async () =>
      EXISTING.filter((path) =>
        path.startsWith("shared/tools/definitions/"),
      ).map((path) => [path.split("/").pop() as string, 1] as [string, number]),
    readFile: async () => "file contents",
  };
  const extras = {
    ide,
    sessionId,
    config: { selectedModelByRole: { chat: null } },
  } as unknown as ToolExtras;
  return { extras, getFileResults };
}

beforeEach(() => {
  resetMissingPathRecordsForTests();
});

describe("rankPathSuggestions", () => {
  test("ranks skill files for the hallucinated skillMd.ts path (issue #91)", () => {
    const suggestions = rankPathSuggestions(
      "shared/tools/definitions/skillMd.ts",
      EXISTING,
    );
    expect(suggestions.length).toBeGreaterThan(0);
    expect(suggestions[0]).toContain("Skill");
    expect(suggestions).toContain("shared/tools/definitions/readSkill.ts");
    expect(suggestions).not.toContain("shared/tools/definitions/skillMd.ts");
  });

  test("is bounded, deduped, and drops unrelated candidates", () => {
    const candidates = [
      ...EXISTING,
      ...EXISTING,
      "docs/unrelated-guide.md",
      "src/totally-different.py",
      ...Array.from(
        { length: 50 },
        (_, i) => `shared/tools/definitions/skillHelper${i}.ts`,
      ),
    ];
    const suggestions = rankPathSuggestions(
      "shared/tools/definitions/skillMd.ts",
      candidates,
    );
    expect(suggestions.length).toBeLessThanOrEqual(MAX_PATH_SUGGESTIONS);
    expect(new Set(suggestions).size).toBe(suggestions.length);
    expect(suggestions).not.toContain("docs/unrelated-guide.md");
  });

  test("exact basename elsewhere wins", () => {
    const suggestions = rankPathSuggestions("src/utils/helpers.ts", [
      "lib/helpers.ts",
      "src/utils/helper.ts",
      "src/utils/other.ts",
    ]);
    expect(suggestions[0]).toBe("lib/helpers.ts");
  });

  test("same directory alone does not make unrelated files suggestions", () => {
    const dir = "frontend/chat/src/util";
    const suggestions = rankPathSuggestions(`${dir}/planAssessment.ts`, [
      `${dir}/planSuggestion.ts`,
      `${dir}/cn.ts`,
      `${dir}/index.ts`,
      `${dir}/chatCsp.ts`,
      `${dir}/navigation.ts`,
    ]);
    expect(suggestions).toEqual([`${dir}/planSuggestion.ts`]);
  });
});

describe("findPathSuggestions", () => {
  test("uses one bounded glob search plus parent dir listing", async () => {
    const { extras, getFileResults } = makeExtras();
    const suggestions = await findPathSuggestions(
      extras.ide,
      "shared/tools/definitions/skillMd.ts",
    );
    expect(getFileResults).toHaveBeenCalledTimes(1);
    expect(getFileResults).toHaveBeenCalledWith("**/*skill*", 100);
    expect(suggestions).toContain("shared/tools/definitions/readSkill.ts");
    expect(suggestions.length).toBeLessThanOrEqual(MAX_PATH_SUGGESTIONS);
  });

  test("never throws when the IDE search fails", async () => {
    const { extras } = makeExtras();
    (extras.ide as any).getFileResults = async () => {
      throw new Error("ripgrep unavailable");
    };
    (extras.ide as any).listDir = async () => {
      throw new Error("nope");
    };
    await expect(
      findPathSuggestions(extras.ide, "shared/tools/definitions/skillMd.ts"),
    ).resolves.toEqual([]);
  });
});

describe("read_file missing-path recovery", () => {
  test("missing path returns a recovery result, not a tool error", async () => {
    const { extras } = makeExtras();
    const result = await readFileImpl(
      { filepath: "shared/tools/definitions/skillMd.ts" },
      extras,
    );
    expect(result[0].name).toContain("not found");
    expect(result[0].content).toContain("does not exist");
    expect(result[0].content).toContain("**/skillMd.ts");
    expect(result[0].content).toContain("recovery result, not file content");

    resetMissingPathRecordsForTests();
    const error = await buildMissingFileError(
      extras.ide,
      "shared/tools/definitions/skillMd.ts",
      "session-1",
    );
    expect(error.message).toContain("Did you mean");
    expect(error.message).toContain("shared/tools/definitions/readSkill.ts");
    expect(error.message).toContain("file_glob_search");
    expect(error.message).toContain("never invent file paths");
    expect(error.message).toContain("Do not guess another path");
    // Existing parent directory listing replaces the root listing.
    expect(error.message).toContain(
      'Directory "shared/tools/definitions/" contains:',
    );
    expect(error.message).toContain("readSkill.ts");
    expect(error.message).toContain("searchSkills.ts");
    expect(error.message).toContain(
      "do not invent another filename in that directory",
    );
    expect(error.message).not.toContain("Workspace root contains:");
  });

  test("second guessed name in same directory escalates with prior failure", async () => {
    const { extras } = makeExtras();
    const first = await buildMissingFileError(
      extras.ide,
      "shared/tools/definitions/skillAssessment.ts",
      "session-1",
    );
    expect(first.message).toContain(
      'Directory "shared/tools/definitions/" contains:',
    );

    const second = await buildMissingFileError(
      extras.ide,
      "shared/tools/definitions/skillRetry.ts",
      "session-1",
    );
    expect(second.message).toContain("already failed in this session");
    expect(second.message).toContain(
      "shared/tools/definitions/skillAssessment.ts",
    );
    expect(second.message).toContain("stop guessing filenames");
    expect(second.message).toContain(
      'Directory "shared/tools/definitions/" contains:',
    );
    expect(second.message).toContain("readSkill.ts");
  });

  test("missing parent directories still get the workspace root listing", async () => {
    const { extras } = makeExtras();
    const error = await buildMissingFileError(
      extras.ide,
      "nope/deeper/skillMd.ts",
      "session-1",
    );
    expect(error.message).toContain("Workspace root contains:");
    expect(error.message).not.toContain('Directory "nope/deeper/" contains:');
  });

  test("reading a directory gets ls guidance as a recovery result", async () => {
    const { extras } = makeExtras();
    (extras.ide as any).readFile = async () => {
      throw new Error(
        "Workspace filesystem policy denied access: not a regular file",
      );
    };
    const result = await readFileImpl(
      { filepath: "shared/tools/definitions" },
      extras,
    );
    expect(result[0].content).toContain("is a directory");
    expect(result[0].content).toContain("ls");
    expect(result[0].content).not.toContain("filesystem policy denied");
  });

  test("third guessed name in same directory is a hard stop", async () => {
    const { extras } = makeExtras();
    const first = await readFileImpl(
      { filepath: "shared/tools/definitions/skillAssessment.ts" },
      extras,
    );
    expect(first[0].content).toContain("does not exist");
    const second = await readFileImpl(
      { filepath: "shared/tools/definitions/skillRetry.ts" },
      extras,
    );
    expect(second[0].content).toContain("stop guessing filenames");
    await expect(
      readFileImpl(
        { filepath: "shared/tools/definitions/skillGate.ts" },
        extras,
      ),
    ).rejects.toThrow(/stop guessing filenames/);
  });

  test("identical repeat returns blocked guidance without another search", async () => {
    const { extras, getFileResults } = makeExtras();
    const args = { filepath: "shared/tools/definitions/skillMd.ts" };
    const first = await readFileImpl(args, extras);
    expect(first[0].content).toContain("does not exist");
    const callsAfterFirst = getFileResults.mock.calls.length;

    const repeat = await readFileImpl(args, extras);
    expect(repeat[0].content).toMatch(
      /already failed in this session.*blocked/s,
    );
    // Repeat is answered from the record, without another search.
    expect(getFileResults.mock.calls.length).toBe(callsAfterFirst);
    // A third identical attempt is a hard stop, not another recovery.
    await expect(readFileImpl(args, extras)).rejects.toThrow(
      /already failed in this session/,
    );
  });

  test("repeat guard is per session and clears once the file exists", async () => {
    const { extras } = makeExtras("session-a");
    const args = { filepath: "shared/tools/definitions/skillMd.ts" };
    const first = await readFileImpl(args, extras);
    expect(first[0].content).toContain("does not exist");

    // A different session gets the full did-you-mean recovery, not a block.
    const { extras: otherSession } = makeExtras("session-b");
    const other = await readFileImpl(args, otherSession);
    expect(other[0].content).toContain("Did you mean");

    // Once the file exists, the same session can read it.
    const originalFileExists = extras.ide.fileExists.bind(extras.ide);
    (extras.ide as any).fileExists = async (uri: string) =>
      uri.endsWith("skillMd.ts") || originalFileExists(uri);
    const result = await readFileImpl(args, extras);
    expect(result[0].content).toBe("file contents");
  });

  test("existing file still reads normally", async () => {
    const { extras } = makeExtras();
    const result = await readFileImpl(
      { filepath: "shared/tools/definitions/readSkill.ts" },
      extras,
    );
    expect(result[0].content).toBe("file contents");
    expect(result[0].description).toBe("shared/tools/definitions/readSkill.ts");
  });
});

describe("protected path recovery", () => {
  test.each([".git/config", ".git/HEAD", "sub/.git/config", ".env"])(
    "policy-denied %s is protected, not guessed or missing",
    async (filepath) => {
      const { extras, getFileResults } = makeExtras();
      const error = (await readFileImpl({ filepath }, extras).catch(
        (e: Error) => e,
      )) as Error;
      expect(error.message).toMatch(/protected|security concern/i);
      expect(error.message).not.toContain("guessed or mistyped");
      expect(error.message).not.toContain("Did you mean");
      expect(error.message).not.toContain("Workspace root contains");
      expect(error.message).not.toContain("does not exist");
      expect(getFileResults).not.toHaveBeenCalled();
    },
  );

  test("protected VCS error guides to a safe git route", async () => {
    const { extras } = makeExtras();
    const error = (await readFileImpl(
      { filepath: ".git/config" },
      extras,
    ).catch((e: Error) => e)) as Error;
    expect(error.message).toMatch(/view_diff|git status|git remote/);
  });
});

describe("read_file absolute-path ENOENT recovery", () => {
  test("guessed nested absolute path inside workspace gets suggestions", async () => {
    const { extras } = makeExtras();
    (extras.ide as any).readFile = async () => {
      throw Object.assign(
        new Error(
          "ENOENT: no such file or directory, open '/workspace/shared/tools/definitions/gui/workspace/skillMd.ts'",
        ),
        { code: "ENOENT" },
      );
    };
    const result = await readFileImpl(
      {
        filepath:
          "/workspace/shared/tools/definitions/gui/workspace/skillMd.ts",
      },
      extras,
    );
    expect(result[0].content).toContain("does not exist");
    expect(result[0].content).toContain("Did you mean");
    expect(result[0].content).toContain("readSkill.ts");
    expect(result[0].content).toContain("Do not guess another path");
    expect(result[0].content).not.toContain("ENOENT");
  });

  test("typo filename lists close match from nearest existing parent", async () => {
    const { extras } = makeExtras();
    (extras.ide as any).getFileResults = async () => [];
    const suggestions = await findPathSuggestions(
      extras.ide,
      "/workspace/shared/tools/definitions/readSkil.ts",
    );
    expect(suggestions).toContain("shared/tools/definitions/readSkill.ts");
  });

  test("missing parent directories fall back to nearest existing ancestor", async () => {
    const { extras } = makeExtras();
    const suggestions = await findPathSuggestions(
      extras.ide,
      "shared/tools/nope/deeper/readSkil.ts",
    );
    expect(suggestions).toContain("shared/tools/definitions/readSkill.ts");
  });

  test("absolute path in second workspace only suggests from that root", async () => {
    const { extras } = makeExtras();
    const listed: string[] = [];
    (extras.ide as any).getWorkspaceDirs = async () => [
      "file:///ws-one",
      "file:///ws-two",
    ];
    // Glob search spans every root and returns root-relative paths, so
    // both roots contribute a candidate with the same relative folder.
    (extras.ide as any).getFileResults = async () => [
      "docs/readSkill.ts",
      "docs/skillGuide.ts",
    ];
    (extras.ide as any).fileExists = async (uri: string) =>
      uri === "file:///ws-one/docs" ||
      uri === "file:///ws-one/docs/readSkill.ts" ||
      uri === "file:///ws-two/docs" ||
      uri === "file:///ws-two/docs/skillGuide.ts";
    (extras.ide as any).listDir = async (uri: string) => {
      listed.push(uri);
      if (uri === "file:///ws-one/docs") return [["readSkill.ts", 1]];
      if (uri === "file:///ws-two/docs") return [["skillGuide.ts", 1]];
      if (uri === "file:///ws-one") return [["one-only.txt", 1]];
      if (uri === "file:///ws-two") return [["two-only.txt", 1]];
      return [];
    };

    const suggestions = await findPathSuggestions(
      extras.ide,
      "/ws-two/docs/skillMd.ts",
    );
    expect(suggestions).toContain("docs/skillGuide.ts");
    expect(suggestions).not.toContain("docs/readSkill.ts");
    expect(listed.some((uri) => uri.startsWith("file:///ws-one"))).toBe(false);

    const error = await buildMissingFileError(
      extras.ide,
      "/ws-two/docs/skillMd.ts",
      "session-multi-root",
    );
    expect(error.message).toContain("docs/skillGuide.ts");
    expect(error.message).not.toContain("readSkill.ts");
    // Parent docs/ exists in the matched root, so the listing is
    // that directory in that root only, not the workspace root.
    expect(error.message).toContain('Directory "docs/" contains:');
    expect(error.message).toContain("skillGuide.ts");
    expect(error.message).not.toContain("one-only.txt");
    expect(error.message).not.toContain("two-only.txt");
  });

  test("external absolute ENOENT gets guidance without external listing", async () => {
    const { extras } = makeExtras();
    const listed: string[] = [];
    (extras.ide as any).listDir = async (uri: string) => {
      listed.push(uri);
      return [["secret-sibling.log", 1]];
    };
    (extras.ide as any).getFileResults = async () => [];
    (extras.ide as any).readFile = async () => {
      throw Object.assign(
        new Error(
          "ENOENT: no such file or directory, open '/home/belal/evidence/gui/workspace/gui-build-engine.log'",
        ),
        { code: "ENOENT" },
      );
    };
    const result = await readFileImpl(
      { filepath: "/home/belal/evidence/gui/workspace/gui-build-engine.log" },
      extras,
    );
    expect(result[0].content).toContain("does not exist");
    expect(result[0].content).toContain("Do not guess another path");
    expect(result[0].content).not.toContain("ENOENT");
    expect(result[0].content).not.toContain("secret-sibling");
    expect(listed.some((uri) => uri.includes("/home/belal"))).toBe(false);
  });

  test("non-ENOENT read errors are not converted", async () => {
    const { extras } = makeExtras();
    (extras.ide as any).readFile = async () => {
      throw new Error("permission denied by approval policy");
    };
    await expect(
      readFileImpl(
        { filepath: "/home/belal/evidence/gui-build-engine.log" },
        extras,
      ),
    ).rejects.toThrow("permission denied by approval policy");
  });
});

describe("tool prompt grounding", () => {
  test("read_file description forbids invented paths, requires search first", () => {
    const description = readFileTool.function.description ?? "";
    expect(description).toContain("Never invent or guess a filepath");
    expect(description).toContain("file_glob_search");
    expect(description).toContain("copy");
    expect(
      readFileTool.function.parameters?.properties?.filepath.description,
    ).toContain("never a guessed or invented path");
    expect(readFileTool.systemMessageDescription?.prefix).toContain(
      "Never invent file paths",
    );
    expect(description).toContain(".git");
    expect(description).toContain("view_diff");
  });

  test("grep_search filepath description forbids directories", () => {
    expect(
      grepSearchTool.function.parameters?.properties?.filepath.description,
    ).toContain("never a directory");
  });

  test("read_file_range description forbids invented paths", () => {
    expect(readFileRangeTool.function.description).toContain(
      "Never invent or guess a filepath",
    );
    expect(readFileRangeTool.function.description).toContain(".git");
  });
});
