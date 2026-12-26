import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { verifyDeterministically } from "@continuedev/shared/subagents/verification";
import type { WorkerDiffSummary } from "@continuedev/shared/subagents/workerResult";

import type { WriteWorktree } from "./worktree";

import {
  __resetWriteLifecycleForTests,
  abandonPendingDiff,
  applyPendingDiff,
  assertNoSymlinkComponents,
  applyWorktreeDiff,
  claimWriteSlot,
  cleanupStaleWorktrees,
  createWriteWorktree,
  diffSummary,
  pendingDiffCount,
  recoverPendingDiffs,
  registerPendingDiff,
  resolveContainedPath,
  rejectPendingDiff,
  releaseWriteSlot,
  removeWorktree,
  setWriteRunState,
  activeWriteSlotCount,
  pendingOverlapFiles,
  setMaxWriteSlots,
  validateWorktreeOwnership,
} from "./worktree";
import {
  createWriteWorkerToolExecutor,
  resolveInWorktree,
  runAllowlistedTest,
} from "./writeToolExecutor";

/** Verification evidence bound to the exact diff, issue #26. */
async function verified(
  runId: string,
  record: WriteWorktree,
  diff: WorkerDiffSummary,
) {
  const report = await verifyDeterministically({
    runId,
    attempt: record.attempt ?? 1,
    revision: record.baseCommit,
    cwd: record.worktreeDir,
    diffContentHash: diff.contentHash,
    claim: { completed: true, summary: "done" },
    diff: {
      expected: true,
      changedFiles: diff.files.map((file) => file.path),
      allowedScope: [],
    },
  });
  return {
    outcome: report.outcome,
    checks: report.checks,
    diffContentHash: diff.contentHash,
  };
}

let tmp: string;
let repo: string;
let root: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "phase-b-"));
  repo = path.join(tmp, "repo");
  root = path.join(tmp, "worktrees");
  fs.mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  fs.writeFileSync(path.join(repo, "a.txt"), "alpha\n");
  fs.writeFileSync(path.join(repo, "del.txt"), "gone\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("write worktree", () => {
  test("refuses dirty main tree", async () => {
    fs.writeFileSync(path.join(repo, "a.txt"), "dirty\n");
    await expect(createWriteWorktree(repo, root)).rejects.toThrow(/dirty/);
  });

  test("diff covers modified, untracked, binary, deleted; main untouched; apply verifies", async () => {
    const record = await createWriteWorktree(repo, root);
    const exec = createWriteWorkerToolExecutor(record.worktreeDir);
    const signal = new AbortController().signal;
    await exec(
      "edit_file",
      { filepath: "a.txt", oldText: "alpha", newText: "beta" },
      signal,
    );
    await exec("write_file", { filepath: "new.txt", content: "new\n" }, signal);
    await exec("delete_file", { filepath: "del.txt" }, signal);
    fs.writeFileSync(
      path.join(record.worktreeDir, "bin.dat"),
      Buffer.from([0, 1, 2]),
    );
    const diff = await diffSummary(record);
    const byPath = Object.fromEntries(diff.files.map((f) => [f.path, f]));
    expect(byPath["a.txt"].status).toContain("M");
    expect(byPath["new.txt"]).toBeDefined();
    expect(byPath["bin.dat"].binary).toBe(true);
    expect(byPath["del.txt"].status).toContain("D");
    // Main untouched before human apply.
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("alpha\n");
    expect(fs.existsSync(path.join(repo, "new.txt"))).toBe(false);
    const { appliedFiles } = await applyWorktreeDiff(record, diff);
    expect(appliedFiles).toContain("new.txt");
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("beta\n");
    expect(fs.existsSync(path.join(repo, "del.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(repo, "bin.dat"))).toEqual(
      Buffer.from([0, 1, 2]),
    );
    expect(fs.existsSync(record.worktreeDir)).toBe(false);
  });

  test("reject discards worktree, main unchanged", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "x.txt"), "x");
    const diff = await diffSummary(record);
    registerPendingDiff("run-reject", { record, diff });
    expect(pendingDiffCount()).toBe(1);
    const result = await rejectPendingDiff("run-reject");
    expect(result.rejected).toBe(true);
    expect(fs.existsSync(record.worktreeDir)).toBe(false);
    expect(fs.existsSync(path.join(repo, "x.txt"))).toBe(false);
  });

  test("apply conflicts when main moved", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "x.txt"), "x");
    const diff = await diffSummary(record);
    fs.writeFileSync(path.join(repo, "b.txt"), "b");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "move");
    await expect(applyWorktreeDiff(record, diff)).rejects.toThrow(/main moved/);
    await removeWorktree(record);
  });

  test("apply conflicts on overlapping dirty main file", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "a.txt"), "worker\n");
    const diff = await diffSummary(record);
    fs.writeFileSync(path.join(repo, "a.txt"), "local\n");
    await expect(applyWorktreeDiff(record, diff)).rejects.toThrow(
      /local changes/,
    );
    await removeWorktree(record);
  });

  test("pending apply through registry, exactly one writer slot", async () => {
    expect(claimWriteSlot("run-1")).toBe(true);
    expect(claimWriteSlot("run-2")).toBe(false);
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "y.txt"), "y");
    const diff1 = await diffSummary(record);
    registerPendingDiff("run-1", {
      record,
      diff: diff1,
      verification: await verified("run-1", record, diff1),
    });
    const result = await applyPendingDiff("run-1");
    expect(result.applied).toBe(true);
    expect(fs.existsSync(path.join(repo, "y.txt"))).toBe(true);
    expect(claimWriteSlot("run-2")).toBe(true);
    releaseWriteSlot("run-2");
  });

  test("stale cleanup removes only expired terminal states", async () => {
    const record = await createWriteWorktree(repo, root);
    // Running or unresolved work is never auto-deleted, however old.
    expect(await cleanupStaleWorktrees(root, 1000, Date.now() + 100000)).toBe(
      0,
    );
    expect(fs.existsSync(record.worktreeDir)).toBe(true);
    setWriteRunState(record, "abandoned");
    expect(await cleanupStaleWorktrees(root, 1000, Date.now())).toBe(0);
    expect(await cleanupStaleWorktrees(root, 1000, Date.now() + 100000)).toBe(
      1,
    );
    expect(fs.existsSync(record.worktreeDir)).toBe(false);
  });
});

