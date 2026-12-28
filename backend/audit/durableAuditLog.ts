// Durable permission audit log (Phase 3 slice 3D).
//
// Append-only JSONL at ~/.continue/audit/permission-audit.jsonl:
// - Each append is a single O_APPEND write + fsync before it is reported
//   as recorded; the autonomy gate (autonomyPolicy.ts) only lets an
//   auto-approval execute after this succeeds.
// - Entries are hash-chained (seq + prevHash + sha256) so partial edits,
//   deletions, or reordering inside the retained window are detectable
//   via verify(). This is tamper-evidence, not tamper-proofing: a local
//   attacker with write access to ~/.continue can rewrite the whole file
//   and recompute the chain. It raises the bar over the previous
//   clearable, localStorage-only log; it is not a remote audit trail.
// - Capped by entry count and bytes; compaction keeps the newest entries
//   via tmp-file + atomic rename. The first retained entry's prevHash is
//   the anchor for verification of the retained window.
// - Strict allowlist validation + re-redaction on every append, so a
//   forged audit/append message cannot persist secrets or arbitrary
//   fields. Session ids are stored only as a truncated sha256 fingerprint.
// - No clear/delete API, by design. A corrupt log is quarantined byte
//   for byte under the writer lock and a fresh chain starts with a
//   recovery entry linked to the quarantined file hash. If quarantine
//   or verification fails, appends fail closed and auto-approvals
//   degrade to ask-first, while denies and asks are unaffected.
// - File 0600, directory 0700; a symlinked log path is refused.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

import { withAuditProcessLock } from "./processLock";

import {
  PERMISSION_AUDIT_OUTCOMES,
  PERMISSION_MODES,
  PERMISSION_REASONS,
  TOOL_RISKS,
  redactAuditSummary,
} from "@continuedev/shared/tools/permissions/permissionModes";
import { getAuditLogPath } from "../util/paths.js";
import {
  COMPUTER_CONTROL_AUDIT_EVENTS,
  type AuditAppendInput,
  type DurableAuditEntry,
  type AuditVerification,
  type AuditListResult,
} from "@continuedev/shared/contracts/audit";
import {
  COMPUTER_CONTROL_ACTION_CLASSES,
  COMPUTER_CONTROL_ERROR_CODES,
} from "@continuedev/shared/contracts/computerControl";

export type * from "@continuedev/shared/contracts/audit";

export const MAX_DURABLE_AUDIT_ENTRIES = 5000;
export const MAX_DURABLE_AUDIT_BYTES = 5 * 1024 * 1024;
export const MAX_AUDIT_LIST_LIMIT = 500;

const GENESIS_HASH = "0".repeat(64);
const TOOL_NAME_RE = /^[^\s\u0000-\u001f\u007f]{1,128}$/;

