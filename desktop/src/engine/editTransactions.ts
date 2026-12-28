/**
 * Durable edit transactions (Phase 2 PR-2.1, ADR-03).
 *
 * Every agent edit is a transaction persisted in SQLite under Electron
 * `userData` (path injected by main via CONTINUE_EDIT_TX_DB; never
 * inside the workspace, where repo content could tamper with it),
 * scoped by `workspace_id` + `tx_id`. The row is committed BEFORE the
 * diff is shown (`proposed`), so a crash/restart between propose and
 * settle restores the pending review instead of losing the edit.
 * New files go through review exactly like modifications; there is no
 * immediate-write bypass.
 *
 * State machine (anything else is an error, never a silent no-op):
 *
 *   proposed -> approved -> applying -> applied
 *      |           |           |  \-> conflicted (file changed on disk)
 *      |           |           \-> failed     (write/verify error)
 *      \-> rejected \-> expired (also proposed -> expired)
 *
 * Settlement is by tx_id + workspace_id + engine generation and is
 * idempotent: the decision is claimed with a conditional UPDATE
 * (`... WHERE workspace_id=? AND tx_id=? AND status='proposed'`), so
 * concurrent or replayed accept/reject can write at most once, and a
 * replay returns the recorded outcome. Accept re-reads the file and
 * compares hashes immediately before writing; a mismatch (modified,
 * appeared for a create, vanished for a modify) marks `conflicted`
 * and writes nothing. Reject never touches disk.
 *
 * Restore (engine start): stale `proposed`/`approved` expire, a tx
 * left in `applying` by a crash is reconciled against on-disk hashes
 * (post-image present -> `applied`; pre-image intact -> back to
 * `proposed` for re-review; anything else -> `conflicted`), an
 * `approved` tx returns to `proposed` (approval never silently
 * resumes across a restart), and the surviving `proposed` rows are
 * re-emitted as pending reviews. Restored txs keep their original
 * generation stamp; settlement re-stamps the current generation.
 *
 * The store talks to SQLite through a minimal adapter so the exact
 * same SQL runs on `@vscode/sqlite3` in the packaged engine and on
 * `node:sqlite` in unit tests (the native binding is Electron-ABI and
 * cannot load under plain Node). Failure to open the DB fails closed:
 * callers must not fall back to unrecorded writes.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";

export type EditTxStatus =
  | "proposed"
  | "approved"
  | "applying"
  | "applied"
  | "rejected"
  | "expired"
  | "failed"
  | "conflicted";

export type EditTxKind = "create" | "modify";

export type EditTxOutcome =
  "applied" | "rejected" | "expired" | "failed" | "conflict";

/** Legal transitions; enforced on every conditional UPDATE. */
export const EDIT_TX_TRANSITIONS: Record<EditTxStatus, EditTxStatus[]> = {
  proposed: ["approved", "rejected", "expired"],
  approved: ["applying", "expired", "proposed"], // proposed: restore re-review
  applying: ["applied", "conflicted", "failed", "proposed"], // proposed: crash reconcile
  applied: [],
  rejected: [],
  expired: [],
  failed: [],
  conflicted: [],
};

export const EDIT_TX_TERMINAL: ReadonlySet<EditTxStatus> = new Set([
  "applied",
  "rejected",
  "expired",
  "failed",
  "conflicted",
]);

/** Proposed edits older than this are expired on restore/settle. */
export const EDIT_TX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Refuse to persist (and therefore to propose) larger contents. */
export const EDIT_TX_MAX_CONTENT_BYTES = 5 * 1024 * 1024;

export interface EditTransaction {
  txId: string;
  sessionId?: string;
  workspaceId: string;
  workspacePath: string;
  engineGeneration: number;
  streamId: string;
  toolCallId?: string;
  /** File URI as resolved by the engine (policy-checked on read/write). */
  filepath: string;
  kind: EditTxKind;
  /** Null for `create` (file did not exist at propose time). */
  originalContent: string | null;
  proposedContent: string;
  reviewedContent?: string;
  originalHash: string | null;
  proposedHash: string;
  status: EditTxStatus;
  createdAt: number;
  updatedAt: number;
  settledAt?: number;
  settleOutcome?: EditTxOutcome;
  idempotencyKey?: string;
}

