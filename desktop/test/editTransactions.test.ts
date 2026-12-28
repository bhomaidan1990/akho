/**
 * Unit tests for durable edit transactions (Phase 2 PR-2.1 / ADR-03).
 * Lightweight: temp-dir SQLite + temp workspace files, no
 * Electron/Ollama/build. The store runs the identical SQL on
 * `node:sqlite` here and on `@vscode/sqlite3` in the packaged engine
 * (the native binding is Electron-ABI and cannot load under plain
 * Node), via the SqliteAdapter seam in editTransactions.ts.
 * Run: npm run test:edit-transactions
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import {
  EditTransactionService,
  EditTransactionStore,
  type SqliteAdapter,
} from "../src/engine/editTransactions.ts";
import { workspaceIdForPath } from "../src/ipc/workspaceId.ts";

function nodeSqliteAdapter(dbPath: string): SqliteAdapter {
  const db = new DatabaseSync(dbPath);
  return {
    run: async (sql, params = []) => {
      const result = db.prepare(sql).run(...(params as any[]));
      return { changes: Number(result.changes) };
    },
    get: async (sql, params = []) => db.prepare(sql).get(...(params as any[])),
    all: async (sql, params = []) => db.prepare(sql).all(...(params as any[])),
    exec: async (sql) => {
      db.exec(sql);
    },
    close: async () => db.close(),
  };
}

interface Harness {
  dir: string;
  dbPath: string;
  workspaceId: string;
  service: EditTransactionService;
  store: EditTransactionStore;
  writes: string[];
  reopen: (generation?: number) => Promise<EditTransactionService>;
  file: (name: string) => string;
}

function harness(
  opts: { generation?: number; ttlMs?: number; now?: () => number } = {},
): Harness {
  const dir = mkdtempSync(join(tmpdir(), "edit-tx-"));
  const dbPath = join(dir, "userData", "edit-transactions.sqlite");
  const workspacePath = join(dir, "workspace");
  mkdirSync(workspacePath, { recursive: true });
  mkdirSync(join(dir, "userData"), { recursive: true });
  const workspaceId = workspaceIdForPath(workspacePath);
  const writes: string[] = [];
  const io = {
    read: async (filepath: string) =>
      existsSync(filepath) ? readFileSync(filepath, "utf8") : null,
    write: async (filepath: string, content: string) => {
      writes.push(filepath);
      writeFileSync(filepath, content);
    },
  };
  const make = (generation: number) => {
    const store = new EditTransactionStore(nodeSqliteAdapter(dbPath), {
      now: opts.now,
    });
    const service = new EditTransactionService(store, {
      workspaceId,
      workspacePath,
      engineGeneration: generation,
      io,
      ttlMs: opts.ttlMs,
      now: opts.now,
    });
    return { store, service };
  };
  const { store, service } = make(opts.generation ?? 1);
  return {
    dir,
    dbPath,
    workspaceId,
    service,
    store,
    writes,
    reopen: async (generation = 2) => make(generation).service,
    file: (name) => join(workspacePath, name),
  };
}

function setup(h: Harness) {
  mkdirSync(join(h.dir, "workspace"), { recursive: true });
  mkdirSync(join(h.dir, "userData"), { recursive: true });
}

test("workspaceId is stable across spellings and distinct per folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-id-"));
  const real = join(dir, "real");
  mkdirSync(real);
  const link = join(dir, "link");
  symlinkSync(real, link);
  assert.equal(workspaceIdForPath(real), workspaceIdForPath(link));
  assert.equal(workspaceIdForPath(real), workspaceIdForPath(real + "/"));
  assert.notEqual(workspaceIdForPath(real), workspaceIdForPath(dir));
  assert.match(
    workspaceIdForPath(real),
    /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});

test("new file is proposed for review, not written, until accept", async () => {
  const h = harness();
  setup(h);
  const target = h.file("new.txt");
  const tx = await h.service.propose({
    streamId: "s1",
    filepath: target,
    kind: "create",
    originalContent: null,
    proposedContent: "hello\n",
  });
  assert.equal(tx.status, "proposed");
  assert.equal(existsSync(target), false, "no write before review");

  const result = await h.service.settle({
    txId: tx.txId,
    workspaceId: h.workspaceId,
    engineGeneration: 1,
    decision: "accept",
  });
  assert.equal(result.outcome, "applied");
  assert.equal(readFileSync(target, "utf8"), "hello\n");
  const stored = await h.store.get(h.workspaceId, tx.txId);
  assert.equal(stored?.status, "applied");
  assert.equal(stored?.settleOutcome, "applied");
});

test("identical modify proposals are rejected before persistence", async () => {
  const h = harness();
  setup(h);
  const target = h.file("unchanged.txt");
  writeFileSync(target, "same content\n");

  await assert.rejects(
    h.service.propose({
      streamId: "noop",
      filepath: target,
      kind: "modify",
      originalContent: "same content\n",
      proposedContent: "same content\n",
    }),
    /modify transaction must change file contents/,
  );

  assert.equal(readFileSync(target, "utf8"), "same content\n");
  assert.deepEqual(await h.service.listPending(), []);
  assert.deepEqual(h.writes, []);
});

test("concurrent accepts for one file cannot overwrite each other", async () => {
  const h = harness();
  setup(h);
  const target = h.file("shared.txt");
  writeFileSync(target, "original\n");

  // Delay reads after taking their snapshot. Without per-file serialization,
  // both settlers can validate against the same original contents.
  const service = new EditTransactionService(h.store, {
    workspaceId: h.workspaceId,
    workspacePath: join(h.dir, "workspace"),
    engineGeneration: 1,
    io: {
      read: async (filepath) => {
        const snapshot = existsSync(filepath)
          ? readFileSync(filepath, "utf8")
          : null;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return snapshot;
      },
      write: async (filepath, content) => {
        h.writes.push(filepath);
        writeFileSync(filepath, content);
      },
    },
  });

  const first = await service.propose({
    streamId: "first",
    filepath: target,
    kind: "modify",
    originalContent: "original\n",
    proposedContent: "first edit\n",
  });
  const second = await service.propose({
    streamId: "second",
    filepath: target,
    kind: "modify",
    originalContent: "original\n",
    proposedContent: "second edit\n",
  });

  const [firstResult, secondResult] = await Promise.all([
    service.settle({ txId: first.txId, decision: "accept" }),
    service.settle({ txId: second.txId, decision: "accept" }),
  ]);

  assert.deepEqual(
    [firstResult.outcome, secondResult.outcome].sort(),
    ["applied", "conflict"],
  );
  const applied =
    firstResult.outcome === "applied" ? firstResult : secondResult;
  assert.equal(readFileSync(target, "utf8"), applied.tx.proposedContent);
  assert.equal(h.writes.length, 1);
});

test("reject never touches disk (create and modify)", async () => {
  const h = harness();
  setup(h);
  const target = h.file("a.txt");
  writeFileSync(target, "old\n");
  const tx = await h.service.propose({
    streamId: "s1",
    filepath: target,
    kind: "modify",
    originalContent: "old\n",
    proposedContent: "new\n",
  });
  const result = await h.service.settle({ txId: tx.txId, decision: "reject" });
  assert.equal(result.outcome, "rejected");
  assert.equal(readFileSync(target, "utf8"), "old\n");
  assert.deepEqual(h.writes, []);
});

test("upgrading an existing database keeps pending edits available for manual review", async () => {
  const h = harness();
  const edit = await h.service.propose({
    streamId: "legacy",
    filepath: h.file("legacy.txt"),
    kind: "create",
    originalContent: null,
    proposedContent: "pending",
  });
  const db = new DatabaseSync(h.dbPath);
  db.exec(
    "ALTER TABLE edit_transactions DROP COLUMN session_id; ALTER TABLE edit_transactions DROP COLUMN reviewed_content; PRAGMA user_version=1;",
  );
  db.close();
  const restarted = await h.reopen();
  const pending = await restarted.restore();
  assert.equal(pending[0].txId, edit.txId);
  assert.equal(pending[0].sessionId, undefined);
  assert.deepEqual(h.writes, []);
});

async function proposeTwoChanges(h: Harness) {
  const target = h.file("two.txt");
  writeFileSync(target, "a\nb\nc\n");
  const tx = await h.service.propose({
    streamId: "two",
    filepath: target,
    kind: "modify",
    originalContent: "a\nb\nc\n",
    proposedContent: "A\nb\nC\n",
  });
  return { target, tx };
}

test("a version 2 database gains per-change review without losing edits", async () => {
  const h = harness();
  const { tx } = await proposeTwoChanges(h);
  const db = new DatabaseSync(h.dbPath);
  db.exec(
    "ALTER TABLE edit_transactions DROP COLUMN reviewed_content; PRAGMA user_version=2;",
  );
  db.close();
  const restarted = await h.reopen();
  assert.equal((await restarted.restore())[0].txId, tx.txId);
  const reviewed = await restarted.review(tx.txId, "A\nb\nc\n");
  assert.equal(reviewed?.reviewedContent, "A\nb\nc\n");
});

test("accept writes only the changes kept in review, also after a restart", async () => {
  const h = harness();
  const { target, tx } = await proposeTwoChanges(h);
  await h.service.review(tx.txId, "A\nb\nc\n");
  assert.equal(readFileSync(target, "utf8"), "a\nb\nc\n");
  const restarted = await h.reopen();
  await restarted.restore();
  const result = await restarted.settle({ txId: tx.txId, decision: "accept" });
  assert.equal(result.outcome, "applied");
  assert.equal(readFileSync(target, "utf8"), "A\nb\nc\n");
  await restarted.review(tx.txId, "late\n");
  const settled = await h.store.get(h.workspaceId, tx.txId);
  assert.equal(settled?.reviewedContent, "A\nb\nc\n");
});

test("a reviewed edit found on disk after a crash counts as applied", async () => {
  const h = harness();
  const { target, tx } = await proposeTwoChanges(h);
  await h.service.review(tx.txId, "A\nb\nc\n");
  await h.store.transition(h.workspaceId, tx.txId, ["proposed"], "approved");
  await h.store.transition(h.workspaceId, tx.txId, ["approved"], "applying");
  writeFileSync(target, "A\nb\nc\n");
  await (await h.reopen()).restore();
  const stored = await h.store.get(h.workspaceId, tx.txId);
  assert.equal(stored?.status, "applied");
});

test("undoing every rejected change restores the full edit", async () => {
  const h = harness();
  const { target, tx } = await proposeTwoChanges(h);
  await h.service.review(tx.txId, "A\nb\nc\n");
  const undone = await h.service.review(tx.txId, tx.proposedContent);
  assert.equal(undone?.reviewedContent, undefined);
  await h.service.settle({ txId: tx.txId, decision: "accept" });
  assert.equal(readFileSync(target, "utf8"), "A\nb\nC\n");
});

test("accepting with every change rejected is a rejection", async () => {
  const h = harness();
  const { tx } = await proposeTwoChanges(h);
  const created = await h.service.propose({
    streamId: "new",
    filepath: h.file("new.txt"),
    kind: "create",
    originalContent: null,
    proposedContent: "new\n",
  });
  await h.service.review(tx.txId, "a\nb\nc\n");
  await h.service.review(created.txId, "");
  for (const { txId } of [tx, created]) {
    const result = await h.service.settle({ txId, decision: "accept" });
    assert.equal(result.outcome, "rejected");
  }
  assert.deepEqual(h.writes, []);
});

test("an oversized review is refused and keeps the stored edit", async () => {
  const h = harness();
  const { tx } = await proposeTwoChanges(h);
  const kept = await h.service.review(tx.txId, "x".repeat(5 * 1024 * 1024 + 1));
  assert.equal(kept?.reviewedContent, undefined);
});

test("pending edit survives restart and settles in the new generation", async () => {
  const h = harness({ generation: 1 });
  setup(h);
  const target = h.file("a.txt");
  writeFileSync(target, "old\n");
  const tx = await h.service.propose({
    sessionId: "original-session",
    streamId: "s1",
    filepath: target,
    kind: "modify",
    originalContent: "old\n",
    proposedContent: "new\n",
  });
  // Simulate engine/app restart: new store+service, next generation.
  const restarted = await h.reopen(2);
  const pending = await restarted.restore();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].txId, tx.txId);
  assert.equal(pending[0].sessionId, "original-session");
  assert.equal(pending[0].proposedContent, "new\n");

  // Settler still holding the pre-restart generation may settle the
  // restored review; settlement re-stamps the current generation.
  const result = await restarted.settle({
    txId: tx.txId,
    workspaceId: h.workspaceId,
    engineGeneration: 1,
    decision: "accept",
  });
  assert.equal(result.outcome, "applied");
  assert.equal(readFileSync(target, "utf8"), "new\n");
  if (result.outcome === "applied") {
    assert.equal(result.tx.engineGeneration, 2);
  }
});

test("settlement is idempotent: replay and opposite decision do not rewrite", async () => {
  const h = harness();
  setup(h);
  const target = h.file("a.txt");
  writeFileSync(target, "old\n");
  const tx = await h.service.propose({
    streamId: "s1",
    filepath: target,
    kind: "modify",
    originalContent: "old\n",
    proposedContent: "new\n",
  });
  const first = await h.service.settle({
    txId: tx.txId,
    decision: "accept",
    idempotencyKey: "k1",
  });
  assert.equal(first.outcome, "applied");
  const replay = await h.service.settle({
    txId: tx.txId,
    decision: "accept",
    idempotencyKey: "k1",
  });
  assert.equal(replay.outcome, "already-settled");
  const opposite = await h.service.settle({
    txId: tx.txId,
    decision: "reject",
    idempotencyKey: "k2",
  });
  assert.equal(opposite.outcome, "already-settled");
  assert.equal(h.writes.length, 1, "exactly one write");
  assert.equal(readFileSync(target, "utf8"), "new\n");
});

test("concurrent settle from two store instances writes once", async () => {
  const h = harness();
  setup(h);
  const target = h.file("a.txt");
  writeFileSync(target, "old\n");
  const tx = await h.service.propose({
    streamId: "s1",
    filepath: target,
    kind: "modify",
    originalContent: "old\n",
    proposedContent: "new\n",
  });
  const other = await h.reopen(1);
  const [a, b] = await Promise.all([
    h.service.settle({ txId: tx.txId, decision: "accept" }),
    other.settle({ txId: tx.txId, decision: "accept" }),
  ]);
  const outcomes = [a.outcome, b.outcome].sort();
  assert.ok(outcomes.includes("applied"), JSON.stringify(outcomes));
  assert.equal(h.writes.length, 1, "conditional UPDATE admits one writer");
});

test("conflict when file changed, appeared, or vanished since propose", async () => {
  const h = harness();
  setup(h);

  const modified = h.file("modified.txt");
  writeFileSync(modified, "old\n");
  const tx1 = await h.service.propose({
    streamId: "s1",
    filepath: modified,
    kind: "modify",
    originalContent: "old\n",
    proposedContent: "new\n",
  });
  writeFileSync(modified, "user edit\n");
  const r1 = await h.service.settle({ txId: tx1.txId, decision: "accept" });
  assert.equal(r1.outcome, "conflict");
  assert.equal(readFileSync(modified, "utf8"), "user edit\n", "no overwrite");
  assert.equal(
    (await h.store.get(h.workspaceId, tx1.txId))?.status,
    "conflicted",
  );

  const appeared = h.file("appeared.txt");
  const tx2 = await h.service.propose({
    streamId: "s2",
    filepath: appeared,
    kind: "create",
    originalContent: null,
    proposedContent: "new\n",
  });
  writeFileSync(appeared, "someone else\n");
  const r2 = await h.service.settle({ txId: tx2.txId, decision: "accept" });
  assert.equal(r2.outcome, "conflict");
  assert.equal(readFileSync(appeared, "utf8"), "someone else\n");

  const vanished = h.file("vanished.txt");
  writeFileSync(vanished, "old\n");
  const tx3 = await h.service.propose({
    streamId: "s3",
    filepath: vanished,
    kind: "modify",
    originalContent: "old\n",
    proposedContent: "new\n",
  });
  rmSync(vanished);
  const r3 = await h.service.settle({ txId: tx3.txId, decision: "accept" });
  assert.equal(r3.outcome, "conflict");
  assert.equal(existsSync(vanished), false);
});

test("wrong workspace and stale generation settles are denied", async () => {
  const h = harness({ generation: 3 });
  setup(h);
  const target = h.file("a.txt");
  writeFileSync(target, "old\n");
  const tx = await h.service.propose({
    streamId: "s1",
    filepath: target,
    kind: "modify",
    originalContent: "old\n",
    proposedContent: "new\n",
  });

  const wrongWs = await h.service.settle({
    txId: tx.txId,
    workspaceId: "00000000-0000-5000-8000-000000000000",
    decision: "accept",
  });
  assert.equal(wrongWs.outcome, "denied");

  // A settler from generation 2 cannot have seen a generation-3 tx.
  const stale = await h.service.settle({
    txId: tx.txId,
    workspaceId: h.workspaceId,
    engineGeneration: 2,
    decision: "accept",
  });
  assert.equal(stale.outcome, "denied");
  assert.equal(readFileSync(target, "utf8"), "old\n");
  assert.equal((await h.store.get(h.workspaceId, tx.txId))?.status, "proposed");

  // The same tx_id addressed to another workspace's engine is denied,
  // and that engine cannot even see it in its pending list.
  const otherDir = mkdtempSync(join(tmpdir(), "edit-tx-other-"));
  const otherStore = new EditTransactionStore(nodeSqliteAdapter(h.dbPath));
  const otherService = new EditTransactionService(otherStore, {
    workspaceId: workspaceIdForPath(otherDir),
    workspacePath: otherDir,
    engineGeneration: 3,
    io: { read: async () => null, write: async () => undefined },
  });
  const cross = await otherService.settle({
    txId: tx.txId,
    decision: "accept",
  });
  assert.equal(cross.outcome, "denied");
  assert.deepEqual(await otherService.listPending(), []);
});

test("illegal transitions throw; terminal states are final", async () => {
  const h = harness();
  setup(h);
  const target = h.file("a.txt");
  const tx = await h.service.propose({
    streamId: "s1",
    filepath: target,
    kind: "create",
    originalContent: null,
    proposedContent: "new\n",
  });
  await assert.rejects(
    h.store.transition(h.workspaceId, tx.txId, ["proposed"], "applied"),
    /Illegal edit transaction transition/,
  );
  await h.service.settle({ txId: tx.txId, decision: "reject" });
  const moved = await h.store.transition(
    h.workspaceId,
    tx.txId,
    ["proposed"],
    "approved",
  );
  assert.equal(moved, false, "conditional update cannot resurrect settled tx");
});

test("stale proposed transactions expire on restore and on settle", async () => {
  let now = 1_000_000;
  const h = harness({ ttlMs: 1000, now: () => now });
  setup(h);
  const target = h.file("a.txt");
  const tx = await h.service.propose({
    streamId: "s1",
    filepath: target,
    kind: "create",
    originalContent: null,
    proposedContent: "new\n",
  });
  now += 2000;
  const restarted = await h.reopen(2);
  // reopen uses the same now/ttl via harness closure
  const pending = await restarted.restore();
  assert.deepEqual(pending, []);
  assert.equal((await h.store.get(h.workspaceId, tx.txId))?.status, "expired");

  const tx2 = await h.service.propose({
    streamId: "s2",
    filepath: target,
    kind: "create",
    originalContent: null,
    proposedContent: "new\n",
  });
  now += 2000;
  const result = await h.service.settle({ txId: tx2.txId, decision: "accept" });
  assert.equal(result.outcome, "expired");
  assert.equal(existsSync(target), false);
});

test("crash mid-applying reconciles by on-disk hash on restore", async () => {
  const h = harness();
  setup(h);

  // Case 1: write landed, mark did not -> applied.
  const a = h.file("a.txt");
  writeFileSync(a, "old\n");
  const txA = await h.service.propose({
    streamId: "sa",
    filepath: a,
    kind: "modify",
    originalContent: "old\n",
    proposedContent: "new\n",
  });
  await h.store.transition(h.workspaceId, txA.txId, ["proposed"], "approved");
  await h.store.transition(h.workspaceId, txA.txId, ["approved"], "applying");
  writeFileSync(a, "new\n");

  // Case 2: nothing written -> back to proposed for re-review.
  const b = h.file("b.txt");
  writeFileSync(b, "old\n");
  const txB = await h.service.propose({
    streamId: "sb",
    filepath: b,
    kind: "modify",
    originalContent: "old\n",
    proposedContent: "new\n",
  });
  await h.store.transition(h.workspaceId, txB.txId, ["proposed"], "approved");
  await h.store.transition(h.workspaceId, txB.txId, ["approved"], "applying");

  // Case 3: approved but never applying -> proposed (no silent resume).
  const c = h.file("c.txt");
  writeFileSync(c, "old\n");
  const txC = await h.service.propose({
    streamId: "sc",
    filepath: c,
    kind: "modify",
    originalContent: "old\n",
    proposedContent: "new\n",
  });
  await h.store.transition(h.workspaceId, txC.txId, ["proposed"], "approved");

  const restarted = await h.reopen(2);
  const pending = await restarted.restore();
  assert.equal((await h.store.get(h.workspaceId, txA.txId))?.status, "applied");
  assert.deepEqual(
    pending.map((tx) => tx.txId).sort(),
    [txB.txId, txC.txId].sort(),
  );
  assert.equal(readFileSync(b, "utf8"), "old\n");
  assert.equal(readFileSync(c, "utf8"), "old\n");
});

test("legacy streamId/filepath settle; ambiguous filepath denied", async () => {
  const h = harness();
  setup(h);
  const target = h.file("a.txt");
  writeFileSync(target, "old\n");
  await h.service.propose({
    streamId: "s1",
    filepath: target,
    kind: "modify",
    originalContent: "old\n",
    proposedContent: "one\n",
  });
  await h.service.propose({
    streamId: "s2",
    filepath: target,
    kind: "modify",
    originalContent: "old\n",
    proposedContent: "two\n",
  });
  const ambiguous = await h.service.settle({
    filepath: target,
    decision: "accept",
  });
  assert.equal(ambiguous.outcome, "ambiguous");
  assert.equal(readFileSync(target, "utf8"), "old\n");

  const byStream = await h.service.settle({
    streamId: "s1",
    filepath: target,
    decision: "accept",
  });
  assert.equal(byStream.outcome, "applied");
  assert.equal(readFileSync(target, "utf8"), "one\n");

  const missing = await h.service.settle({ decision: "reject" });
  assert.equal(missing.outcome, "not-found");
});