describe("write executor containment", () => {
  test("rejects windows, UNC, absolute, traversal, symlink escape", async () => {
    const record = await createWriteWorktree(repo, root);
    const exec = createWriteWorkerToolExecutor(record.worktreeDir);
    const signal = new AbortController().signal;
    for (const bad of [
      "C:\\Users\\secret.txt",
      "\\\\server\\share\\secret.txt",
      "/etc/passwd",
      "../outside.txt",
      "~/secret.txt",
    ]) {
      const out = await exec(
        "write_file",
        { filepath: bad, content: "x" },
        signal,
      );
      expect(out).toContain("Blocked");
      expect(resolveInWorktree(record.worktreeDir, bad)).toBeUndefined();
    }
    fs.symlinkSync(tmp, path.join(record.worktreeDir, "escape"));
    expect(
      resolveInWorktree(record.worktreeDir, "escape/evil.txt"),
    ).toBeUndefined();
    const out = await exec(
      "write_file",
      { filepath: "escape/evil.txt", content: "x" },
      signal,
    );
    expect(out).toContain("Blocked");
    expect(fs.existsSync(path.join(tmp, "evil.txt"))).toBe(false);
    await removeWorktree(record);
  });

  test("unknown tools and non-allowlisted test commands blocked", async () => {
    const record = await createWriteWorktree(repo, root);
    const exec = createWriteWorkerToolExecutor(record.worktreeDir);
    const signal = new AbortController().signal;
    expect(await exec("run_terminal_command", {}, signal)).toContain("Blocked");
    expect(
      await exec("run_tests", { commandId: "rm -rf /" }, signal),
    ).toContain("Blocked");
    await removeWorktree(record);
  });

  test("allowlisted test runs, abort kills long test", async () => {
    const ok = await runAllowlistedTest(
      repo,
      "quick",
      new AbortController().signal,
      { quick: [process.execPath, "-e", "console.log('hi')"] },
    );
    expect(ok).toContain("passed");
    const controller = new AbortController();
    const pending = runAllowlistedTest(repo, "slow", controller.signal, {
      slow: [process.execPath, "-e", "setTimeout(()=>{},30000)"],
    });
    setTimeout(() => controller.abort(), 100);
    const out = await pending;
    expect(out).toContain("failed");
  });
});

