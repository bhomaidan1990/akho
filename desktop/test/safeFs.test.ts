/**
 * TOCTOU-mitigation tests for safeFs. Lightweight: `node --test` with
 * type stripping, no build/Electron. Run via `npm run test:security`.
 *
 * These prove the mitigation properties (fd pinning, symlink-swap deny),
 * not elimination of the race: a swap in the final instant before
 * rename/unlink remains possible and is documented in safeFs.ts.
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import {
  createAuthorizedText,
  deleteAuthorized,
  listAuthorized,
  openAuthorizedFile,
  readAuthorizedBytes,
  readAuthorizedText,
  renameAuthorized,
  statAuthorized,
  writeAuthorizedText,
} from "../src/security/safeFs.ts";
import {
  createWorkspaceFsPolicy,
  WorkspaceFsPolicyError,
  type WorkspaceFsPolicy,
} from "../src/security/workspaceFsPolicy.ts";

let base: string;
let ws: string;
let outside: string;
let policy: WorkspaceFsPolicy;
const posixOnly = process.platform !== "win32";

before(() => {
  base = mkdtempSync(path.join(tmpdir(), "safe-fs-"));
  ws = path.join(base, "ws");
  outside = path.join(base, "outside");
  mkdirSync(path.join(ws, "src"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(ws, "src", "a.txt"), "inside\n");
  writeFileSync(path.join(outside, "secret.txt"), "outside\n");
  symlinkSync(path.join(ws, "src", "a.txt"), path.join(ws, "link-in.txt"));
  symlinkSync(path.join(outside, "secret.txt"), path.join(ws, "link-out.txt"));
  symlinkSync(outside, path.join(ws, "dir-out"), "junction");
  policy = createWorkspaceFsPolicy({ workspaceRoot: ws, onDeny: () => {} });
});

after(() => {
  rmSync(base, { recursive: true, force: true });
});

test("read inside and via symlink staying inside", async () => {
  assert.equal(await readAuthorizedText(policy, "src/a.txt"), "inside\n");
  assert.equal(await readAuthorizedText(policy, "link-in.txt"), "inside\n");
});

test("read/stat/list/delete via symlink or junction pointing outside denied", async () => {
  await assert.rejects(
    readAuthorizedText(policy, "link-out.txt"),
    WorkspaceFsPolicyError,
  );
  await assert.rejects(
    statAuthorized(policy, "link-out.txt"),
    WorkspaceFsPolicyError,
  );
  await assert.rejects(
    listAuthorized(policy, "dir-out"),
    WorkspaceFsPolicyError,
  );
  await assert.rejects(
    readAuthorizedText(policy, "dir-out/secret.txt"),
    WorkspaceFsPolicyError,
  );
  await assert.rejects(
    deleteAuthorized(policy, "link-out.txt"),
    WorkspaceFsPolicyError,
  );
  assert.equal(
    readFileSync(path.join(outside, "secret.txt"), "utf8"),
    "outside\n",
  );
});

test("opened fd is pinned: swapping the path afterwards cannot redirect the read", async () => {
  if (!posixOnly) return;
  const target = path.join(ws, "swap.txt");
  writeFileSync(target, "original\n");
  const handle = await openAuthorizedFile(policy, "swap.txt");
  try {
    // Adversary replaces the path with a symlink to outside *after* open.
    renameSync(target, path.join(ws, "swap-moved.txt"));
    symlinkSync(path.join(outside, "secret.txt"), target);
    assert.equal(await handle.readFile("utf8"), "original\n");
  } finally {
    await handle.close();
    rmSync(target, { force: true });
    rmSync(path.join(ws, "swap-moved.txt"), { force: true });
  }
});

test("write creates, overwrites atomically, and refuses symlink-out destination", async () => {
  await writeAuthorizedText(policy, "src/new.txt", "new\n");
  assert.equal(readFileSync(path.join(ws, "src", "new.txt"), "utf8"), "new\n");
  await writeAuthorizedText(policy, "src/new.txt", "v2\n");
  assert.equal(readFileSync(path.join(ws, "src", "new.txt"), "utf8"), "v2\n");
  await assert.rejects(
    writeAuthorizedText(policy, "link-out.txt", "pwned\n"),
    WorkspaceFsPolicyError,
  );
  await assert.rejects(
    writeAuthorizedText(policy, "dir-out/new.txt", "pwned\n"),
    WorkspaceFsPolicyError,
  );
  assert.equal(
    readFileSync(path.join(outside, "secret.txt"), "utf8"),
    "outside\n",
  );
});

test("write to sensitive path denied, nothing created", async () => {
  await assert.rejects(
    writeAuthorizedText(policy, ".env", "SECRET=1\n"),
    WorkspaceFsPolicyError,
  );
  assert.throws(() => readFileSync(path.join(ws, ".env"), "utf8"));
});

test("list and delete inside work; delete outside denied", async () => {
  const entries = await listAuthorized(policy, "src");
  assert.ok(entries.some((entry) => entry.name === "a.txt"));
  writeFileSync(path.join(ws, "src", "del.txt"), "x\n");
  await deleteAuthorized(policy, "src/del.txt");
  assert.throws(() => readFileSync(path.join(ws, "src", "del.txt"), "utf8"));
  await assert.rejects(
    deleteAuthorized(policy, "../outside/secret.txt"),
    WorkspaceFsPolicyError,
  );
});

test("readAuthorizedBytes caps via stat before reading", async () => {
  writeFileSync(path.join(ws, "src", "big.bin"), Buffer.alloc(1024));
  const bytes = await readAuthorizedBytes(policy, "src/big.bin", 1024);
  assert.equal(bytes.length, 1024);
  await assert.rejects(
    readAuthorizedBytes(policy, "src/big.bin", 100),
    /over the 100-byte limit/,
  );
});

test("stat of missing registered read-only root is ENOENT, not a policy denial", async () => {
  // fileExists probes (e.g. ~/.agents/skills on config load) rely on
  // this: absent optional root -> plain ENOENT the caller maps to
  // false, with no denial/audit entry; an existing path outside every
  // root is still a policy denial.
  const missingRoot = path.join(base, "agents", "skills");
  const denials: unknown[] = [];
  const optional = createWorkspaceFsPolicy({
    workspaceRoot: ws,
    readOnlyRoots: [missingRoot],
    onDeny: (event) => denials.push(event),
  });
  await assert.rejects(
    statAuthorized(optional, missingRoot),
    (error: unknown) => {
      assert.ok(!(error instanceof WorkspaceFsPolicyError));
      assert.equal((error as NodeJS.ErrnoException).code, "ENOENT");
      return true;
    },
  );
  await assert.rejects(
    listAuthorized(optional, missingRoot),
    (error: unknown) => {
      assert.ok(!(error instanceof WorkspaceFsPolicyError));
      assert.equal((error as NodeJS.ErrnoException).code, "ENOENT");
      return true;
    },
  );
  assert.equal(denials.length, 0);
  await assert.rejects(
    statAuthorized(optional, path.join(outside, "secret.txt")),
    WorkspaceFsPolicyError,
  );
  assert.equal(denials.length, 1);
});

test("renameAuthorized renames inside, refuses overwrite and escape", async () => {
  writeFileSync(path.join(ws, "photo_0001.jpg"), "jpeg");
  await renameAuthorized(policy, "photo_0001.jpg", "thema.jpg");
  assert.equal(readFileSync(path.join(ws, "thema.jpg"), "utf8"), "jpeg");
  writeFileSync(path.join(ws, "photo_0002.jpg"), "jpeg2");
  await assert.rejects(
    renameAuthorized(policy, "photo_0002.jpg", "thema.jpg"),
    WorkspaceFsPolicyError,
  );
  await assert.rejects(
    renameAuthorized(policy, "photo_0002.jpg", "../outside/x.jpg"),
    WorkspaceFsPolicyError,
  );
  await assert.rejects(
    renameAuthorized(policy, "../outside/secret.txt", "x.txt"),
    WorkspaceFsPolicyError,
  );
  await assert.rejects(
    renameAuthorized(policy, "link-in.txt", "link-renamed.txt"),
    WorkspaceFsPolicyError,
  );
});

test("createAuthorizedText creates once and refuses to overwrite", async () => {
  await createAuthorizedText(policy, "src/created.txt", "first");
  assert.equal(
    readFileSync(path.join(ws, "src", "created.txt"), "utf8"),
    "first",
  );
  await assert.rejects(
    createAuthorizedText(policy, "src/created.txt", "second"),
    WorkspaceFsPolicyError,
  );
  assert.equal(
    readFileSync(path.join(ws, "src", "created.txt"), "utf8"),
    "first",
  );
  await assert.rejects(
    createAuthorizedText(policy, "../outside/escape.txt", "denied"),
    WorkspaceFsPolicyError,
  );
  assert.equal(existsSync(path.join(outside, "escape.txt")), false);
});
