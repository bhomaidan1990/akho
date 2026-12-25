import ignore from "ignore";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { readImageTool } from "@continuedev/shared/tools/definitions/readImage";

import { ToolExtras } from "../..";
import { resetMissingPathRecordsForTests } from "./missingFileRecovery";
import { readImageImpl, resetReadImageRecordsForTests } from "./readImage";

const visionModel = {
  providerName: "ollama",
  model: "lfm3-vl:latest",
  title: "LFM3 VL",
  capabilities: { uploadImage: true },
};

// FileType: File = 1, Directory = 2.
const ROOT_ENTRIES: [string, number][] = [
  ["photo_0005.jpeg", 1],
  ["photo_0006.jpeg", 1],
  ["notes.txt", 1],
  [".env", 1],
  ["pics", 2],
];

function makeJpeg(): Uint8Array {
  const segment = (marker: number, payload: number[]) => [
    0xff,
    marker,
    (payload.length + 2) >> 8,
    (payload.length + 2) & 0xff,
    ...payload,
  ];
  return new Uint8Array([
    0xff,
    0xd8,
    ...segment(0xc0, [8, 0, 16, 0, 16, 1, 1, 0x11, 0]),
    ...segment(0xda, [1, 1, 0, 0, 0x3f, 0]),
    0x11,
    0xff,
    0xd9,
  ]);
}

function makeExtras(
  sessionId = "session-1",
  readFileBinary: (uri: string) => Promise<Uint8Array> = async () => {
    throw new Error("readFileBinary should not be called");
  },
  extraFiles: string[] = [],
) {
  const existing = new Set([
    "file:///workspace",
    "file:///workspace/photo_0005.jpeg",
    "file:///workspace/photo_0006.jpeg",
    "file:///workspace/pics",
    "file:///workspace/pics/cat.png",
    ...extraFiles.map((file) => `file:///workspace/${file}`),
  ]);
  // Mirror NodeIde.getFileResults: ripgrep --files inside the workspace,
  // then the ignore package matches the glob case-sensitively.
  const workspaceFiles = [
    "photo_0005.jpeg",
    "photo_0006.jpeg",
    "notes.txt",
    "pics/cat.png",
    ...extraFiles,
  ];
  const getFileResults = vi.fn(async (pattern: string, maxResults?: number) => {
    const matcher = ignore().add(pattern);
    const files = workspaceFiles.filter((file) => matcher.ignores(file));
    return maxResults ? files.slice(0, maxResults) : files;
  });
  const listDir = vi.fn(async (uri: string) => {
    if (uri === "file:///workspace") {
      return ROOT_ENTRIES;
    }
    if (uri === "file:///workspace/pics") {
      return [["cat.png", 1]] as [string, number][];
    }
    // Anything outside the workspace root would expose a similarly
    // named sibling. Recovery must never list it.
    return [["photo_0005-sibling.jpeg", 1]] as [string, number][];
  });
  const ide = {
    readFileBinary: vi.fn(readFileBinary),
    getWorkspaceDirs: async () => ["file:///workspace"],
    fileExists: async (uri: string) => existing.has(uri.replace(/\/+$/, "")),
    listDir,
    getFileResults,
  };
  const extras = {
    config: { selectedModelByRole: { chat: visionModel } },
    ide,
    sessionId,
  } as unknown as ToolExtras;
  return { extras, ide, listDir, existing, getFileResults };
}

