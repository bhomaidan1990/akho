import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

const checker = join(import.meta.dirname, "run-flake-audit.mjs");
const fixtures = [];

function fixture(script) {
  const root = mkdtempSync(join(tmpdir(), "continue-flake-audit-"));
  fixtures.push(root);
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ private: true, scripts: { audit: script } }),
  );
  return root;
}

function run(root) {
  return spawnSync(process.execPath, [checker, "audit"], {
    cwd: root,
    encoding: "utf8",
    env: process.env,
  });
}

afterEach(() => {
  for (const root of fixtures.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("two-pass flaky-suite diagnostics", () => {
  it("reports a pass/fail mismatch without converting it to success", () => {
    const root = fixture(
      "node -e \"const fs=require('node:fs');const p='state';const n=fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0;fs.writeFileSync(p,String(n+1));process.exit(n===0?0:1)\"",
    );
    const result = run(root);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = JSON.parse(
      readFileSync(
        join(root, "artifacts/test-results/flaky/audit/report.json"),
        "utf8",
      ),
    );
    assert.equal(report.classification, "FLAKY_SUITE_CANDIDATE");
    assert.equal(report.retryToGreen, false);
    assert.deepEqual(
      report.runs.map((entry) => entry.exitCode),
      [0, 1],
    );
  });

  it("reports two successful executions as no flake observed", () => {
    const root = fixture("node -e \"process.stdout.write('stable')\"");
    const result = run(root);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = JSON.parse(
      readFileSync(
        join(root, "artifacts/test-results/flaky/audit/report.json"),
        "utf8",
      ),
    );
    assert.equal(report.classification, "NO_FLAKE_OBSERVED");
    assert.deepEqual(
      report.runs.map((entry) => entry.exitCode),
      [0, 0],
    );
  });
});