describe("review fixes: transactional and symlink-safe apply", () => {
  test("mid-apply failure rolls back every file, pending diff preserved, retry succeeds", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "a.txt"), "beta\n");
    fs.writeFileSync(path.join(record.worktreeDir, "new.txt"), "new\n");
    fs.rmSync(path.join(record.worktreeDir, "del.txt"));
    const diff = await diffSummary(record);
    await expect(
      applyWorktreeDiff(record, diff, {
        beforeApplyChange: (index) => {
          if (index === 1) {
            throw new Error("injected mid-apply failure");
          }
        },
      }),
    ).rejects.toThrow(/restored unchanged/);
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("alpha\n");
    expect(fs.existsSync(path.join(repo, "new.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(repo, "del.txt"), "utf8")).toBe("gone\n");
    expect(fs.existsSync(record.worktreeDir)).toBe(true);
    const retry = await applyWorktreeDiff(record, diff);
    expect(retry.appliedFiles.length).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("beta\n");
    expect(fs.existsSync(path.join(repo, "del.txt"))).toBe(false);
  });

  test("destination symlink is replaced, never written through", async () => {
    const outside = path.join(tmp, "outside.txt");
    fs.writeFileSync(outside, "outside\n");
    fs.symlinkSync(outside, path.join(repo, "dest.txt"));
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "symlink dest");
    const record = await createWriteWorktree(repo, root);
    fs.rmSync(path.join(record.worktreeDir, "dest.txt"));
    fs.writeFileSync(path.join(record.worktreeDir, "dest.txt"), "worker\n");
    const diff = await diffSummary(record);
    await applyWorktreeDiff(record, diff);
    expect(fs.readFileSync(outside, "utf8")).toBe("outside\n");
    expect(fs.lstatSync(path.join(repo, "dest.txt")).isSymbolicLink()).toBe(
      false,
    );
    expect(fs.readFileSync(path.join(repo, "dest.txt"), "utf8")).toBe(
      "worker\n",
    );
  });

  test("symlinked parent, traversal, and malicious rename are rejected", async () => {
    const outsideDir = path.join(tmp, "outside-dir");
    fs.mkdirSync(outsideDir);
    fs.symlinkSync(outsideDir, path.join(repo, "sub"));
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "symlink parent");
    const record = await createWriteWorktree(repo, root);
    fs.rmSync(path.join(record.worktreeDir, "sub"));
    fs.mkdirSync(path.join(record.worktreeDir, "sub"));
    fs.writeFileSync(path.join(record.worktreeDir, "sub", "evil.txt"), "x");
    const base = record.baseCommit;
    await expect(
      applyWorktreeDiff(record, {
        baseCommit: base,
        patchPreview: "",
        files: [{ path: "sub/evil.txt", status: "A" }],
      }),
    ).rejects.toThrow(/symlink/);
    expect(fs.existsSync(path.join(outsideDir, "evil.txt"))).toBe(false);
    await expect(
      applyWorktreeDiff(record, {
        baseCommit: base,
        patchPreview: "",
        files: [{ path: "../evil.txt", status: "A" }],
      }),
    ).rejects.toThrow(/unsafe path/);
    await expect(
      applyWorktreeDiff(record, {
        baseCommit: base,
        patchPreview: "",
        files: [
          { path: "a.txt", status: "R", renamedFrom: "../../etc/passwd" },
        ],
      }),
    ).rejects.toThrow(/unsafe path/);
    expect(fs.existsSync(path.join(tmp, "evil.txt"))).toBe(false);
    await removeWorktree(record);
  });

  test("concurrent edit and HEAD change after preflight abort apply", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "a.txt"), "worker\n");
    const diff = await diffSummary(record);
    await expect(
      applyWorktreeDiff(record, diff, {
        afterPreflight: () => {
          fs.writeFileSync(path.join(repo, "a.txt"), "concurrent\n");
        },
      }),
    ).rejects.toThrow(/local changes/);
    git(repo, "checkout", "--", "a.txt");
    await expect(
      applyWorktreeDiff(record, diff, {
        afterPreflight: () => {
          fs.writeFileSync(path.join(repo, "b.txt"), "b");
          git(repo, "add", ".");
          git(repo, "commit", "-qm", "move during apply");
        },
      }),
    ).rejects.toThrow(/main moved/);
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("alpha\n");
    await removeWorktree(record);
  });

  test("rename, binary, and unusual filenames round-trip through diff and apply", async () => {
    const record = await createWriteWorktree(repo, root);
    git(record.worktreeDir, "mv", "a.txt", "renamed file.txt");
    fs.writeFileSync(
      path.join(record.worktreeDir, "bin.dat"),
      Buffer.from([0, 9, 8]),
    );
    const diff = await diffSummary(record);
    const renamed = diff.files.find((f) => f.path === "renamed file.txt");
    expect(renamed?.renamedFrom).toBe("a.txt");
    await applyWorktreeDiff(record, diff);
    expect(fs.existsSync(path.join(repo, "a.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(repo, "renamed file.txt"), "utf8")).toBe(
      "alpha\n",
    );
    expect(fs.readFileSync(path.join(repo, "bin.dat"))).toEqual(
      Buffer.from([0, 9, 8]),
    );
  });
});

