#!/usr/bin/env node
// Single entry point for building the desktop app, in enforced order:
//
//   1. stamp desktop version from git tag / DESKTOP_VERSION (floor 2.x)
//   2. workspace install     (root npm workspace: backend, shared, chat, editor)
//   3. desktop install       (desktop)
//   4. backend build, then chat
//   5. desktop               (build; --dist also packages the installer)
//
// Why serialized native installs: the root workspace and desktop/
// both install native modules (@vscode/sqlite3, @lancedb/lancedb,
// onnxruntime-node, node-pty). Parallel `npm ci` races on the shared
// ~/.cache/node-gyp header cache and corrupts the extraction — including
// from two worktrees/gates on the same machine. Steps 2 and 3 therefore run
// one at a time in this process AND under a machine-wide lock file, so
// concurrent invocations of this script (or .github/scripts/ci-local.sh users
// who set the same lock path) cannot overlap native installs either.
//
// Usage:
//   node desktop/scripts/build-desktop.mjs [--dist] [--skip-install] [--dry-run]
//   npm run build:desktop -- --dist
//
// --skip-install reuses existing node_modules (steps 2 and 3 are
// skipped; builds still run in order).
// Installs use `npm ci` when CI=true or --ci is passed, else `npm install`.
import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(import.meta.dirname, "../..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const LOCK_PATH =
  process.env.CONTINUE_NPM_CI_LOCK ??
  join(tmpdir(), "continue-npm-ci-native.lock");
const LOCK_STALE_MS = 30 * 60 * 1000;
const LOCK_TIMEOUT_MS = 30 * 60 * 1000;

export function buildPlan({
  dist = false,
  skipInstall = false,
  ci = false,
} = {}) {
  const install = ci ? ["ci", "--no-fund"] : ["install", "--no-fund"];
  const steps = [
    {
      id: "stamp-version",
      label: "stamp desktop version (git tag / DESKTOP_VERSION, floor 2.x)",
      cmd: process.execPath,
      args: [join(import.meta.dirname, "desktop-version.mjs"), "--write"],
      cwd: repoRoot,
    },
  ];
  if (!skipInstall) {
    steps.push({
      id: "native-install-workspace",
      label: "native install: root workspace (serialized)",
      cmd: npm,
      args: install,
      cwd: repoRoot,
      native: true,
      env: { PUPPETEER_SKIP_DOWNLOAD: "true" },
    });
  }
  if (!skipInstall) {
    steps.push({
      id: "native-install-desktop",
      label: "native install: desktop (serialized)",
      cmd: npm,
      args: install,
      cwd: join(repoRoot, "desktop"),
      native: true,
    });
  }
  steps.push(
    {
      id: "backend-build",
      label: "backend build",
      cmd: npm,
      args: ["run", "build"],
      cwd: join(repoRoot, "backend"),
    },
    {
      id: "chat-build",
      label: "chat build",
      cmd: npm,
      args: ["run", "build"],
      cwd: join(repoRoot, "frontend", "chat"),
      env: { NODE_OPTIONS: "--max-old-space-size=4096" },
    },
    {
      id: "desktop-build",
      label: dist ? "desktop build + package installer" : "desktop build",
      cmd: npm,
      args: ["run", dist ? "dist" : "build"],
      cwd: join(repoRoot, "desktop"),
    },
  );
  return steps;
}

function runStep(step) {
  return new Promise((resolve, reject) => {
    console.log(`\n==> [${step.id}] ${step.label}`);
    console.log(`    ${step.cmd} ${step.args.join(" ")}  (cwd: ${step.cwd})`);
    const child = spawn(step.cmd, step.args, {
      cwd: step.cwd,
      stdio: "inherit",
      env: { ...process.env, ...step.env },
      shell: process.platform === "win32" && step.cmd.endsWith(".cmd"),
    });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`step ${step.id} failed (exit ${code})`)),
    );
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Exclusive-create lock file; waits for other gates, breaks stale locks. */
export async function acquireNativeLock(lockPath = LOCK_PATH) {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx");
      writeSync(fd, `${process.pid}\n`);
      closeSync(fd);
      return () => rmSync(lockPath, { force: true });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          console.error(
            `build-desktop: breaking stale native lock ${lockPath}`,
          );
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue; // lock vanished; retry immediately
      }
      if (Date.now() > deadline) {
        throw new Error(
          `build-desktop: timed out waiting for native-install lock ${lockPath}`,
        );
      }
      console.log("build-desktop: waiting for native-install lock…");
      await sleep(2000);
    }
  }
}

async function main(argv) {
  const plan = buildPlan({
    dist: argv.includes("--dist"),
    skipInstall: argv.includes("--skip-install"),
    ci: argv.includes("--ci") || process.env.CI === "true",
  });
  if (argv.includes("--dry-run")) {
    plan.forEach((step, i) =>
      console.log(
        `${i + 1}. [${step.id}] ${step.label}${step.native ? " [native lock]" : ""}`,
      ),
    );
    return;
  }
  // Version stamping rewrites desktop/package.json + lock; snapshot and
  // restore them afterwards so a local build never dirties the tree.
  const stampedFiles = ["desktop/package.json", "desktop/package-lock.json"]
    .map((rel) => join(repoRoot, rel))
    .filter((file) => existsSync(file))
    .map((file) => [file, readFileSync(file)]);
  let releaseLock;
  try {
    for (const step of plan) {
      if (step.native && !releaseLock) {
        releaseLock = await acquireNativeLock();
        console.log(`build-desktop: native-install lock held (${LOCK_PATH})`);
      }
      if (!step.native && releaseLock) {
        releaseLock();
        releaseLock = undefined;
        console.log("build-desktop: native-install lock released");
      }
      await runStep(step);
    }
  } finally {
    releaseLock?.();
    for (const [file, contents] of stampedFiles) {
      // Restore only the stamped version fields; keep any legitimate
      // dependency changes an install step made to the lockfile.
      try {
        const before = JSON.parse(contents);
        const after = JSON.parse(readFileSync(file, "utf8"));
        if (before.version) after.version = before.version;
        if (before.packages?.[""]?.version && after.packages?.[""]) {
          after.packages[""].version = before.packages[""].version;
        }
        writeFileSync(file, JSON.stringify(after, null, 2) + "\n");
      } catch {
        writeFileSync(file, contents);
      }
    }
  }
  console.log("\nbuild-desktop: done");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`build-desktop: ${error.message}`);
    process.exit(1);
  });
}
