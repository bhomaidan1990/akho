import { mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const script = process.argv[2];
if (!script || script.startsWith("-")) {
  console.error("Usage: node .github/scripts/run-flake-audit.mjs <npm-script>");
  process.exit(2);
}

const root = process.cwd();
const safeName = script.replace(/[^a-zA-Z0-9._-]+/g, "-");
const outputDirectory = resolve(root, "artifacts/test-results/flaky", safeName);
mkdirSync(outputDirectory, { recursive: true });

const runs = [];
for (const attempt of [1, 2]) {
  const result = spawnSync("npm", ["run", script], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, CI: "true" },
    maxBuffer: 32 * 1024 * 1024,
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  writeFileSync(
    resolve(outputDirectory, "run-" + attempt + ".log"),
    [stdout, stderr].filter(Boolean).join("\n"),
  );
  runs.push({
    attempt,
    exitCode: result.status ?? 1,
    signal: result.signal ?? null,
    error: result.error?.message ?? null,
  });
}

const first = runs[0];
const second = runs[1];
const classification =
  first.exitCode === 0 && second.exitCode === 0
    ? "NO_FLAKE_OBSERVED"
    : first.exitCode !== second.exitCode
      ? "FLAKY_SUITE_CANDIDATE"
      : "REPRODUCIBLE_FAILURE";
const report = {
  script,
  commit: process.env.GITHUB_SHA ?? "local",
  classification,
  runs,
  retryToGreen: false,
};
writeFileSync(
  resolve(outputDirectory, "report.json"),
  JSON.stringify(report, null, 2) + "\n",
);
const markdown = [
  "# Flaky-suite diagnostic",
  "",
  "- Command: npm run " + script,
  "- Commit: " + report.commit,
  "- Classification: **" + classification + "**",
  "- Attempts: 2 (both results are authoritative; no retry-to-green)",
  "",
  "| Pass | Exit code | Signal |",
  "| ---: | ---: | --- |",
  ...runs.map(
    (run) =>
      "| " +
      run.attempt +
      " | " +
      run.exitCode +
      " | " +
      (run.signal ?? "—") +
      " |",
  ),
  "",
  "Raw stdout/stderr are retained in run-1.log and run-2.log.",
  "",
].join("\n");
writeFileSync(resolve(outputDirectory, "report.md"), markdown);
console.log(markdown);

if (runs.some((run) => run.exitCode !== 0)) {
  process.exitCode = 1;
}
