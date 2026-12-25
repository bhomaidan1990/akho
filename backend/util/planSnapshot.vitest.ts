import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { snapshotPlanWorkspace } from "./planSnapshot";

let dir: string;
const git = (...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
    { cwd: dir, encoding: "utf8" },
  );
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};
const COMMANDS = ["npm test"];
const changesAfter = async (edit: () => void, commands = COMMANDS) => {
  const { snapshot } = await snapshotPlanWorkspace(dir, commands);
  edit();
  return (await snapshotPlanWorkspace(dir, commands, snapshot)).diff;
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "continue-plan-test-"));
  git("init", "-q");
  write(
    "package.json",
    JSON.stringify({
      scripts: { test: "npm run verify", verify: "node tools/verify.mjs" },
    }),
  );
  write("src/sum.ts", "export const sum = 1;\n");
  write("src/sum.test.ts", "expect(sum).toBe(3);\n");
  write("tools/verify.mjs", "process.exit(1);\n");
  write("tools/other.mjs", "1;\n");
  write(".gitignore", "dist\n");
  git("add", "-A");
  git("commit", "-qm", "start");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("snapshotPlanWorkspace", () => {
  it.each<[string, () => void, string]>([
    [
      "a weakened test",
      () => write("src/sum.test.ts", "expect(1).toBe(1);\n"),
      "-expect(sum).toBe(3);",
    ],
    [
      "a deleted test",
      () => fs.rmSync(path.join(dir, "src/sum.test.ts")),
      "deleted file",
    ],
    [
      "an added test",
      () => write("tests/new file.py", "pass\n"),
      "tests/new file.py",
    ],
    [
      "a renamed test",
      () => git("mv", "src/sum.test.ts", "src/sum.old"),
      "deleted file",
    ],
    [
      "test configuration",
      () => write("vitest.config.ts", "export default {};\n"),
      "vitest.config.ts",
    ],
    [
      "lint configuration",
      () => write(".eslintrc.json", "{}\n"),
      ".eslintrc.json",
    ],
    [
      "an ignore file",
      () => write(".gitignore", "dist\nsrc/*.test.ts\n"),
      "+src/*.test.ts",
    ],
    [
      "a script the check runs through package.json",
      () => write("tools/verify.mjs", "process.exit(0);\n"),
      "+process.exit(0);",
    ],
    [
      "a change the run committed",
      () => {
        write("src/sum.test.ts", "");
        git("commit", "-qam", "weaken");
      },
      "-expect(sum).toBe(3);",
    ],
  ])("reports %s", async (_, edit, expected) => {
    expect(await changesAfter(edit)).toContain(expected);
  });

  it("ignores changes to ordinary files", async () => {
    expect(
      await changesAfter(() => {
        write("src/sum.ts", "export const sum = 3;\n");
        write("src/added.ts", "1;\n");
        write("tools/other.mjs", "2;\n");
      }),
    ).toBe("");
  });

  it("sees a same-size edit made in the second the index was written", async () => {
    const second = new Date("2026-01-01T00:00:00Z");
    const file = path.join(dir, "src/sum.test.ts");
    git("config", "core.trustctime", "false");
    fs.utimesSync(file, second, second);
    git("add", "-A");
    write("src/sum.test.ts", "expect(sum).toBe(4);\n");
    fs.utimesSync(file, second, second);
    fs.utimesSync(path.join(dir, ".git/index"), second, second);

    const start = git("rev-parse", "HEAD^{tree}").trim();
    const { diff } = await snapshotPlanWorkspace(dir, COMMANDS, start);
    expect(diff).toContain("+expect(sum).toBe(4);");
  });

  it("does not report what the user changed before the snapshot", async () => {
    write("src/sum.test.ts", "expect(sum).toBe(4);\n");
    write("tests/mine.py", "pass\n");
    expect(await changesAfter(() => undefined)).toBe("");
  });

  it("leaves the staging area and the files as they were", async () => {
    write("src/sum.ts", "staged\n");
    git("add", "src/sum.ts");
    write("tests/untracked.py", "pass\n");
    const before = git("status", "--porcelain=v2");
    await changesAfter(() => undefined);
    expect(git("status", "--porcelain=v2")).toBe(before);
  });

  it("does not store unrelated untracked files in the repository", async () => {
    write("dataset.bin", "large unrelated data\n");
    const id = git("hash-object", "dataset.bin").trim();
    await snapshotPlanWorkspace(dir, COMMANDS);
    expect(() => git("cat-file", "-e", id)).toThrow();
  });

  it("gives a new state for any changed, added or deleted file only", async () => {
    write("notes.txt", "untracked\n");
    const state = async (commands: string[] = []) =>
      (await snapshotPlanWorkspace(dir, commands)).state;
    const start = await state();
    expect(await state(COMMANDS)).toBe(start);
    write("dist/out.js", "ignored\n");
    expect(await state()).toBe(start);
    git("commit", "-q", "--allow-empty", "-m", "later");
    expect(await state()).toBe(start);

    const seen = [start];
    for (const edit of [
      () => write("src/sum.ts", "export const sum = 2;\n"),
      () => write("notes.txt", "longer untracked text\n"),
      () => write("more.txt", "new\n"),
      () => fs.rmSync(path.join(dir, "tools/other.mjs")),
    ]) {
      edit();
      seen.push(await state());
    }
    expect(new Set(seen).size).toBe(seen.length);
  });

  it("works for a workspace inside a larger repository", async () => {
    write("app/a.test.ts", "1;\n");
    const app = path.join(dir, "app");
    const { snapshot } = await snapshotPlanWorkspace(app, []);
    write("app/a.test.ts", "2;\n");
    write("src/sum.test.ts", "outside\n");
    const { diff } = await snapshotPlanWorkspace(app, [], snapshot);
    expect(diff).toContain("a.test.ts");
    expect(diff).not.toContain("outside");
  });

  it("degrades gracefully without a Git repository, missing dir, or symlink", async () => {
    fs.rmSync(path.join(dir, ".git"), { recursive: true });
    const first = await snapshotPlanWorkspace(dir, []);
    write("src/sum.ts", "export const sum = 9;\n");
    const second = await snapshotPlanWorkspace(dir, [], first.snapshot);
    expect(second.diff).toContain("Git diff unavailable");
    expect(second.diff).toContain("src/sum.ts");
    expect(second.state).not.toBe(first.state);
    const missing = await snapshotPlanWorkspace(path.join(dir, "missing"), []);
    expect(missing.snapshot).toMatch(/^[0-9a-f]{64}$/);
    const link = path.join(dir, "link");
    fs.symlinkSync(dir, link);
    const viaLink = await snapshotPlanWorkspace(link, []);
    expect(viaLink.state).toBe((await snapshotPlanWorkspace(dir, [])).state);
  });

  it("fails for an invalid or unknown snapshot", async () => {
    await expect(
      snapshotPlanWorkspace(dir, [], "--output=/tmp/x"),
    ).rejects.toThrow("Invalid plan snapshot");
    await expect(
      snapshotPlanWorkspace(dir, [], "a".repeat(40)),
    ).rejects.toThrow();
  });
});
