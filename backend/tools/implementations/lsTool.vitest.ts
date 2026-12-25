import { expect, test, vi } from "vitest";
import { ToolExtras } from "../..";
import * as walkDirModule from "../../indexing/walkDir";
import { lsToolImpl, resolveLsToolDirPath } from "./lsTool";

vi.mock("../../indexing/walkDir");

const mockExtras = {
  ide: {
    fileExists: async (path: string) => true,
    getWorkspaceDirs: async () => ["dir1"],
  },
} as unknown as ToolExtras;

test("resolveLsToolDirPath handles undefined path", () => {
  expect(resolveLsToolDirPath(undefined)).toBe(".");
});

test("resolveLsToolDirPath handles empty string", () => {
  expect(resolveLsToolDirPath("")).toBe(".");
});

test("resolveLsToolDirPath handles dot", () => {
  expect(resolveLsToolDirPath(".")).toBe(".");
});

test("resolveLsToolDirPath handles dot relative", () => {
  expect(resolveLsToolDirPath("./hi")).toBe("./hi");
});

test("resolveLsToolDirPath normalizes backslashes to forward slashes", () => {
  expect(resolveLsToolDirPath("path\\to\\dir")).toBe("path/to/dir");
});

test("resolveLsToolDirPath preserves forward slashes", () => {
  expect(resolveLsToolDirPath("path/to/dir")).toBe("path/to/dir");
});

test("resolveLsToolDirPath preserves hidden directory paths", () => {
  expect(resolveLsToolDirPath(".continue/rules")).toBe(".continue/rules");
});

test("resolveLsToolDirPath preserves hidden directory name only", () => {
  expect(resolveLsToolDirPath(".git")).toBe(".git");
});

test("resolveLsToolDirPath preserves parent directory references", () => {
  expect(resolveLsToolDirPath("..")).toBe("..");
  expect(resolveLsToolDirPath("../foo")).toBe("../foo");
});

test("folder discovery excludes files before truncation and preserves directory markers", async () => {
  const walk = vi
    .spyOn(walkDirModule, "walkDir")
    .mockResolvedValue([".claude", "desktop"]);
  const [listing] = await lsToolImpl(
    { dirPath: ".", directoriesOnly: true },
    mockExtras,
  );
  expect(walk).toHaveBeenCalledWith(
    expect.any(String),
    mockExtras.ide,
    expect.objectContaining({ include: "dirs", recursive: false }),
  );
  expect(listing.content).toBe(
    "2 directories in . (showing 1-2 of 2, complete)\n.claude/\ndesktop/",
  );
});

test("large folder: total first, one item, truncated state, next offset", async () => {
  const mockEntries = Array.from(
    { length: 250 },
    (_, i) => `file${String(i).padStart(3, "0")}.txt`,
  );
  vi.spyOn(walkDirModule, "walkDir").mockResolvedValue(mockEntries);
  const result = await lsToolImpl(
    { dirPath: "testDir", recursive: false },
    mockExtras,
  );
  expect(result.length).toBe(1);
  const lines = result[0].content.split("\n");
  expect(lines[0]).toBe(
    "250 entries (files and folders) in testDir (showing 1-5 of 250, truncated: 245 not shown)",
  );
  expect(lines[1]).toBe("file000.txt");
  expect(lines[5]).toBe("file004.txt");
  expect(result[0].content).toContain("NOT the complete folder");
  expect(result[0].content).toContain("offset=5");
  // Flat folder: no non-recursive advice.
  expect(result[0].content).not.toContain("non-recursive");
});

test("recursive truncated listing suggests non-recursive or pattern", async () => {
  const mockEntries = Array.from(
    { length: 250 },
    (_, i) => `dir/file${String(i).padStart(3, "0")}.txt`,
  );
  vi.spyOn(walkDirModule, "walkDir").mockResolvedValue(mockEntries);
  const [listing] = await lsToolImpl(
    { dirPath: "testDir", recursive: true },
    mockExtras,
  );
  expect(listing.content).toContain("recursive listing");
  expect(listing.content).toContain("non-recursive ls of one subdirectory");
});

test("offset and limit page deterministically to the end", async () => {
  const mockEntries = Array.from(
    { length: 250 },
    (_, i) => `file${String(i).padStart(3, "0")}.txt`,
  ).reverse();
  vi.spyOn(walkDirModule, "walkDir").mockResolvedValue(mockEntries);
  const [page] = await lsToolImpl(
    { dirPath: "testDir", offset: 245, limit: 5 },
    mockExtras,
  );
  const lines = page.content.split("\n");
  expect(lines[0]).toBe(
    "250 entries (files and folders) in testDir (showing 246-250 of 250, complete)",
  );
  expect(lines[1]).toBe("file245.txt");
  expect(lines[5]).toBe("file249.txt");
  expect(page.content).not.toContain("Truncated listing");
});

test("offset past the end says so and shows no entries", async () => {
  vi.spyOn(walkDirModule, "walkDir").mockResolvedValue(["a.txt", "b.txt"]);
  const [listing] = await lsToolImpl(
    { dirPath: "testDir", offset: 1000 },
    mockExtras,
  );
  expect(listing.content).toContain("offset 1000 is past the end of 2 entries");
  expect(listing.content).not.toContain("a.txt");
});

test("pattern narrows by glob and substring with pre-filter total", async () => {
  vi.spyOn(walkDirModule, "walkDir").mockResolvedValue([
    "photo_0001.jpeg",
    "photo_0002.jpg",
    "photo_0003.JPG",
    "notes.txt",
  ]);
  const [glob] = await lsToolImpl(
    { dirPath: ".", pattern: "*.jpg" },
    mockExtras,
  );
  expect(glob.content.split("\n")[0]).toBe(
    '2 entries (files and folders) matching "*.jpg" (4 entries in folder before filtering) in . (showing 1-2 of 2, complete)',
  );
  expect(glob.content).toContain("photo_0002.jpg");
  expect(glob.content).not.toContain("photo_0001.jpeg");
  const [sub] = await lsToolImpl(
    { dirPath: ".", pattern: "PHOTO_0001" },
    mockExtras,
  );
  expect(sub.content).toContain("photo_0001.jpeg");
  expect(sub.content).not.toContain("photo_0002.jpg");
});

test("limit is clamped to the five-entry cap", async () => {
  const mockEntries = Array.from(
    { length: 300 },
    (_, i) => `file${String(i).padStart(3, "0")}.txt`,
  );
  vi.spyOn(walkDirModule, "walkDir").mockResolvedValue(mockEntries);
  const [listing] = await lsToolImpl(
    { dirPath: "testDir", limit: 5000 },
    mockExtras,
  );
  expect(listing.content.split("\n")[0]).toContain("showing 1-5 of 300");
});

test("lsToolImpl shows message when no files are found", async () => {
  // Mock walkDir to return empty array
  vi.spyOn(walkDirModule, "walkDir").mockResolvedValue([]);

  const result = await lsToolImpl({ dirPath: "emptyDir" }, mockExtras);

  // Check that the result contains the "no files found" message
  expect(result.length).toBe(1);
  expect(result[0].content).toBe(
    "0 entries (files and folders) in emptyDir (complete)\nNo files/folders found in emptyDir",
  );
});
