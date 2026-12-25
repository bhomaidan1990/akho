import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

const script = join(import.meta.dirname, "check-mcp-gui-gate.mjs");
const repoRoot = join(import.meta.dirname, "..", "..");
const fixtures = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "continue-mcp-gate-"));
  fixtures.push(root);
  mkdirSync(join(root, ".github"), { recursive: true });
  copyFileSync(
    join(repoRoot, ".github/pull_request_template.md"),
    join(root, ".github/pull_request_template.md"),
  );
  return root;
}

function run(root) {
  return spawnSync(process.execPath, [script, root], { encoding: "utf8" });
}

afterEach(() => {
  for (const root of fixtures.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("MCP GUI gate checker", () => {
  it("passes on the committed PR template", () => {
    const result = run(repoRoot);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /MCP GUI gate check passed/);
  });

  it("fails when the PR template loses the gate declaration", () => {
    const root = fixture();
    const path = join(root, ".github/pull_request_template.md");
    writeFileSync(
      path,
      readFileSync(path, "utf8").replaceAll("mcp-live-gate", "unlabeled"),
    );
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /mcp-live-gate/);
  });

  it("fails when the PR template is missing entirely", () => {
    const root = fixture();
    rmSync(join(root, ".github/pull_request_template.md"));
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /file missing/);
  });
});
