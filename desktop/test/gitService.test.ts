import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  handleGitRequest,
  matchesProtectedBranchPattern,
  parseHunks,
  parsePorcelain,
  validateBranchName,
  validateRelPath,
} from "../src/main/gitService.ts";

test("porcelain parser handles branch counts and rename", () => {
  const parsed = parsePorcelain(
    "## feat/x...origin/feat/x [ahead 2, behind 1]\0 M a.ts\0R  new.ts\0old.ts\0?? loose.txt\0",
  );
  assert.equal(parsed.branch, "feat/x");
  assert.equal(parsed.ahead, 2);
  assert.equal(parsed.behind, 1);
  assert.equal(parsed.files[1].origPath, "old.ts");
  assert.equal(parsed.files[2].index, "?");
});

test("protected branch glob matching supports configurable release patterns", () => {
  assert.equal(
    matchesProtectedBranchPattern("release/2026.12", "release/*"),
    true,
  );
  assert.equal(
    matchesProtectedBranchPattern("release-candidate", "release/*"),
    false,
  );
  assert.equal(matchesProtectedBranchPattern("production", "production"), true);
  assert.equal(
    matchesProtectedBranchPattern("production", "prod*tionx"),
    false,
  );
  assert.equal(
    matchesProtectedBranchPattern("release/2026", "release/[0-9]*"),
    false,
  );
});

test("path and branch validation reject escapes and option injection", () => {
  assert.throws(() => validateRelPath("../secret"));
  assert.throws(() => validateRelPath("/etc/passwd"));
  assert.throws(() => validateRelPath(".git/config"));
  assert.throws(() => validateBranchName("-rf"));
  assert.throws(() => validateBranchName("a..b"));
  assert.equal(validateRelPath("src/a.ts"), "src/a.ts");
});

test("hunk parser keeps file header per hunk", () => {
  const hunks = parseHunks(
    "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n@@ -5 +5 @@\n-x\n+y\n",
    "a.txt",
  );
  assert.equal(hunks.length, 2);
  assert.ok(hunks[1].patch.startsWith("diff --git a/a.txt"));
});

let root = "";
let repo = "";
let bare = "";
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" });

before(() => {
  root = mkdtempSync(join(tmpdir(), "akho-git-"));
  repo = join(root, "repo");
  bare = join(root, "bare.git");
  execFileSync("git", ["init", "-b", "devel", repo]);
  execFileSync("git", ["init", "--bare", bare]);
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "Akho Test");
  writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\nfour\nfive\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "initial");
  git(repo, "remote", "add", "origin", bare);
  git(repo, "push", "-u", "origin", "devel");
});

after(() => rmSync(root, { recursive: true, force: true }));

