import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, test } from "vitest";

import {
  classifyOperation,
  classifyRecovery,
  makeCheckpoint,
  reconcileJournal,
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
    // worker_state cap is 8192 since issue #23 scheduling state.
    expect(JSON.stringify(event.payload).length).toBeLessThan(9000);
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

describe("WorkerJournal issue 18 durable replay", () => {
  test("duplicate event lines are deduped by event id and seq on replay", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
    const journal = new WorkerJournal(dir);
    const a = journal.append({ runId: "r1", type: "run_created" });
    const b = journal.append({ runId: "r1", type: "worker_state" });
    const file = path.join(dir, "events.jsonl");
    const lines = fs.readFileSync(file, "utf8");
    fs.appendFileSync(file, lines);
    const fresh = new WorkerJournal(dir);
    expect(fresh.readAll().map((e) => e.seq)).toEqual([a.seq, b.seq]);
    expect(fresh.replay(0).events.map((e) => e.eventId)).toEqual([
      a.eventId,
      b.eventId,
    ]);
  });

  test("replay and live handoff has no gap and notify happens after persist", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
    const journal = new WorkerJournal(dir);
    const a = journal.append({ runId: "r1", type: "run_created" });
    const seen: number[] = [];
    const persistedAtNotify: boolean[] = [];
    const { replay, unsubscribe } = journal.replayAndSubscribe(0, (event) => {
      seen.push(event.seq);
      persistedAtNotify.push(
        fs
          .readFileSync(path.join(dir, "events.jsonl"), "utf8")
          .includes(event.eventId),
      );
    });
    expect(replay.events.map((e) => e.seq)).toEqual([a.seq]);
    const other = new WorkerJournal(dir);
    const b = other.append({ runId: "r1", type: "worker_state" });
    expect(seen).toEqual([b.seq]);
    expect(persistedAtNotify).toEqual([true]);
    unsubscribe();
    other.append({ runId: "r1", type: "worker_state" });
    expect(seen).toEqual([b.seq]);
  });

  test("ahead cursor returns snapshot that reconstructs state without process memory", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
    const journal = new WorkerJournal(dir);
    journal.append({
      runId: "r1",
      type: "run_created",
      payload: { titles: ["Inspect"], workerIds: ["w1"] },
    });
    journal.append({
      runId: "r1",
      type: "worker_state",
      payload: {
        workers: [{ workerId: "w1", title: "Inspect", status: "running" }],
      },
    });
    const fresh = new WorkerJournal(dir);
    const replay = fresh.replay(999);
    expect(replay.snapshotNeeded).toBe(true);
    expect(replay.snapshot?.headSeq).toBe(replay.headSeq);
    expect(replay.snapshot?.runs[0].workers[0].status).toBe("running");
    expect(replay.snapshot?.runs[0].settled).toBe(false);
  });

  test("pending approvals and unresolved diffs are never pruned", () => {
    const journal = tempJournal();
    journal.append({
      runId: "r1",
      type: "diff_registered",
      payload: { diffId: "d1" },
    });
    expect(journal.canPrune()).toBe(false);
    journal.append({
      runId: "r1",
      type: "apply_outcome",
      payload: { diffId: "d1", applied: true },
    });
    expect(journal.canPrune()).toBe(true);
    journal.recordWorkspaceState({
      runId: "r1",
      pendingApproval: true,
      unresolvedDiffIds: [],
    });
    expect(journal.canPrune()).toBe(false);
    journal.recordWorkspaceState({
      runId: "r1",
      pendingApproval: false,
      unresolvedDiffIds: [],
    });
    expect(journal.canPrune()).toBe(true);
  });

  test("full check records replay with outcomes preserved (issue #19)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
    const journal = new WorkerJournal(dir);
    journal.append({
      runId: "plan-2",
      type: "run_created",
      payload: { titles: ["A"], workerIds: ["a"] },
    });
    const outcomes = ["PASS", "FAIL", "SKIPPED", "NOT RUN"] as const;
    outcomes.forEach((outcome, index) => {
      journal.recordCheckProvenance({
        runId: "plan-2",
        attempt: 1,
        checkId: `check-${index}`,
        provenanceRef: `check:check-${index}:rev1`,
        status: outcome,
        record: {
          schemaVersion: 1,
          id: `check-${index}`,
          type: "command",
          runId: "plan-2",
          attempt: 1,
          revision: "rev1",
          cwd: "/workspace",
          procedureKind: "command",
          procedure: "npm test",
          startedAt: 10,
          endedAt: 20,
          exitStatus: outcome === "PASS" ? 0 : outcome === "FAIL" ? 1 : null,
          outcome,
          evidenceKind:
            outcome === "PASS" || outcome === "FAIL"
              ? "executed"
              : "not-executed",
          output: "bounded output",
          outputTruncated: false,
          artifactRefs: [],
          required: true,
        },
      });
    });
    const runs = reconcileJournal(new WorkerJournal(dir));
    expect(runs[0].checkRecords.map((record) => record.outcome)).toEqual([
      ...outcomes,
    ]);
    expect(runs[0].checkRecords[0].revision).toBe("rev1");
    expect(runs[0].checkRecords[0].exitStatus).toBe(0);
    expect(runs[0].checkProvenanceRefs).toHaveLength(4);
  });

  test("plan versions, check provenance and workspace state persist and reconcile", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
    const journal = new WorkerJournal(dir);
    journal.append({
      runId: "plan-1",
      type: "run_created",
      payload: { titles: ["A"], workerIds: ["a"] },
    });
    journal.recordPlanVersion({
      runId: "plan-1",
      planVersion: 2,
      planHash: "abc123",
      subtaskIds: ["a"],
    });
    journal.recordCheckProvenance({
      runId: "plan-1",
      checkId: "evidence-a",
      provenanceRef: "check:evidence-a:1",
      status: "PASS",
    });
    journal.recordWorkspaceState({
      runId: "plan-1",
      pendingApproval: true,
      unresolvedDiffIds: ["d9"],
      baseCommit: "deadbeef",
    });
    const runs = reconcileJournal(new WorkerJournal(dir));
    expect(runs[0].planVersions).toEqual([
      { planVersion: 2, planHash: "abc123", subtaskIds: ["a"] },
    ]);
    expect(runs[0].checkProvenanceRefs).toEqual([
      {
        checkId: "evidence-a",
        provenanceRef: "check:evidence-a:1",
        status: "PASS",
      },
    ]);
    expect(runs[0].pendingApproval).toBe(true);
    expect(runs[0].unresolvedDiffIds).toEqual(["d9"]);
    expect(runs[0].workspaceState?.baseCommit).toBe("deadbeef");
    expect(runs[0].classification).toBe("pending-approval");
    expect(runs[0].settled).toBe(false);
  });

  test("repair history, evidence replan, and pending approval replay after restart", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-journal-"));
    const journal = new WorkerJournal(dir);
    const plan = {
      schemaVersion: 1 as const,
      objective: "Trace revised",
      subtasks: [
        {
          id: "a",
          objective: "Trace a",
          acceptanceCriteria: ["evidence"],
          dependencies: [],
          requiredReadCapabilities: ["read_file" as const],
          risk: "low" as const,
          budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
          status: "pending" as const,
          mode: "read-only" as const,
          kind: "read" as const,
          writeCapabilities: [],
          requiresVision: false,
        },
        {
          id: "b",
          objective: "Trace b revised",
          acceptanceCriteria: ["evidence"],
          dependencies: ["a"],
          requiredReadCapabilities: ["read_file" as const],
          risk: "low" as const,
          budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
          status: "pending" as const,
          mode: "read-only" as const,
          kind: "read" as const,
          writeCapabilities: [],
          requiresVision: false,
        },
      ],
    };
    journal.append({
      runId: "plan-2",
      type: "run_created",
      payload: { titles: ["A", "B"], workerIds: ["a", "b"] },
    });
    journal.recordRepairHistory({
      runId: "plan-2",
      entry: {
        schemaVersion: 1,
        id: "repair:a:1:1",
        subtaskId: "a",
        attempt: 1,
        repairAttempt: 1,
        failureCategory: "missing-evidence",
        modelId: "fake",
        outcome: "still-failing",
        tokens: 12,
        latencyMs: 7,
        checkIds: ["evidence"],
        provenanceRef: "repair:a:attempt-1:repair-1",
        startedAt: 1,
        endedAt: 2,
      },
    });
    journal.recordPlanVersion({
      runId: "plan-2",
      planVersion: 2,
      planHash: "hash-b",
      subtaskIds: ["a", "b"],
      parentPlanVersion: 1,
      originatingCheckIds: ["evidence"],
      decisionReason: "Evidence proved the scope assumption wrong.",
      approvalReasons: ["scope-change"],
      plan,
    });
    journal.recordApprovalState({
      runId: "plan-2",
      approval: {
        schemaVersion: 1,
        id: "approval-plan-2",
        kind: "replan",
        status: "pending",
        reasons: ["scope-change"],
        decisionReason: "Scope changed.",
        originatingCheckIds: ["evidence"],
        planVersion: 2,
        proposedPlanHash: "hash-b",
        requestedAt: 10,
      },
    });
    // Restart during pending approval: new journal instance, same dir.
    const restarted = new WorkerJournal(dir);
    const runs = reconcileJournal(restarted);
    expect(runs[0].repairHistory).toHaveLength(1);
    expect(runs[0].repairHistory[0].failureCategory).toBe("missing-evidence");
    expect(runs[0].replanCount).toBe(1);
    expect(runs[0].planVersions[0].originatingCheckIds).toEqual(["evidence"]);
    expect(runs[0].planVersions[0].plan?.objective).toBe("Trace revised");
    expect(runs[0].approvalState?.status).toBe("pending");
    expect(runs[0].classification).toBe("pending-approval");
    expect(restarted.canPrune()).toBe(false);
  });

  test("operation classification: terminal and MCP unknown, declared idempotent cannot downgrade side-effecting", () => {
    expect(classifyOperation("run_terminal_command")).toBe("unknown");
    expect(classifyOperation("mcp__server__tool")).toBe("unknown");
    expect(classifyOperation("fetch_url", "idempotent")).toBe("idempotent");
    expect(classifyOperation("write_file", "idempotent")).toBe(
      "side-effecting",
    );
    expect(classifyOperation("read_file", "unknown")).toBe("unknown");
    const journal = tempJournal();
    const op = journal.recordOperation({
      runId: "r1",
      tool: "fetch_url",
      args: {},
      declaredClassification: "idempotent",
    });
    expect(op.classification).toBe("idempotent");
    expect(journal.unresolvedOperations()[0].recovery).toBe("manual-review");
  });

  test("reconnect replay reconstructs scheduling state, running never completed (issue #23)", () => {
    const journal = tempJournal();
    const scheduling = {
      parallelEnabled: true,
      origin: "cloud",
      resourceLimit: 3,
      poolKey: "model-host:cloud:provider-a",
      capacityStatus: "trusted",
      usage: { contextTokens: 900, toolCalls: 2, tokens: 120 },
    };
    journal.append({
      runId: "r1",
      type: "run_created",
      payload: { titles: ["Trace a", "Trace b"], workerIds: ["a", "b"] },
    });
    journal.append({
      runId: "r1",
      type: "worker_state",
      payload: {
        workers: [
          {
            workerId: "a",
            title: "Trace a",
            status: "running",
            modelTitle: "Fake",
            modelLocation: "Cloud",
            elapsedMs: 5000,
            tokensUsed: 120,
            contextTokens: 900,
            scheduling,
            routing: {
              traceVersion: 1,
              policyVersion: 1,
              modelSetVersion: "v1-12345678",
              modelId: "ssh:gpu-host:model-a",
              source: "automatic",
              origin: "ssh",
              tier: "strong",
              estimatedCost: 0,
              reason:
                "Selected the eligible SSH model for this high-risk task.",
              excluded: [
                {
                  modelId: "local-text",
                  reasons: ["tool-use capability missing or unknown"],
                },
              ],
            },
          },
          {
            workerId: "b",
            title: "Trace b",
            status: "queued",
            waitingReason:
              "Waiting for capacity: pool model-host:cloud:provider-a is full (3/3).",
            scheduling,
          },
        ],
      },
    });
    journal.append({
      runId: "r1",
      type: "worker_state",
      payload: {
        workers: [
          {
            workerId: "a",
            title: "Trace a",
            status: "running",
            routing: {
              traceVersion: 1,
              policyVersion: 1,
              modelSetVersion: "v1-12345678",
              modelId: "ssh:gpu-host:model-a-v2",
              source: "pinned",
              origin: "ssh",
              reason: "User-pinned model was retained for this task.",
              excluded: [],
            },
          },
        ],
      },
    });
    const runs = reconcileJournal(journal);
    expect(runs[0].settled).toBe(false);
    expect(runs[0].workers[0].status).toBe("running");
    expect(runs[0].workers[0].status).not.toBe("completed");
    expect(runs[0].workers[0].scheduling?.resourceLimit).toBe(3);
    expect(runs[0].workers[0].scheduling?.origin).toBe("cloud");
    expect(runs[0].workers[0].routing?.modelId).toBe("ssh:gpu-host:model-a-v2");
    expect(runs[0].workers[0].routing?.source).toBe("pinned");
    expect(runs[0].workers[0].routing?.origin).toBe("ssh");
    expect(runs[0].workers[0].routing?.excluded[0].modelId).toBe("local-text");
    expect(runs[0].workers[0].elapsedMs).toBe(5000);
    expect(runs[0].workers[1].status).toBe("queued");
    expect(runs[0].workers[1].waitingReason).toContain("full (3/3)");
    const replay = journal.replay(999);
    expect(replay.snapshotNeeded).toBe(true);
    expect(replay.snapshot?.runs[0].workers[1].scheduling?.poolKey).toBe(
      "model-host:cloud:provider-a",
    );
  });
});

describe("conflict outcome retention (issue #26)", () => {
  test("conflict keeps journal unprunable until terminal human action", () => {
    const journal = tempJournal();
    journal.recordDiffRegistered({
      runId: "r1",
      diffId: "d1",
      baseCommit: "abc",
      filePaths: ["a.txt"],
    });
    journal.recordApplyOutcome({
      runId: "r1",
      diffId: "d1",
      outcome: "conflict",
      error: "verification did not pass",
    });
    journal.recordWorkspaceState({
      runId: "r1",
      pendingApproval: true,
      unresolvedDiffIds: ["d1"],
      baseCommit: "abc",
    });
    expect(journal.canPrune()).toBe(false);
    journal.recordApplyOutcome({
      runId: "r1",
      diffId: "d1",
      outcome: "rejected",
    });
    journal.recordWorkspaceState({
      runId: "r1",
      pendingApproval: false,
      unresolvedDiffIds: [],
      baseCommit: "abc",
    });
    expect(journal.canPrune()).toBe(true);
  });
});
