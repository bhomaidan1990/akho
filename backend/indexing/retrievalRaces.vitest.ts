import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, test } from "vitest";

import {
  clearBranchTagCache,
  resolveBranchTags,
} from "../context/retrieval/branchTags";
import { createCoalescedRunner } from "../util/coalesce";

import { sleepAbortable, waitWhilePaused } from "./cancelTimers";
import { CodebaseIndexer } from "./CodebaseIndexer";
import { IndexLock, SqliteDb } from "./refreshIndex";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("SqliteDb open race", () => {
  test("concurrent get() callers share one connection", async () => {
    const [a, b, c] = await Promise.all([
      SqliteDb.get(),
      SqliteDb.get(),
      SqliteDb.get(),
    ]);
    expect(a).toBe(b);
    expect(b).toBe(c);
  });
});

describe("IndexLock owner token", () => {
  afterEach(async () => {
    const row = await IndexLock.isLocked();
    if (row?.owner) {
      await IndexLock.unlock(row.owner);
    }
  });

  test("second tryLock fails; non-owner unlock/heartbeat are no-ops", async () => {
    const owner = await IndexLock.tryLock("/ws-a");
    expect(owner).toBeTruthy();

    expect(await IndexLock.tryLock("/ws-b")).toBeNull();
    expect(await IndexLock.unlock("not-the-owner")).toBe(false);
    expect(await IndexLock.updateTimestamp("not-the-owner")).toBe(false);
    expect((await IndexLock.isLocked())?.owner).toBe(owner);

    expect(await IndexLock.updateTimestamp(owner!)).toBe(true);
    expect(await IndexLock.unlock(owner!)).toBe(true);
    expect(await IndexLock.isLocked()).toBeUndefined();
  });

  test("steal only after stale margin, keyed on observed row", async () => {
    const owner = await IndexLock.tryLock("/ws-a");
    const fresh = await IndexLock.isLocked();
    expect(await IndexLock.stealIfStale(fresh!)).toBe(false);
    expect((await IndexLock.isLocked())?.owner).toBe(owner);

    // Age the heartbeat past the stale margin.
    const db = await SqliteDb.get();
    await db.run(
      "UPDATE indexing_lock SET timestamp = ? WHERE owner = ?",
      Date.now() - IndexLock.STALE_AFTER_MS - 1000,
      owner,
    );
    const stale = await IndexLock.isLocked();
    // A waiter holding an outdated observation (fresh timestamp) cannot
    // delete the row.
    expect(await IndexLock.stealIfStale(fresh!)).toBe(false);
    expect(await IndexLock.stealIfStale(stale!)).toBe(true);
    expect(await IndexLock.isLocked()).toBeUndefined();

    // The victim's late unlock cannot delete the thief's lock.
    const thief = await IndexLock.tryLock("/ws-b");
    expect(await IndexLock.unlock(owner!)).toBe(false);
    expect((await IndexLock.isLocked())?.owner).toBe(thief);
  });

  test("a lock left by an exited process is reclaimed without waiting", async () => {
    const owner = await IndexLock.tryLock("/ws-a");
    const live = await IndexLock.isLocked();
    expect(live?.pid).toBe(process.pid);
    expect(await IndexLock.stealIfStale(live!)).toBe(false);

    const exitedPid = spawnSync(process.execPath, ["-e", ""]).pid;
    const db = await SqliteDb.get();
    await db.run(
      "UPDATE indexing_lock SET pid = ? WHERE owner = ?",
      exitedPid,
      owner,
    );
    const orphaned = await IndexLock.isLocked();
    expect(Date.now() - orphaned!.timestamp).toBeLessThan(
      IndexLock.STALE_AFTER_MS,
    );
    expect(await IndexLock.stealIfStale(orphaned!)).toBe(true);
    expect(await IndexLock.tryLock("/ws-b")).toBeTruthy();
  });
});