export function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** Minimal SQLite surface used by the store; see module doc. */
export interface SqliteAdapter {
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  get(sql: string, params?: unknown[]): Promise<any | undefined>;
  all(sql: string, params?: unknown[]): Promise<any[]>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * Production adapter over `@vscode/sqlite3` (esbuild-external in the
 * engine bundle). Loaded lazily so importing this module never touches
 * the native binding.
 */
export function openVscodeSqlite(dbPath: string): Promise<SqliteAdapter> {
  mkdirSync(dirname(dbPath), { recursive: true });
  const require = createRequire(import.meta.url);
  const sqlite3 = require("@vscode/sqlite3");
  return new Promise((resolvePromise, reject) => {
    const db = new sqlite3.Database(dbPath, (err: Error | null) => {
      if (err) {
        reject(err);
        return;
      }
      // User-only DB file (ADR-03); best effort, WAL sidecars included.
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          chmodSync(dbPath + suffix, 0o600);
        } catch {
          // Sidecars may not exist yet; the main file is what matters.
        }
      }
      resolvePromise({
        run: (sql, params = []) =>
          new Promise((res, rej) => {
            db.run(sql, params, function (this: any, e: Error | null) {
              if (e) rej(e);
              else res({ changes: this.changes ?? 0 });
            });
          }),
        get: (sql, params = []) =>
          new Promise((res, rej) => {
            db.get(sql, params, (e: Error | null, row: any) =>
              e ? rej(e) : res(row),
            );
          }),
        all: (sql, params = []) =>
          new Promise((res, rej) => {
            db.all(sql, params, (e: Error | null, rows: any[]) =>
              e ? rej(e) : res(rows),
            );
          }),
        exec: (sql) =>
          new Promise((res, rej) => {
            db.exec(sql, (e: Error | null) => (e ? rej(e) : res()));
          }),
        close: () =>
          new Promise((res, rej) => {
            db.close((e: Error | null) => (e ? rej(e) : res()));
          }),
      });
    });
  });
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS edit_transactions (
  tx_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  engine_generation INTEGER NOT NULL,
  stream_id TEXT NOT NULL,
  tool_call_id TEXT,
  filepath TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('create', 'modify')),
  original_content TEXT,
  proposed_content TEXT NOT NULL,
  original_hash TEXT,
  proposed_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'proposed', 'approved', 'applying', 'applied',
    'rejected', 'expired', 'failed', 'conflicted')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  settled_at INTEGER,
  settle_outcome TEXT,
  idempotency_key TEXT,
  PRIMARY KEY (workspace_id, tx_id)
);
CREATE INDEX IF NOT EXISTS edit_tx_workspace_status
  ON edit_transactions (workspace_id, status, created_at);
CREATE INDEX IF NOT EXISTS edit_tx_workspace_stream
  ON edit_transactions (workspace_id, stream_id);
