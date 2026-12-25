import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const files = spawnSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
  {
    cwd: process.cwd(),
    encoding: "utf8",
  },
);

if (files.status !== 0) {
  throw new Error(files.stderr || "Unable to list repository files.");
}

const paths = files.stdout.split("\0").filter(Boolean);
const allowedConfigs = new Set([".prettierrc", ".prettierignore"]);
const configPattern =
  /(?:^|\/)(?:\.prettierrc(?:\.[^/]+)?|prettier\.config\.[^/]+|\.prettierignore)$/;
const nestedConfigs = paths.filter(
  (path) => configPattern.test(path) && !allowedConfigs.has(path),
);
const workspaceManifests = [
  "package.json",
  "backend/package.json",
  "desktop/package.json",
  "frontend/chat/package.json",
  "frontend/editor/package.json",
  "shared/package.json",
];
const manifestOverrides = [];

for (const path of workspaceManifests) {
  if (!paths.includes(path)) {
    continue;
  }

  const manifest = JSON.parse(readFileSync(path, "utf8"));
  if (Object.hasOwn(manifest, "prettier")) {
    manifestOverrides.push(path);
  }
}

const violations = [
  ...nestedConfigs.map((path) => "nested Prettier config: " + path),
  ...manifestOverrides.map((path) => "package.json Prettier override: " + path),
];

if (violations.length > 0) {
  console.error(
    [
      "Formatting policy violation. Use only the root .prettierrc and .prettierignore:",
      ...violations.map((violation) => " - " + violation),
    ].join("\n"),
  );
  process.exitCode = 1;
} else {
  console.log(
    "Formatting configuration passed: all workspaces use the root Prettier policy.",
  );
}
