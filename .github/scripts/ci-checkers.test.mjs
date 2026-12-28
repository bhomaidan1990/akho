import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

const scripts = join(import.meta.dirname);
const fixtures = [];

function write(root, path, content) {
  const absolute = join(root, path);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, content);
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "continue-ci-check-"));
  fixtures.push(root);
  return root;
}

function git(root, ...args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "CI checker test",
      GIT_AUTHOR_EMAIL: "ci-checker@example.invalid",
      GIT_COMMITTER_NAME: "CI checker test",
      GIT_COMMITTER_EMAIL: "ci-checker@example.invalid",
    },
  });
}

function run(script, cwd, env = {}) {
  return spawnSync(process.execPath, [join(scripts, script)], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function initGit(root) {
  git(root, "init", "-q");
  git(root, "add", ".");
  git(root, "commit", "-qm", "fixture");
}

function coverageSummary() {
  const metrics = {
    total: {
      statements: { total: 10, covered: 8, skipped: 0, pct: 80 },
      branches: { total: 4, covered: 2, skipped: 0, pct: 50 },
      functions: { total: 2, covered: 2, skipped: 0, pct: 100 },
      lines: { total: 10, covered: 8, skipped: 0, pct: 80 },
    },
  };
  return JSON.stringify(metrics);
}

function formattingFixture() {
  const root = fixture();
  write(root, ".prettierrc", JSON.stringify({ singleQuote: false }) + "\n");
  write(root, ".prettierignore", "\n");
  write(root, "package.json", JSON.stringify({ name: "fixture" }) + "\n");
  write(
    root,
    "frontend/chat/package.json",
    JSON.stringify({ name: "gui" }) + "\n",
  );
  initGit(root);
  return root;
}

afterEach(() => {
  for (const root of fixtures.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("CI checker scripts", () => {
  it("accepts one root Prettier configuration for all workspaces", () => {
    const root = formattingFixture();
    const result = run("check-formatting-config.mjs", root);

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /root Prettier policy/);
  });

  it("rejects nested Prettier configs and package-level overrides", () => {
    const root = formattingFixture();
    write(root, "frontend/chat/.prettierrc.json", "{}\n");

    const nestedConfig = run("check-formatting-config.mjs", root);
    assert.equal(nestedConfig.status, 1);
    assert.match(nestedConfig.stderr, /nested Prettier config/);

    rmSync(join(root, "frontend/chat/.prettierrc.json"));
    write(
      root,
      "frontend/chat/package.json",
      JSON.stringify({ name: "gui", prettier: { singleQuote: true } }) + "\n",
    );

    const packageOverride = run("check-formatting-config.mjs", root);
    assert.equal(packageOverride.status, 1);
    assert.match(packageOverride.stderr, /package.json Prettier override/);
  });

  for (const path of [
    "backend/util/a.spec.ts",
    "frontend/editor/nested/review.test.ts",
    ".github/scripts/nested/a.test.mjs",
  ]) {
    it("fails the inventory when no command runs " + path, () => {
      const root = fixture();
      write(
        root,
        "browser-extension/package.json",
        '{"scripts":{"test":"node --test test/*.test.mjs"}}',
      );
      write(
        root,
        "desktop/package.json",
        '{"scripts":{"test:all":"test:a","test:a":""}}',
      );
      write(
        root,
        "frontend/editor/package.json",
        '{"scripts":{"test":"node --test review.test.ts"}}',
      );
      write(root, "docs/quality/test-quarantine.json", "[]");
      for (const directory of [
        "backend",
        "frontend/chat/e2e",
        "shared",
        ".github/scripts",
      ]) {
        mkdirSync(join(root, directory), { recursive: true });
      }
      write(root, path, "");

      const result = run("test-inventory.mjs", root);

      assert.notEqual(result.status, 0);
      assert.match(
        result.stderr,
        new RegExp("no maintained command runs.*" + path),
      );
    });
  }

  it("runs the maintained test inventory and emits valid machine-readable output", () => {
    const root = join(scripts, "../..");
    const result = run("test-inventory.mjs", root);

    assert.equal(result.status, 0, result.stdout + result.stderr);
    const inventory = requireJson(
      join(root, "artifacts/test-inventory/test-inventory.json"),
    );
    assert.ok(inventory.packages.backend.deterministicFiles.length > 0);
    assert.ok(Array.isArray(inventory.packages.frontendChat.files));
    assert.equal(inventory.packages.shared.runner, "Vitest");
    assert.ok(inventory.packages.shared.files.length >= 2);
    assert.ok(inventory.packages.ciScripts.files.length >= 3);
    const registry = join(root, "docs/quality/test-quarantine.json");
    const quarantine = existsSync(registry) ? requireJson(registry) : [];
    assert.equal(
      inventory.counts.backendQuarantined,
      new Set(quarantine.map(({ path }) => path)).size,
    );
  });

  it("fails the inventory when a counted test file is run by no command", () => {
    const root = fixture();
    write(root, "docs/quality/test-quarantine.json", "[]\n");
    write(
      root,
      "desktop/package.json",
      JSON.stringify({
        scripts: {
          "test:ipc": "node --test test/ipc.test.ts",
          "test:all": "npm run test:ipc",
        },
      }),
    );
    write(root, "desktop/test/ipc.test.ts", "");
    write(
      root,
      "frontend/editor/package.json",
      JSON.stringify({ scripts: { test: "node --test review.test.ts" } }),
    );
    write(root, "frontend/editor/review.test.ts", "");
    write(root, "frontend/chat/e2e/journey.spec.ts", "");
    write(root, "frontend/chat/src/plan.vitest.ts", "");
    write(root, "shared/test/contracts.vitest.ts", "");
    write(root, "backend/core.vitest.ts", "");
    write(
      root,
      "browser-extension/package.json",
      JSON.stringify({ scripts: { test: "node --test test/*.test.mjs" } }),
    );
    write(root, "browser-extension/test/placeholder.test.mjs", "");
    write(root, ".github/scripts/checker.test.mjs", "");

    const clean = run("test-inventory.mjs", root);
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);

    write(root, "backend/orphan.test.js", "");
    write(root, "desktop/test/orphan.test.ts", "");
    const orphaned = run("test-inventory.mjs", root);
    assert.equal(orphaned.status, 1, orphaned.stdout);
    assert.match(
      orphaned.stderr,
      /no maintained command runs: backend\/orphan\.test\.js, desktop\/test\/orphan\.test\.ts/,
    );
  });

  it("accepts a clean quarantine registry and rejects an unregistered skip", () => {
    const root = fixture();
    write(root, "docs/quality/test-quarantine.json", "[]\n");
    write(
      root,
      "backend/sample.test.ts",
      "it" + '.skip("not registered", () => {});\n',
    );
    initGit(root);

    const result = run("check-test-quarantine.mjs", root);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /unregistered skipped test/);
  });

  it("accepts conditional skipIf tests without quarantine registration", () => {
    const root = fixture();
    write(root, "docs/quality/test-quarantine.json", "[]\n");
    write(
      root,
      "backend/sample.test.ts",
      "it" +
        '.skipIf(!process.env.API_KEY)("live only", () => {});\n' +
        "// describe" +
        '.only("commented out", () => {});\n',
    );
    initGit(root);

    const result = run("check-test-quarantine.mjs", root);

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /0 registered quarantine/);
  });

  for (const [name, source] of [
    ["a constant skipIf", 'it.skipIf(true)("never runs", () => {});'],
    ["a constant runIf", 'it.runIf(false)("never runs", () => {});'],
    [
      "a multiline skip",
      'describe\n  .skip(\n    "suite",\n    () => {},\n  );',
    ],
    ["skip.each", 'it.skip.each([1, 2])("case %s", () => {});'],
    ["a skip.each table", "it.skip.each`a\n${1}`('case $a', () => {});"],
    ["todo", 'it.todo("write this");'],
    ["a chained skip", 'it.concurrent.skip("parallel", () => {});'],
  ]) {
    it("rejects " + name + " without quarantine registration", () => {
      const root = fixture();
      write(root, "docs/quality/test-quarantine.json", "[]\n");
      write(root, "backend/sample.test.ts", source + "\n");
      initGit(root);

      const result = run("check-test-quarantine.mjs", root);

      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /unregistered skipped test/);
    });
  }

  it("rejects a focused test split over several lines", () => {
    const root = fixture();
    write(root, "docs/quality/test-quarantine.json", "[]\n");
    write(
      root,
      "backend/sample.test.ts",
      'it\n  .only\n  .each([1])("focused %s", () => {});\n',
    );
    initGit(root);

    const result = run("check-test-quarantine.mjs", root);

    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /focused test/);
  });

  it("accepts a registered multiline skip and rejects a duplicate registry ID", () => {
    const root = fixture();
    const entry = {
      id: "sample-skip",
      path: "backend/sample.test.ts",
      selector: 'it.skip("external fixture"',
      owner: "testing-team",
      issue: "#157",
      reason: "Fixture depends on an unavailable external service.",
      expires: "2099-12-31",
    };
    const registry = "docs/quality/test-quarantine.json";
    write(root, registry, JSON.stringify([entry]));
    write(
      root,
      "backend/sample.test.ts",
      '// test-quarantine: sample-skip\nit.skip(\n  "external fixture",\n  () => {},\n);\n',
    );
    initGit(root);

    const accepted = run("check-test-quarantine.mjs", root);
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);

    write(root, registry, JSON.stringify([entry, entry]));
    const duplicate = run("check-test-quarantine.mjs", root);
    assert.equal(duplicate.status, 1, duplicate.stdout);
    assert.match(duplicate.stderr, /duplicate quarantine ID sample-skip/i);
  });

  it("rejects untracked skipped tests before they can evade quarantine", () => {
    const root = fixture();
    write(root, "docs/quality/test-quarantine.json", "[]\n");
    initGit(root);
    write(
      root,
      "backend/new-untracked.test.ts",
      "it" + '.skip(\\"untracked\\", () => {});\\n',
    );

    const result = run("check-test-quarantine.mjs", root);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /unregistered skipped test/);
  });

  it("requires quarantine metadata to match a registered skipped test", () => {
    const root = fixture();
    write(
      root,
      "backend/sample.test.ts",
      [
        "// test-quarantine: sample-skip",
        "it" + '.skip("external fixture unavailable", () => {});',
        "",
      ].join("\n"),
    );
    write(
      root,
      "docs/quality/test-quarantine.json",
      JSON.stringify([
        {
          id: "sample-skip",
          path: "backend/sample.test.ts",
          selector: "external fixture unavailable",
          owner: "testing-team",
          issue: "https://github.com/bhomaidan1990/continue/issues/157",
          reason: "Fixture depends on an unavailable external service.",
          expires: "2099-12-31",
        },
      ]),
    );
    initGit(root);

    const result = run("check-test-quarantine.mjs", root);

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /1 registered quarantine/);
  });

  it("rejects focused tests even when the file contains no skipped tests", () => {
    const root = fixture();
    write(root, "docs/quality/test-quarantine.json", "[]\n");
    write(
      root,
      "backend/sample.test.ts",
      "it" + '.only("focused", () => {});\n',
    );
    initGit(root);

    const result = run("check-test-quarantine.mjs", root);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /focused test/);
  });

  it("summarizes all required coverage reports and fails when one is missing", () => {
    const root = fixture();
    for (const path of [
      "backend/coverage/vitest/coverage-summary.json",
      "backend/coverage/jest/coverage-summary.json",
      "frontend/chat/coverage/coverage-summary.json",
      "shared/coverage/coverage-summary.json",
    ]) {
      write(root, path, coverageSummary());
    }

    const success = run("summarize-coverage.mjs", root);
    assert.equal(success.status, 0, success.stdout + success.stderr);
    assert.match(success.stdout, /Backend Vitest/);
    assert.match(success.stdout, /Shared/);
    assert.match(success.stdout, /50%/);

    rmSync(join(root, "backend/coverage/jest/coverage-summary.json"));
    const missing = run("summarize-coverage.mjs", root);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Missing or invalid coverage report/);
  });

  it("fails coverage scope checks when tracked production files are omitted", () => {
    const root = fixture();
    write(root, "backend/src/core.ts", "export const core = true;\n");
    write(root, "backend/src/legacy.js", "export const legacy = true;\n");
    write(root, "frontend/chat/src/app.tsx", "export const app = true;\n");
    write(root, "shared/contracts.ts", "export const contract = true;\\n");
    initGit(root);

    write(
      root,
      "backend/coverage/vitest/coverage-summary.json",
      JSON.stringify({ "backend/src/core.ts": {}, total: {} }),
    );
    write(
      root,
      "backend/coverage/jest/coverage-summary.json",
      JSON.stringify({
        "backend/src/core.ts": {},
        "backend/src/legacy.js": {},
        total: {},
      }),
    );
    write(
      root,
      "frontend/chat/coverage/coverage-summary.json",
      JSON.stringify({ "frontend/chat/src/app.tsx": {}, total: {} }),
    );
    write(
      root,
      "shared/coverage/coverage-summary.json",
      JSON.stringify({ "shared/contracts.ts": {}, total: {} }),
    );

    const success = run("check-coverage-scope.mjs", root);
    assert.equal(success.status, 0, success.stdout + success.stderr);

    write(
      root,
      "backend/coverage/vitest/coverage-summary.json",
      JSON.stringify({ total: {} }),
    );
    const missingSource = run("check-coverage-scope.mjs", root);
    assert.equal(missingSource.status, 1);
    assert.match(missingSource.stderr, /coverage source scope changed/);

    rmSync(join(root, "backend/coverage/vitest/coverage-summary.json"));
    const missingReport = run("check-coverage-scope.mjs", root);
    assert.equal(missingReport.status, 1);
    assert.match(missingReport.stderr, /coverage report is missing or invalid/);
  });

  it("measures changed executable lines and fails when an LCOV report is missing", () => {
    const root = fixture();
    write(root, "backend/core.ts", "export const existing = 1;\n");
    git(root, "init", "-q");
    git(root, "add", ".");
    git(root, "commit", "-qm", "base");
    const base = git(root, "rev-parse", "HEAD").trim();
    git(root, "update-ref", "refs/remotes/origin/devel", base);
    write(
      root,
      "backend/core.ts",
      "export const existing = 1;\nexport const added = 2;\n",
    );
    write(
      root,
      "shared/contracts.ts",
      "export const existing = 1;\\nexport const added = 2;\\n",
    );
    write(
      root,
      "backend/large.ts",
      Array.from(
        { length: 20000 },
        (_, index) => `export const large${index} = "${"x".repeat(48)}";`,
      ).join("\n") + "\n",
    );
    git(
      root,
      "add",
      "backend/core.ts",
      "backend/large.ts",
      "shared/contracts.ts",
    );
    git(root, "commit", "-qm", "change production source");

    const lcov = [
      "TN:",
      "SF:backend/core.ts",
      "DA:1,1",
      "DA:2,0",
      "end_of_record",
      "",
    ].join("\n");
    write(root, "backend/coverage/vitest/lcov.info", lcov);
    write(root, "backend/coverage/jest/lcov.info", lcov);
    write(root, "frontend/chat/coverage/lcov.info", "");
    write(
      root,
      "shared/coverage/lcov.info",
      lcov.replaceAll("backend/core.ts", "shared/contracts.ts"),
    );

    const success = run("report-diff-coverage.mjs", root, {
      COVERAGE_DIFF_BASE_REF: "refs/remotes/origin/devel",
    });
    assert.equal(success.status, 0, success.stdout + success.stderr);
    assert.match(success.stdout, /backend\/core\.ts/);
    assert.ok(success.stdout.includes("shared/contracts.ts"));
    assert.ok(success.stdout.includes("1/1"));
    assert.match(success.stdout, /0\/1/);
    assert.match(success.stdout, /0\.00%/);

    rmSync(join(root, "shared/coverage/lcov.info"));
    const missing = run("report-diff-coverage.mjs", root, {
      COVERAGE_DIFF_BASE_REF: "refs/remotes/origin/devel",
    });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /ENOENT/);
  });
});

function requireJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}
