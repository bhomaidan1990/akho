import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, expect, it } from "vitest";
import { resolveInputPath } from "./pathResolver";

const root = mkdtempSync(join(tmpdir(), "continue-symlink-"));
const workspace = join(root, "ws");
mkdirSync(workspace);
writeFileSync(join(root, "secret"), "x");
writeFileSync(join(workspace, "inside"), "x");
symlinkSync(join(root, "secret"), join(workspace, "escape"));
symlinkSync(join(workspace, "inside"), join(workspace, "alias"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ide = {
  getWorkspaceDirs: async () => [pathToFileURL(workspace).href],
  fileExists: async () => true,
} as any;

it.skipIf(process.platform === "win32").each([
  ["escape", false],
  ["alias", true],
  ["inside", true],
])("treats %s as inside the workspace: %s", async (name, inside) => {
  for (const input of [name, join(workspace, name)]) {
    expect((await resolveInputPath(ide, input))?.isWithinWorkspace).toBe(
      inside,
    );
  }
});