`;

export const contentToApply = (tx: EditTransaction) =>
  tx.reviewedContent ?? tx.proposedContent;

function rowToTx(row: any): EditTransaction {
  return {
    txId: row.tx_id,
    sessionId: row.session_id ?? undefined,
    workspaceId: row.workspace_id,
    workspacePath: row.workspace_path,
    engineGeneration: row.engine_generation,
    streamId: row.stream_id,
    toolCallId: row.tool_call_id ?? undefined,
    filepath: row.filepath,
    kind: row.kind,
    originalContent: row.original_content,
    proposedContent: row.proposed_content,
    reviewedContent: row.reviewed_content ?? undefined,
    originalHash: row.original_hash,
    proposedHash: row.proposed_hash,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    settledAt: row.settled_at ?? undefined,
    settleOutcome: row.settle_outcome ?? undefined,
    idempotencyKey: row.idempotency_key ?? undefined,
  };
}

export interface ProposeInput {
  txId?: string;
  sessionId?: string;
  workspaceId: string;
  workspacePath: string;
  engineGeneration: number;
  streamId: string;
  toolCallId?: string;
  filepath: string;
  kind: EditTxKind;
  originalContent: string | null;
  proposedContent: string;
}

export class EditTransactionStore {
  private readonly db: SqliteAdapter;
  private readonly now: () => number;
  private initPromise: Promise<void> | undefined;

  constructor(db: SqliteAdapter, opts: { now?: () => number } = {}) {
    this.db = db;
    this.now = opts.now ?? Date.now;
  }

  /** Open pragmas + schema. Idempotent; safe under concurrent engines. */
  init(): Promise<void> {
    this.initPromise ??= (async () => {
      // WAL + busy timeout: one engine per workspace, but all engines
      // share this one userData file. synchronous=FULL makes the
      // proposed-row commit durable before the diff is shown.
      await this.db.exec(
        "PRAGMA journal_mode=WAL;" +
          "PRAGMA busy_timeout=5000;" +
          "PRAGMA synchronous=FULL;",
      );
      await this.db.exec(SCHEMA);
      if ((await this.db.get("PRAGMA user_version")).user_version >= 3) return;
      await this.db.exec("BEGIN IMMEDIATE");
      try {
        const row = await this.db.get("PRAGMA user_version");
        if (row.user_version < 2) {
          await this.db.exec(
            "ALTER TABLE edit_transactions ADD COLUMN session_id TEXT; PRAGMA user_version=2;",
          );
        }
        if (row.user_version < 3) {
          await this.db.exec(
            "ALTER TABLE edit_transactions ADD COLUMN reviewed_content TEXT; PRAGMA user_version=3;",
          );
        }
        await this.db.exec("COMMIT");
      } catch (error) {
        await this.db.exec("ROLLBACK");
        throw error;
      }
    })();
    return this.initPromise;
  }

  async propose(input: ProposeInput): Promise<EditTransaction> {
    await this.init();
    for (const content of [input.originalContent, input.proposedContent]) {
      if (
        content !== null &&
        Buffer.byteLength(content, "utf8") > EDIT_TX_MAX_CONTENT_BYTES
      ) {
        throw new Error(
          `Edit transaction content exceeds ${EDIT_TX_MAX_CONTENT_BYTES} bytes; refusing to propose`,
        );
      }
    }
    if (input.kind === "create" && input.originalContent !== null) {
      throw new Error("create transaction must have null originalContent");
    }
    if (input.kind === "modify" && input.originalContent === null) {
      throw new Error("modify transaction must have originalContent");
    }
    if (
      input.kind === "modify" &&
      input.originalContent === input.proposedContent
    ) {
      throw new Error("modify transaction must change file contents");
    }
    const now = this.now();
    const tx: EditTransaction = {
      txId: input.txId ?? randomUUID(),
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      workspacePath: input.workspacePath,
      engineGeneration: input.engineGeneration,
      streamId: input.streamId,
      toolCallId: input.toolCallId,
      filepath: input.filepath,
      kind: input.kind,
      originalContent: input.originalContent,
      proposedContent: input.proposedContent,
      originalHash:
        input.originalContent === null
          ? null
          : hashContent(input.originalContent),
      proposedHash: hashContent(input.proposedContent),
      status: "proposed",
      createdAt: now,
      updatedAt: now,
    };
    await this.db.run(
      `INSERT INTO edit_transactions (
         tx_id, workspace_id, workspace_path, engine_generation,
         stream_id, tool_call_id, filepath, kind, original_content,
         proposed_content, original_hash, proposed_hash, status,
         created_at, updated_at, session_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?, ?)`,
      [
        tx.txId,
        tx.workspaceId,
        tx.workspacePath,
        tx.engineGeneration,
        tx.streamId,
        tx.toolCallId ?? null,
        tx.filepath,
        tx.kind,
        tx.originalContent,
        tx.proposedContent,
        tx.originalHash,
        tx.proposedHash,
        tx.createdAt,
        tx.updatedAt,
        tx.sessionId ?? null,
      ],
    );
    return tx;
  }

  /** Scoped lookup: a tx is only visible inside its own workspace. */
  async get(
    workspaceId: string,
    txId: string,
  ): Promise<EditTransaction | undefined> {
    await this.init();
    const row = await this.db.get(
      "SELECT * FROM edit_transactions WHERE workspace_id=? AND tx_id=?",
      [workspaceId, txId],
    );
    return row ? rowToTx(row) : undefined;
  }

  /** Unscoped existence check, only to report cross-workspace denial. */
  async getAnyWorkspace(txId: string): Promise<EditTransaction | undefined> {
    await this.init();
    const row = await this.db.get(
      "SELECT * FROM edit_transactions WHERE tx_id=?",
      [txId],
    );
    return row ? rowToTx(row) : undefined;
  }

  async listByStatus(
    workspaceId: string,
    status: EditTxStatus,
  ): Promise<EditTransaction[]> {
    await this.init();
    const rows = await this.db.all(
      `SELECT * FROM edit_transactions
        WHERE workspace_id=? AND status=? ORDER BY created_at ASC`,
      [workspaceId, status],
    );
    return rows.map(rowToTx);
  }

  /**
   * Legacy settle resolution (pre-2.1 GUI posts streamId/filepath
   * only). StreamId may repeat (edit mode uses a constant), so the
   * latest proposed tx wins; filepath-only with several proposed txs
   * is ambiguous and must not guess.
   */
  async findProposed(
    workspaceId: string,
    selector: { streamId?: string; filepath?: string },
  ): Promise<
    | { tx: EditTransaction }
    | { ambiguous: EditTransaction[] }
    | { tx?: undefined }
  > {
    await this.init();
    if (selector.streamId) {
      const row = await this.db.get(
        `SELECT * FROM edit_transactions
          WHERE workspace_id=? AND stream_id=? AND status='proposed'
          ORDER BY created_at DESC LIMIT 1`,
        [workspaceId, selector.streamId],
      );
      if (row) return { tx: rowToTx(row) };
    }
    if (selector.filepath) {
      const rows = await this.db.all(
        `SELECT * FROM edit_transactions
          WHERE workspace_id=? AND filepath=? AND status='proposed'
          ORDER BY created_at ASC`,
        [workspaceId, selector.filepath],
      );
      if (rows.length === 1) return { tx: rowToTx(rows[0]) };
      if (rows.length > 1) return { ambiguous: rows.map(rowToTx) };
    }
    return {};
  }

  /**
   * Conditional state transition — the idempotency primitive. Returns
   * true only for the caller that actually moved the row; concurrent
   * or replayed settlers observe false and re-read the outcome.
   * Illegal transitions throw instead of silently no-oping.
   */
  async transition(
    workspaceId: string,
    txId: string,
    from: EditTxStatus[],
    to: EditTxStatus,
    patch: {
      engineGeneration?: number;
      settleOutcome?: EditTxOutcome;
      idempotencyKey?: string;
    } = {},
  ): Promise<boolean> {
    await this.init();
    for (const status of from) {
      if (!EDIT_TX_TRANSITIONS[status].includes(to)) {
        throw new Error(
          `Illegal edit transaction transition ${status} -> ${to}`,
        );
      }
    }
    const now = this.now();
    const settled = EDIT_TX_TERMINAL.has(to);
    const placeholders = from.map(() => "?").join(", ");
    const { changes } = await this.db.run(
      `UPDATE edit_transactions
          SET status=?, updated_at=?,
              settled_at=CASE WHEN ? THEN ? ELSE settled_at END,
              settle_outcome=COALESCE(?, settle_outcome),
              idempotency_key=COALESCE(?, idempotency_key),
              engine_generation=COALESCE(?, engine_generation)
        WHERE workspace_id=? AND tx_id=? AND status IN (${placeholders})`,
      [
        to,
        now,
        settled ? 1 : 0,
        now,
        patch.settleOutcome ?? null,
        patch.idempotencyKey ?? null,
        patch.engineGeneration ?? null,
        workspaceId,
        txId,
        ...from,
      ],
    );
    return changes === 1;
  }

  async setReviewedContent(
    workspaceId: string,
    txId: string,
    content: string,
  ): Promise<void> {
    await this.init();
    await this.db.run(
      `UPDATE edit_transactions
          SET reviewed_content=NULLIF(?, proposed_content), updated_at=?
        WHERE workspace_id=? AND tx_id=? AND status='proposed'`,
      [content, this.now(), workspaceId, txId],
    );
  }

  /** Expire proposed/approved txs older than the TTL. Returns count. */
  async expireStale(
    workspaceId: string,
    ttlMs: number = EDIT_TX_TTL_MS,
  ): Promise<number> {
    await this.init();
    const cutoff = this.now() - ttlMs;
    const { changes } = await this.db.run(
      `UPDATE edit_transactions
          SET status='expired', settle_outcome='expired',
              settled_at=?, updated_at=?
        WHERE workspace_id=? AND status IN ('proposed', 'approved')
          AND created_at < ?`,
      [this.now(), this.now(), workspaceId, cutoff],
    );
    return changes;
  }

  /**
   * Retention: strip contents from settled rows past the window (the
   * audit row with hashes/outcome stays), then delete very old rows.
   */
  async pruneSettled(
    workspaceId: string,
    opts: { stripContentsAfterMs?: number; deleteAfterMs?: number } = {},
  ): Promise<void> {
    await this.init();
    const stripAfter = opts.stripContentsAfterMs ?? EDIT_TX_TTL_MS;
    const deleteAfter = opts.deleteAfterMs ?? 90 * 24 * 60 * 60 * 1000;
    await this.db.run(
      `UPDATE edit_transactions
          SET original_content=NULL, proposed_content=''
        WHERE workspace_id=? AND settled_at IS NOT NULL
          AND settled_at < ? AND proposed_content != ''`,
      [workspaceId, this.now() - stripAfter],
    );
    await this.db.run(
      `DELETE FROM edit_transactions
        WHERE workspace_id=? AND settled_at IS NOT NULL AND settled_at < ?`,
      [workspaceId, this.now() - deleteAfter],
    );
  }

  async close(): Promise<void> {
    await this.db.close();
  }
}

/** File access for settlement, injected so tests use a temp workspace. */
export interface EditTxFileIo {
  /** Current content, or null when the file does not exist. Throws on denial. */
  read(filepath: string): Promise<string | null>;
  write(filepath: string, content: string): Promise<void>;
}

export interface SettleRequest {
  txId?: string;
  streamId?: string;
  filepath?: string;
  workspaceId?: string;
  engineGeneration?: number;
  decision: "accept" | "reject";
  idempotencyKey?: string;
}

export type SettleResult =
  | {
      outcome: EditTxOutcome;
      tx: EditTransaction;
      currentContent?: string | null;
    }
  | { outcome: "already-settled"; tx: EditTransaction }
  | { outcome: "in-progress"; tx: EditTransaction }
  | {
      outcome: "not-found" | "denied" | "ambiguous";
      message: string;
      tx?: EditTransaction;
    };

export interface EditTxServiceOptions {
  workspaceId: string;
  workspacePath: string;
  engineGeneration: number;
  io: EditTxFileIo;
  ttlMs?: number;
  now?: () => number;
}

/**
 * Settlement/restore orchestration for one workspace's engine. All
 * file writes for agent edits go through {@link settle}; nothing else
 * in the engine may write a proposed edit directly.
 */
export class EditTransactionService {
  private readonly store: EditTransactionStore;
  private readonly opts: EditTxServiceOptions;
  private readonly now: () => number;
  /** Serialize read/compare/write/verify for transactions targeting one file. */
  private readonly fileLocks = new Map<string, Promise<void>>();

  constructor(store: EditTransactionStore, opts: EditTxServiceOptions) {
    this.store = store;
    this.opts = opts;
    this.now = opts.now ?? Date.now;
  }

  get workspaceId(): string {
    return this.opts.workspaceId;
  }

  get engineGeneration(): number {
    return this.opts.engineGeneration;
  }

  async propose(input: {
    txId?: string;
    sessionId?: string;
    streamId: string;
    toolCallId?: string;
    filepath: string;
    kind: EditTxKind;
    originalContent: string | null;
    proposedContent: string;
  }): Promise<EditTransaction> {
    return this.store.propose({
      ...input,
      workspaceId: this.opts.workspaceId,
      workspacePath: this.opts.workspacePath,
      engineGeneration: this.opts.engineGeneration,
    });
  }

  async review(
    txId: string,
    content: string,
  ): Promise<EditTransaction | undefined> {
    const { workspaceId } = this.opts;
    if (Buffer.byteLength(content, "utf8") <= EDIT_TX_MAX_CONTENT_BYTES) {
      await this.store.setReviewedContent(workspaceId, txId, content);
    }
    return this.store.get(workspaceId, txId);
  }

  async listPending(): Promise<EditTransaction[]> {
    return this.store.listByStatus(this.opts.workspaceId, "proposed");
  }

  /**
   * Startup reconciliation; returns the pending reviews to re-emit.
   * See module doc for the applying/approved rules.
   */
  async restore(): Promise<EditTransaction[]> {
    const { workspaceId } = this.opts;
    await this.store.expireStale(workspaceId, this.opts.ttlMs);
    for (const tx of await this.store.listByStatus(workspaceId, "applying")) {
      const current = await this.opts.io
        .read(tx.filepath)
        .catch(() => undefined);
      if (
        current !== undefined &&
        current !== null &&
        hashContent(current) === hashContent(contentToApply(tx))
      ) {
        // Crash between write and mark: the edit is on disk.
        await this.store.transition(
          workspaceId,
          tx.txId,
          ["applying"],
          "applied",
          {
            settleOutcome: "applied",
            engineGeneration: this.opts.engineGeneration,
          },
        );
      } else if (
        current !== undefined &&
        ((tx.kind === "create" && current === null) ||
          (tx.kind === "modify" &&
            current !== null &&
            hashContent(current) === tx.originalHash))
      ) {
        // Nothing was written; the user reviews again before any write.
        await this.store.transition(
          workspaceId,
          tx.txId,
          ["applying"],
          "proposed",
          {
            engineGeneration: this.opts.engineGeneration,
          },
        );
      } else {
        await this.store.transition(
          workspaceId,
          tx.txId,
          ["applying"],
          "conflicted",
          {
            settleOutcome: "conflict",
            engineGeneration: this.opts.engineGeneration,
          },
        );
      }
    }
    for (const tx of await this.store.listByStatus(workspaceId, "approved")) {
      await this.store.transition(
        workspaceId,
        tx.txId,
        ["approved"],
        "proposed",
        {
          engineGeneration: this.opts.engineGeneration,
        },
      );
    }
    await this.store.pruneSettled(workspaceId).catch(() => undefined);
    return this.listPending();
  }

  async settle(req: SettleRequest): Promise<SettleResult> {
    const { workspaceId } = this.opts;
    if (req.workspaceId && req.workspaceId !== workspaceId) {
      return {
        outcome: "denied",
        message: `Settle workspace ${req.workspaceId} does not match engine workspace ${workspaceId}`,
      };
    }
    let tx: EditTransaction | undefined;
    if (req.txId) {
      tx = await this.store.get(workspaceId, req.txId);
      if (!tx) {
        const elsewhere = await this.store.getAnyWorkspace(req.txId);
        return elsewhere
          ? {
              outcome: "denied",
              message: `Transaction ${req.txId} belongs to another workspace`,
            }
          : {
              outcome: "not-found",
              message: `Unknown transaction ${req.txId}`,
            };
      }
    } else {
      const found = await this.store.findProposed(workspaceId, req);
      if ("ambiguous" in found) {
        return {
          outcome: "ambiguous",
          message:
            `${found.ambiguous.length} proposed transactions for ` +
            `${req.filepath}; settle by txId`,
        };
      }
      tx = found.tx;
      if (!tx) {
        return {
          outcome: "not-found",
          message: "No proposed transaction matches settle request",
        };
      }
    }

    // Generation guard: a settler from an older generation may settle
    // a tx that was already pending then (restored review), but never
    // a tx proposed by the current generation, which it cannot have
    // seen. Settlement re-stamps the current generation.
    if (
      req.engineGeneration !== undefined &&
      req.engineGeneration < this.opts.engineGeneration &&
      tx.engineGeneration >= this.opts.engineGeneration
    ) {
      return {
        outcome: "denied",
        message:
          `Stale engine generation ${req.engineGeneration} cannot settle ` +
          `transaction from generation ${tx.engineGeneration}`,
        tx,
      };
    }

    if (EDIT_TX_TERMINAL.has(tx.status)) {
      return { outcome: "already-settled", tx };
    }
    if (tx.status === "applying") {
      return { outcome: "in-progress", tx };
    }
    if (
      tx.status === "proposed" &&
      this.now() - tx.createdAt > (this.opts.ttlMs ?? EDIT_TX_TTL_MS)
    ) {
      const moved = await this.store.transition(
        workspaceId,
        tx.txId,
        ["proposed"],
        "expired",
        { settleOutcome: "expired", idempotencyKey: req.idempotencyKey },
      );
      const fresh = (await this.store.get(workspaceId, tx.txId)) ?? tx;
      return moved
        ? { outcome: "expired", tx: fresh }
        : { outcome: "already-settled", tx: fresh };
    }

    const everyChangeRejected =
      tx.reviewedContent !== undefined &&
      tx.reviewedContent === (tx.originalContent ?? "");
    if (req.decision === "reject" || everyChangeRejected) {
      // Reject is only legal from proposed (ADR-03); an approved tx is
      // already being applied by whoever approved it.
      if (tx.status !== "proposed") {
        return { outcome: "in-progress", tx };
      }
      const moved = await this.store.transition(
        workspaceId,
        tx.txId,
        ["proposed"],
        "rejected",
        {
          settleOutcome: "rejected",
          idempotencyKey: req.idempotencyKey,
          engineGeneration: this.opts.engineGeneration,
        },
      );
      const fresh = (await this.store.get(workspaceId, tx.txId)) ?? tx;
      return moved
        ? { outcome: "rejected", tx: fresh }
        : this.classifyLostRace(fresh);
    }

    // Accept: claim proposed -> approved (idempotency gate), then
    // approved -> applying, conflict-check, write, verify, applied.
    if (tx.status === "proposed") {
      const claimed = await this.store.transition(
        workspaceId,
        tx.txId,
        ["proposed"],
        "approved",
        {
          idempotencyKey: req.idempotencyKey,
          engineGeneration: this.opts.engineGeneration,
        },
      );
      if (!claimed) {
        const fresh = (await this.store.get(workspaceId, tx.txId)) ?? tx;
        return this.classifyLostRace(fresh);
      }
    }
    const applying = await this.store.transition(
      workspaceId,
      tx.txId,
      ["approved"],
      "applying",
      { engineGeneration: this.opts.engineGeneration },
    );
    if (!applying) {
      const fresh = (await this.store.get(workspaceId, tx.txId)) ?? tx;
      return this.classifyLostRace(fresh);
    }
    return this.applyClaimed(
      (await this.store.get(workspaceId, tx.txId)) ?? tx,
    );
  }

  private classifyLostRace(tx: EditTransaction): SettleResult {
    if (EDIT_TX_TERMINAL.has(tx.status)) {
      return { outcome: "already-settled", tx };
    }
    return { outcome: "in-progress", tx };
  }

  /**
   * Run the complete settlement critical section under a per-file lock.
   * Different tx_ids for the same filepath must not both validate against
   * the same pre-image and then overwrite one another.
   */
  private async withFileLock<T>(
    filepath: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.fileLocks.get(filepath) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.fileLocks.set(filepath, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.fileLocks.get(filepath) === current) {
        this.fileLocks.delete(filepath);
      }
    }
  }

  /** Conflict-check + write + verify for a tx already in `applying`. */
  private async applyClaimed(tx: EditTransaction): Promise<SettleResult> {
    return this.withFileLock(tx.filepath, async () => {
      const { workspaceId } = this.opts;
      const finish = async (
        to: "applied" | "conflicted" | "failed",
        outcome: EditTxOutcome,
        currentContent?: string | null,
      ): Promise<SettleResult> => {
        await this.store.transition(workspaceId, tx.txId, ["applying"], to, {
          settleOutcome: outcome,
          engineGeneration: this.opts.engineGeneration,
        });
        const fresh = (await this.store.get(workspaceId, tx.txId)) ?? tx;
        return { outcome, tx: fresh, currentContent };
      };
      let current: string | null;
      try {
        current = await this.opts.io.read(tx.filepath);
      } catch {
        return finish("failed", "failed");
      }
      const conflicted =
        tx.kind === "create"
          ? current !== null
          : current === null || hashContent(current) !== tx.originalHash;
      if (conflicted) {
        // File changed since propose: never blind-overwrite. The user
        // re-proposes against current content (new tx_id).
        return finish("conflicted", "conflict", current);
      }
      try {
        const content = contentToApply(tx);
        await this.opts.io.write(tx.filepath, content);
        const written = await this.opts.io.read(tx.filepath);
        if (written === null || hashContent(written) !== hashContent(content)) {
          return finish("failed", "failed", written);
        }
      } catch {
        return finish("failed", "failed");
      }
      return finish("applied", "applied");
    });
  }
}
