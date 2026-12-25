import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";

const root = process.cwd();
const git = spawnSync("git", ["ls-files", "-z"], {
  encoding: "utf8",
});
if (git.status !== 0) {
  throw new Error(git.stderr || "Unable to list tracked source files.");
}

const tracked = git.stdout.split("\0").filter(Boolean);
const reports = [
  {
    name: "Backend Vitest",
    prefix: "backend",
    path: "backend/coverage/vitest/coverage-summary.json",
    expected: (file) =>
      file.startsWith("backend/") &&
      /\.(?:ts|tsx)$/.test(file) &&
      !/\.d\.ts$/.test(file) &&
      !/\/(?:test|vendor|dist|node_modules)\//.test(file) &&
      !/\.(?:test|vitest)(?:\.skip)?\.ts$/.test(file),
  },
  {
    name: "Backend Jest",
    prefix: "backend",
    path: "backend/coverage/jest/coverage-summary.json",
    expected: (file) =>
      file.startsWith("backend/") &&
      /\.(?:js|ts)$/.test(file) &&
      !/\.d\.ts$/.test(file) &&
      !/\/(?:test|tests|__tests__|vendor|dist|node_modules)\//.test(file) &&
      !/\.(?:test|vitest)(?:\.skip)?\.ts$/.test(file),
  },
  {
    name: "Shared",
    prefix: "shared",
    path: "shared/coverage/coverage-summary.json",
    expected: (file) =>
      file.startsWith("shared/") &&
      /\.ts$/.test(file) &&
      !/\.d\.ts$/.test(file) &&
      !/\/test\//.test(file) &&
      !/\.config\.ts$/.test(file) &&
      !/\.(?:test|vitest)(?:\.skip)?\.ts$/.test(file),
  },
  {
    name: "Frontend chat",
    prefix: "frontend/chat",
    path: "frontend/chat/coverage/coverage-summary.json",
    expected: (file) =>
      file.startsWith("frontend/chat/src/") &&
      /\.(?:ts|tsx)$/.test(file) &&
      !/\.d\.ts$/.test(file) &&
      !/\/test\//.test(file) &&
      !/\.(?:test|vitest)(?:\.skip)?\.(?:ts|tsx)$/.test(file),
  },
];

// Files with no runtime statements a coverage provider can report:
// type-only modules, re-export barrels, tool config files and a
// fully commented-out skipped suite. Istanbul (Backend Jest) drops
// them from the summary entirely, so requiring them would fail the
// scope check forever without measuring anything. Keep this list
// explicit: a new omission still fails until reviewed and added.
const unmeasurable = new Set([
  "backend/autocomplete/context/static-context/types.ts",
  "backend/autocomplete/snippets/index.ts",
  "backend/autocomplete/snippets/types.ts",
  "backend/autocomplete/types.ts",
  "backend/autocomplete/util/types.ts",
  "backend/capabilities/index.ts",
  "backend/config/markdown/index.ts",
  "backend/config/profile/IProfileLoader.ts",
  "backend/config/yaml-schema/browser.ts",
  "backend/config/yaml-schema/index.ts",
  "backend/config/yaml-schema/markdown/index.ts",
  "backend/continueServer/interface.ts",
  "backend/engine.ts",
  "backend/jest.config.js",
  "backend/llm/openai-adapters/apis/base.ts",
  "backend/llm/openai-adapters/fetch/index.ts",
  "backend/nextEdit/types.ts",
  "backend/protocol/core.ts",
  "backend/protocol/ideCore.ts",
  "backend/protocol/index.ts",
  "backend/protocol/util.ts",
  "backend/scheduler/index.ts",
  "backend/tools/definitions/index.ts",
  "backend/tools/definitions/searchSkills.ts",
  "backend/tools/implementations/index.ts",
  "backend/tools/terminalSecurity/index.ts",
  "backend/vitest.config.ts",
  "backend/vitest.live.config.ts",
]);

function normalize(file, prefix) {
  const absolute = isAbsolute(file) ? resolve(file) : resolve(root, file);
  const normalized = relative(root, absolute).split(sep).join("/");
  if (normalized.startsWith("../")) {
    throw new Error(
      "Coverage report contains a path outside the repository: " + file,
    );
  }
  return normalized.startsWith(prefix + "/")
    ? normalized
    : prefix + "/" + normalized;
}

for (const report of reports) {
  let summary;
  try {
    summary = JSON.parse(readFileSync(report.path, "utf8"));
  } catch (error) {
    console.error(
      report.name + " coverage report is missing or invalid: " + report.path,
    );
    process.exitCode = 1;
    continue;
  }
  const actual = new Set(
    Object.keys(summary)
      .filter((key) => key !== "total")
      .map((file) => normalize(file, report.prefix))
      // Generated coverage output is never tracked source, even when
      // a suite ran in a workspace containing another suite report.
      .filter((file) => !file.includes("/coverage/")),
  );
  const expected = new Set(tracked.filter(report.expected));
  const missing = [...expected]
    .filter((file) => !actual.has(file) && !unmeasurable.has(file))
    .sort();
  const unexpected = [...actual]
    .filter((file) => !expected.has(file) && !unmeasurable.has(file))
    .sort();

  if (missing.length || unexpected.length) {
    console.error(report.name + " coverage source scope changed.");
    if (missing.length) {
      console.error("Missing from report:", missing.join(", "));
    }
    if (unexpected.length) {
      console.error("Unexpected report files:", unexpected.join(", "));
    }
    process.exitCode = 1;
    continue;
  }

  console.log(
    report.name + ": " + actual.size + " tracked source files verified.",
  );
}