describe("review fixes: lifecycle across restarts", () => {
  test("pending approval survives restart, blocks second writer, applies after recovery", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "y.txt"), "y");
    const diffrun_restart = await diffSummary(record);
    registerPendingDiff("run-restart", {
      record,
      diff: diffrun_restart,
      verification: await verified("run-restart", record, diffrun_restart),
    });
    __resetWriteLifecycleForTests();
    expect(recoverPendingDiffs(root)).toBe(1);
    expect(claimWriteSlot("run-other")).toBe(false);
    // Cleanup must never delete an unresolved approval, however old.
    expect(await cleanupStaleWorktrees(root, 1000, Date.now() + 10000000)).toBe(
      0,
    );
    expect(fs.existsSync(record.worktreeDir)).toBe(true);
    const result = await applyPendingDiff("run-restart", root);
    expect(result.applied).toBe(true);
    expect(fs.existsSync(path.join(repo, "y.txt"))).toBe(true);
    expect(claimWriteSlot("run-other")).toBe(true);
    releaseWriteSlot("run-other");
  });

  test("restart during execution marks interrupted, abandon releases slot", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "partial.txt"), "p");
    setWriteRunState(record, "running", { runId: "run-interrupted" });
    __resetWriteLifecycleForTests();
    expect(recoverPendingDiffs(root)).toBe(1);
    const marker = JSON.parse(fs.readFileSync(record.markerFile, "utf8"));
    expect(marker.state).toBe("interrupted");
    expect(claimWriteSlot("run-other")).toBe(false);
    const result = await abandonPendingDiff("run-interrupted", root);
    expect(result.abandoned).toBe(true);
    expect(fs.existsSync(record.worktreeDir)).toBe(false);
    expect(claimWriteSlot("run-other")).toBe(true);
    releaseWriteSlot("run-other");
  });

  test("failed apply keeps pending diff recoverable for reject", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "z.txt"), "z");
    const diffrun_failed_apply = await diffSummary(record);
    registerPendingDiff("run-failed-apply", {
      record,
      diff: diffrun_failed_apply,
      verification: await verified(
        "run-failed-apply",
        record,
        diffrun_failed_apply,
      ),
    });
    fs.writeFileSync(path.join(repo, "b.txt"), "b");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "move");
    const failed = await applyPendingDiff("run-failed-apply", root);
    expect(failed.applied).toBe(false);
    expect(fs.existsSync(record.worktreeDir)).toBe(true);
    __resetWriteLifecycleForTests();
    expect(recoverPendingDiffs(root)).toBe(1);
    const rejected = await rejectPendingDiff("run-failed-apply", root);
    expect(rejected.rejected).toBe(true);
    expect(fs.existsSync(path.join(repo, "z.txt"))).toBe(false);
  });
});