function hashEntry(e: Omit<DurableAuditEntry, "hash">): string {
  const base = [
    e.seq,
    e.timestamp,
    e.toolName,
    e.risk,
    e.mode,
    e.reason,
    e.outcome,
    e.argSummary,
    e.sessionFingerprint ?? "",
    e.prevHash,
  ];
  // Computer-control fields (issue #216) extend the canonical form only
  // when present, so entries written before this extension still verify
  // against their original hash.
  const hasComputerFields =
    e.computerEvent !== undefined ||
    e.actionClass !== undefined ||
    e.leaseFingerprint !== undefined ||
    e.workspaceFingerprint !== undefined ||
    e.adapter !== undefined ||
    e.displayId !== undefined ||
    e.correlationId !== undefined ||
    e.errorCode !== undefined;
  const canonical = JSON.stringify(
    hasComputerFields
      ? [
          ...base,
          e.computerEvent ?? "",
          e.actionClass ?? "",
          e.leaseFingerprint ?? "",
          e.workspaceFingerprint ?? "",
          e.adapter ?? "",
          e.displayId ?? "",
          e.correlationId ?? "",
          e.errorCode ?? "",
        ]
      : base,
  );
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

const FINGERPRINT_RE = /^[0-9a-f]{16}$/;
const SHORT_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

function sanitizeComputerFields(
  input: AuditAppendInput,
): Partial<DurableAuditEntry> {
  const out: Partial<DurableAuditEntry> = {};
  if (input.computerEvent !== undefined) {
    if (
      !(COMPUTER_CONTROL_AUDIT_EVENTS as readonly string[]).includes(
        input.computerEvent,
      )
    ) {
      throw new Error("Audit entry computerEvent is invalid");
    }
    out.computerEvent = input.computerEvent;
  }
  if (input.actionClass !== undefined) {
    if (
      !(COMPUTER_CONTROL_ACTION_CLASSES as readonly string[]).includes(
        input.actionClass,
      )
    ) {
      throw new Error("Audit entry actionClass is invalid");
    }
    out.actionClass = input.actionClass;
  }
  if (input.errorCode !== undefined) {
    if (
      !(COMPUTER_CONTROL_ERROR_CODES as readonly string[]).includes(
        input.errorCode,
      )
    ) {
      throw new Error("Audit entry errorCode is invalid");
    }
    out.errorCode = input.errorCode;
  }
  for (const key of ["leaseFingerprint", "workspaceFingerprint"] as const) {
    const value = input[key];
    if (value !== undefined) {
      if (typeof value !== "string" || !FINGERPRINT_RE.test(value)) {
        throw new Error(`Audit entry ${key} is invalid`);
      }
      out[key] = value;
    }
  }
  for (const key of ["adapter", "displayId", "correlationId"] as const) {
    const value = input[key];
    if (value !== undefined) {
      if (typeof value !== "string" || !SHORT_ID_RE.test(value)) {
        throw new Error(`Audit entry ${key} is invalid`);
      }
      out[key] = value;
    }
  }
  return out;
}

function sessionFingerprint(sessionId?: string): string | undefined {
  if (!sessionId) {
    return undefined;
  }
  return crypto
    .createHash("sha256")
    .update(sessionId)
    .digest("hex")
    .slice(0, 16);
}

/** Validate + sanitize an append request. Throws on anything off-spec. */
export function sanitizeAuditAppendInput(
  input: AuditAppendInput,
): Omit<DurableAuditEntry, "seq" | "prevHash" | "hash"> {
  if (!input || typeof input !== "object") {
    throw new Error("Audit entry must be an object");
  }
  if (
    typeof input.timestamp !== "number" ||
    !Number.isFinite(input.timestamp) ||
    input.timestamp <= 0
  ) {
    throw new Error("Audit entry timestamp is invalid");
  }
  if (
    typeof input.toolName !== "string" ||
    !TOOL_NAME_RE.test(input.toolName)
  ) {
    throw new Error("Audit entry toolName is invalid");
  }
  if (!(TOOL_RISKS as readonly string[]).includes(input.risk)) {
    throw new Error("Audit entry risk is invalid");
  }
  if (!(PERMISSION_MODES as readonly string[]).includes(input.mode)) {
    throw new Error("Audit entry mode is invalid");
  }
  if (!(PERMISSION_REASONS as readonly string[]).includes(input.reason)) {
    throw new Error("Audit entry reason is invalid");
  }
  if (
    !(PERMISSION_AUDIT_OUTCOMES as readonly string[]).includes(input.outcome)
  ) {
    throw new Error("Audit entry outcome is invalid");
  }
  // Only allowlisted fields survive; argSummary is re-redacted here even
  // though the GUI already redacted it (defense in depth, no secrets).
  const fingerprint = sessionFingerprint(
    typeof input.sessionId === "string" ? input.sessionId : undefined,
  );
  return {
    timestamp: Math.floor(input.timestamp),
    toolName: input.toolName,
    risk: input.risk,
    mode: input.mode,
    reason: input.reason,
    outcome: input.outcome,
    argSummary: redactAuditSummary(
      typeof input.argSummary === "string" ? input.argSummary : "",
    ),
    ...(fingerprint ? { sessionFingerprint: fingerprint } : {}),
    ...sanitizeComputerFields(input),
  };
}

const DURABLE_ENTRY_KEYS = new Set([
  "timestamp",
  "toolName",
  "risk",
  "mode",
  "reason",
  "outcome",
  "argSummary",
  "sessionFingerprint",
  "computerEvent",
  "actionClass",
  "leaseFingerprint",
  "workspaceFingerprint",
  "adapter",
  "displayId",
  "correlationId",
  "errorCode",
  "seq",
  "prevHash",
  "hash",
]);

// Reasons written by the removed subagent feature. Readable forever so an
// old log stays verifiable and appendable, never accepted for new entries.
const LEGACY_AUDIT_REASONS = new Set(["subagent-approved", "subagent-denied"]);

const AUDIT_HASH_RE = /^[a-f0-9]{64}$/;
const SESSION_FINGERPRINT_RE = /^[a-f0-9]{16}$/;

function isDurableEntry(value: unknown): value is DurableAuditEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const entry = value as Record<string, unknown>;
  return (
    Object.keys(entry).every((key) => DURABLE_ENTRY_KEYS.has(key)) &&
    Number.isSafeInteger(entry.seq) &&
    (entry.seq as number) > 0 &&
    typeof entry.prevHash === "string" &&
    AUDIT_HASH_RE.test(entry.prevHash) &&
    typeof entry.hash === "string" &&
    AUDIT_HASH_RE.test(entry.hash) &&
    Number.isSafeInteger(entry.timestamp) &&
    (entry.timestamp as number) > 0 &&
    typeof entry.toolName === "string" &&
    TOOL_NAME_RE.test(entry.toolName) &&
    (TOOL_RISKS as readonly unknown[]).includes(entry.risk) &&
    (PERMISSION_MODES as readonly unknown[]).includes(entry.mode) &&
    ((PERMISSION_REASONS as readonly unknown[]).includes(entry.reason) ||
      LEGACY_AUDIT_REASONS.has(entry.reason as string)) &&
    (entry.outcome === undefined ||
      (PERMISSION_AUDIT_OUTCOMES as readonly unknown[]).includes(
        entry.outcome,
      )) &&
    typeof entry.argSummary === "string" &&
    (entry.sessionFingerprint === undefined ||
      (typeof entry.sessionFingerprint === "string" &&
        SESSION_FINGERPRINT_RE.test(entry.sessionFingerprint))) &&
    (entry.computerEvent === undefined ||
      (COMPUTER_CONTROL_AUDIT_EVENTS as readonly unknown[]).includes(
        entry.computerEvent,
      )) &&
    (entry.actionClass === undefined ||
      (COMPUTER_CONTROL_ACTION_CLASSES as readonly unknown[]).includes(
        entry.actionClass,
      )) &&
    (entry.errorCode === undefined ||
      (COMPUTER_CONTROL_ERROR_CODES as readonly unknown[]).includes(
        entry.errorCode,
      )) &&
    ["leaseFingerprint", "workspaceFingerprint"].every(
      (key) =>
        entry[key] === undefined ||
        (typeof entry[key] === "string" && FINGERPRINT_RE.test(entry[key])),
    ) &&
    ["adapter", "displayId", "correlationId"].every(
      (key) =>
        entry[key] === undefined ||
        (typeof entry[key] === "string" && SHORT_ID_RE.test(entry[key])),
    )
  );
}

