import assert from "node:assert/strict";
import { test } from "node:test";
import { gitBadgeCount, groupGitChanges } from "./gitPanel.ts";

test("groups staged changes untracked conflicts", () => {
  const groups = groupGitChanges([
    { path: "a", index: "M", worktree: "M" },
    { path: "b", index: "?", worktree: "?" },
    { path: "c", index: "U", worktree: "U" },
    { path: "d", index: " ", worktree: "D" },
  ]);
  assert.deepEqual(
    groups.staged.map((f) => f.path),
    ["a"],
  );
  assert.deepEqual(
    groups.changes.map((f) => f.path),
    ["a", "d"],
  );
  assert.deepEqual(
    groups.untracked.map((f) => f.path),
    ["b"],
  );
  assert.deepEqual(
    groups.conflicts.map((f) => f.path),
    ["c"],
  );
  assert.equal(gitBadgeCount(undefined), 0);
});