describe("review fixes: evidence containment and test execution policy", () => {
  test("evidence resolver rejects traversal, absolute, and symlink escape", async () => {
    const record = await createWriteWorktree(repo, root);
    const outside = path.join(tmp, "secret.txt");
    fs.writeFileSync(outside, "secret");
    fs.symlinkSync(outside, path.join(record.worktreeDir, "link.txt"));
    expect(
      resolveContainedPath(record.worktreeDir, "../secret.txt"),
    ).toBeUndefined();
    expect(
      resolveContainedPath(record.worktreeDir, "/etc/passwd"),
    ).toBeUndefined();
    expect(
      resolveContainedPath(record.worktreeDir, "link.txt"),
    ).toBeUndefined();
    expect(() =>
      assertNoSymlinkComponents(
        record.worktreeDir,
        path.join(record.worktreeDir, "link.txt"),
      ),
    ).toThrow(/symlink/);
    expect(resolveContainedPath(record.worktreeDir, "a.txt")).toBeDefined();
    await removeWorktree(record);
  });

  test("run_tests blocked without explicit approval, runs with it", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(
      path.join(record.worktreeDir, "package.json"),
      JSON.stringify({
        scripts: { test: "node -e \"console.log('tests ok')\"" },
      }),
    );
    const signal = new AbortController().signal;
    const blocked = await createWriteWorkerToolExecutor(record.worktreeDir)(
      "run_tests",
      { commandId: "npm-test" },
      signal,
    );
    expect(blocked).toContain("Blocked");
    expect(blocked).toContain("not sandboxed");
    const allowed = await createWriteWorkerToolExecutor(record.worktreeDir, {
      allowTestExecution: true,
    })("run_tests", { commandId: "npm-test" }, signal);
    expect(allowed).toContain("passed");
    await removeWorktree(record);
  });

  test("cancel and timeout kill the whole process tree", async () => {
    const script = path.join(tmp, "spawn-tree.js");
    const pidFile = path.join(tmp, "pids.json");
    fs.writeFileSync(
      script,
      [
        'const { spawn } = require("node:child_process");',
        'const fs = require("node:fs");',
        'const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"]);',
        `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, child.pid]));`,
        "setInterval(()=>{},1000);",
      ].join("\n"),
    );
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const waitForPids = async () => {
      for (let i = 0; i < 100; i++) {
        if (fs.existsSync(pidFile)) {
          return JSON.parse(fs.readFileSync(pidFile, "utf8")) as number[];
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error("pid file never appeared");
    };
    const waitDead = async (pids: number[]) => {
      for (let i = 0; i < 100; i++) {
        if (pids.every((pid) => !alive(pid))) {
          return true;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      return false;
    };
    // Cancellation.
    const controller = new AbortController();
    const pendingRun = runAllowlistedTest(repo, "tree", controller.signal, {
      tree: [process.execPath, script],
    });
    const pids = await waitForPids();
    controller.abort();
    expect(await pendingRun).toContain("cancelled");
    expect(await waitDead(pids)).toBe(true);
    // Timeout.
    fs.rmSync(pidFile, { force: true });
    const timedOut = runAllowlistedTest(
      repo,
      "tree",
      new AbortController().signal,
      { tree: [process.execPath, script] },
      600,
    );
    const pids2 = await waitForPids();
    expect(await timedOut).toContain("timed out");
    expect(await waitDead(pids2)).toBe(true);
  });
});

describe("second review: crash-safe apply and recovery", () => {
  test("crash after first mutation recovers originals, then retry applies", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "a.txt"), "beta\n");
    fs.writeFileSync(path.join(record.worktreeDir, "new.txt"), "new\n");
    const diff = await diffSummary(record);
    registerPendingDiff("run-crash", {
      record,
      diff,
      verification: await verified("run-crash", record, diff),
    });
    const crash = Object.assign(new Error("simulated process death"), {
      simulateCrash: true,
    });
    await expect(
      applyWorktreeDiff(record, diff, {
        afterApplyChange: (index) => {
          if (index === 0) {
            throw crash;
          }
        },
      }),
    ).rejects.toThrow(/process death/);
    // Partially mutated main tree, marker still applying: not pending.
    const marker = JSON.parse(fs.readFileSync(record.markerFile, "utf8"));
    expect(marker.state).toBe("applying");
    expect(marker.applyTransaction.phase).toBe("prepared");
    __resetWriteLifecycleForTests();
    expect(recoverPendingDiffs(root)).toBe(1);
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("alpha\n");
    expect(fs.existsSync(path.join(repo, "new.txt"))).toBe(false);
    const recovered = JSON.parse(fs.readFileSync(record.markerFile, "utf8"));
    expect(recovered.state).toBe("pending_approval");
    expect(claimWriteSlot("run-other")).toBe(false);
    const retry = await applyPendingDiff("run-crash", root);
    expect(retry.applied).toBe(true);
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("beta\n");
    expect(fs.existsSync(path.join(repo, "new.txt"))).toBe(true);
    expect(claimWriteSlot("run-other")).toBe(true);
    releaseWriteSlot("run-other");
  });

  test("marker failure after verified apply reports applied with cleanup warning", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "a.txt"), "beta\n");
    const diffrun_cleanup_marker = await diffSummary(record);
    registerPendingDiff("run-cleanup-marker", {
      record,
      diff: diffrun_cleanup_marker,
      verification: await verified(
        "run-cleanup-marker",
        record,
        diffrun_cleanup_marker,
      ),
    });
    const result = await applyPendingDiff("run-cleanup-marker", root, {
      failCleanupStep: "marker",
    });
    expect(result.applied).toBe(true);
    expect(result.cleanupWarning).toContain("cleanup warning");
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("beta\n");
    expect(claimWriteSlot("run-next")).toBe(true);
    releaseWriteSlot("run-next");
    // Restart recovery completes the applied transaction from the
    // durable phase record instead of rolling it back or pending it.
    __resetWriteLifecycleForTests();
    recoverPendingDiffs(root);
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("beta\n");
    expect(pendingDiffCount()).toBe(0);
    const marker = JSON.parse(fs.readFileSync(record.markerFile, "utf8"));
    expect(marker.state).toBe("applied");
  });

  test("worktree removal failure after verified apply reports applied", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "a.txt"), "beta\n");
    const diffrun_cleanup_worktree = await diffSummary(record);
    registerPendingDiff("run-cleanup-worktree", {
      record,
      diff: diffrun_cleanup_worktree,
      verification: await verified(
        "run-cleanup-worktree",
        record,
        diffrun_cleanup_worktree,
      ),
    });
    const result = await applyPendingDiff("run-cleanup-worktree", root, {
      failCleanupStep: "worktree",
    });
    expect(result.applied).toBe(true);
    expect(result.cleanupWarning).toContain("worktree cleanup failed");
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("beta\n");
    const marker = JSON.parse(fs.readFileSync(record.markerFile, "utf8"));
    expect(marker.state).toBe("applied");
    await removeWorktree(record, { keepMarker: true });
  });

  test("interrupted run reconstructs diff, abandon frees slot for new writer", async () => {
    const { listRecoveredWriteRuns } = await import("./worktree");
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "partial.txt"), "p");
    setWriteRunState(record, "running", {
      runId: "run-dead",
      title: "Partial task",
    });
    __resetWriteLifecycleForTests();
    const runs = await listRecoveredWriteRuns(root);
    expect(runs).toHaveLength(1);
    expect(runs[0].state).toBe("interrupted");
    expect(runs[0].title).toBe("Partial task");
    expect(runs[0].diff?.files.map((f) => f.path)).toContain("partial.txt");
    expect(claimWriteSlot("run-new")).toBe(false);
    const abandoned = await abandonPendingDiff("run-dead", root);
    expect(abandoned.abandoned).toBe(true);
    expect(claimWriteSlot("run-new")).toBe(true);
    releaseWriteSlot("run-new");
  });

  test("ignored files appear in diff and apply; .git paths blocked", async () => {
    fs.writeFileSync(path.join(repo, ".gitignore"), "*.log\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "ignore logs");
    const record = await createWriteWorktree(repo, root);
    const exec = createWriteWorkerToolExecutor(record.worktreeDir);
    const signal = new AbortController().signal;
    await exec(
      "write_file",
      { filepath: "debug.log", content: "log line\n" },
      signal,
    );
    const diff = await diffSummary(record);
    expect(diff.files.map((f) => f.path)).toContain("debug.log");
    await applyWorktreeDiff(record, diff);
    expect(fs.readFileSync(path.join(repo, "debug.log"), "utf8")).toBe(
      "log line\n",
    );
    const record2 = await createWriteWorktree(repo, root);
    const exec2 = createWriteWorkerToolExecutor(record2.worktreeDir);
    for (const tool of ["write_file", "read_file", "delete_file"]) {
      const out = await exec2(
        tool,
        { filepath: ".git/config", content: "evil" },
        signal,
      );
      expect(out).toContain("Blocked");
    }
    expect(
      resolveContainedPath(record2.worktreeDir, ".git/config"),
    ).toBeUndefined();
    await removeWorktree(record2);
  });

  test("marker creation failure leaves no orphaned worktree", async () => {
    fs.mkdirSync(path.join(root, "run-marker-fail.json"), {
      recursive: true,
    });
    await expect(
      createWriteWorktree(repo, root, "run-marker-fail"),
    ).rejects.toThrow();
    expect(fs.existsSync(path.join(root, "run-marker-fail"))).toBe(false);
  });

  test("register persistence failure keeps pending entry and worktree", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "keep.txt"), "k");
    const diff = await diffSummary(record);
    fs.rmSync(record.markerFile);
    fs.mkdirSync(record.markerFile);
    expect(() => registerPendingDiff("run-keep", { record, diff })).toThrow();
    expect(pendingDiffCount()).toBeGreaterThan(0);
    expect(fs.existsSync(record.worktreeDir)).toBe(true);
    const abandoned = await abandonPendingDiff("run-keep", root);
    expect(abandoned.abandoned).toBe(true);
    expect(fs.existsSync(record.worktreeDir)).toBe(false);
  });
});

