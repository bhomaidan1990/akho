import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";

const root = process.cwd();
const baseRef = process.env.GITHUB_BASE_REF || "devel";
const localBaseRef = process.env.COVERAGE_DIFF_BASE_REF;

function runGit(args) {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(
      result.stderr || result.error?.message || "git command failed",
    );
  }
  return result.stdout;
}

if (!localBaseRef) {
  runGit(["fetch", "--no-tags", "origin", baseRef]);
}
const diff = runGit([
  "diff",
  "--unified=0",
  "--no-ext-diff",
  "--find-renames",
  localBaseRef ? localBaseRef + "...HEAD" : "origin/" + baseRef + "...HEAD",
  "--",
  "backend",
  "frontend/chat/src",
  "shared",
]);

function normalize(file, prefix) {
  const absolute = isAbsolute(file) ? resolve(file) : resolve(root, file);
  const normalized = relative(root, absolute).split(sep).join("/");
  if (normalized.startsWith("../")) {
    throw new Error("Coverage path is outside the repository: " + file);
  }
  return normalized.startsWith(prefix + "/")
    ? normalized
    : prefix + "/" + normalized;
}

const changedLines = new Map();
let currentFile;
let nextLine;

for (const line of diff.split(/\r?\n/)) {
  if (line.startsWith("+++ b/")) {
    currentFile = line.slice(6);
    nextLine = undefined;
    continue;
  }
  if (line.startsWith("@@")) {
    const hunk = line.match(/\+(\d+)(?:,(\d+))?/);
    nextLine = hunk ? Number(hunk[1]) : undefined;
    continue;
  }
  if (!currentFile || nextLine === undefined) {
    continue;
  }
  if (line.startsWith("+") && !line.startsWith("+++")) {
    if (!changedLines.has(currentFile)) {
      changedLines.set(currentFile, new Set());
    }
    changedLines.get(currentFile).add(nextLine);
    nextLine += 1;
  } else if (line.startsWith(" ")) {
    nextLine += 1;
  }
}

function readLcov(reportPath, prefix) {
  const covered = new Map();
  let currentFile;

  for (const line of readFileSync(reportPath, "utf8").split(/\r?\n/)) {
    if (line.startsWith("SF:")) {
      currentFile = normalize(line.slice(3), prefix);
      if (!covered.has(currentFile)) {
        covered.set(currentFile, new Map());
      }
    } else if (line.startsWith("DA:") && currentFile) {
      const [lineNumber, hits] = line.slice(3).split(",").map(Number);
      covered.get(currentFile).set(lineNumber, hits);
    }
  }

  return covered;
}

const reports = [
  ["backend/coverage/vitest/lcov.info", "backend"],
  ["backend/coverage/jest/lcov.info", "backend"],
  ["frontend/chat/coverage/lcov.info", "frontend/chat"],
  ["shared/coverage/lcov.info", "shared"],
];
const coverage = new Map();

for (const [path, prefix] of reports) {
  for (const [file, lines] of readLcov(path, prefix)) {
    if (!coverage.has(file)) {
      coverage.set(file, new Map());
    }
    const combined = coverage.get(file);
    for (const [lineNumber, hits] of lines) {
      combined.set(lineNumber, Math.max(combined.get(lineNumber) ?? 0, hits));
    }
  }
}

const rows = [];
for (const [file, lines] of changedLines) {
  const isProductionSource =
    /\.(?:js|ts|tsx)$/.test(file) &&
    !/\.d\.ts$/.test(file) &&
    !/\/test\//.test(file) &&
    !/\.(?:test|vitest)(?:\.skip)?\.(?:js|jsx|ts|tsx)$/.test(file);
  if (!isProductionSource) {
    continue;
  }

  const fileCoverage = coverage.get(file);
  if (!fileCoverage) {
    rows.push({ file, status: "NOT INSTRUMENTED" });
    continue;
  }

  const executable = [...lines].filter((lineNumber) =>
    fileCoverage.has(lineNumber),
  );
  if (executable.length === 0) {
    rows.push({ file, status: "NO EXECUTABLE CHANGED LINES" });
    continue;
  }

  const covered = executable.filter(
    (lineNumber) => (fileCoverage.get(lineNumber) ?? 0) > 0,
  ).length;
  rows.push({
    file,
    covered,
    total: executable.length,
    percent: Math.round((covered / executable.length) * 10000) / 100,
    status: "MEASURED",
  });
}

const measured = rows.filter((row) => row.status === "MEASURED");
const totalCovered = measured.reduce((sum, row) => sum + row.covered, 0);
const totalLines = measured.reduce((sum, row) => sum + row.total, 0);
const overall =
  totalLines === 0
    ? "N/A"
    : (Math.round((totalCovered / totalLines) * 10000) / 100).toFixed(2) + "%";

const markdown = [
  "## Changed-code coverage (informational baseline)",
  "",
  "| File | Covered executable changed lines | Coverage | Status |",
  "| --- | ---: | ---: | --- |",
  ...rows.map((row) =>
    row.status === "MEASURED"
      ? "| " +
        row.file +
        " | " +
        row.covered +
        "/" +
        row.total +
        " | " +
        row.percent +
        "% | " +
        row.status +
        " |"
      : "| " + row.file + " | — | — | " + row.status + " |",
  ),
  "",
  "Overall measured changed-line coverage: " +
    overall +
    " (" +
    totalCovered +
    "/" +
    totalLines +
    ").",
  "",
  "This report covers executable added lines in backend, frontend/chat and shared files. It is informational until the first clean baseline and instrumentation scope are reviewed; it does not yet impose a percentage threshold.",
  "",
].join("\n");

mkdirSync("artifacts/test-results", { recursive: true });
writeFileSync("artifacts/test-results/diff-coverage.md", markdown);
console.log(markdown);
