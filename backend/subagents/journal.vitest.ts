import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, test } from "vitest";

import {
  classifyOperation,
  classifyRecovery,
  makeCheckpoint,
  WorkerJournal,
} from "./journal";

function tempJournal(): WorkerJournal {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
  return new WorkerJournal(dir);
}

describe("WorkerJournal (issue 443)", () => {
  test("append assigns monotonic seq and replay after cursor returns only newer events", () => {
    const journal = tempJournal();
    const a = journal.append({ runId: "r1", type: "run_created" });
    const b = journal.append({
      runId: "r1",
      workerId: "w1",
      type: "worker_state",
      payload: { status: "running" },
    });
    expect(b.seq).toBe(a.seq + 1);
    const replay = journal.replay(a.seq);
    expect(replay.snapshotNeeded).toBe(false);
    expect(replay.events.map((e) => e.seq)).toEqual([b.seq]);
    expect(journal.replay(b.seq).events).toEqual([]);
  });

  test("stale or ahead cursor needs a fresh snapshot, not silent gaps", () => {
    const journal = tempJournal();
    journal.append({ runId: "r1", type: "run_created" });
    expect(journal.replay(999).snapshotNeeded).toBe(true);
    expect(journal.replay(-1).snapshotNeeded).toBe(true);
  });

  test("payloads are capped and secrets redacted before persistence", () => {
    const journal = tempJournal();
    const event = journal.append({
      runId: "r1",
      type: "worker_state",
      payload: { note: "x".repeat(5000), key: "sk-1234567890abcdef" },
    });
    expect(JSON.stringify(event.payload).length).toBeLessThan(2600);
    expect(JSON.stringify(journal.readAll())).not.toContain(
      "sk-1234567890abcdef",
    );
  });

  test("unfinished side-effecting operation is unknown and manual review, never auto retry", () => {
    const journal = tempJournal();
    const op = journal.recordOperation({
      runId: "r1",
      workerId: "w1",
      tool: "write_file",
      args: { path: "a.txt" },
    });
    const unresolved = journal.unresolvedOperations();
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0].state).toBe("unknown");
    expect(unresolved[0].recovery).toBe("manual-review");
    expect(journal.canPrune()).toBe(false);
    journal.finishOperation(op, true);
    expect(journal.unresolvedOperations()).toEqual([]);
    expect(journal.canPrune()).toBe(true);
  });

  test("unknown tools fail closed, read-only tools classify read-only", () => {
    expect(classifyOperation("read_file")).toBe("read-only");
    expect(classifyOperation("run_tests")).toBe("side-effecting");
    expect(classifyOperation("some_mcp_tool")).toBe("unknown");
  });

  test("checkpoints only at safe boundaries", () => {
    const checkpoint = makeCheckpoint({
      runId: "r1",
      workerId: "w1",
      attempt: 1,
      boundary: "approval_pending",
      journalSeq: 3,
      pendingApproval: true,
      unresolvedOperationIds: [],
    });
    expect(checkpoint.v).toBe(1);
    expect(() =>
      makeCheckpoint({
        ...checkpoint,
        boundary: "mid_tool" as never,
      }),
    ).toThrow(/not a safe boundary/);
  });

  test("recovery classification: legacy history only, pending approval, unknown op, resumable", () => {
    expect(
      classifyRecovery({ status: "completed", hasJournalEvidence: false })
        .classification,
    ).toBe("historical");
    expect(
      classifyRecovery({ status: "running", hasJournalEvidence: false })
        .classification,
    ).toBe("unrecoverable");
    expect(
      classifyRecovery({
        status: "running",
        hasJournalEvidence: true,
        pendingApproval: true,
      }).classification,
    ).toBe("pending-approval");
    const journal = tempJournal();
    journal.recordOperation({
      runId: "r1",
      tool: "delete_file",
      args: { path: "a" },
    });
    expect(
      classifyRecovery({
        status: "running",
        hasJournalEvidence: true,
        unresolvedOperations: journal.unresolvedOperations(),
      }).classification,
    ).toBe("unknown-operation");
    expect(
      classifyRecovery({
        status: "interrupted",
        hasJournalEvidence: true,
        checkpoint: makeCheckpoint({
          runId: "r1",
          workerId: "w1",
          attempt: 1,
          boundary: "model_turn",
          journalSeq: 1,
          pendingApproval: false,
          unresolvedOperationIds: [],
        }),
      }).classification,
    ).toBe("interrupted-resumable");
  });

  test("journal survives a new instance over the same directory (restart)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
    const first = new WorkerJournal(dir);
    first.append({ runId: "r1", type: "run_created" });
    const second = new WorkerJournal(dir);
    const event = second.append({ runId: "r1", type: "worker_state" });
    expect(event.seq).toBe(2);
    expect(second.readAll()).toHaveLength(2);
  });
});