describe("Phase C parallel writers and 444 residual", () => {
  test("slot cap defaults to one, Phase C cap allows two and refuses third", () => {
    __resetWriteLifecycleForTests();
    expect(claimWriteSlot("a")).toBe(true);
    expect(claimWriteSlot("b")).toBe(false);
    releaseWriteSlot("a");
    setMaxWriteSlots(2);
    expect(claimWriteSlot("a")).toBe(true);
    expect(claimWriteSlot("b")).toBe(true);
    expect(claimWriteSlot("c")).toBe(false);
    expect(activeWriteSlotCount()).toBe(2);
    releaseWriteSlot("a");
    expect(claimWriteSlot("c")).toBe(true);
    __resetWriteLifecycleForTests();
  });

  test("two worktrees coexist, overlap detected, serialized apply, second overlapping apply refused", async () => {
    __resetWriteLifecycleForTests();
    setMaxWriteSlots(2);
    const r1 = await createWriteWorktree(repo, root);
    const r2 = await createWriteWorktree(repo, root);
    expect(claimWriteSlot(r1.id)).toBe(true);
    expect(claimWriteSlot(r2.id)).toBe(true);
    fs.writeFileSync(path.join(r1.worktreeDir, "a.txt"), "one\n");
    fs.writeFileSync(path.join(r2.worktreeDir, "a.txt"), "two\n");
    const d1 = await diffSummary(r1);
    const d2 = await diffSummary(r2);
    registerPendingDiff("run-1", {
      record: r1,
      diff: d1,
      verification: await verified("run-1", r1, d1),
    });
    registerPendingDiff("run-2", {
      record: r2,
      diff: d2,
      verification: await verified("run-2", r2, d2),
    });
    expect(pendingOverlapFiles("run-1")).toEqual(["a.txt"]);
    const first = await applyPendingDiff("run-1", root);
    expect(first.applied).toBe(true);
    expect(first.overlapFiles).toEqual(["a.txt"]);
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("one\n");
    const second = await applyPendingDiff("run-2", root);
    expect(second.applied).toBe(false);
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("one\n");
    const abandoned = await abandonPendingDiff("run-2", root);
    expect(abandoned.abandoned).toBe(true);
    __resetWriteLifecycleForTests();
  });

  test("ownership validation refuses marker claiming an outside path", async () => {
    const record = await createWriteWorktree(repo, root);
    expect(validateWorktreeOwnership(record, root)).toBe(true);
    const forged = { ...record, worktreeDir: repo };
    expect(validateWorktreeOwnership(forged, root)).toBe(false);
    await expect(removeWorktree(forged, { root })).rejects.toThrow(/ownership/);
    expect(fs.existsSync(repo)).toBe(true);
    await removeWorktree(record, { root });
  });
});