export interface AuditLogRecovery {
  quarantinePath: string;
  quarantinedSha256: string;
  reason: string;
  recoveredAt: number;
}

class CorruptAuditLogError extends Error {}

interface TailState {
  size: number;
  count: number;
  lastSeq: number;
  lastHash: string;
  fingerprint?: string;
}

export class DurableAuditLog {
  private tail: TailState | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.catch(() => undefined).then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }
  private lastRecovery: AuditLogRecovery | undefined;

  /** Return and clear the recovery performed by the latest append. */
  consumeLastRecovery(): AuditLogRecovery | undefined {
    const recovery = this.lastRecovery;
    this.lastRecovery = undefined;
    return recovery;
  }

  constructor(
    private filepath: string = getAuditLogPath(),
    private opts: { maxEntries?: number; maxBytes?: number } = {},
  ) {}

  private get maxEntries(): number {
    return this.opts.maxEntries ?? MAX_DURABLE_AUDIT_ENTRIES;
  }

  private get maxBytes(): number {
    return this.opts.maxBytes ?? MAX_DURABLE_AUDIT_BYTES;
  }

  private ensureDir(): void {
    fs.mkdirSync(path.dirname(this.filepath), {
      recursive: true,
      mode: 0o700,
    });
  }

  private assertNotSymlink(): void {
    try {
      if (fs.lstatSync(this.filepath).isSymbolicLink()) {
        throw new Error(
          `Refusing to use symlinked audit log: ${this.filepath}`,
        );
      }
    } catch (e: any) {
      if (e?.code !== "ENOENT") {
        throw e;
      }
    }
  }

  /** Parse the whole log. Throws on any corrupt line (fail closed). */
  private readAll(): DurableAuditEntry[] {
    this.assertNotSymlink();
    if (!fs.existsSync(this.filepath)) {
      return [];
    }
    const raw = fs.readFileSync(this.filepath, "utf8");
    const entries: DurableAuditEntry[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) {
        continue;
      }
      let parsed: any;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new CorruptAuditLogError(
          "Durable audit log is corrupt (unparseable line)",
        );
      }
      if (
        parsed &&
        typeof parsed === "object" &&
        ("schemaVersion" in parsed || "version" in parsed)
      ) {
        throw new Error(
          "Durable audit log schema is unsupported by this version; " +
            "refusing to modify it. Auto-approvals remain blocked.",
        );
      }
      if (!isDurableEntry(parsed)) {
        throw new CorruptAuditLogError(
          "Durable audit log is corrupt (invalid entry)",
        );
      }
      entries.push(parsed);
    }
    return entries;
  }

  private verifyEntries(entries: DurableAuditEntry[]): AuditVerification {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const { hash, ...rest } = entry;
      if (hashEntry(rest) !== hash) {
        return {
          ok: false,
          checked: i,
          error: `hash mismatch at seq ${entry.seq}`,
        };
      }
      if (i > 0) {
        const prev = entries[i - 1];
        if (entry.prevHash !== prev.hash) {
          return {
            ok: false,
            checked: i,
            error: `chain break at seq ${entry.seq}`,
          };
        }
        if (entry.seq !== prev.seq + 1) {
          return {
            ok: false,
            checked: i,
            error: `seq gap at seq ${entry.seq}`,
          };
        }
      }
    }
    return { ok: true, checked: entries.length };
  }

  async verify(): Promise<AuditVerification> {
    return this.serialize(() => this.verifyLocked());
  }

  private async verifyLocked(): Promise<AuditVerification> {
    return await withAuditProcessLock(path.dirname(this.filepath), () => {
      try {
        return this.verifyEntries(this.readAll());
      } catch (e) {
        return {
          ok: false,
          checked: 0,
          error: e instanceof Error ? e.message : String(e),
        };
      }
    });
  }

  async list(limit: number = 50): Promise<AuditListResult> {
    return this.serialize(() => this.listLocked(limit));
  }

  private async listLocked(limit: number = 50): Promise<AuditListResult> {
    return await withAuditProcessLock(path.dirname(this.filepath), () => {
      const capped = Math.max(
        1,
        Math.min(
          Number.isFinite(limit) ? Math.floor(limit) : 50,
          MAX_AUDIT_LIST_LIMIT,
        ),
      );
      let entries: DurableAuditEntry[];
      try {
        entries = this.readAll();
      } catch (e) {
        return {
          entries: [],
          total: 0,
          verification: {
            ok: false,
            checked: 0,
            error: e instanceof Error ? e.message : String(e),
          },
        };
      }
      return {
        entries: entries.slice(-capped),
        total: entries.length,
        verification: this.verifyEntries(entries),
      };
    });
  }

  private statFingerprint(): string {
    try {
      const stat = fs.statSync(this.filepath);
      return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    } catch (e: any) {
      if (e?.code !== "ENOENT") {
        throw e;
      }
      return "missing";
    }
  }

  private refreshTail(): TailState {
    this.assertNotSymlink();
    const fingerprint = this.statFingerprint();
    // Cached tail is exact while inode, size and mtime are unchanged.
    if (this.tail?.fingerprint === fingerprint) {
      return this.tail;
    }
    let size = 0;
    try {
      size = fs.statSync(this.filepath).size;
    } catch (e: any) {
      if (e?.code !== "ENOENT") {
        throw e;
      }
    }
    // Always read and verify the current tail while holding the SQLite
    // inter-process writer transaction. File size alone is not a safe
    // cache key: another process may compact and append between calls.
    // External change (or first use): re-read and verify before extending
    // the chain. A corrupt/tampered log refuses new appends.
    const entries = this.readAll();
    const verification = this.verifyEntries(entries);
    if (!verification.ok) {
      throw new CorruptAuditLogError(
        `Durable audit log failed verification (${verification.error})`,
      );
    }
    const last = entries[entries.length - 1];
    this.tail = {
      size,
      count: entries.length,
      lastSeq: last?.seq ?? 0,
      lastHash: last?.hash ?? GENESIS_HASH,
      fingerprint,
    };
    return this.tail;
  }

  private fsyncDir(): void {
    try {
      const dirFd = fs.openSync(path.dirname(this.filepath), "r");
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Directory fsync is best effort (unsupported on some platforms).
    }
  }

  private writeEntry(
    sanitized: Omit<DurableAuditEntry, "seq" | "prevHash" | "hash">,
    tail: TailState,
  ): DurableAuditEntry {
    const withoutHash: Omit<DurableAuditEntry, "hash"> = {
      ...sanitized,
      seq: tail.lastSeq + 1,
      prevHash: tail.lastHash,
    };
    const entry: DurableAuditEntry = {
      ...withoutHash,
      hash: hashEntry(withoutHash),
    };
    const line = JSON.stringify(entry) + String.fromCharCode(10);
    const fd = fs.openSync(this.filepath, "a", 0o600);
    try {
      fs.writeSync(fd, line);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.chmodSync(this.filepath, 0o600);
    } catch {
      // best effort (e.g. Windows)
    }
    this.tail = {
      size: tail.size + Buffer.byteLength(line),
      count: tail.count + 1,
      lastSeq: entry.seq,
      lastHash: entry.hash,
      fingerprint: this.statFingerprint(),
    };
    return entry;
  }

  /**
   * Quarantine a corrupt log without deleting evidence, then start a
   * fresh chain whose genesis entry links to the quarantined bytes.
   * Caller must hold the inter-process writer lock.
   */
  private recoverCorrupt(reason: string): TailState {
    this.assertNotSymlink();
    const bytes = fs.readFileSync(this.filepath);
    const quarantinedSha256 = crypto
      .createHash("sha256")
      .update(bytes)
      .digest("hex");
    const recoveredAt = Date.now();
    const stamp = new Date(recoveredAt)
      .toISOString()
      .replace(/[^0-9]/g, "")
      .slice(0, 14);
    let quarantinePath = `${this.filepath}.corrupt-${stamp}-${quarantinedSha256.slice(0, 12)}.quarantine`;
    for (let suffix = 1; fs.existsSync(quarantinePath); suffix++) {
      quarantinePath = `${this.filepath}.corrupt-${stamp}-${quarantinedSha256.slice(0, 12)}-${suffix}.quarantine`;
    }
    let renamed = false;
    try {
      fs.renameSync(this.filepath, quarantinePath);
      renamed = true;
      try {
        fs.chmodSync(quarantinePath, 0o600);
      } catch {
        // best effort (e.g. Windows)
      }
      const verifiedSha256 = crypto
        .createHash("sha256")
        .update(fs.readFileSync(quarantinePath))
        .digest("hex");
      if (verifiedSha256 !== quarantinedSha256) {
        throw new Error("quarantine byte verification failed");
      }
      this.fsyncDir();
      const genesis: TailState = {
        size: 0,
        count: 0,
        lastSeq: 0,
        lastHash: quarantinedSha256,
      };
      this.writeEntry(
        {
          timestamp: recoveredAt,
          toolName: "audit-log-recovery",
          risk: "sensitive",
          mode: "manual",
          reason: "audit-unavailable",
          outcome: "approved",
          argSummary:
            `Recovered corrupt audit log (${reason.slice(0, 120)}); ` +
            `quarantined as ${path.basename(quarantinePath)}; ` +
            `sha256 ${quarantinedSha256}`,
        },
        genesis,
      );
      this.fsyncDir();
    } catch (error) {
      // Restore the original bytes if the fresh chain could not be
      // established. Never delete the quarantined evidence.
      try {
        if (renamed && fs.existsSync(this.filepath)) {
          fs.rmSync(this.filepath, { force: true });
        }
        if (renamed && fs.existsSync(quarantinePath)) {
          fs.renameSync(quarantinePath, this.filepath);
          this.fsyncDir();
        }
      } catch {
        // The actionable error below names the preserved quarantine.
      }
      throw new Error(
        "Durable audit log recovery failed; auto-approvals remain " +
          `blocked. Original audit bytes are preserved at ${renamed ? quarantinePath : this.filepath}. ` +
          `Cause: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    this.lastRecovery = {
      quarantinePath,
      quarantinedSha256,
      reason,
      recoveredAt,
    };
    return this.tail!;
  }

  async append(input: AuditAppendInput): Promise<DurableAuditEntry> {
    const sanitized = sanitizeAuditAppendInput(input);
    this.ensureDir();
    return this.serialize(() => this.appendLocked(sanitized));
  }

  private async appendLocked(
    sanitized: Omit<DurableAuditEntry, "seq" | "prevHash" | "hash">,
  ): Promise<DurableAuditEntry> {
    return await withAuditProcessLock(path.dirname(this.filepath), () => {
      let tail: TailState;
      try {
        tail = this.refreshTail();
      } catch (error) {
        if (!(error instanceof CorruptAuditLogError)) {
          throw error;
        }
        tail = this.recoverCorrupt(error.message);
      }
      const entry = this.writeEntry(sanitized, tail);
      if (
        this.tail!.count > this.maxEntries ||
        this.tail!.size > this.maxBytes
      ) {
        this.compact();
      }
      return entry;
    });
  }

  /** Keep the newest entries; atomic tmp + rename + dir fsync. */
  private compact(): void {
    const entries = this.readAll();
    let kept = entries.slice(-this.maxEntries);
    while (
      kept.length > 1 &&
      Buffer.byteLength(kept.map((e) => JSON.stringify(e)).join("\n")) >
        this.maxBytes
    ) {
      kept = kept.slice(Math.ceil(kept.length / 2));
    }
    const body = kept.map((e) => JSON.stringify(e)).join("\n") + "\n";
    const tmp = `${this.filepath}.tmp-${process.pid}`;
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeSync(fd, body);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.filepath);
    this.fsyncDir();
    const last = kept[kept.length - 1];
    this.tail = {
      size: Buffer.byteLength(body),
      count: kept.length,
      lastSeq: last?.seq ?? 0,
      lastHash: last?.hash ?? GENESIS_HASH,
      fingerprint: this.statFingerprint(),
    };
  }
}

let singleton: DurableAuditLog | undefined;

export function getDurableAuditLog(): DurableAuditLog {
  if (!singleton) {
    singleton = new DurableAuditLog();
  }
  return singleton;
}