describe("WorkerJournal review fixes", () => {
  test("two instances writing concurrently keep unique ordered seq", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
    const a = new WorkerJournal(dir);
    const b = new WorkerJournal(dir);
    const appends = Array.from({ length: 20 }, (_, i) =>
      Promise.resolve().then(() =>
        (i % 2 === 0 ? a : b).append({
          runId: "r1",
          type: "worker_state",
          payload: { i },
        }),
      ),
    );
    const events = await Promise.all(appends);
    const seqs = events.map((e) => e.seq).sort((x, y) => x - y);
    expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(new Set(seqs).size).toBe(20);
  });

  test("restart continues sequence allocation across instances", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
    new WorkerJournal(dir).append({ runId: "r1", type: "run_created" });
    new WorkerJournal(dir).append({ runId: "r1", type: "worker_state" });
    const third = new WorkerJournal(dir).append({
      runId: "r1",
      type: "worker_state",
    });
    expect(third.seq).toBe(3);
  });

  test("append failure degrades health, seq not advanced, recovery clears degraded", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
    const journal = new WorkerJournal(dir);
    journal.append({ runId: "r1", type: "run_created" });
    const file = path.join(dir, "events.jsonl");
    fs.chmodSync(file, 0o400);
    try {
      expect(() =>
        journal.append({ runId: "r1", type: "worker_state" }),
      ).toThrow();
      const health = journal.health();
      expect(health.degraded).toBe(true);
      expect(health.durable).toBe(false);
      expect(health.failures).toBeGreaterThan(0);
    } finally {
      fs.chmodSync(file, 0o600);
    }
    const event = journal.append({ runId: "r1", type: "worker_state" });
    expect(event.seq).toBe(2);
    expect(journal.health().degraded).toBe(false);
    expect(journal.health().durable).toBe(true);
  });

  test("reconcile restores completed and interrupted runs, incomplete journal honest", async () => {
    const { reconcileJournal } = await import("./journal");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
    const journal = new WorkerJournal(dir);
    journal.append({
      runId: "done",
      type: "run_created",
      payload: { runRef: "ref-done", titles: ["Done task"] },
    });
    journal.append({
      runId: "done",
      type: "worker_state",
      payload: {
        workers: [{ workerId: "w1", title: "Done task", status: "completed" }],
      },
    });
    journal.append({
      runId: "mid",
      type: "run_created",
      payload: { runRef: "ref-mid", titles: ["Mid task"] },
    });
    journal.append({
      runId: "mid",
      type: "worker_state",
      payload: {
        workers: [{ workerId: "w1", title: "Mid task", status: "running" }],
      },
    });
    // Torn final line from a crash.
    fs.appendFileSync(path.join(dir, "events.jsonl"), '{"v":1,"seq":99');
    const runs = reconcileJournal(new WorkerJournal(dir));
    const done = runs.find((r) => r.runId === "done");
    const mid = runs.find((r) => r.runId === "mid");
    expect(done?.settled).toBe(true);
    expect(done?.classification).toBe("historical");
    expect(mid?.settled).toBe(false);
    expect(mid?.workers[0].status).toBe("running");
  });

  test("reconcile unresolved non-idempotent op is manual review, never rerun", async () => {
    const { reconcileJournal } = await import("./journal");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
    const journal = new WorkerJournal(dir);
    journal.append({
      runId: "r9",
      type: "worker_state",
      payload: { workers: [{ workerId: "w1", status: "running" }] },
    });
    journal.recordOperation({
      runId: "r9",
      workerId: "w1",
      tool: "write_file",
      args: { path: "a.txt" },
    });
    const runs = reconcileJournal(new WorkerJournal(dir));
    expect(runs[0].classification).toBe("unknown-operation");
    expect(runs[0].unresolvedOperations[0].recovery).toBe("manual-review");
  });
});

