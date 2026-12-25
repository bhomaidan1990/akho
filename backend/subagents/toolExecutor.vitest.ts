import { describe, expect, it } from "vitest";

import {
  guardWorkerArgs,
  isOutsideWorkspaceGlob,
  isOutsideWorkspacePath,
  resolvesInsideWorkspace,
} from "./toolExecutor";

describe("worker path guard (P1 Windows and UNC bypass)", () => {
  it.each([
    "/etc/passwd",
    "/home/user/secret.txt",
    "C:\\Users\\user\\Documents\\secret.txt",
    "D:\\private\\credentials.json",
    "C:/Users/user/secret.txt",
    "c:relative-drive.txt",
    "\\\\server\\share\\secret.txt",
    "//server/share/secret.txt",
    "~/secret.txt",
    "~user/secret.txt",
    "../secret.txt",
    "backend/../../secret.txt",
    "backend\\..\\..\\secret.txt",
    "file:///etc/passwd",
    "https://example.com/secret",
    "",
  ])("rejects outside path %s", (value) => {
    expect(isOutsideWorkspacePath(value)).toBe(true);
  });

  it.each([
    "backend/tools/index.ts",
    "src/components/App.tsx",
    "./backend/tools/index.ts",
    "a/b/c.txt",
    "file..name.txt",
    ".hidden/config.json",
  ])("allows workspace-relative path %s", (value) => {
    expect(isOutsideWorkspacePath(value)).toBe(false);
  });

  it("enforces containment after resolution against workspace dirs", () => {
    const dirs = ["file:///home/user/project"];
    expect(resolvesInsideWorkspace("backend/x.ts", dirs)).toBe(true);
    expect(resolvesInsideWorkspace("backend/../shared/x.ts", dirs)).toBe(true);
    expect(resolvesInsideWorkspace("../outside.ts", dirs)).toBe(false);
    expect(
      guardWorkerArgs("read_file", { filepath: "../outside.ts" }, dirs),
    ).toContain("Blocked");
    expect(
      guardWorkerArgs(
        "read_file",
        { filepath: "C:\\Users\\user\\secret.txt" },
        dirs,
      ),
    ).toContain("Blocked");
    expect(
      guardWorkerArgs("read_file", { filepath: "backend/x.ts" }, dirs),
    ).toBeUndefined();
    expect(
      guardWorkerArgs("ls", { dirPath: "\\\\server\\share" }, dirs),
    ).toContain("Blocked");
    expect(
      guardWorkerArgs("grep_search", { filepath: "/etc" }, dirs),
    ).toContain("Blocked");
  });
});

describe("worker glob guard", () => {
  it.each([
    "/etc/**/*.txt",
    "../**/*.ts",
    "backend/../../**/*.ts",
    "C:\\Users\\**\\*.txt",
    "\\\\server\\share\\**",
    "~/ **/*.txt".replace(" ", ""),
    "{..,backend}/**/*.ts",
    "file:///**/*.ts",
  ])("rejects outside glob %s", (pattern) => {
    expect(isOutsideWorkspaceGlob(pattern)).toBe(true);
    expect(guardWorkerArgs("file_glob_search", { pattern })).toContain(
      "Blocked",
    );
  });

  it.each(["backend/**/*.ts", "**/*.vitest.ts", "src/{a,b}/**/*.tsx", "*.md"])(
    "allows workspace glob %s",
    (pattern) => {
      expect(isOutsideWorkspaceGlob(pattern)).toBe(false);
      expect(guardWorkerArgs("file_glob_search", { pattern })).toBeUndefined();
    },
  );
});
