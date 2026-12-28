import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  DecompositionPlan,
  validateDecompositionPlan,
} from "@continuedev/shared/subagents/decompositionPlan";
import {
  ApprovalReason,
  ApprovalState,
  normalizeApprovalState,
  normalizeRepairHistoryEntry,
  RepairHistoryEntry,
} from "@continuedev/shared/subagents/repairReplan";
import {
  CheckRecord,
  normalizeCheckRecord,
} from "@continuedev/shared/subagents/verification";
import { redactSecrets } from "@continuedev/shared/util/errorReport";
import type {
  WorkerRoutingTrace,
  WorkerSchedulingState,
} from "@continuedev/shared/subagents/workerResult";

import { getContinueGlobalPath } from "../util/paths";

/**
 * Durable worker journal (issue #443, Phase C slice).
 *
 * Append-only, versioned, fsynced JSONL event log. SQLite was the
 * issue preference, but the existing SQLite infrastructure is owned
 * by indexing/desktop boundaries and adding a native dependency or a
 * second database for this slice carries install risk on every
 * platform. JSONL with a monotonic sequence cursor gives the same
 * replay semantics for lifecycle events: persist before notify,
 * replay after a cursor, stale cursors get an explicit snapshot
 * signal, duplicate delivery is idempotent by event id and seq.
 * Token deltas and unbounded tool output are never stored: payloads
 * are redacted and capped. Unknown side effects are never blindly
 * retried; they classify as manual review.
 *
 * Honest durability scope: the journal restores inspectable run
 * and attempt state after a restart and marks interrupted workers
 * explicitly. It does NOT resume execution: no model turn or tool
 * call is ever replayed automatically, and potentially
 * non-idempotent operations require manual review.
 */

export const WORKER_JOURNAL_SCHEMA_VERSION = 1;
const MAX_PAYLOAD_CHARS = 2000;
/** Full bounded check records (issue #19) need a larger cap. */
const MAX_CHECK_PAYLOAD_CHARS = 8192;
/** A validated plan (issue #20) is bounded by the plan schema caps. */
const MAX_PLAN_PAYLOAD_CHARS = 32768;
const MAX_REPAIR_PAYLOAD_CHARS = 4096;
const MAX_WORKER_STATE_PAYLOAD_CHARS = 16_384;

export type WorkerEventType =
  | "run_created"
  | "worker_state"
  | "worker_result"
  | "cancel_requested"
  | "diff_registered"
  | "apply_outcome"
  | "operation_started"
  | "operation_finished"
  | "plan_version"
  | "repair_history"
  | "approval_state"
  | "check_provenance"
  | "workspace_state"
  | "checkpoint";

export interface WorkerEvent {
  v: typeof WORKER_JOURNAL_SCHEMA_VERSION;
  eventId: string;
  seq: number;
  ts: number;
  runId: string;
  workerId?: string;
  attempt: number;
  type: WorkerEventType;
  payload: Record<string, unknown>;
}

export type OperationClass =
  "read-only" | "idempotent" | "side-effecting" | "unknown";

const READ_ONLY_TOOLS = new Set([
  "ls",
  "grep_search",
  "file_glob_search",
  "read_file",
  "read_file_range",
  "submit_result",
]);
const SIDE_EFFECTING_TOOLS = new Set([
  "write_file",
  "edit_file",
  "delete_file",
  "run_tests",
]);

/**
 * Unknown tools fail closed for automatic retry. A caller may
 * declare a tool idempotent (for example a safe network read), but
 * a declaration can never downgrade a known side-effecting tool,
 * and a more restrictive declaration always wins. Terminal, MCP
 * and other undeclared tools stay unknown: manual review, never
 * auto-retried, never claimed exactly-once.
 */
export function classifyOperation(
  toolName: string,
  declared?: OperationClass,
): OperationClass {
  if (SIDE_EFFECTING_TOOLS.has(toolName)) {
    return declared === "unknown" ? "unknown" : "side-effecting";
  }
  if (declared === "unknown" || declared === "side-effecting") {
    return declared;
  }
  if (READ_ONLY_TOOLS.has(toolName)) {
    return "read-only";
  }
  if (declared === "idempotent" || declared === "read-only") {
    return declared;
  }
  return "unknown";
}

export interface OperationRecord {
  operationId: string;
  runId: string;
  workerId?: string;
  attempt: number;
  tool: string;
  classification: OperationClass;
  state: "started" | "finished" | "unknown";
  argDigest: string;
  recovery: "none" | "manual-review";
}

function capPayload(
  payload: Record<string, unknown>,
  maxChars: number = MAX_PAYLOAD_CHARS,
): Record<string, unknown> {
  const text = redactSecrets(JSON.stringify(payload ?? {}));
  if (text.length <= maxChars) {
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      return { note: text.slice(0, maxChars) };
    }
  }
  return {
    truncated: true,
    note: text.slice(0, maxChars),
  };
}

export function journalDir(): string {
  return path.join(getContinueGlobalPath(), "subagent-journal");
}

export interface JournalHealth {
  /** True only when the last append persisted and fsynced. */
  durable: boolean;
  degraded: boolean;
  /** True when a partial or ambiguous write needs tail reconciliation. */
  corrupt: boolean;
  failures: number;
  lastError?: string;
  lastSuccessAt?: number;
  headSeq: number;
}

/** IO seams for failure-injection tests; production uses node:fs. */
export interface JournalIoHooks {
  writeSync?: typeof fs.writeSync;
  fsyncSync?: typeof fs.fsyncSync;
}

interface SharedJournalState {
  seq: number | undefined;
  size: number | undefined;
  failures: number;
  corrupt: boolean;
  lastError?: string;
  lastSuccessAt?: number;
  listeners: Set<(event: WorkerEvent) => void>;
}

/**
 * Sequence allocation is serialized across processes with an
 * exclusive lock file (`events.jsonl.lock`, created with O_EXCL)
 * held for the whole read-head, allocate, append, fsync critical
 * section, so concurrent engine processes sharing one journal can
 * never allocate the same sequence or interleave records. A lock
 * whose owner pid is dead, or older than the stale bound, is
 * stolen so a crashed writer cannot wedge the journal forever.
 * Within one process, shared state also tracks degraded health
 * and burned sequence numbers (see append failure handling).
 */
