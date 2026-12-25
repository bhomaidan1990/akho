import { readFileSync } from "node:fs";

const reports = [
  ["Backend Vitest", "backend/coverage/vitest/coverage-summary.json"],
  ["Backend Jest", "backend/coverage/jest/coverage-summary.json"],
  ["Frontend chat", "frontend/chat/coverage/coverage-summary.json"],
  ["Shared", "shared/coverage/coverage-summary.json"],
];

const rows = [];
for (const [name, path] of reports) {
  let summary;
  try {
    summary = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    console.error("Missing or invalid coverage report: " + path);
    process.exitCode = 1;
    continue;
  }

  if (!summary.total) {
    console.error("Coverage report has no total metrics: " + path);
    process.exitCode = 1;
    continue;
  }

  const total = summary.total;
  rows.push({
    name,
    statements: total.statements.pct,
    branches: total.branches.pct,
    functions: total.functions.pct,
    lines: total.lines.pct,
  });
}

console.log("| Suite | Statements | Branches | Functions | Lines |");
console.log("| --- | ---: | ---: | ---: | ---: |");
for (const row of rows) {
  console.log(
    "| " +
      row.name +
      " | " +
      row.statements +
      "% | " +
      row.branches +
      "% | " +
      row.functions +
      "% | " +
      row.lines +
      "% |",
  );
}

if (rows.length !== reports.length) {
  process.exitCode = 1;
}
