import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join, matchesGlob, relative } from "node:path";

import jestConfig from "../../backend/jest.config.js";
import backendVitest from "../../backend/vitest.config.ts";
import chatVite from "../../frontend/chat/vite.config.ts";
import sharedVitest from "../../shared/vitest.config.ts";

const root = process.cwd();
const outputDir = join(root, "artifacts", "test-inventory");
const ignoredDirectories = new Set([
  ".git",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "vendor",
]);

function walk(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!ignoredDirectories.has(entry.name)) {
        files.push(...walk(join(directory, entry.name)));
      }
    } else if (entry.isFile()) {
      files.push(join(directory, entry.name));
    }
  }
  return files;
}

function testFiles(directory) {
  return walk(join(root, directory))
    .filter((file) =>
      /\.(?:test|vitest|spec)(?:\.skip)?\.(?:[cm]?[jt]sx?)$/.test(file),
    )
    .map((file) => relative(root, file).split("\\").join("/"))
    .sort();
}

const browserE2EFiles = walk(join(root, "frontend/chat/e2e"))
  .filter((file) => /\.spec\.(?:ts|tsx)$/.test(file))
  .map((file) => relative(root, file).split("\\").join("/"))
  .sort();
const backendFiles = testFiles("backend");
const browserExtensionFiles = testFiles("browser-extension");
const browserExtensionPackage = JSON.parse(
  readFileSync(join(root, "browser-extension/package.json"), "utf8"),
);
const browserExtensionTestPattern = "test/*.test.mjs";
if (
  !browserExtensionPackage.scripts.test?.includes(browserExtensionTestPattern)
) {
  throw new Error(
    "Browser extension test script must execute " + browserExtensionTestPattern,
  );
}
const liveBackendFiles = backendFiles.filter((file) =>
  file.endsWith(".live.vitest.ts"),
);
const quarantinePath = join(root, "docs/quality/test-quarantine.json");
const quarantineEntries = existsSync(quarantinePath)
  ? JSON.parse(readFileSync(quarantinePath, "utf8"))
  : [];
const quarantinedBackendFiles = [
  ...new Set(
    quarantineEntries
      .filter((entry) => entry.path.startsWith("backend/"))
      .map((entry) => entry.path),
  ),
].sort();
const quarantinedBackendPaths = new Set(quarantinedBackendFiles);
const desktopPackage = JSON.parse(
  readFileSync(join(root, "desktop/package.json"), "utf8"),
);
const desktopCommands = Object.entries(desktopPackage.scripts)
  .filter(([name]) => name.startsWith("test:") && name !== "test:all")
  .map(([name, command]) => ({ name, command }));

const editorTest = JSON.parse(
  readFileSync(join(root, "frontend/editor/package.json"), "utf8"),
).scripts.test.split(" ");
const desktopTestAll = desktopPackage.scripts["test:all"].match(/test:[\w-]+/g);
const desktopRun = desktopTestAll
  .flatMap((name) => desktopPackage.scripts[name].split(" "))
  .map((file) => "desktop/" + file);

function runsInVitest(directory, config, file) {
  const path = relative(directory, file);
  const matches = (pattern) => matchesGlob(path, pattern);
  return (
    config.test.include.some(matches) &&
    !(config.test.exclude ?? []).some(matches)
  );
}

const undiscovered = [
  ...backendFiles.filter(
    (file) =>
      !liveBackendFiles.includes(file) &&
      !quarantinedBackendPaths.has(file) &&
      !runsInVitest("backend", backendVitest, file) &&
      !jestConfig.testMatch.some((pattern) => matchesGlob(file, pattern)),
  ),
  ...testFiles("frontend/chat").filter(
    (file) =>
      !browserE2EFiles.includes(file) &&
      !runsInVitest("frontend/chat", chatVite, file),
  ),
  ...testFiles("frontend/editor").filter(
    (file) => !editorTest.includes(relative("frontend/editor", file)),
  ),
  ...testFiles("shared").filter(
    (file) => !runsInVitest("shared", sharedVitest, file),
  ),
  ...testFiles("desktop").filter((file) => !desktopRun.includes(file)),
  ...testFiles(".github").filter(
    (file) => !matchesGlob(file, ".github/scripts/*.test.mjs"),
  ),
  ...browserExtensionFiles.filter(
    (file) =>
      !matchesGlob(
        relative("browser-extension", file),
        browserExtensionTestPattern,
      ),
  ),
];
if (undiscovered.length > 0) {
  throw new Error(
    "Test files that no maintained command runs: " + undiscovered.join(", "),
  );
}