describe("writer slot session scope (review fix 7)", () => {
  test("two sessions with different limits do not change each other", () => {
    __resetWriteLifecycleForTests();
    setMaxWriteSlots(1, "session-a");
    setMaxWriteSlots(2, "session-b");
    expect(claimWriteSlot("a1", "session-a")).toBe(true);
    expect(claimWriteSlot("a2", "session-a")).toBe(false);
    expect(claimWriteSlot("b1", "session-b")).toBe(true);
    expect(claimWriteSlot("b2", "session-b")).toBe(true);
    expect(claimWriteSlot("b3", "session-b")).toBe(false);
    // Process-wide hard maximum of 3 across sessions.
    expect(activeWriteSlotCount()).toBe(3);
    expect(activeWriteSlotCount("session-a")).toBe(1);
    expect(activeWriteSlotCount("session-b")).toBe(2);
    // Release after completion or cancellation frees the scope.
    releaseWriteSlot("a1");
    expect(claimWriteSlot("a2", "session-a")).toBe(true);
    __resetWriteLifecycleForTests();
  });

  test("concurrent slot acquisition never exceeds scope cap", async () => {
    __resetWriteLifecycleForTests();
    setMaxWriteSlots(2, "session-x");
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        Promise.resolve().then(() => claimWriteSlot(`r${i}`, "session-x")),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(2);
    __resetWriteLifecycleForTests();
  });

  test("Phase B default scope remains exactly one writer", () => {
    __resetWriteLifecycleForTests();
    expect(claimWriteSlot("only")).toBe(true);
    expect(claimWriteSlot("second")).toBe(false);
    releaseWriteSlot("only");
    expect(claimWriteSlot("second")).toBe(true);
    __resetWriteLifecycleForTests();
  });
});

describe("issue 24 write isolation and Apply safety", () => {
  test("ownership identity is unique and repository identity is rechecked", async () => {
    const record = await createWriteWorktree(repo, root, "run24-id", {
      runId: "run-24",
      workerId: "w1",
      attempt: 2,
    });
    expect(record.workerId).toBe("w1");
    expect(record.attempt).toBe(2);
    expect(record.managedRoot).toBe(fs.realpathSync(root));
    expect(record.repoCommonDir).toBeTruthy();
    await expect(createWriteWorktree(repo, root, "run24-id")).rejects.toThrow(
      /already exists/,
    );
    await expect(createWriteWorktree(repo, root, "../escape")).rejects.toThrow(
      /invalid worktree id/,
    );
    await expect(
      createWriteWorktree(repo, path.join(repo, "inside")),
    ).rejects.toThrow(/outside the repository/);
    const forged = { ...record, repoCommonDir: tmp };
    await expect(diffSummary(forged)).rejects.toThrow(/repository identity/);
    await removeWorktree(record, { root });
  });

  test("windows colon, reserved, and trailing shapes are rejected", async () => {
    const record = await createWriteWorktree(repo, root);
    for (const bad of [
      "a.txt:stream",
      "C:relative.txt",
      "CON.txt",
      "dir/NUL",
      "trailing. /x.txt",
      "file://server/share/x.txt",
    ]) {
      expect(resolveContainedPath(record.worktreeDir, bad)).toBeUndefined();
    }
    await removeWorktree(record, { root });
  });

  test("worker tools never follow a symlink component", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.symlinkSync("a.txt", path.join(record.worktreeDir, "link.txt"));
    fs.mkdirSync(path.join(record.worktreeDir, "real"));
    fs.symlinkSync("real", path.join(record.worktreeDir, "linkdir"));
    const exec = createWriteWorkerToolExecutor(record.worktreeDir);
    const signal = new AbortController().signal;
    expect(
      await exec(
        "write_file",
        { filepath: "link.txt", content: "evil\n" },
        signal,
      ),
    ).toContain("Blocked");
    expect(
      await exec(
        "write_file",
        { filepath: "linkdir/evil.txt", content: "evil\n" },
        signal,
      ),
    ).toContain("Blocked");
    expect(
      fs.readFileSync(path.join(record.worktreeDir, "a.txt"), "utf8"),
    ).toBe("alpha\n");
    expect(
      fs.existsSync(path.join(record.worktreeDir, "real", "evil.txt")),
    ).toBe(false);
    await removeWorktree(record, { root });
  });

  test("apply refuses a diff changed after review and preserves pending", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "a.txt"), "reviewed\n");
    const diff = await diffSummary(record);
    expect(diff.contentHash).toBeTruthy();
    registerPendingDiff("run-stale", {
      record,
      diff,
      verification: await verified("run-stale", record, diff),
    });
    fs.writeFileSync(path.join(record.worktreeDir, "a.txt"), "unreviewed\n");
    fs.writeFileSync(path.join(record.worktreeDir, "extra.txt"), "extra\n");
    const outcomes: string[] = [];
    const result = await applyPendingDiff("run-stale", root, {
      journal: {
        recordWorkspaceState: (input) =>
          outcomes.push(`workspace:${input.pendingApproval}`),
        recordApplyOutcome: (input) => outcomes.push(input.outcome),
      },
    });
    expect(result.applied).toBe(false);
    expect(result.error).toContain("changed after review");
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("alpha\n");
    expect(fs.existsSync(path.join(repo, "extra.txt"))).toBe(false);
    expect(fs.existsSync(record.worktreeDir)).toBe(true);
    expect(outcomes).toEqual(["conflict", "workspace:true"]);
    const rejected = await rejectPendingDiff("run-stale", root, {
      recordWorkspaceState: (input) =>
        outcomes.push(`workspace:${input.pendingApproval}`),
      recordApplyOutcome: (input) => outcomes.push(input.outcome),
    });
    expect(rejected.rejected).toBe(true);
    expect(outcomes).toContain("rejected");
  });

  test("empty diff and source symlink apply are refused", async () => {
    const record = await createWriteWorktree(repo, root);
    const empty = await diffSummary(record);
    await expect(applyWorktreeDiff(record, empty)).rejects.toThrow(
      /empty diff/,
    );
    fs.symlinkSync("a.txt", path.join(record.worktreeDir, "link.txt"));
    const diff = await diffSummary(record);
    await expect(applyWorktreeDiff(record, diff)).rejects.toThrow(
      /symlink source/,
    );
    expect(fs.existsSync(path.join(repo, "link.txt"))).toBe(false);
    await removeWorktree(record, { root });
  });

  test("ordinary cleanup preserves a dirty terminal worktree", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "keep.txt"), "keep\n");
    setWriteRunState(record, "failed");
    expect(await cleanupStaleWorktrees(root, 1000, Date.now() + 100000)).toBe(
      0,
    );
    expect(fs.existsSync(path.join(record.worktreeDir, "keep.txt"))).toBe(true);
    await removeWorktree(record, { root });
  });

  test("staged overlapping index change conflicts before mutation", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "a.txt"), "worker\n");
    const diff = await diffSummary(record);
    fs.writeFileSync(path.join(repo, "a.txt"), "staged\n");
    git(repo, "add", "a.txt");
    await expect(applyWorktreeDiff(record, diff)).rejects.toThrow(
      /local changes/,
    );
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("staged\n");
    await removeWorktree(record, { root });
  });
});

