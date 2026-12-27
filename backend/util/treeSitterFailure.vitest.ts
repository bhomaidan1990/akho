import { describe, expect, it, vi } from "vitest";

// Simulate a stale install whose API shape does not match the code:
// named exports are undefined, as with web-tree-sitter 0.21 installed
// where ^0.25.10 is declared.
vi.mock("web-tree-sitter", () => ({
  Parser: undefined,
  Language: undefined,
  Query: undefined,
}));

import { getLanguageForFile, getParserForFile } from "./treeSitter";

describe("treeSitter unavailable runtime", () => {
  it("unsupported files are silent and never named as a language", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      getParserForFile("file:///ws/.dockerignore"),
    ).resolves.toBeUndefined();
    await expect(
      getLanguageForFile("file:///ws/README.md"),
    ).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("init failure warns once total, not once per language", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const file of ["app.ts", "app.py", "app.go", "app.js", "app.php"]) {
      await expect(
        getParserForFile(`file:///ws/${file}`),
      ).resolves.toBeUndefined();
    }
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0][0]);
    expect(message).toContain("text chunking");
    expect(message).not.toContain("reading 'init'");
    expect(message).not.toContain("file://");
    warn.mockRestore();
  });
});
