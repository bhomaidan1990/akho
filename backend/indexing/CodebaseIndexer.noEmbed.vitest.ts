import { describe, expect, it, vi } from "vitest";

vi.mock("@vscode/sqlite3", () => ({
  Database: class {},
  default: { Database: class {} },
}));
vi.mock("@lancedb/lancedb", () => ({ connect: vi.fn() }));

import { CodebaseIndexer } from "./CodebaseIndexer";

describe("no embed model", () => {
  it("builds chunk/FTS/code-snippet, gates embeddings, refreshDirs not disabled", async () => {
    const config = {
      disableIndexing: false,
      selectedModelByRole: { embed: undefined },
      contextProviders: [
        {
          description: {
            dependsOnIndexing: [
              "embeddings",
              "fullTextSearch",
              "chunk",
              "codeSnippets",
            ],
          },
        },
      ],
    };
    const configHandler = {
      loadConfig: async () => ({ config, errors: [] }),
      onConfigUpdate: () => {},
    };
    const ide = {
      getIdeSettings: async () => ({}),
      getWorkspaceDirs: async () => ["/tmp/ws"],
      getBranch: async () => "main",
      getRepoName: async () => "ws",
      readFile: async () => "",
      getFileStats: async () => ({}),
      listDir: async () => [],
    };
    const indexer = new CodebaseIndexer(
      configHandler as any,
      ide as any,
      undefined as any,
      false,
    );
    const indexes = await (indexer as any).getIndexesToBuild();
    expect(indexes.map((i: any) => i.artifactId)).toEqual([
      "chunks",
      "codeSnippets",
      "sqliteFts",
    ]);
    // First refreshDirs update must be loading (not disabled) and
    // carry the vector guidance as a warning. Consuming the whole
    // generator would need a real sqlite DB, stubbed out above.
    const gen = indexer.refreshDirs(["/tmp/ws"], new AbortController().signal);
    const first = await gen.next();
    await gen.return(undefined);
    expect(first.value.status).toBe("loading");
    expect(first.value.warnings?.join(" ")).toContain(
      "Vector indexing skipped",
    );
    expect(first.value.warnings?.join(" ")).toContain("embed role");
  });
});