describe("cancel timers", () => {
  test("sleepAbortable resolves early on abort", async () => {
    const controller = new AbortController();
    const start = Date.now();
    const promise = sleepAbortable(10_000, controller.signal);
    controller.abort();
    expect(await promise).toBe(false);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  test("waitWhilePaused returns on abort instead of hanging (pause+cancel)", async () => {
    const controller = new AbortController();
    const promise = waitWhilePaused(() => true, controller.signal, 10);
    setTimeout(() => controller.abort(), 30);
    expect(await promise).toBe(false);
  });
});

describe("branch tags", () => {
  afterEach(() => clearBranchTagCache());

  test("slow getBranch for multiple dirs never yields undefined", async () => {
    const tags = await resolveBranchTags(
      ["/ws-a", "/ws-b"],
      async () => {
        await delay(100);
        return "main";
      },
      10,
    );
    expect(tags).toEqual([
      { directory: "/ws-a", branch: "NONE" },
      { directory: "/ws-b", branch: "NONE" },
    ]);
  });

  test("timeout falls back to last-known branch per dir", async () => {
    await resolveBranchTags(["/ws-a", "/ws-b"], async (dir) =>
      dir === "/ws-a" ? "feat/a" : "feat/b",
    );
    const tags = await resolveBranchTags(
      ["/ws-a", "/ws-b"],
      async () => {
        await delay(100);
        return "other";
      },
      10,
    );
    expect(tags.map((t) => t.branch)).toEqual(["feat/a", "feat/b"]);
  });
});

describe("coalesced runner (one init promise per workspace)", () => {
  test("concurrent calls serialize and collapse to latest queued arg", async () => {
    let active = 0;
    let maxActive = 0;
    const seen: string[] = [];
    const run = createCoalescedRunner(async (arg: string) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await delay(20);
      seen.push(arg);
      active--;
      return arg;
    });

    const results = await Promise.all([run("a"), run("b"), run("c")]);
    expect(maxActive).toBe(1);
    expect(seen).toEqual(["a", "c"]); // b collapsed into c, not dropped rerun
    expect(results).toEqual(["a", "c", "c"]);
  });
});

describe("CodebaseIndexer refresh serialization", () => {
  test("second refresh aborts first, awaits its settle, then runs latest", async () => {
    let active = 0;
    let maxActive = 0;
    const runs: string[] = [];

    class TestIndexer extends CodebaseIndexer {
      async *refreshDirs(dirs: string[], signal: AbortSignal) {
        active++;
        maxActive = Math.max(maxActive, active);
        runs.push(dirs.join(","));
        yield { progress: 0, desc: "indexing", status: "indexing" as const };
        // First run blocks until aborted; queued run finishes quickly.
        const deadline = Date.now() + (runs.length === 1 ? 5000 : 30);
        while (!signal.aborted && Date.now() < deadline) {
          await delay(5);
        }
        active--;
        yield {
          progress: 1,
          desc: signal.aborted ? "cancelled" : "done",
          status: signal.aborted ? ("cancelled" as const) : ("done" as const),
        };
      }
    }

    const configHandler: any = {
      loadConfig: async () => ({ config: undefined }),
      onConfigUpdate: () => undefined,
    };
    const ide: any = {
      getIdeSettings: async () => ({}),
      getWorkspaceDirs: async () => ["/ws-a"],
      getBranch: async () => "main",
    };
    const indexer = new TestIndexer(configHandler, ide);
    await indexer.initPromise;

    const first = indexer.refreshCodebaseIndex(["/ws-a"]);
    await delay(30); // first run is inside refreshDirs, holding the lock
    const second = indexer.refreshCodebaseIndex(["/ws-b"]);
    const third = indexer.refreshCodebaseIndex(["/ws-c"]); // latest wins

    await Promise.all([first, second, third]);
    expect(maxActive).toBe(1);
    expect(runs).toEqual(["/ws-a", "/ws-c"]);
    expect(await IndexLock.isLocked()).toBeUndefined();
  });

  test("pause + cancel does not hang in yieldUpdateAndPause", async () => {
    const configHandler: any = {
      loadConfig: async () => ({ config: undefined }),
      onConfigUpdate: () => undefined,
    };
    const ide: any = {
      getIdeSettings: async () => ({}),
      getWorkspaceDirs: async () => [],
      getBranch: async () => "main",
    };
    const indexer = new CodebaseIndexer(configHandler, ide, undefined, true);
    await indexer.initPromise;

    const controller = new AbortController();
    const gen = (indexer as any).yieldUpdateAndPause(controller.signal);
    const first = await gen.next();
    expect(first.value.status).toBe("paused");
    controller.abort();
    const done = await Promise.race([
      gen.next(),
      delay(1000).then(() => "hung" as const),
    ]);
    expect(done).not.toBe("hung");
    expect((done as IteratorResult<unknown>).done).toBe(true);
  });
});
