import { expect, it } from "vitest";
import type { IDE } from "..";
import { resolveInputPath } from "./pathResolver";

const ide = (...files: string[]) =>
  ({
    getWorkspaceDirs: async () => ["file:///ws"],
    fileExists: async (uri: string) => files.includes(uri),
  }) as unknown as IDE;

it("finds a workspace file written with a leading slash", async () => {
  expect(
    await resolveInputPath(ide("file:///ws/data/a.csv"), "/data/a.csv"),
  ).toEqual({
    uri: "file:///ws/data/a.csv",
    displayPath: "data/a.csv",
    isAbsolute: false,
    isWithinWorkspace: true,
  });
});

it.each([
  ["it exists", ["file:///data/a.csv", "file:///ws/data/a.csv"]],
  ["neither exists", []],
])("keeps the absolute path when %s", async (_name, files) => {
  expect(await resolveInputPath(ide(...files), "/data/a.csv")).toMatchObject({
    uri: "file:///data/a.csv",
    isAbsolute: true,
    isWithinWorkspace: false,
  });
});
