import { describe, expect, test, vi } from "vitest";
import { grepSearchImpl } from "./grepSearch";

function extras() {
  return {
    ide: { getSearchResults: vi.fn(async () => "") },
    config: {},
    sessionId: "s",
  } as any;
}

describe("grep_search alias keys", () => {
  test.each(["pattern", "search", "text", "q"])(
    "accepts %s as query",
    async (alias) => {
      const e = extras();
      await grepSearchImpl({ [alias]: "delegate_write" }, e);
      expect(e.ide.getSearchResults).toHaveBeenCalledWith(
        "delegate_write",
        100,
      );
    },
  );
  test("empty query gives example and runs no search", async () => {
    const e = extras();
    await expect(grepSearchImpl({}, e)).rejects.toThrow(
      /\{"query":"delegate_write"\}/,
    );
    expect(e.ide.getSearchResults).not.toHaveBeenCalled();
  });
});

describe("grep_search filepath single-file scope", () => {
  const FILES: Record<string, string> = {
    "docs/quality/test-quarantine.json":
      '{\n  "quarantined": ["a"],\n  "owner": "quality"\n}\n',
    "src/other.ts": "const quarantined = true;\nfunction sendNoticeCard() {}\n",
    "desktop/src/main/main.ts":
      "function sendNoticeCard() {}\nconst x = notifyErrorCard;\nconst y = 1;\n",
    "bin.dat": "abc\u0000def quarantined\n",
  };
  function fileExtras() {
    const readFile = vi.fn(async (uri: string) => {
      const path = uri.replace("file:///workspace/", "");
      if (path === "docs") {
        // The real desktop IDE error for a directory, not EISDIR.
        throw new Error(
          "Workspace filesystem policy denied access: not a regular file",
        );
      }
      if (path === "src") {
        throw Object.assign(
          new Error("EISDIR: illegal operation on a directory"),
          { code: "EISDIR" },
        );
      }
      if (!(path in FILES)) throw new Error("ENOENT");
      return FILES[path];
    });
    return {
      ide: {
        getWorkspaceDirs: async () => ["file:///workspace"],
        fileExists: async (uri: string) => {
          const path = uri.replace("file:///workspace/", "");
          return path in FILES || path === "docs" || path === "src";
        },
        readFile,
        getFileResults: async () => Object.keys(FILES),
        listDir: async () => [["quality", 2]],
        getSearchResults: vi.fn(async () => "workspace hit"),
      },
      config: { selectedModelByRole: { chat: null } },
      sessionId: "s-file",
      readFile,
    } as any;
  }

  test("searches only the named text file with line numbers", async () => {
    const e = fileExtras();
    const result = await grepSearchImpl(
      { query: "quarantined", filepath: "docs/quality/test-quarantine.json" },
      e,
    );
    expect(result[0].content).toContain("test-quarantine.json:2:");
    expect(result[0].content).toContain('"quarantined"');
    expect(result[0].content).not.toContain("other.ts");
    expect(e.ide.getSearchResults).not.toHaveBeenCalled();
  });

  test("regex alternation scopes to one .ts source file only", async () => {
    const e = fileExtras();
    const result = await grepSearchImpl(
      {
        query:
          "function sendNoticeCard|notifyCard|notifyErrorCard|showInAppMessageBox|handleEngineMessage|noticeManager|InAppMessageBoxOptions",
        filepath: "desktop/src/main/main.ts",
      },
      e,
    );
    expect(result[0].content).toContain("desktop/src/main/main.ts:1:");
    expect(result[0].content).toContain("sendNoticeCard");
    expect(result[0].content).toContain("notifyErrorCard");
    expect(result[0].content).not.toContain("src/other.ts");
    expect(e.ide.getSearchResults).not.toHaveBeenCalled();
  });

  test("no match in the named file is explicit", async () => {
    const result = await grepSearchImpl(
      { query: "absent-word", filepath: "docs/quality/test-quarantine.json" },
      fileExtras(),
    );
    expect(result[0].content).toMatch(/No match/);
    expect(result[0].content).toContain("test-quarantine.json");
  });

  test("missing named file gets a recovery result, not an error", async () => {
    const result = await grepSearchImpl(
      { query: "x", filepath: "docs/nope.json" },
      fileExtras(),
    );
    expect(result[0].content).toContain("does not exist");
    expect(result[0].content).toContain("recovery result, not file content");
  });

  test.each(["docs", "src"])(
    "directory filepath %s gets guidance as a recovery result",
    async (filepath) => {
      const result = await grepSearchImpl(
        { query: "x", filepath },
        fileExtras(),
      );
      expect(result[0].content).toContain("is a directory");
      expect(result[0].content).toContain(
        "filepath scopes grep_search to one file",
      );
      expect(result[0].content).not.toContain("filesystem policy denied");
      expect(result[0].content).not.toContain("not a regular file");
    },
  );

  test("binary named file is rejected, not searched as text", async () => {
    await expect(
      grepSearchImpl(
        { query: "quarantined", filepath: "bin.dat" },
        fileExtras(),
      ),
    ).rejects.toThrow(/binary/i);
  });

  test.each([".git/config", "../.env", ".env"])(
    "protected filepath %s is blocked before reading",
    async (filepath) => {
      const e = fileExtras();
      await expect(grepSearchImpl({ query: "x", filepath }, e)).rejects.toThrow(
        /protected|security concern/i,
      );
      expect(e.readFile).not.toHaveBeenCalled();
    },
  );
});
