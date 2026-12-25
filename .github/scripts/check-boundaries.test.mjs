import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

const checker = join(import.meta.dirname, "check-boundaries.mjs");
const fixtures = [];

function write(root, path, content) {
  const absolute = join(root, path);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, content);
}

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "continue-boundary-check-"));
  fixtures.push(root);
  write(root, "desktop/package.json", JSON.stringify({ dependencies: {} }));
  for (const layer of [
    "backend",
    "desktop",
    "frontend/chat",
    "frontend/editor",
    "shared",
  ]) {
    write(
      root,
      join(layer, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          module: "ESNext",
          moduleResolution: "Bundler",
          target: "ES2024",
          ...(layer === "desktop"
            ? {
                baseUrl: ".",
                paths: { "core/*": ["../backend/*"] },
              }
            : {}),
        },
      }),
    );
  }
  return root;
}

function runChecker(root) {
  return spawnSync(process.execPath, [checker], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: {
      ...process.env,
      CONTINUE_BOUNDARY_ROOT: root,
    },
  });
}

afterEach(() => {
  for (const root of fixtures.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("architecture boundary checker", () => {
  it("rejects production imports that cross package boundaries", () => {
    const root = createFixture();
    write(root, "backend/private.ts", "export const secret = true;\n");
    write(
      root,
      "frontend/chat/src/consumer.ts",
      'import { secret } from "../../../backend/private.js";\nvoid secret;\n',
    );

    const result = runChecker(root);

    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /forbidden import/);
    assert.match(result.stderr, /backend\/private\.ts/);
  });

  it("allows explicit cross-package integration tests without exceptions", () => {
    const root = createFixture();
    write(
      root,
      "backend/engine/exampleService.ts",
      "export const example = true;\n",
    );
    write(
      root,
      "frontend/chat/src/ExampleOverview.test.tsx",
      'import { example } from "../../../backend/engine/exampleService.js";\nvoid example;\n',
    );

    const result = runChecker(root);

    assert.equal(result.status, 0, result.stdout + result.stderr);
  });

  it("allows only the Desktop audit adapter to import the shared Node audit stores", () => {
    const root = createFixture();
    write(
      root,
      "backend/audit/browserAuditLog.ts",
      "export const browser = true;\\n",
    );
    write(
      root,
      "backend/audit/durableAuditLog.ts",
      "export const permission = true;\\n",
    );
    write(
      root,
      "desktop/src/main/audit/auditStore.ts",
      'import { browser } from "core/audit/browserAuditLog";\\nimport { permission } from "core/audit/durableAuditLog";\\nvoid browser;\\nvoid permission;\\n',
    );

    const result = runChecker(root);

    assert.equal(result.status, 0, result.stdout + result.stderr);
  });

  it("rejects direct Desktop imports of the Node audit stores outside the adapter", () => {
    const root = createFixture();
    write(
      root,
      "backend/audit/browserAuditLog.ts",
      "export const browser = true;\\n",
    );
    write(
      root,
      "desktop/src/main/main.ts",
      'import { browser } from "core/audit/browserAuditLog";\\nvoid browser;\\n',
    );

    const result = runChecker(root);

    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /forbidden import/);
  });

  it("continues to allow production imports from the shared package", () => {
    const root = createFixture();
    write(root, "shared/contracts.ts", "export const contract = true;\n");
    write(
      root,
      "frontend/chat/src/consumer.ts",
      'import { contract } from "../../../shared/contracts.js";\nvoid contract;\n',
    );

    const result = runChecker(root);

    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
});
