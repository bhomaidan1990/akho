import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { IDE, ToolExtras } from "../..";
import FileSystemIde from "../../util/filesystem";
import historyManager from "../../util/history";
import { renameFileImpl } from "./renameFile";
import {
  renameWorkspaceFile,
  resetCompletedRenamesForTests,
} from "./renameWorkspaceFile";

let dir: string;
let ide: IDE;

function writeImage(name: string) {
  fs.writeFileSync(path.join(dir, name), new Uint8Array([0xff, 0xd8, 0xff]));
}

function names(): string[] {
  return fs.readdirSync(dir).sort();
}

beforeEach(() => {
  resetCompletedRenamesForTests();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rename-workspace-file-"));
  const base = new FileSystemIde(pathToFileURL(dir).href);
  ide = Object.assign(base, {
    renameFile: async (oldUri: string, newUri: string) => {
      const oldPath = new URL(oldUri).pathname;
      const newPath = new URL(newUri).pathname;
      fs.linkSync(oldPath, newPath);
      fs.unlinkSync(oldPath);
    },
  }) as IDE;
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("renameWorkspaceFile", () => {
  it("renames inside the workspace and verifies", async () => {
    writeImage("photo_0130.jpg");
    const result = await renameWorkspaceFile(
      ide,
      "photo_0130.jpg",
      "die_jahreszeiten.jpg",
    );
    expect(result.newRelative).toBe("die_jahreszeiten.jpg");
    expect(names()).toEqual(["die_jahreszeiten.jpg"]);
  });

  it("refuses overwrite, tilde, and escape", async () => {
    writeImage("a.jpg");
    writeImage("b.jpg");
    await expect(renameWorkspaceFile(ide, "a.jpg", "b.jpg")).rejects.toThrow(
      /already exists/,
    );
    await expect(
      renameWorkspaceFile(ide, "~/photos/a.jpg", "x.jpg"),
    ).rejects.toThrow(/tilde/);
    await expect(renameWorkspaceFile(ide, "a.jpg", "../x.jpg")).rejects.toThrow(
      /escapes/,
    );
    await expect(
      renameWorkspaceFile(ide, "/etc/passwd", "x.jpg"),
    ).rejects.toThrow(/outside the workspace/);
    expect(names()).toEqual(["a.jpg", "b.jpg"]);
  });

  it("corrects an invented extension instead of failing", async () => {
    writeImage("100_adjektive_a1_b1.jpeg");
    const result = await renameWorkspaceFile(
      ide,
      "100_adjektive_a1_b1.jpeg",
      "german_language_training_adjectives.png",
    );
    expect(result.newRelative).toBe("german_language_training_adjectives.jpeg");
    expect(result.extensionCorrectedFrom).toBe(".png");
    expect(names()).toEqual(["german_language_training_adjectives.jpeg"]);
  });

  it("missing source gets copy-the-exact-name guidance", async () => {
    await expect(
      renameWorkspaceFile(ide, "photo_9999.jpg", "x.jpg"),
    ).rejects.toThrow(/copy the exact filename/);
  });

  it("answers a repeat of a completed rename as already done", async () => {
    writeImage("images.jpeg");
    await renameWorkspaceFile(ide, "./images.jpeg", "./cheat.jpeg", "s1");
    const repeat = await renameWorkspaceFile(
      ide,
      "./images.jpeg",
      "./cheat.jpeg",
      "s1",
    );
    expect(repeat.alreadyRenamed).toBe(true);
    expect(repeat.newRelative).toBe("cheat.jpeg");
    expect(names()).toEqual(["cheat.jpeg"]);
  });

  it("still fails a missing source that this session did not rename", async () => {
    writeImage("images.jpeg");
    await renameWorkspaceFile(ide, "images.jpeg", "cheat.jpeg", "s1");
    await expect(
      renameWorkspaceFile(ide, "images.jpeg", "cheat.jpeg", "s2"),
    ).rejects.toThrow(/does not exist/);
    fs.unlinkSync(path.join(dir, "cheat.jpeg"));
    await expect(
      renameWorkspaceFile(ide, "images.jpeg", "cheat.jpeg", "s1"),
    ).rejects.toThrow(/does not exist/);
  });

  it("remembers renames saved in the session after a restart and renames the current name", async () => {
    writeImage("cheat.jpeg");
    writeImage("grammar.jpg");
    const sessionId = "rename-restart-session";
    const toolCallStates = [];
    for (const [oldPath, newPath] of [
      ["./cheat.jpeg", "./german-grammar.jpeg"],
      ["./grammar.jpg", "./german-grammar.jpg"],
    ]) {
      const output = await renameFileImpl({ oldPath, newPath }, {
        ide,
        sessionId,
      } as unknown as ToolExtras);
      toolCallStates.push({
        toolCallId: oldPath,
        toolCall: {
          id: oldPath,
          type: "function" as const,
          function: {
            name: "rename_file",
            arguments: JSON.stringify({ oldPath, newPath }),
          },
        },
        status: "done" as const,
        parsedArgs: { oldPath, newPath },
        output,
      });
    }
    historyManager.save({
      sessionId,
      title: "rename",
      workspaceDirectory: pathToFileURL(dir).href,
      history: [
        {
          message: { role: "assistant", content: "" },
          contextItems: [],
          toolCallStates,
        },
      ],
    });
    resetCompletedRenamesForTests();

    const repeat = await renameWorkspaceFile(
      ide,
      "./cheat.jpeg",
      "./german-grammar.jpeg",
      sessionId,
    );
    expect(repeat.alreadyRenamed).toBe(true);

    const followed = await renameWorkspaceFile(
      ide,
      "./grammar.jpg",
      "./grammar-guide.jpeg",
      sessionId,
    );
    expect(followed.renamedEarlierFrom).toBe("grammar.jpg");
    expect(followed.oldRelative).toBe("german-grammar.jpg");
    expect(followed.newRelative).toBe("grammar-guide.jpg");
    expect(names()).toEqual(["german-grammar.jpeg", "grammar-guide.jpg"]);

    await expect(
      renameWorkspaceFile(ide, "./night_scene.jpg", "./night.jpg", sessionId),
    ).rejects.toThrow(/does not exist/);
  });
});