const sharedJournalStates = new Map<string, SharedJournalState>();
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 30_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class WorkerJournal {
  private readonly file: string;
  private readonly lockFile: string;
  private readonly shared: SharedJournalState;
  private readonly hooks: JournalIoHooks;
  private pendingNewline = false;

  constructor(dir: string = journalDir(), hooks: JournalIoHooks = {}) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "events.jsonl");
    this.lockFile = `${this.file}.lock`;
    this.hooks = hooks;
    let shared = sharedJournalStates.get(this.file);
    if (!shared) {
      shared = {
        seq: undefined,
        size: undefined,
        failures: 0,
        corrupt: false,
        listeners: new Set(),
      };
      sharedJournalStates.set(this.file, shared);
    }
    this.shared = shared;
  }

  private fileSize(): number {
    try {
      return fs.statSync(this.file).size;
    } catch {
      return 0;
    }
  }

  /** Acquire the cross-process lock; returns a release function. */
  private acquireLock(): () => void {
    const token = `${process.pid}:${randomUUID()}`;
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
      try {
        const fd = fs.openSync(this.lockFile, "wx", 0o600);
        try {
          fs.writeSync(fd, token);
        } finally {
          fs.closeSync(fd);
        }
        return () => {
          try {
            // Only remove our own lock, never a successor's.
            if (fs.readFileSync(this.lockFile, "utf8") === token) {
              fs.unlinkSync(this.lockFile);
            }
          } catch {
            // Lock already gone or stolen after staleness; nothing to do.
          }
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
      }
      if (this.lockIsStale()) {
        try {
          fs.unlinkSync(this.lockFile);
          continue;
        } catch {
          // Another process stole or released it first; retry.
          continue;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out acquiring worker journal lock ${this.lockFile}; refusing to append without cross-process synchronization.`,
        );
      }
      sleepSync(5);
    }
  }

  private lockIsStale(): boolean {
    try {
      const stat = fs.statSync(this.lockFile);
      const ownerPid = Number(
        fs.readFileSync(this.lockFile, "utf8").split(":")[0],
      );
      if (
        Number.isInteger(ownerPid) &&
        ownerPid > 0 &&
        ownerPid !== process.pid
      ) {
        try {
          process.kill(ownerPid, 0);
        } catch {
          return true; // Owner process is gone.
        }
      }
      return Date.now() - stat.mtimeMs > LOCK_STALE_MS;
    } catch {
      return false;
    }
  }

  /**
   * Inspect the file tail under the lock. A complete final record
   * missing its newline is kept. A demonstrably incomplete final
   * segment (unparseable, no trailing newline) is truncated, but
   * any sequence number visible inside it is burned: it may have
   * been persisted before the crash, so it is never reused.
   * Returns the highest sequence known to be taken.
   */
  private reconcileTailLocked(): number {
    let head = this.shared.seq ?? 0;
    if (!fs.existsSync(this.file)) {
      return head;
    }
    const content = fs.readFileSync(this.file, "utf8");
    for (const event of this.parseEvents(content)) {
      head = Math.max(head, event.seq);
    }
    if (content.length > 0 && !content.endsWith("\n")) {
      const lastNewline = content.lastIndexOf("\n");
      const tail = content.slice(lastNewline + 1);
      if (tail.trim()) {
        let tailIsCompleteRecord = false;
        try {
          const parsed = JSON.parse(tail) as WorkerEvent;
          tailIsCompleteRecord =
            parsed.v === WORKER_JOURNAL_SCHEMA_VERSION && parsed.seq > 0;
          if (tailIsCompleteRecord) {
            head = Math.max(head, parsed.seq);
          }
        } catch {
          tailIsCompleteRecord = false;
        }
        if (tailIsCompleteRecord) {
          // Kept as-is; the next record needs a separator first.
          this.pendingNewline = true;
        } else {
          const seqMatch = /"seq"\s*:\s*(\d+)/.exec(tail);
          if (seqMatch) {
            head = Math.max(head, Number(seqMatch[1]));
          }
          const keepBytes = Buffer.byteLength(
            content.slice(0, lastNewline + 1),
            "utf8",
          );
          const fd = fs.openSync(this.file, "r+");
          try {
            fs.ftruncateSync(fd, keepBytes);
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
          this.shared.corrupt = true;
        }
      }
    }
    this.shared.seq = head;
    this.shared.size = this.fileSize();
    return head;
  }

  private parseEvents(content: string): WorkerEvent[] {
    const events: WorkerEvent[] = [];
    const seenEventIds = new Set<string>();
    const seenSeqs = new Set<number>();
    for (const line of content.split("\n")) {
      if (!line.trim()) {
        continue;
      }
      try {
        const parsed = JSON.parse(line) as WorkerEvent;
        if (
          parsed.v !== WORKER_JOURNAL_SCHEMA_VERSION ||
          !Number.isInteger(parsed.seq) ||
          parsed.seq <= 0 ||
          typeof parsed.eventId !== "string" ||
          !parsed.eventId ||
          typeof parsed.runId !== "string" ||
          !parsed.runId ||
          typeof parsed.type !== "string" ||
          !parsed.payload ||
          typeof parsed.payload !== "object"
        ) {
          continue;
        }
        // Duplicate delivery is idempotent: first record wins by
        // event id and by sequence, later copies are dropped.
        if (seenEventIds.has(parsed.eventId) || seenSeqs.has(parsed.seq)) {
          continue;
        }
        seenEventIds.add(parsed.eventId);
        seenSeqs.add(parsed.seq);
        events.push(parsed);
      } catch {
        // Torn or malformed lines are skipped, never invented.
      }
    }
    return events.sort((a, b) => a.seq - b.seq);
  }

  private headSeq(): number {
    const size = this.fileSize();
    if (this.shared.seq === undefined || this.shared.size !== size) {
      let head = this.shared.seq ?? 0;
      for (const event of this.readAll()) {
        head = Math.max(head, event.seq);
      }
      this.shared.seq = head;
      this.shared.size = size;
    }
    return this.shared.seq;
  }

  /** Persistence health: degraded after a failed append until one succeeds. */
  health(): JournalHealth {
    return {
      durable: !this.shared.lastError && !this.shared.corrupt,
      degraded: Boolean(this.shared.lastError) || this.shared.corrupt,
      corrupt: this.shared.corrupt,
      failures: this.shared.failures,
      lastError: this.shared.lastError,
      lastSuccessAt: this.shared.lastSuccessAt,
      headSeq: this.headSeq(),
    };
  }

  readAll(): WorkerEvent[] {
    if (!fs.existsSync(this.file)) {
      return [];
    }
    return this.parseEvents(fs.readFileSync(this.file, "utf8"));
  }

  /**
   * Append and fsync before returning, so notify happens after
   * persist. The cross-process lock is held across head scan,
   * sequence allocation, write, and fsync. On any failure after
   * writing may have started, the allocated sequence is burned
   * (never reused, because the record may already be persisted),
   * the journal is marked degraded/corrupt, and the error
   * propagates: callers must not claim durable execution or
   * execute the journaled operation. The next append reconciles
   * the tail under the lock before allocating a fresh sequence.
   */
  append(input: {
    runId: string;
    workerId?: string;
    attempt?: number;
    type: WorkerEventType;
    payload?: Record<string, unknown>;
    ts?: number;
  }): WorkerEvent {
    const release = this.acquireLock();
    let event: WorkerEvent | undefined;
    let writeStarted = false;
    try {
      const head = this.reconcileTailLocked();
      event = {
        v: WORKER_JOURNAL_SCHEMA_VERSION,
        eventId: randomUUID(),
        seq: head + 1,
        ts: input.ts ?? Date.now(),
        runId: input.runId,
        workerId: input.workerId,
        attempt: input.attempt ?? 1,
        type: input.type,
        payload: capPayload(
          input.payload ?? {},
          input.type === "check_provenance"
            ? MAX_CHECK_PAYLOAD_CHARS
            : input.type === "plan_version"
              ? MAX_PLAN_PAYLOAD_CHARS
              : input.type === "worker_state"
                ? MAX_WORKER_STATE_PAYLOAD_CHARS
                : input.type === "repair_history" ||
                    input.type === "approval_state"
                  ? MAX_REPAIR_PAYLOAD_CHARS
                  : MAX_PAYLOAD_CHARS,
        ),
      };
      const line = Buffer.from(
        `${this.pendingNewline ? "\n" : ""}${JSON.stringify(event)}\n`,
        "utf8",
      );
      this.pendingNewline = false;
      const writeSync = this.hooks.writeSync ?? fs.writeSync;
      const fsyncSync = this.hooks.fsyncSync ?? fs.fsyncSync;
      let fd: number | undefined;
      try {
        fd = fs.openSync(this.file, "a", 0o600);
        writeStarted = true;
        let written = 0;
        while (written < line.length) {
          const count = writeSync(fd, line, written, line.length - written);
          if (count <= 0) {
            throw new Error("Worker journal write made no progress.");
          }
          written += count;
        }
        fsyncSync(fd);
      } finally {
        if (fd !== undefined) {
          fs.closeSync(fd);
        }
      }
      this.shared.seq = event.seq;
      this.shared.size = this.fileSize();
      this.shared.corrupt = false;
      this.shared.lastError = undefined;
      this.shared.lastSuccessAt = Date.now();
      // Notify only after append and fsync: persist before notify.
      // A broken listener must not fail the durable append.
      for (const listener of [...this.shared.listeners]) {
        try {
          listener(event);
        } catch {
          // Listener isolation.
        }
      }
      return event;
    } catch (error) {
      this.shared.failures++;
      // Corrupt only when bytes may have reached the file; a
      // failure to even open it leaves the journal intact.
      this.shared.corrupt = writeStarted || this.shared.corrupt;
      this.shared.lastError =
        error instanceof Error ? error.message : String(error);
      if (event && writeStarted) {
        // Burn the sequence: bytes may already be on disk.
        this.shared.seq = Math.max(this.shared.seq ?? 0, event.seq);
        this.shared.size = undefined;
      }
      throw error;
    } finally {
      release();
    }
  }

  /**
   * Replay events after a cursor. A cursor ahead of head or negative
   * cannot be trusted: snapshotNeeded tells the client to fetch a
   * fresh state snapshot instead of silently missing events.
   */
  replay(afterSeq: number): {
    events: WorkerEvent[];
    headSeq: number;
    snapshotNeeded: boolean;
    snapshot?: { headSeq: number; runs: ReconciledRun[] };
  } {
    const head = this.headSeq();
    if (!Number.isFinite(afterSeq) || afterSeq < 0 || afterSeq > head) {
      // Stale or ahead cursor: explicit snapshot recovery, never a
      // silent gap. The snapshot reconstructs run state from the
      // journal alone, without process-local memory.
      return {
        events: [],
        headSeq: head,
        snapshotNeeded: true,
        snapshot: this.snapshot(),
      };
    }
    return {
      events: this.readAll().filter((event) => event.seq > afterSeq),
      headSeq: head,
      snapshotNeeded: false,
    };
  }

  /** Reconciled state snapshot for UI reconnect and stale cursors. */
  snapshot(): { headSeq: number; runs: ReconciledRun[] } {
    return { headSeq: this.headSeq(), runs: reconcileJournal(this) };
  }

  /**
   * Live subscription within this process. Listeners run after the
   * event is appended and fsynced. Cross-process appends are seen
   * through replay, not pushed, so reconnect always replays first.
   */
  subscribe(listener: (event: WorkerEvent) => void): () => void {
    this.shared.listeners.add(listener);
    return () => {
      this.shared.listeners.delete(listener);
    };
  }

  /**
   * Replay then live with no gap and no duplicate: the live
   * listener is registered first and buffers, replay reads up to
   * its head, then buffered events past that head are delivered in
   * sequence order before direct live delivery continues.
   */
  replayAndSubscribe(
    afterSeq: number,
    listener: (event: WorkerEvent) => void,
  ): {
    replay: ReturnType<WorkerJournal["replay"]>;
    unsubscribe: () => void;
  } {
    const buffered: WorkerEvent[] = [];
    let live = false;
    let deliveredUpTo = afterSeq;
    const unsubscribe = this.subscribe((event) => {
      if (!live) {
        buffered.push(event);
        return;
      }
      if (event.seq > deliveredUpTo) {
        deliveredUpTo = event.seq;
        listener(event);
      }
    });
    const replay = this.replay(afterSeq);
    deliveredUpTo = Math.max(deliveredUpTo, replay.headSeq);
    live = true;
    for (const event of buffered.sort((a, b) => a.seq - b.seq)) {
      if (event.seq > deliveredUpTo) {
        deliveredUpTo = event.seq;
        listener(event);
      }
    }
    return { replay, unsubscribe };
  }

  recordOperation(input: {
    runId: string;
    workerId?: string;
    attempt?: number;
    tool: string;
    args: Record<string, unknown>;
    declaredClassification?: OperationClass;
  }): OperationRecord {
    const classification = classifyOperation(
      input.tool,
      input.declaredClassification,
    );
    const record: OperationRecord = {
      operationId: randomUUID(),
      runId: input.runId,
      workerId: input.workerId,
      attempt: input.attempt ?? 1,
      tool: input.tool,
      classification,
      state: "started",
      argDigest: createHash("sha256")
        .update(redactSecrets(JSON.stringify(input.args ?? {})))
        .digest("hex")
        .slice(0, 16),
      recovery: classification === "read-only" ? "none" : "manual-review",
    };
    this.append({
      runId: input.runId,
      workerId: input.workerId,
      attempt: record.attempt,
      type: "operation_started",
      payload: { ...record },
    });
    return record;
  }

  finishOperation(record: OperationRecord, ok: boolean): void {
    this.append({
      runId: record.runId,
      workerId: record.workerId,
      attempt: record.attempt,
      type: "operation_finished",
      payload: { operationId: record.operationId, ok },
    });
  }

  /** Started operations with no finish record: outcome unknown. */
  unresolvedOperations(): OperationRecord[] {
    const started = new Map<string, OperationRecord>();
    const finished = new Set<string>();
    for (const event of this.readAll()) {
      if (event.type === "operation_started") {
        const record = event.payload as unknown as OperationRecord;
        if (record.operationId) {
          started.set(record.operationId, record);
        }
      } else if (event.type === "operation_finished") {
        const id = event.payload.operationId;
        if (typeof id === "string") {
          finished.add(id);
        }
      }
    }
    return [...started.values()]
      .filter((record) => !finished.has(record.operationId))
      .map((record) => ({
        ...record,
        state: "unknown" as const,
        recovery:
          record.classification === "read-only"
            ? ("none" as const)
            : ("manual-review" as const),
      }));
  }

  /**
   * Persist a plan version before workers run under it. Replans
   * (issue #20) also persist the validated plan itself, the parent
   * version, originating check ids, decision reason, and approval
   * reasons, so the replan is replayable after restart.
   */
  recordPlanVersion(input: {
    runId: string;
    attempt?: number;
    planVersion: number;
    planHash: string;
    subtaskIds: string[];
    parentPlanVersion?: number;
    originatingCheckIds?: string[];
    decisionReason?: string;
    approvalReasons?: ApprovalReason[];
    plan?: DecompositionPlan;
  }): WorkerEvent {
    // Write plans journal only when they validate with write tasks
    // explicitly allowed by the approval path (issue #25). A plan
    // that fails either validation is dropped, never stored raw.
    const plan =
      input.plan &&
      (validateDecompositionPlan(input.plan).ok ||
        validateDecompositionPlan(input.plan, undefined, {
          allowWriteTasks: true,
        }).ok)
        ? input.plan
        : undefined;
    return this.append({
      runId: input.runId,
      attempt: input.attempt,
      type: "plan_version",
      payload: {
        planVersion: input.planVersion,
        planHash: input.planHash,
        subtaskIds: input.subtaskIds.slice(0, 64),
        ...(input.parentPlanVersion !== undefined
          ? { parentPlanVersion: input.parentPlanVersion }
          : {}),
        ...(input.originatingCheckIds?.length
          ? { originatingCheckIds: input.originatingCheckIds.slice(0, 16) }
          : {}),
        ...(input.decisionReason
          ? { decisionReason: input.decisionReason.slice(0, 512) }
          : {}),
        ...(input.approvalReasons?.length
          ? { approvalReasons: input.approvalReasons }
          : {}),
        ...(plan ? { plan } : {}),
      },
    });
  }

  /** Persist one bounded repair history entry (issue #20). */
  recordRepairHistory(input: {
    runId: string;
    attempt?: number;
    entry: RepairHistoryEntry;
  }): WorkerEvent {
    const entry = normalizeRepairHistoryEntry(input.entry);
    if (!entry) {
      throw new Error("Invalid repair history entry, refusing to journal it.");
    }
    return this.append({
      runId: input.runId,
      workerId: entry.subtaskId,
      attempt: input.attempt ?? entry.attempt,
      type: "repair_history",
      payload: { entry },
    });
  }

  /**
   * Persist approval state before prompting and after deciding
   * (issue #20). A restart during a pending approval reconciles
   * as pending-approval, never auto-approved.
   */
  recordApprovalState(input: {
    runId: string;
    attempt?: number;
    approval: ApprovalState;
  }): WorkerEvent {
    const approval = normalizeApprovalState(input.approval);
    if (!approval) {
      throw new Error("Invalid approval state, refusing to journal it.");
    }
    return this.append({
      runId: input.runId,
      attempt: input.attempt,
      type: "approval_state",
      payload: { approval },
    });
  }

  /**
   * Persist a check provenance reference and, when supplied, the
   * full bounded check record (issue #19) so replay and restart
   * reconciliation preserve the exact outcome and provenance.
   * The record is normalized first: inconsistent PASS downgrades.
   */
  recordCheckProvenance(input: {
    runId: string;
    attempt?: number;
    workerId?: string;
    checkId: string;
    provenanceRef: string;
    status: string;
    record?: CheckRecord;
  }): WorkerEvent {
    const record = input.record
      ? normalizeCheckRecord(input.record)
      : undefined;
    return this.append({
      runId: input.runId,
      workerId: input.workerId,
      attempt: input.attempt,
      type: "check_provenance",
      payload: {
        checkId: input.checkId,
        provenanceRef: input.provenanceRef,
        status: record?.outcome ?? input.status,
        ...(record ? { record } : {}),
      },
    });
  }

  /** Persist pending approval and workspace state required for safe recovery. */
  recordWorkspaceState(input: {
    runId: string;
    attempt?: number;
    pendingApproval: boolean;
    unresolvedDiffIds: string[];
    baseCommit?: string;
  }): WorkerEvent {
    return this.append({
      runId: input.runId,
      attempt: input.attempt,
      type: "workspace_state",
      payload: {
        pendingApproval: input.pendingApproval,
        unresolvedDiffIds: input.unresolvedDiffIds.slice(0, 64),
        baseCommit: input.baseCommit,
      },
    });
  }

  /** Persist a pending write diff registration, issue #24. */
  recordDiffRegistered(input: {
    runId: string;
    attempt?: number;
    diffId: string;
    baseCommit: string;
    filePaths: string[];
  }): WorkerEvent {
    return this.append({
      runId: input.runId,
      attempt: input.attempt,
      type: "diff_registered",
      payload: {
        diffId: input.diffId,
        baseCommit: input.baseCommit,
        filePaths: input.filePaths.slice(0, 64),
      },
    });
  }

  /** Persist a human Apply, Reject, Abandon, or conflict outcome. */
  recordApplyOutcome(input: {
    runId: string;
    attempt?: number;
    diffId: string;
    outcome: "applied" | "rejected" | "abandoned" | "conflict";
    appliedFiles?: string[];
    error?: string;
  }): WorkerEvent {
    return this.append({
      runId: input.runId,
      attempt: input.attempt,
      type: "apply_outcome",
      payload: {
        diffId: input.diffId,
        outcome: input.outcome,
        ...(input.appliedFiles
          ? { appliedFiles: input.appliedFiles.slice(0, 64) }
          : {}),
        ...(input.error ? { error: input.error.slice(0, 512) } : {}),
      },
    });
  }

  /**
   * Retention guard: never prune while unresolved operations,
   * pending approvals, or unresolved diffs exist, because the
   * journal is the only evidence needed for safe recovery.
   */
  canPrune(): boolean {
    if (this.unresolvedOperations().length > 0) {
      return false;
    }
    const unresolvedDiffs = new Set<string>();
    let workspaceDiffs = new Set<string>();
    let pendingApproval = false;
    const approvalById = new Map<string, string>();
    for (const event of this.readAll()) {
      if (event.type === "approval_state") {
        const approval = normalizeApprovalState(event.payload.approval);
        if (approval) {
          approvalById.set(approval.id, approval.status);
        }
      } else if (event.type === "diff_registered") {
        const diffId = event.payload.diffId;
        unresolvedDiffs.add(
          typeof diffId === "string" && diffId ? diffId : event.runId,
        );
      } else if (event.type === "apply_outcome") {
        // A conflict outcome retains the pending diff for retry or
        // Reject, issue #26: only a terminal human action resolves
        // it, so conflict must never make the journal prunable.
        if (event.payload.outcome !== "conflict") {
          const diffId = event.payload.diffId;
          unresolvedDiffs.delete(
            typeof diffId === "string" && diffId ? diffId : event.runId,
          );
        }
      } else if (event.type === "workspace_state") {
        pendingApproval = event.payload.pendingApproval === true;
        const diffIds = event.payload.unresolvedDiffIds;
        workspaceDiffs = new Set(
          Array.isArray(diffIds)
            ? diffIds.filter(
                (diffId): diffId is string =>
                  typeof diffId === "string" && diffId.length > 0,
              )
            : [],
        );
      } else if (event.type === "checkpoint") {
        const checkpoint = event.payload.checkpoint as
          { pendingApproval?: unknown } | undefined;
        if (checkpoint?.pendingApproval === true) {
          pendingApproval = true;
        }
      } else if (event.type === "worker_state") {
        const workers = event.payload.workers;
        if (
          Array.isArray(workers) &&
          workers.some(
            (worker) =>
              (worker as Record<string, unknown>)?.applyState === "pending",
          )
        ) {
          pendingApproval = true;
        }
      }
    }
    return (
      !pendingApproval &&
      ![...approvalById.values()].includes("pending") &&
      unresolvedDiffs.size === 0 &&
      workspaceDiffs.size === 0
    );
  }
}

export type CheckpointBoundary =
  "tool_completed" | "model_turn" | "approval_pending" | "worker_settled";

export interface WorkerCheckpoint {
  v: typeof WORKER_JOURNAL_SCHEMA_VERSION;
  runId: string;
  workerId: string;
  attempt: number;
  boundary: CheckpointBoundary;
  journalSeq: number;
  baseCommit?: string;
  pendingApproval: boolean;
  unresolvedOperationIds: string[];
  ts: number;
}

const SAFE_BOUNDARIES = new Set<CheckpointBoundary>([
  "tool_completed",
  "model_turn",
  "approval_pending",
  "worker_settled",
]);

export function makeCheckpoint(
  input: Omit<WorkerCheckpoint, "v" | "ts"> & { ts?: number },
): WorkerCheckpoint {
  if (!SAFE_BOUNDARIES.has(input.boundary)) {
    throw new Error(
      `Checkpoint boundary ${String(input.boundary)} is not a safe boundary.`,
    );
  }
  return {
    ...input,
    v: WORKER_JOURNAL_SCHEMA_VERSION,
    ts: input.ts ?? Date.now(),
  };
}

export type RecoveryClass =
  | "historical"
  | "interrupted-resumable"
  | "pending-approval"
  | "unknown-operation"
  | "unrecoverable";

/**
 * Startup reconciliation classifier. Legacy Phase A JSON records
 * without journal evidence are history only, never resumable.
 * Resume is always explicit; pending approvals never auto-approve.
 */
export function classifyRecovery(input: {
  status: string;
  hasJournalEvidence: boolean;
  pendingApproval?: boolean;
  unresolvedOperations?: OperationRecord[];
  checkpoint?: WorkerCheckpoint;
}): { classification: RecoveryClass; reason: string } {
  const terminal = ["completed", "failed", "cancelled", "timed_out"];
  if (terminal.includes(input.status)) {
    return { classification: "historical", reason: "Terminal worker." };
  }
  if (!input.hasJournalEvidence) {
    return {
      classification: "unrecoverable",
      reason: "Legacy record without journal evidence: history only.",
    };
  }
  const unsafe = (input.unresolvedOperations ?? []).filter(
    (op) => op.classification !== "read-only",
  );
  if (unsafe.length > 0) {
    return {
      classification: "unknown-operation",
      reason: `${unsafe.length} operation(s) with unknown outcome need manual review; never blindly retried.`,
    };
  }
  if (input.pendingApproval) {
    return {
      classification: "pending-approval",
      reason: "Pending human approval survives restart, never auto-approved.",
    };
  }
  if (
    input.checkpoint &&
    validateCheckpoint(input.checkpoint, input.checkpoint.journalSeq, {
      unresolvedOperationIds: (input.unresolvedOperations ?? []).map(
        (op) => op.operationId,
      ),
      knownOperationIds: (input.unresolvedOperations ?? []).map(
        (op) => op.operationId,
      ),
    })
  ) {
    return {
      classification: "interrupted-resumable",
      reason: "Valid checkpoint at a safe boundary; resume is explicit.",
    };
  }
  return {
    classification: "unrecoverable",
    reason: "No valid checkpoint; preserve data, do not replay tool calls.",
  };
}

/**
 * Validate a checkpoint read back from the journal before trusting
 * it. Beyond shape, identity must match the run and attempt it is
 * attached to, the worker must belong to that run, the journal
 * sequence must not run ahead of the checkpoint event itself, and
 * every unresolved-operation reference must name an operation the
 * journal actually recorded for this run. Anything mismatched or
 * malformed is rejected, never repaired by guessing.
 */
export function validateCheckpoint(
  value: unknown,
  headSeq: number,
  expected?: {
    runId?: string;
    attempt?: number;
    workerIds?: string[];
    /** Operation ids recorded in the journal for this run/attempt. */
    knownOperationIds?: string[];
    /** Currently unresolved operation ids for this run/attempt. */
    unresolvedOperationIds?: string[];
    /** Seq of the journal event carrying this checkpoint. */
    checkpointEventSeq?: number;
  },
): WorkerCheckpoint | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const checkpoint = value as Partial<WorkerCheckpoint>;
  if (
    checkpoint.v !== WORKER_JOURNAL_SCHEMA_VERSION ||
    typeof checkpoint.runId !== "string" ||
    !checkpoint.runId.trim() ||
    typeof checkpoint.workerId !== "string" ||
    !checkpoint.workerId.trim() ||
    typeof checkpoint.attempt !== "number" ||
    !Number.isInteger(checkpoint.attempt) ||
    checkpoint.attempt < 1 ||
    !SAFE_BOUNDARIES.has(checkpoint.boundary as CheckpointBoundary) ||
    typeof checkpoint.journalSeq !== "number" ||
    !Number.isInteger(checkpoint.journalSeq) ||
    checkpoint.journalSeq < 0 ||
    checkpoint.journalSeq > headSeq ||
    typeof checkpoint.pendingApproval !== "boolean" ||
    !Array.isArray(checkpoint.unresolvedOperationIds) ||
    checkpoint.unresolvedOperationIds.some(
      (id) => typeof id !== "string" || !id.trim(),
    ) ||
    new Set(checkpoint.unresolvedOperationIds).size !==
      checkpoint.unresolvedOperationIds.length ||
    (checkpoint.baseCommit !== undefined &&
      typeof checkpoint.baseCommit !== "string") ||
    typeof checkpoint.ts !== "number" ||
    !Number.isFinite(checkpoint.ts)
  ) {
    return undefined;
  }
  if (
    checkpoint.boundary === "approval_pending" &&
    !checkpoint.pendingApproval
  ) {
    return undefined;
  }
  if (expected?.runId !== undefined && checkpoint.runId !== expected.runId) {
    return undefined;
  }
  if (
    expected?.attempt !== undefined &&
    checkpoint.attempt !== expected.attempt
  ) {
    return undefined;
  }
  if (
    expected?.workerIds !== undefined &&
    expected.workerIds.length > 0 &&
    !expected.workerIds.includes(checkpoint.workerId)
  ) {
    return undefined;
  }
  if (
    expected?.checkpointEventSeq !== undefined &&
    checkpoint.journalSeq > expected.checkpointEventSeq
  ) {
    return undefined;
  }
  if (expected?.knownOperationIds !== undefined) {
    const known = new Set(expected.knownOperationIds);
    if (checkpoint.unresolvedOperationIds.some((id) => !known.has(id))) {
      return undefined;
    }
  }
  return checkpoint as WorkerCheckpoint;
}

export interface ReconciledWorker {
  workerId: string;
  runId?: string;
  title: string;
  status: string;
  applyState?: string;
  /** Scheduling state replayed from worker_state (issue #23). */
  waitingReason?: string;
  modelTitle?: string;
  modelLocation?: string;
  elapsedMs?: number;
  tokensUsed?: number;
  contextTokens?: number;
  scheduling?: WorkerSchedulingState;
  routing?: WorkerRoutingTrace;
}

function boundedNumber(value: unknown, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(value, max)
    : undefined;
}

function parseRouting(value: unknown): WorkerRoutingTrace | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const source = raw.source;
  const origin = raw.origin;
  const tier = raw.tier;
  if (
    raw.traceVersion !== 1 ||
    raw.policyVersion !== 1 ||
    typeof raw.modelSetVersion !== "string" ||
    typeof raw.modelId !== "string" ||
    !["explicit", "pinned", "automatic", "default", "none"].includes(
      source as string,
    ) ||
    !["local", "ssh", "remote", "cloud", "unknown"].includes(
      origin as string,
    ) ||
    typeof raw.reason !== "string" ||
    (tier !== undefined &&
      !["fast", "balanced", "strong"].includes(tier as string))
  ) {
    return undefined;
  }
  const excluded = Array.isArray(raw.excluded)
    ? raw.excluded.slice(0, 2).flatMap((entry) => {
        if (!entry || typeof entry !== "object") {
          return [];
        }
        const candidate = entry as Record<string, unknown>;
        if (
          typeof candidate.modelId !== "string" ||
          !Array.isArray(candidate.reasons)
        ) {
          return [];
        }
        return [
          {
            modelId: candidate.modelId.slice(0, 128),
            reasons: candidate.reasons
              .filter((reason): reason is string => typeof reason === "string")
              .slice(0, 2)
              .map((reason) => reason.slice(0, 80)),
          },
        ];
      })
    : [];
  return {
    traceVersion: 1,
    policyVersion: 1,
    modelSetVersion: raw.modelSetVersion.slice(0, 32),
    modelId: raw.modelId.slice(0, 128),
    source: source as WorkerRoutingTrace["source"],
    origin: origin as WorkerRoutingTrace["origin"],
    ...(tier !== undefined ? { tier: tier as WorkerRoutingTrace["tier"] } : {}),
    ...(boundedNumber(raw.estimatedCost, 1_000_000) !== undefined
      ? { estimatedCost: boundedNumber(raw.estimatedCost, 1_000_000) }
      : {}),
    reason: raw.reason.slice(0, 240),
    excluded,
  };
}

function parseScheduling(value: unknown): WorkerSchedulingState | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const usage =
    raw.usage && typeof raw.usage === "object"
      ? (raw.usage as Record<string, unknown>)
      : {};
  const origin = raw.origin;
  if (
    typeof raw.parallelEnabled !== "boolean" ||
    (origin !== "local" &&
      origin !== "ssh" &&
      origin !== "remote" &&
      origin !== "cloud" &&
      origin !== "unknown") ||
    typeof raw.poolKey !== "string" ||
    typeof raw.capacityStatus !== "string"
  ) {
    return undefined;
  }
  const limit = boundedNumber(raw.resourceLimit, 64);
  if (limit === undefined || limit < 1) {
    return undefined;
  }
  return {
    parallelEnabled: raw.parallelEnabled,
    origin,
    resourceLimit: Math.floor(limit),
    poolKey: raw.poolKey.slice(0, 256),
    capacityStatus: raw.capacityStatus.slice(0, 64),
    usage: {
      contextTokens: boundedNumber(usage.contextTokens, 10_000_000) ?? 0,
      toolCalls: Math.floor(boundedNumber(usage.toolCalls, 100_000) ?? 0),
      tokens: boundedNumber(usage.tokens, 10_000_000) ?? 0,
      costUsd: boundedNumber(usage.costUsd, 1_000_000),
    },
  };
}

export interface ReconciledPlanVersion {
  planVersion: number;
  planHash: string;
  subtaskIds: string[];
  parentPlanVersion?: number;
  originatingCheckIds?: string[];
  decisionReason?: string;
  approvalReasons?: ApprovalReason[];
  /** Validated plan payload, replayable after restart (issue #20). */
  plan?: DecompositionPlan;
}

export interface ReconciledCheckProvenance {
  checkId: string;
  provenanceRef: string;
  status: string;
}

export interface ReconciledWorkspaceState {
  pendingApproval: boolean;
  unresolvedDiffIds: string[];
  baseCommit?: string;
}

export interface ReconciledRun {
  runId: string;
  runRef?: string;
  attempt: number;
  createdAt: number;
  workers: ReconciledWorker[];
  /** All workers terminal in the journal: historical, not interrupted. */
  settled: boolean;
  classification: RecoveryClass;
  reason: string;
  unresolvedOperations: OperationRecord[];
  planVersions: ReconciledPlanVersion[];
  checkProvenanceRefs: ReconciledCheckProvenance[];
  /** Full check records replayed from the journal (issue #19). */
  checkRecords: CheckRecord[];
  /** Repair history replayed from the journal (issue #20). */
  repairHistory: RepairHistoryEntry[];
  /** Latest approval state, pending survives restart (issue #20). */
  approvalState?: ApprovalState;
  replanCount: number;
  pendingApproval: boolean;
  unresolvedDiffIds: string[];
  workspaceState?: ReconciledWorkspaceState;
}

const TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "timed_out",
  "budget_exhausted",
  "blocked",
  "interrupted",
]);

/**
 * Startup reconciliation: rebuild inspectable run and attempt
 * state from journal events. Workers last seen non-terminal are
 * reported interrupted by the caller; nothing here reruns a model
 * turn or tool call, and unresolved side-effecting operations
 * stay manual-review. An incomplete or torn journal yields only
 * the runs its intact events prove.
 */
export function reconcileJournal(journal: WorkerJournal): ReconciledRun[] {
  const events = journal.readAll();
  const headSeq = events.reduce((max, event) => Math.max(max, event.seq), 0);
  const unresolved = journal.unresolvedOperations();
  const runs = new Map<
    string,
    ReconciledRun & { checkpoint?: unknown; checkpointEventSeq?: number }
  >();
  for (const event of events) {
    const key = `${event.runId}:${event.attempt}`;
    let run = runs.get(key);
    if (!run) {
      run = {
        runId: event.runId,
        attempt: event.attempt,
        createdAt: event.ts,
        workers: [],
        settled: false,
        classification: "unrecoverable",
        reason: "",
        unresolvedOperations: [],
        planVersions: [],
        checkProvenanceRefs: [],
        checkRecords: [],
        repairHistory: [],
        replanCount: 0,
        pendingApproval: false,
        unresolvedDiffIds: [],
      };
      runs.set(key, run);
    }
    if (event.type === "run_created") {
      if (typeof event.payload.runRef === "string") {
        run.runRef = event.payload.runRef;
      }
      const titles = event.payload.titles;
      if (Array.isArray(titles)) {
        const workerIds = event.payload.workerIds;
        run.workers = titles.map((title, index) => ({
          workerId:
            Array.isArray(workerIds) &&
            typeof workerIds[index] === "string" &&
            workerIds[index]
              ? (workerIds[index] as string)
              : `w${index + 1}`,
          title: typeof title === "string" ? title : `Worker ${index + 1}`,
          status: "queued",
        }));
      }
    } else if (event.type === "worker_state") {
      const workers = event.payload.workers;
      if (Array.isArray(workers)) {
        for (const entry of workers as Record<string, unknown>[]) {
          if (typeof entry.workerId !== "string") {
            continue;
          }
          const existing = run.workers.find(
            (worker) => worker.workerId === entry.workerId,
          );
          const status =
            typeof entry.status === "string" ? entry.status : "interrupted";
          if (existing) {
            // Terminal states never regress in reconciliation.
            if (!TERMINAL_STATUSES.has(existing.status)) {
              existing.status = status;
            }
            if (typeof entry.title === "string" && entry.title) {
              existing.title = entry.title;
            }
            if (typeof entry.runId === "string" && entry.runId) {
              existing.runId = entry.runId.slice(0, 128);
            }
            if (typeof entry.applyState === "string") {
              existing.applyState = entry.applyState;
            }
            if (typeof entry.waitingReason === "string") {
              existing.waitingReason = entry.waitingReason.slice(0, 512);
            } else if (!TERMINAL_STATUSES.has(existing.status)) {
              existing.waitingReason = undefined;
            }
            if (typeof entry.modelTitle === "string") {
              existing.modelTitle = entry.modelTitle.slice(0, 128);
            }
            if (typeof entry.modelLocation === "string") {
              existing.modelLocation = entry.modelLocation.slice(0, 64);
            }
            existing.elapsedMs =
              boundedNumber(entry.elapsedMs, 86_400_000) ?? existing.elapsedMs;
            existing.tokensUsed =
              boundedNumber(entry.tokensUsed, 10_000_000) ??
              existing.tokensUsed;
            existing.contextTokens =
              boundedNumber(entry.contextTokens, 10_000_000) ??
              existing.contextTokens;
            existing.scheduling =
              parseScheduling(entry.scheduling) ?? existing.scheduling;
            const routing = parseRouting(entry.routing);
            existing.routing = routing
              ? {
                  ...routing,
                  excluded: routing.excluded.length
                    ? routing.excluded
                    : (existing.routing?.excluded ?? []),
                }
              : existing.routing;
          } else {
            run.workers.push({
              workerId: entry.workerId,
              runId:
                typeof entry.runId === "string" && entry.runId
                  ? entry.runId.slice(0, 128)
                  : undefined,
              title:
                typeof entry.title === "string" && entry.title
                  ? entry.title
                  : entry.workerId,
              status,
              applyState:
                typeof entry.applyState === "string"
                  ? entry.applyState
                  : undefined,
              waitingReason:
                typeof entry.waitingReason === "string"
                  ? entry.waitingReason.slice(0, 512)
                  : undefined,
              modelTitle:
                typeof entry.modelTitle === "string"
                  ? entry.modelTitle.slice(0, 128)
                  : undefined,
              modelLocation:
                typeof entry.modelLocation === "string"
                  ? entry.modelLocation.slice(0, 64)
                  : undefined,
              elapsedMs: boundedNumber(entry.elapsedMs, 86_400_000),
              tokensUsed: boundedNumber(entry.tokensUsed, 10_000_000),
              contextTokens: boundedNumber(entry.contextTokens, 10_000_000),
              scheduling: parseScheduling(entry.scheduling),
              routing: parseRouting(entry.routing),
            });
          }
        }
      }
    } else if (event.type === "checkpoint") {
      run.checkpoint = event.payload.checkpoint;
      run.checkpointEventSeq = event.seq;
      const checkpoint = event.payload.checkpoint as
        { pendingApproval?: unknown } | undefined;
      if (checkpoint?.pendingApproval === true) {
        run.pendingApproval = true;
      }
    } else if (event.type === "plan_version") {
      const {
        planVersion,
        planHash,
        subtaskIds,
        parentPlanVersion,
        originatingCheckIds,
        decisionReason,
        approvalReasons,
      } = event.payload;
      if (
        typeof planVersion === "number" &&
        typeof planHash === "string" &&
        planHash
      ) {
        const planValidation = validateDecompositionPlan(event.payload.plan);
        const version: ReconciledPlanVersion = {
          planVersion,
          planHash,
          subtaskIds: Array.isArray(subtaskIds)
            ? subtaskIds.filter((id): id is string => typeof id === "string")
            : [],
          ...(typeof parentPlanVersion === "number"
            ? { parentPlanVersion }
            : {}),
          ...(Array.isArray(originatingCheckIds)
            ? {
                originatingCheckIds: originatingCheckIds.filter(
                  (id): id is string => typeof id === "string",
                ),
              }
            : {}),
          ...(typeof decisionReason === "string" && decisionReason
            ? { decisionReason }
            : {}),
          ...(Array.isArray(approvalReasons)
            ? {
                approvalReasons: approvalReasons.filter(
                  (reason): reason is ApprovalReason =>
                    typeof reason === "string",
                ),
              }
            : {}),
          ...(planValidation.ok ? { plan: planValidation.plan } : {}),
        };
        run.planVersions.push(version);
        if (version.originatingCheckIds?.length) {
          run.replanCount += 1;
        }
      }
    } else if (event.type === "repair_history") {
      const entry = normalizeRepairHistoryEntry(event.payload.entry);
      if (
        entry &&
        !run.repairHistory.some((existing) => existing.id === entry.id)
      ) {
        run.repairHistory.push(entry);
      }
    } else if (event.type === "approval_state") {
      const approval = normalizeApprovalState(event.payload.approval);
      if (approval) {
        run.approvalState = approval;
        if (approval.status === "pending") {
          run.pendingApproval = true;
        }
      }
    } else if (event.type === "check_provenance") {
      const { checkId, provenanceRef, status } = event.payload;
      if (
        typeof checkId === "string" &&
        checkId &&
        typeof provenanceRef === "string" &&
        provenanceRef
      ) {
        run.checkProvenanceRefs.push({
          checkId,
          provenanceRef,
          status: typeof status === "string" ? status : "NOT RUN",
        });
        const record = normalizeCheckRecord(event.payload.record);
        if (record && record.id === checkId) {
          run.checkRecords.push(record);
        }
      }
    } else if (event.type === "workspace_state") {
      const diffIds = event.payload.unresolvedDiffIds;
      run.workspaceState = {
        pendingApproval: event.payload.pendingApproval === true,
        unresolvedDiffIds: Array.isArray(diffIds)
          ? diffIds.filter((id): id is string => typeof id === "string")
          : [],
        baseCommit:
          typeof event.payload.baseCommit === "string"
            ? event.payload.baseCommit
            : undefined,
      };
      run.pendingApproval = run.workspaceState.pendingApproval;
      run.unresolvedDiffIds = [...run.workspaceState.unresolvedDiffIds];
    } else if (event.type === "diff_registered") {
      const diffId = event.payload.diffId;
      const id = typeof diffId === "string" && diffId ? diffId : event.runId;
      if (!run.unresolvedDiffIds.includes(id)) {
        run.unresolvedDiffIds.push(id);
      }
      run.pendingApproval = true;
    } else if (event.type === "apply_outcome") {
      const diffId = event.payload.diffId;
      const id = typeof diffId === "string" && diffId ? diffId : event.runId;
      run.unresolvedDiffIds = run.unresolvedDiffIds.filter(
        (existing) => existing !== id,
      );
      if (run.unresolvedDiffIds.length === 0 && !run.workspaceState) {
        run.pendingApproval = false;
      }
    }
  }
  return [...runs.values()].map((run) => {
    const { checkpoint, checkpointEventSeq, ...rest } = run;
    const runUnresolved = unresolved.filter(
      (op) => op.runId === run.runId && op.attempt === run.attempt,
    );
    const knownOperationIds = events
      .filter(
        (event) =>
          event.type === "operation_started" &&
          event.runId === run.runId &&
          event.attempt === run.attempt,
      )
      .map((event) => event.payload.operationId)
      .filter((id): id is string => typeof id === "string");
    const settled =
      run.workers.length > 0 &&
      run.workers.every((worker) => TERMINAL_STATUSES.has(worker.status));
    const worst = settled
      ? run.workers.some((worker) => worker.status !== "completed")
        ? "failed"
        : "completed"
      : "running";
    const { classification, reason } = classifyRecovery({
      status: worst,
      hasJournalEvidence: true,
      pendingApproval:
        run.pendingApproval ||
        run.approvalState?.status === "pending" ||
        run.unresolvedDiffIds.length > 0 ||
        run.workers.some((worker) => worker.applyState === "pending"),
      unresolvedOperations: runUnresolved,
      checkpoint: validateCheckpoint(checkpoint, headSeq, {
        runId: run.runId,
        attempt: run.attempt,
        workerIds: run.workers.map((worker) => worker.workerId),
        knownOperationIds,
        unresolvedOperationIds: runUnresolved.map((op) => op.operationId),
        checkpointEventSeq,
      }),
    });
    return {
      ...rest,
      settled,
      classification,
      reason,
      unresolvedOperations: runUnresolved,
    };
  });
}
