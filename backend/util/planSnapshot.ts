import { execFile } from "child_process";
import { createHash } from "crypto";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

const CHECK_FILES = [
  /(^|\/)(__tests__|__mocks__|__snapshots__|__fixtures__|tests?|specs?|e2e|cypress|playwright|fixtures|testdata)\//i,
  /(^|[/._-])(tests?|spec|vitest|cy|e2e)\.[^/]+$/i,
  /(^|\/)(test[_-][^/]*|conftest\.py)$/i,
  /(Tests?|Spec)\.(java|kt|cs|scala|swift|php|groovy)$/,
  /(^|\/)\.[^/]+ignore$/,
  /(^|\/)(package\.json|makefile|justfile|pyproject\.toml|setup\.cfg|tox\.ini|noxfile\.py|tsconfig[^/]*\.json|vite\.config\.[^/]+)$/i,
  /(^|\/)\.?(jest|vitest|playwright|cypress|karma|mocha|ava|nyc|babel|eslint|prettier|stylelint|biome|pytest|ruff|flake8|mypy|pylint|coverage|golangci|rubocop|rspec|phpunit)(rc)?([.-][^/]*)?$/i,
];

const words = (command: string) =>
  command
    .split(/[\s"'`;&|()=]+/)
    .map((word) => word.replace(/^\.\//, ""))
    .filter(Boolean);

async function readScripts(dir: string): Promise<Record<string, unknown>> {
  try {
    const manifest = JSON.parse(
      await fs.readFile(path.join(dir, "package.json"), "utf8"),
    );
    return manifest?.scripts ?? {};
  } catch {
    return {};
  }
}

async function wordsRunBy(
  dir: string,
  commands: string[],
): Promise<Set<string>> {
  const found = new Set(commands.flatMap(words));
  const scripts = await Promise.all(
    ["", ...found].map((word) => readScripts(path.join(dir, word))),
  );
  for (const word of found) {
    for (const candidates of scripts) {
      for (const name of [`pre${word}`, word, `post${word}`]) {
        const script = Object.hasOwn(candidates, name) && candidates[name];
        if (typeof script === "string") {
          words(script).forEach((next) => found.add(next));
        }
      }
    }
  }
  return found;
}

async function degradedSnapshot(
  dir: string,
  since?: string,
): Promise<{ snapshot: string; diff: string; state: string }> {
  dir = await fs.realpath(dir).catch(() => dir);
  const files: string[] = [];
  const walk = async (current: string): Promise<void> => {
    if (files.length >= 5000) return;
    const entries = await fs
      .readdir(current, { withFileTypes: true })
      .catch(() => []);
    for (const entry of entries) {
      if (entry.name === ".git" || files.length >= 5000) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() || entry.isSymbolicLink())
        files.push(path.relative(dir, full));
    }
  };
  await walk(dir);
  files.sort();
  const hashes = await Promise.all(
    files.map(async (file) => {
      const content = await fs
        .readFile(path.join(dir, file))
        .catch(() => Buffer.alloc(0));
      return [file, createHash("sha256").update(content).digest("hex")];
    }),
  );
  const state = createHash("sha256")
    .update(JSON.stringify(hashes))
    .digest("hex");
  const evidence =
    "Git diff unavailable: workspace is not a Git repository. " +
    "Validation used the file list and content hashes instead.\n" +
    hashes.map(([file, hash]) => `${hash}  ${file}`).join("\n");
  return {
    snapshot: state,
    state,
    diff: since === undefined ? "" : evidence,
  };
}

export async function snapshotPlanWorkspace(
  dir: string,
  commands: string[],
  since?: string,
): Promise<{ snapshot: string; diff: string; state: string }> {
  if (since !== undefined && !/^[0-9a-f]{40,64}$/.test(since)) {
    throw new Error("Invalid plan snapshot.");
  }
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "continue-plan-"));
  const index = path.join(scratch, "index");
  const git = async (...args: string[]) =>
    (
      await execFileAsync("git", ["--literal-pathspecs", ...args], {
        cwd: dir,
        env: { ...process.env, GIT_INDEX_FILE: index },
        maxBuffer: 64 * 1024 * 1024,
      })
    ).stdout;
  const paths = (output: string) => output.split("\0").filter(Boolean);

  const rootStat = await fs.stat(dir).catch(() => undefined);
  if (!rootStat?.isDirectory()) {
    return degradedSnapshot(dir, since);
  }
  try {
    let gitDir: string;
    try {
      gitDir = (await git("rev-parse", "--absolute-git-dir")).trim();
    } catch {
      return degradedSnapshot(dir, since);
    }
    await fs
      .cp(path.join(gitDir, "index"), index, { preserveTimestamps: true })
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    const run = await wordsRunBy(dir, commands);
    const belongsToCheck = (file: string) =>
      CHECK_FILES.some((pattern) => pattern.test(file)) ||
      [...run].some((word) => file === word || file.endsWith(`/${word}`));

    const tracked = paths(await git("ls-files", "-z", "--", "."));
    if (tracked.length > 0) {
      await git("add", "--update", "--", ".");
    }
    const others = paths(
      await git("ls-files", "--others", "--exclude-standard", "-z"),
    );
    const stats = await Promise.all(
      others.map(async (file) => {
        const stat = await fs.stat(path.join(dir, file)).catch(() => undefined);
        return [file, stat?.size, stat?.mtimeMs];
      }),
    );
    const state = createHash("sha256")
      .update(JSON.stringify([await git("write-tree"), stats]))
      .digest("hex");
    const untracked = others.filter(
      (file) => !file.endsWith("/") && belongsToCheck(file),
    );
    if (untracked.length > 0) {
      const list = path.join(scratch, "untracked");
      await fs.writeFile(list, untracked.join("\0"));
      await git("add", `--pathspec-from-file=${list}`, "--pathspec-file-nul");
    }
    const snapshot = (await git("write-tree")).trim();
    if (since === undefined) return { snapshot, diff: "", state };

    const diff = [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--no-color",
      "--relative",
    ];
    const changed = paths(
      await git(...diff, "--name-only", "-z", since, snapshot),
    ).filter(belongsToCheck);
    return {
      snapshot,
      state,
      diff:
        changed.length > 0
          ? await git(...diff, since, snapshot, "--", ...changed)
          : "",
    };
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}
