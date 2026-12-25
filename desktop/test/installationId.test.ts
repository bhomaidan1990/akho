/**
 * Tests for the random persistent installation ID (PR #45).
 * Lightweight: node --test with type stripping.
 * Run: npm run test:installation-id
 */
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { getOrCreateInstallationId } from "../src/security/installationId.ts";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function tempUserDataDir(): string {
  return mkdtempSync(join(tmpdir(), "continue-installation-id-"));
}

test("creates a random UUID and persists it", () => {
  const dir = tempUserDataDir();
  const id = getOrCreateInstallationId(dir);
  assert.match(id, UUID_PATTERN);
  assert.equal(readFileSync(join(dir, "installation-id"), "utf8").trim(), id);
  // No temporary files are left behind.
  assert.deepEqual(readdirSync(dir), ["installation-id"]);
});

test("returns the same ID on subsequent calls", () => {
  const dir = tempUserDataDir();
  const first = getOrCreateInstallationId(dir);
  assert.equal(getOrCreateInstallationId(dir), first);
  assert.equal(getOrCreateInstallationId(dir), first);
});

test("different userData directories get different IDs", () => {
  assert.notEqual(
    getOrCreateInstallationId(tempUserDataDir()),
    getOrCreateInstallationId(tempUserDataDir()),
  );
});

test("creates the userData directory if missing", () => {
  const dir = join(tempUserDataDir(), "nested", "userData");
  assert.match(getOrCreateInstallationId(dir), UUID_PATTERN);
});

test("returns an existing valid stored ID unchanged", () => {
  const dir = tempUserDataDir();
  const existing = "123e4567-e89b-12d3-a456-426614174000";
  writeFileSync(join(dir, "installation-id"), `${existing}\n`);
  assert.equal(getOrCreateInstallationId(dir), existing);
});

test("fails explicitly on a corrupt stored ID instead of replacing it", () => {
  const dir = tempUserDataDir();
  writeFileSync(join(dir, "installation-id"), "hostname:username\n");
  assert.throws(
    () => getOrCreateInstallationId(dir),
    /Stored Continue installation ID is invalid/,
  );
  // The corrupt value is left untouched for diagnosis.
  assert.equal(
    readFileSync(join(dir, "installation-id"), "utf8"),
    "hostname:username\n",
  );
});

test(
  "stored ID file is owner-only on POSIX",
  { skip: process.platform === "win32" },
  () => {
    const dir = tempUserDataDir();
    getOrCreateInstallationId(dir);
    assert.equal(statSync(join(dir, "installation-id")).mode & 0o777, 0o600);
  },
);