async function imageError(
  filepath: string,
  extras: ToolExtras,
): Promise<string> {
  try {
    await readImageImpl({ filepath }, extras);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected read_image to throw");
}

beforeEach(() => {
  resetMissingPathRecordsForTests();
  resetReadImageRecordsForTests();
});

describe("read_image missing-file recovery (issue #143)", () => {
  test("typo relative name gets did-you-mean image files only", async () => {
    const { extras, listDir } = makeExtras();
    const message = await imageError("photo_00055.jpeg", extras);
    expect(message).toContain('Image file "photo_00055.jpeg" does not exist');
    expect(message).toContain("never invent image paths");
    expect(message).toContain(
      "Did you mean one of these existing image files?",
    );
    expect(message).toContain("- photo_0005.jpeg");
    expect(message).not.toContain("notes.txt");
    expect(message).not.toContain(".env");
    expect(message).toContain("copy the exact relative filename");
    expect(message).not.toContain("photo_0005-sibling");
    for (const [uri] of listDir.mock.calls) {
      expect(uri.startsWith("file:///workspace")).toBe(true);
    }
  });

  test("invented folder prefix repairs to the unique root image", async () => {
    const { extras, ide } = makeExtras("session-1", async () => makeJpeg());
    const items = await readImageImpl(
      { filepath: "photos/photo_0005.jpeg" },
      extras,
    );
    expect(ide.readFileBinary).toHaveBeenCalledWith(
      "file:///workspace/photo_0005.jpeg",
      expect.any(Number),
    );
    expect(items[0].imageUrl).toMatch(/^data:image\/jpeg;base64,/);
    expect(items[0].content).toContain("photos/photo_0005.jpeg");
    expect(items[0].content).toContain("photo_0005.jpeg");
    expect(items[0].content).toMatch(/does not exist.*unique/s);
  });

  test("nested missing image suggests sibling images", async () => {
    const { extras } = makeExtras();
    const message = await imageError("pics/catt.png", extras);
    expect(message).toContain("- pics/cat.png");
  });

  test("guessed tilde path repairs to unique exact basename in workspace", async () => {
    // The reported bug: ~/images/<name>.JPG guessed, the exact file sits
    // in the workspace root. NodeIde throws does-not-exist before any
    // external approval; the app must then find and read the workspace
    // file itself instead of telling the model to ls and retry.
    const name = "das_ist_etwas_fuer_mich_mann_nagetier.JPG";
    const { extras, ide } = makeExtras(
      "session-1",
      async (uri: string) => {
        if (uri === `file:///workspace/${name}`) {
          return makeJpeg();
        }
        throw new Error(`Path "/home/belal/images/${name}" does not exist.`);
      },
      [name],
    );
    const items = await readImageImpl({ filepath: `~/images/${name}` }, extras);
    expect(ide.readFileBinary).toHaveBeenCalledTimes(2);
    expect(ide.readFileBinary).toHaveBeenLastCalledWith(
      `file:///workspace/${name}`,
      expect.any(Number),
    );
    expect(items[0].imageUrl).toMatch(/^data:image\/jpeg;base64,/);
    expect(items[0].content).toContain(`~/images/${name}`);
    expect(items[0].content).toContain(name);
    expect(items[0].content).toMatch(/does not exist.*unique/s);
  });

  test("tilde path with no workspace match gets guidance, no raw ENOENT", async () => {
    const { extras, ide } = makeExtras("session-1", async () => {
      throw new Error(
        'Path "/home/belal/photos/missing_9999.jpeg" does not exist.',
      );
    });
    const message = await imageError("~/photos/missing_9999.jpeg", extras);
    expect(ide.readFileBinary).toHaveBeenCalledTimes(1);
    expect(message).toContain(
      'Image file "~/photos/missing_9999.jpeg" does not exist',
    );
    expect(message).not.toContain("ENOENT");
    expect(message).not.toContain("Did you mean");
    expect(message).not.toContain("photo_0005-sibling");
    expect(message).toContain("copy the exact relative filename");
  });

  test("case and extension variants repair to the unique stem match", async () => {
    const { extras, ide } = makeExtras("session-1", async () => makeJpeg());
    const items = await readImageImpl(
      { filepath: "images/PHOTO_0005.JPG" },
      extras,
    );
    expect(ide.readFileBinary).toHaveBeenCalledWith(
      "file:///workspace/photo_0005.jpeg",
      expect.any(Number),
    );
    expect(items[0].content).toContain("photo_0005.jpeg");
  });

  test("multiple exact basename matches list candidates and read nothing", async () => {
    const { extras, ide } = makeExtras(
      "session-1",
      async () => {
        throw new Error('Path "/home/belal/images/cat.png" does not exist.');
      },
      ["cat.png"],
    );
    const message = await imageError("~/images/cat.png", extras);
    expect(message).toContain("- cat.png");
    expect(message).toContain("- pics/cat.png");
    expect(message).toMatch(/more than one|multiple/i);
    // Only the external existence attempt; no candidate was read.
    expect(ide.readFileBinary).toHaveBeenCalledTimes(1);
    const repeat = await imageError("~/images/cat.png", extras);
    expect(repeat).toMatch(/already failed in this session.*blocked/s);
    expect(repeat).toContain("- pics/cat.png");
    expect(ide.readFileBinary).toHaveBeenCalledTimes(1);
  });

  test("identical repeat is blocked without a second read attempt", async () => {
    const { extras, ide } = makeExtras("session-1", async () => {
      throw new Error(
        'Path "/home/belal/photos/photo_0005.jpeg" does not exist.',
      );
    });
    await imageError("~/photos/missing_9999.jpeg", extras);
    const message = await imageError("~/photos/missing_9999.jpeg", extras);
    expect(message).toMatch(/already failed in this session.*blocked/s);
    expect(ide.readFileBinary).toHaveBeenCalledTimes(1);
  });

  test("repeat guard is per session", async () => {
    const fail = async () => {
      throw new Error("ENOENT: no such file or directory");
    };
    const { extras } = makeExtras("session-a", fail);
    await imageError("~/photos/missing_9999.jpeg", extras);
    const { extras: otherSession } = makeExtras("session-b", fail);
    const message = await imageError(
      "~/photos/missing_9999.jpeg",
      otherSession,
    );
    expect(message).not.toContain("blocked");
    expect(message).not.toContain("ENOENT");
  });

  test("absolute missing path inside workspace gets recovery", async () => {
    const { extras, ide } = makeExtras();
    const message = await imageError("/workspace/photo_00055.jpeg", extras);
    expect(message).toContain("- photo_0005.jpeg");
    expect(ide.readFileBinary).not.toHaveBeenCalled();
  });

  test("parent-escaping path repairs inside workspace, never outside", async () => {
    const { extras, ide } = makeExtras("session-1", async () => makeJpeg());
    const items = await readImageImpl(
      { filepath: "../photo_0005.jpeg" },
      extras,
    );
    expect(ide.readFileBinary).toHaveBeenCalledTimes(1);
    expect(ide.readFileBinary).toHaveBeenCalledWith(
      "file:///workspace/photo_0005.jpeg",
      expect.any(Number),
    );
    expect(items[0].content).not.toContain("photo_0005-sibling");
  });

  test("existing external image keeps the read and approval flow", async () => {
    const { extras, ide } = makeExtras("session-1", async () => makeJpeg());
    const items = await readImageImpl(
      { filepath: "/elsewhere/real-photo.jpg" },
      extras,
    );
    expect(ide.readFileBinary).toHaveBeenCalledTimes(1);
    expect(items[0].imageUrl).toMatch(/^data:image\/jpeg;base64,/);
  });

  test("approval denial is not converted to missing-file recovery", async () => {
    const { extras } = makeExtras("session-1", async () => {
      throw new Error("path is outside every registered root");
    });
    const message = await imageError("/elsewhere/real-photo.jpg", extras);
    expect(message).toBe("path is outside every registered root");
  });

  test("existing workspace image still reads normally", async () => {
    const { extras } = makeExtras("session-1", async () => makeJpeg());
    const items = await readImageImpl({ filepath: "photo_0005.jpeg" }, extras);
    expect(items[0].imageUrl).toMatch(/^data:image\/jpeg;base64,/);
    expect(items[0].content).toContain(
      "your next tool call must be rename_file",
    );
  });

  test("repeat read of same image in session returns rename nudge, no image", async () => {
    const { extras, ide } = makeExtras("session-1", async () => makeJpeg());
    const first = await readImageImpl({ filepath: "photo_0005.jpeg" }, extras);
    expect(first[0].imageUrl).toMatch(/^data:image\/jpeg;base64,/);
    const second = await readImageImpl({ filepath: "photo_0005.jpeg" }, extras);
    expect(second[0].imageUrl).toBeUndefined();
    expect(second[0].content).toContain("already read");
    expect(second[0].content).toContain("Do not call read_image again");
    expect(second[0].content).toContain("rename_file");
    expect(ide.readFileBinary).toHaveBeenCalledTimes(1);
  });

  test("changed image is re-read, repeat guard does not hide new content", async () => {
    let size = 19;
    const { extras, ide } = makeExtras("session-1", async () => makeJpeg());
    (ide as Record<string, unknown>).getFileStats = async (files: string[]) =>
      Object.fromEntries(
        files.map((file) => [file, { size, lastModified: size }]),
      );
    const first = await readImageImpl({ filepath: "photo_0005.jpeg" }, extras);
    expect(first[0].imageUrl).toMatch(/^data:image\/jpeg;base64,/);
    size = 7 * 1024 * 1024;
    const second = await readImageImpl({ filepath: "photo_0005.jpeg" }, extras);
    expect(second[0].imageUrl).toMatch(/^data:image\/jpeg;base64,/);
    expect(ide.readFileBinary).toHaveBeenCalledTimes(2);
  });
});

describe("read_image tool prompt grounding", () => {
  test("description forbids invented prefixes, keeps screenshot split", () => {
    const description = readImageTool.function.description ?? "";
    expect(description).toContain("Copy the exact relative filename");
    expect(description).toContain("Never invent a folder or tilde prefix");
    expect(description).toContain("~/photos/photo_0005.jpeg");
    expect(description).toContain(
      "take_screenshot only shows the user's desktop, never file contents",
    );
    expect(
      readImageTool.function.parameters?.properties?.filepath.description,
    ).toContain("only when the user gave that exact path");
    expect(readImageTool.systemMessageDescription?.prefix).toContain(
      "never invent folder or tilde prefixes",
    );
    expect(readImageTool.systemMessageDescription?.prefix).toContain(
      "never take_screenshot for files on disk",
    );
  });
});