const inventory = {
  generatedAt: new Date().toISOString(),
  packages: {
    backend: {
      runners: ["Vitest", "Jest"],
      deterministicFiles: backendFiles.filter(
        (file) =>
          !file.endsWith(".live.vitest.ts") &&
          !quarantinedBackendPaths.has(file),
      ),
      liveFiles: liveBackendFiles,
      quarantinedFiles: quarantinedBackendFiles,
    },
    frontendChat: {
      runner: "Vitest",
      files: testFiles("frontend/chat").filter(
        (file) => !browserE2EFiles.includes(file),
      ),
    },
    frontendEditor: {
      runner: "node:test",
      files: testFiles("frontend/editor"),
    },
    shared: {
      runner: "Vitest",
      command: "npm run test:all:shared",
      files: testFiles("shared"),
    },
    desktop: {
      runner: "node:test",
      commands: desktopCommands,
    },
    browserExtension: {
      runner: "node:test",
      command: "npm run test:all:browser-extension",
      files: browserExtensionFiles,
    },
    browserE2E: {
      runner: "Playwright",
      execution: "Opt-in and scheduled; not part of deterministic PR CI.",
      files: browserE2EFiles,
    },
    ciScripts: {
      runner: "node:test",
      command: "npm run test:ci-checkers",
      files: testFiles(".github/scripts"),
    },
  },
};

const counts = {
  backend: inventory.packages.backend.deterministicFiles.length,
  backendLive: liveBackendFiles.length,
  backendQuarantined: quarantinedBackendFiles.length,
  frontendChat: inventory.packages.frontendChat.files.length,
  frontendEditor: inventory.packages.frontendEditor.files.length,
  shared: inventory.packages.shared.files.length,
  desktopCommands: desktopCommands.length,
  browserExtension: browserExtensionFiles.length,
  ciScripts: inventory.packages.ciScripts.files.length,
  browserE2E: browserE2EFiles.length,
};

const markdown = [
  "# Maintained test inventory",
  "",
  "Generated: " + inventory.generatedAt,
  "",
  "| Package | Deterministic files / commands | Live-only / quarantined |",
  "| --- | ---: | ---: |",
  "| Backend | " +
    counts.backend +
    " | " +
    counts.backendLive +
    " (live), " +
    counts.backendQuarantined +
    " quarantined |",
  "| Frontend chat | " + counts.frontendChat + " | 0 |",
  "| Frontend editor | " + counts.frontendEditor + " | 0 |",
  "| Shared | " + counts.shared + " | 0 |",
  "| Desktop | " + counts.desktopCommands + " | 0 |",
  "| Browser extension | " + counts.browserExtension + " | 0 |",
  "| CI scripts | " + counts.ciScripts + " | 0 |",
  "| Browser E2E | \u2014 | " + counts.browserE2E + " opt-in / scheduled |",
  "",
  "Live-provider suites are inventoried separately and are not represented",
  "as passing by the deterministic PR test command.",
  "",
].join("\n");

mkdirSync(outputDir, { recursive: true });
writeFileSync(
  join(outputDir, "test-inventory.json"),
  JSON.stringify({ counts, ...inventory }, null, 2) + "\n",
);
writeFileSync(join(outputDir, "test-inventory.md"), markdown);
console.log("Maintained test inventory:", JSON.stringify(counts));