describe("verification-gated Apply (issue #26)", () => {
  test("unverified pending diff cannot apply, main unchanged, reject still works", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "x.txt"), "x\n");
    const diff = await diffSummary(record);
    registerPendingDiff("run-unverified", { record, diff });
    const result = await applyPendingDiff("run-unverified", root);
    expect(result.applied).toBe(false);
    expect(result.error).toContain("Apply unavailable: verification");
    expect(result.verificationReasons?.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(repo, "x.txt"))).toBe(false);
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(fs.existsSync(record.worktreeDir)).toBe(true);
    expect(pendingDiffCount()).toBe(1);
    const rejected = await rejectPendingDiff("run-unverified", root);
    expect(rejected.rejected).toBe(true);
    expect(pendingDiffCount()).toBe(0);
  });

  test("stale verification for another run or diff cannot authorize Apply", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "x.txt"), "x\n");
    const diff = await diffSummary(record);
    const otherRun = await verified("run-other", record, diff);
    registerPendingDiff("run-stale-checks", {
      record,
      diff,
      verification: otherRun,
    });
    const result = await applyPendingDiff("run-stale-checks", root);
    expect(result.applied).toBe(false);
    expect(result.error).toContain("Apply unavailable");
    expect(fs.existsSync(path.join(repo, "x.txt"))).toBe(false);
    expect(fs.existsSync(record.worktreeDir)).toBe(true);
    const abandoned = await abandonPendingDiff("run-stale-checks", root);
    expect(abandoned.abandoned).toBe(true);
  });

  test("verified pending diff survives restart and applies, never auto-applies", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "x.txt"), "x\n");
    const diff = await diffSummary(record);
    registerPendingDiff("run-verified-restart", {
      record,
      diff,
      verification: await verified("run-verified-restart", record, diff),
    });
    __resetWriteLifecycleForTests();
    expect(recoverPendingDiffs(root)).toBe(1);
    // Recovery alone never applies.
    expect(fs.existsSync(path.join(repo, "x.txt"))).toBe(false);
    const { listRecoveredWriteRuns } = await import("./worktree");
    const recovered = await listRecoveredWriteRuns(root);
    expect(recovered).toHaveLength(1);
    expect(recovered[0].applyApplicable).toBe(true);
    expect(recovered[0].verificationOutcome).toBe("PASS");
    expect(recovered[0].checks?.length).toBeGreaterThan(0);
    const result = await applyPendingDiff("run-verified-restart", root);
    expect(result.applied).toBe(true);
    expect(fs.readFileSync(path.join(repo, "x.txt"), "utf8")).toBe("x\n");
  });

  test("unverified recovered diff reports Apply blocked with reason", async () => {
    const record = await createWriteWorktree(repo, root);
    fs.writeFileSync(path.join(record.worktreeDir, "x.txt"), "x\n");
    registerPendingDiff("run-unverified-restart", {
      record,
      diff: await diffSummary(record),
    });
    __resetWriteLifecycleForTests();
    const { listRecoveredWriteRuns } = await import("./worktree");
    const recovered = await listRecoveredWriteRuns(root);
    expect(recovered[0].applyApplicable).toBe(false);
    expect(recovered[0].applyBlockedReason).toContain("Apply unavailable");
    expect(fs.existsSync(path.join(repo, "x.txt"))).toBe(false);
    const rejected = await rejectPendingDiff("run-unverified-restart", root);
    expect(rejected.rejected).toBe(true);
  });
});