test("integration status stage hunk commit branch stash remote", async () => {
  writeFileSync(join(repo, "a.txt"), "ONE\ntwo\nthree\nfour\nFIVE\n");
  writeFileSync(join(repo, "loose.txt"), "new\n");
  let result = await handleGitRequest(repo, { action: "state" });
  assert.equal(result.ok, true);
  assert.equal(result.state?.branch, "devel");
  assert.equal(result.state?.files.length, 2);

  const diff = await handleGitRequest(repo, {
    action: "diff",
    path: "a.txt",
    staged: false,
  });
  assert.equal(diff.ok, true);
  assert.ok((diff.diff?.hunks.length ?? 0) >= 1);
  const hunk = diff.diff!.hunks[0];
  result = await handleGitRequest(repo, {
    action: "stageHunk",
    path: hunk.path,
    patch: hunk.patch,
  });
  assert.equal(result.ok, true, result.message);
  result = await handleGitRequest(repo, { action: "commit", message: "" });
  assert.equal(result.ok, false);
  result = await handleGitRequest(repo, {
    action: "commit",
    message: "partial change",
  });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.state?.ahead, 1);
  assert.equal(result.state?.history[0].subject, "partial change");

  result = await handleGitRequest(repo, { action: "push" });
  assert.equal(result.ok, false);
  assert.match(result.message ?? "", /Protected branch/);
  result = await handleGitRequest(repo, {
    action: "push",
    confirmProtected: true,
  });
  assert.equal(result.ok, true, result.message);
  result = await handleGitRequest(repo, { action: "fetch" });
  assert.equal(result.ok, true, result.message);
  result = await handleGitRequest(repo, { action: "pull" });
  assert.equal(result.ok, true, result.message);

  git(repo, "config", "--add", "akho.protectedBranch", "release/*");
  result = await handleGitRequest(repo, {
    action: "switchBranch",
    name: "release/candidate",
    create: true,
  });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.state?.protectedBranch, true);
  result = await handleGitRequest(repo, { action: "push" });
  assert.equal(result.ok, false);
  assert.match(result.message ?? "", /Protected branch release\/candidate/);
  result = await handleGitRequest(repo, {
    action: "push",
    confirmProtected: true,
  });
  assert.equal(result.ok, true, result.message);

  result = await handleGitRequest(repo, {
    action: "switchBranch",
    name: "feat/test",
    create: true,
  });
  assert.equal(result.ok, true, result.message);
  result = await handleGitRequest(repo, {
    action: "stashPush",
    message: "wip",
  });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.state?.stashes.length, 1);
  assert.equal(result.state?.files.length, 0);
  result = await handleGitRequest(repo, {
    action: "stashPop",
    index: 0,
    confirm: true,
  });
  assert.equal(result.ok, true, result.message);
  assert.ok((result.state?.files.length ?? 0) >= 1);

  result = await handleGitRequest(repo, {
    action: "discard",
    path: "a.txt",
    confirm: false,
  });
  assert.equal(result.ok, false);
  result = await handleGitRequest(repo, {
    action: "deleteUntracked",
    path: "loose.txt",
    confirm: true,
  });
  assert.equal(result.ok, true, result.message);
});

test(
  "diff and untracked deletion reject symlinks resolving outside the workspace",
  {
    skip: process.platform === "win32",
  },
  async () => {
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    const externalFile = join(outside, "secret.txt");
    writeFileSync(externalFile, "must remain untouched\n");
    const link = join(repo, "outside-link");
    symlinkSync(outside, link, "dir");

    const diff = await handleGitRequest(repo, {
      action: "diff",
      path: "outside-link/secret.txt",
      staged: false,
    });
    assert.equal(diff.ok, false);
    assert.match(diff.message ?? "", /outside every registered root/);

    const deletion = await handleGitRequest(repo, {
      action: "deleteUntracked",
      path: "outside-link",
      confirm: true,
    });
    assert.equal(deletion.ok, false);
    assert.equal(readFileSync(externalFile, "utf8"), "must remain untouched\n");
    rmSync(link, { force: true });
  },
);

test("unstage removes a staged new file from an unborn index without deleting it", async () => {
  const unborn = join(root, "unborn");
  mkdirSync(unborn, { recursive: true });
  execFileSync("git", ["init", "-b", "devel", unborn]);
  const file = join(unborn, "new.txt");
  writeFileSync(file, "keep this worktree file\n");
  execFileSync("git", ["add", "--", "new.txt"], { cwd: unborn });

  const result = await handleGitRequest(unborn, {
    action: "unstage",
    path: "new.txt",
  });

  assert.equal(result.ok, true, result.message);
  assert.equal(readFileSync(file, "utf8"), "keep this worktree file\n");
  assert.equal(
    git(unborn, "status", "--porcelain", "--", "new.txt").trim(),
    "?? new.txt",
  );
});

test("no repo state is explicit", async () => {
  const plain = join(root, "plain");
  execFileSync("mkdir", ["-p", plain]);
  const result = await handleGitRequest(plain, { action: "state" });
  assert.equal(result.state?.isRepo, false);
});