describe("WorkerJournal review round 2", () => {
  test("separate processes allocate unique ordered seq under the lock", async () => {
    const { execFile, execFileSync } = await import("node:child_process");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-xp-"));
    const here = path.dirname(new URL(import.meta.url).pathname);
    const esbuild = [
      path.join(process.cwd(), "..", "node_modules", ".bin", "esbuild"),
      path.join(process.cwd(), "node_modules", ".bin", "esbuild"),
    ].find((candidate) => fs.existsSync(candidate));
    expect(
      esbuild,
      "esbuild binary for cross-process journal test",
    ).toBeTruthy();
    const bundle = path.join(dir, "journal.cjs");
    execFileSync(esbuild!, [
      path.join(here, "journal.ts"),
      "--bundle",
      "--platform=node",
      "--format=cjs",
      `--outfile=${bundle}`,
    ]);
    const child = path.join(dir, "child.cjs");
    fs.writeFileSync(
      child,
      `const { WorkerJournal } = require(process.argv[2]);
       const journal = new WorkerJournal(process.argv[3]);
       for (let i = 0; i < 15; i++) {
         journal.append({ runId: process.argv[4], type: "worker_state", payload: { i } });
       }`,
    );
    const journalDir = path.join(dir, "journal");
    await Promise.all(
      ["p1", "p2", "p3", "p4"].map(
        (label) =>
          new Promise<void>((resolve, reject) => {
            execFile(
              process.execPath,
              [child, bundle, journalDir, label],
              (error) => (error ? reject(error) : resolve()),
            );
          }),
      ),
    );
    const events = new WorkerJournal(journalDir).readAll();
    expect(events).toHaveLength(60);
    expect(events.map((e) => e.seq)).toEqual(
      Array.from({ length: 60 }, (_, i) => i + 1),
    );
    expect(new Set(events.map((e) => e.eventId)).size).toBe(60);
  }, 60_000);

  test("partial write burns seq, marks corrupt, next append reconciles tail", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
    const journal = new WorkerJournal(dir);
    journal.append({ runId: "r1", type: "run_created" });
    const failing = new WorkerJournal(dir, {
      writeSync: ((fd: number, buf: Buffer, offset: number, length: number) => {
        fs.writeSync(fd, buf, offset, Math.floor(length / 2));
        throw new Error("disk full mid-write");
      }) as never,
    });
    expect(() => failing.append({ runId: "r1", type: "worker_state" })).toThrow(
      /disk full/,
    );
    expect(failing.health().corrupt).toBe(true);
    expect(failing.health().degraded).toBe(true);
    expect(failing.health().durable).toBe(false);
    const next = new WorkerJournal(dir).append({
      runId: "r1",
      type: "worker_state",
    });
    // Seq 2 may have been persisted in the torn record: never reused.
    expect(next.seq).toBe(3);
    expect(new WorkerJournal(dir).readAll().map((e) => e.seq)).toEqual([1, 3]);
    const lines = fs
      .readFileSync(path.join(dir, "events.jsonl"), "utf8")
      .trim()
      .split("\n");
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  test("fsync failure after full write keeps record, burns seq, recovers", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
    const journal = new WorkerJournal(dir);
    journal.append({ runId: "r1", type: "run_created" });
    const failing = new WorkerJournal(dir, {
      fsyncSync: (() => {
        throw new Error("fsync failed");
      }) as never,
    });
    expect(() => failing.append({ runId: "r1", type: "worker_state" })).toThrow(
      /fsync failed/,
    );
    expect(failing.health().corrupt).toBe(true);
    const next = new WorkerJournal(dir).append({
      runId: "r1",
      type: "worker_state",
    });
    expect(next.seq).toBe(3);
    expect(new WorkerJournal(dir).readAll().map((e) => e.seq)).toEqual([
      1, 2, 3,
    ]);
    expect(new WorkerJournal(dir).health().degraded).toBe(false);
  });

  test("torn tail seq is burned and complete record without newline is kept", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
    const journal = new WorkerJournal(dir);
    journal.append({ runId: "r1", type: "run_created" });
    fs.appendFileSync(
      path.join(dir, "events.jsonl"),
      '{"v":1,"seq":99,"type":"worker_sta',
    );
    const next = new WorkerJournal(dir).append({
      runId: "r1",
      type: "worker_state",
    });
    expect(next.seq).toBe(100);
    expect(new WorkerJournal(dir).readAll().map((e) => e.seq)).toEqual([
      1, 100,
    ]);

    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
    const j2 = new WorkerJournal(dir2);
    const first = j2.append({ runId: "r1", type: "run_created" });
    const file2 = path.join(dir2, "events.jsonl");
    const content = fs.readFileSync(file2, "utf8").replace(/\n$/, "");
    fs.writeFileSync(file2, content);
    const second = new WorkerJournal(dir2).append({
      runId: "r1",
      type: "worker_state",
    });
    expect(second.seq).toBe(first.seq + 1);
    expect(new WorkerJournal(dir2).readAll()).toHaveLength(2);
  });

  test("malformed checkpoints are rejected on identity and operation refs", async () => {
    const { validateCheckpoint } = await import("./journal");
    const good = makeCheckpoint({
      runId: "r1",
      workerId: "w1",
      attempt: 2,
      boundary: "worker_settled",
      journalSeq: 5,
      pendingApproval: false,
      unresolvedOperationIds: ["op-1"],
    });
    const expected = {
      runId: "r1",
      attempt: 2,
      workerIds: ["w1", "w2"],
      knownOperationIds: ["op-1"],
      checkpointEventSeq: 6,
    };
    expect(validateCheckpoint(good, 10, expected)).toBeTruthy();
    expect(
      validateCheckpoint({ ...good, runId: "other" }, 10, expected),
    ).toBeUndefined();
    expect(
      validateCheckpoint({ ...good, attempt: 1 }, 10, expected),
    ).toBeUndefined();
    expect(
      validateCheckpoint({ ...good, workerId: "w9" }, 10, expected),
    ).toBeUndefined();
    expect(
      validateCheckpoint({ ...good, workerId: "" }, 10, expected),
    ).toBeUndefined();
    expect(
      validateCheckpoint(
        { ...good, unresolvedOperationIds: ["op-unknown"] },
        10,
        expected,
      ),
    ).toBeUndefined();
    expect(
      validateCheckpoint(
        { ...good, unresolvedOperationIds: ["op-1", "op-1"] },
        10,
        expected,
      ),
    ).toBeUndefined();
    expect(
      validateCheckpoint({ ...good, journalSeq: 7 }, 10, expected),
    ).toBeUndefined();
    expect(
      validateCheckpoint({ ...good, journalSeq: 11 }, 10, expected),
    ).toBeUndefined();
    expect(
      validateCheckpoint(
        { ...good, boundary: "approval_pending", pendingApproval: false },
        10,
        expected,
      ),
    ).toBeUndefined();
    expect(
      validateCheckpoint({ ...good, attempt: 1.5 }, 10, expected),
    ).toBeUndefined();
  });

  test("reconcile rejects checkpoint attached to the wrong run", async () => {
    const { reconcileJournal } = await import("./journal");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
    const journal = new WorkerJournal(dir);
    journal.append({
      runId: "r1",
      type: "run_created",
      payload: { runRef: "ref-1", titles: ["Task"], workerIds: ["w1"] },
    });
    journal.append({
      runId: "r1",
      type: "worker_state",
      payload: { workers: [{ workerId: "w1", status: "running" }] },
    });
    journal.append({
      runId: "r1",
      type: "checkpoint",
      payload: {
        checkpoint: makeCheckpoint({
          runId: "someone-else",
          workerId: "w1",
          attempt: 1,
          boundary: "model_turn",
          journalSeq: 2,
          pendingApproval: false,
          unresolvedOperationIds: [],
        }),
      },
    });
    const runs = reconcileJournal(new WorkerJournal(dir));
    expect(runs[0].classification).toBe("unrecoverable");
  });
});
