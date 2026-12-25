import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  BROWSER_AUDIT_ACTION_TYPES,
  BROWSER_AUDIT_DECISION_SOURCES,
  BROWSER_AUDIT_EVENT_TYPES,
  BROWSER_AUDIT_OUTCOMES,
  BROWSER_AUDIT_REASON_CODES,
  type BrowserAuditAppendInput,
  type BrowserAuditListResult,
  type DurableBrowserAuditEntry,
} from "@continuedev/shared/contracts/audit";
import { getAuditLogPath } from "../util/paths.js";
import { withAuditProcessLock } from "./processLock";

const GENESIS_HASH = "0".repeat(64);
const HASH_RE = /^[a-f0-9]{64}$/;
// Browser events use metadata-only v2 records; never persist page payloads, secrets, or raw URLs.
const INPUT_KEYS = new Set([
  "timestamp",
  "eventType",
  "installationId",
  "pairingId",
  "sessionId",
  "workspaceId",
  "agentRunId",
  "origin",
  "tabId",
  "actionType",
  "decisionSource",
  "outcome",
  "reasonCode",
  "planHash",
  "actionCount",
]);

function fingerprint(value: string, domain: string): string {
  return crypto
    .createHash("sha256")
    .update(
      "continue-browser-audit-v2" +
        String.fromCharCode(0) +
        domain +
        String.fromCharCode(0) +
        value,
    )
    .digest("hex")
    .slice(0, 24);
}

function id(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new Error("Browser audit " + field + " is invalid");
  }
  return value;
}

function enumValue(values: readonly string[], value: unknown, field: string) {
  if (!values.includes(value as string)) {
    throw new Error("Browser audit " + field + " is invalid");
  }
}

export function canonicalBrowserAuditOrigin(
  value: unknown,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 2048) {
    throw new Error("Browser audit origin is invalid");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Browser audit origin is invalid");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("Browser audit accepts only an HTTP(S) origin");
  }
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return url.protocol + "//" + url.hostname.toLowerCase() + ":" + port;
}

export function sanitizeBrowserAuditInput(
  input: BrowserAuditAppendInput,
): Omit<
  DurableBrowserAuditEntry,
  "kind" | "schemaVersion" | "eventId" | "seq" | "prevHash" | "hash"
> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Browser audit event must be an object");
  }
  for (const key of Object.keys(input)) {
    if (!INPUT_KEYS.has(key)) {
      throw new Error("Browser audit field is not allowed: " + key);
    }
  }
  if (!Number.isSafeInteger(input.timestamp) || input.timestamp <= 0) {
    throw new Error("Browser audit timestamp is invalid");
  }
  enumValue(BROWSER_AUDIT_EVENT_TYPES, input.eventType, "eventType");
  enumValue(BROWSER_AUDIT_REASON_CODES, input.reasonCode, "reasonCode");
  if (input.actionType !== undefined)
    enumValue(BROWSER_AUDIT_ACTION_TYPES, input.actionType, "actionType");
  if (input.decisionSource !== undefined)
    enumValue(
      BROWSER_AUDIT_DECISION_SOURCES,
      input.decisionSource,
      "decisionSource",
    );
  if (input.outcome !== undefined)
    enumValue(BROWSER_AUDIT_OUTCOMES, input.outcome, "outcome");
  if (input.planHash !== undefined && !HASH_RE.test(input.planHash)) {
    throw new Error("Browser audit planHash is invalid");
  }
  if (
    input.actionCount !== undefined &&
    (!Number.isSafeInteger(input.actionCount) ||
      input.actionCount < 1 ||
      input.actionCount > 8)
  ) {
    throw new Error("Browser audit actionCount is invalid");
  }
  if (
    input.tabId !== undefined &&
    !(
      (typeof input.tabId === "number" &&
        Number.isSafeInteger(input.tabId) &&
        input.tabId >= 0) ||
      (typeof input.tabId === "string" &&
        input.tabId.length > 0 &&
        input.tabId.length <= 256)
    )
  ) {
    throw new Error("Browser audit tabId is invalid");
  }

  const installationId = id(input.installationId, "installationId");
  if (!installationId)
    throw new Error("Browser audit installationId is required");
  const pairingId = id(input.pairingId, "pairingId");
  const sessionId = id(input.sessionId, "sessionId");
  const workspaceId = id(input.workspaceId, "workspaceId");
  const agentRunId = id(input.agentRunId, "agentRunId");

  return {
    timestamp: input.timestamp,
    eventType: input.eventType,
    installationFingerprint: fingerprint(installationId, "installation"),
    ...(pairingId
      ? { pairingFingerprint: fingerprint(pairingId, "pairing") }
      : {}),
    ...(sessionId
      ? { sessionFingerprint: fingerprint(sessionId, "session") }
      : {}),
    ...(workspaceId
      ? { workspaceFingerprint: fingerprint(workspaceId, "workspace") }
      : {}),
    ...(agentRunId
      ? { agentRunFingerprint: fingerprint(agentRunId, "agent-run") }
      : {}),
    ...(input.origin
      ? { origin: canonicalBrowserAuditOrigin(input.origin) }
      : {}),
    ...(input.tabId !== undefined
      ? {
          tabFingerprint: fingerprint(
            String(input.tabId),
            "tab:" + (sessionId ?? "no-session"),
          ),
        }
      : {}),
    ...(input.actionType ? { actionType: input.actionType } : {}),
    ...(input.decisionSource ? { decisionSource: input.decisionSource } : {}),
    ...(input.outcome ? { outcome: input.outcome } : {}),
    reasonCode: input.reasonCode,
    ...(input.planHash ? { planHash: input.planHash } : {}),
    ...(input.actionCount !== undefined
      ? { actionCount: input.actionCount }
      : {}),
  };
}

function hashEntry(entry: Omit<DurableBrowserAuditEntry, "hash">): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        entry.kind,
        entry.schemaVersion,
        entry.eventId,
        entry.timestamp,
        entry.eventType,
        entry.installationFingerprint,
        entry.pairingFingerprint ?? "",
        entry.sessionFingerprint ?? "",
        entry.workspaceFingerprint ?? "",
        entry.agentRunFingerprint ?? "",
        entry.origin ?? "",
        entry.tabFingerprint ?? "",
        entry.actionType ?? "",
        entry.decisionSource ?? "",
        entry.outcome ?? "",
        entry.reasonCode,
        entry.planHash ?? "",
        entry.actionCount ?? 0,
        entry.seq,
        entry.prevHash,
      ]),
    )
    .digest("hex");
}

const ENTRY_KEYS = new Set([
  "kind",
  "schemaVersion",
  "eventId",
  "timestamp",
  "eventType",
  "installationFingerprint",
  "pairingFingerprint",
  "sessionFingerprint",
  "workspaceFingerprint",
  "agentRunFingerprint",
  "origin",
  "tabFingerprint",
  "actionType",
  "decisionSource",
  "outcome",
  "reasonCode",
  "planHash",
  "actionCount",
  "seq",
  "prevHash",
  "hash",
]);

const FINGERPRINT_RE = /^[a-f0-9]{24}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isEntry(value: unknown): value is DurableBrowserAuditEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const item = value as Record<string, unknown>;
  if (Object.keys(item).some((key) => !ENTRY_KEYS.has(key))) {
    return false;
  }
  const optionalFingerprints = [
    "pairingFingerprint",
    "sessionFingerprint",
    "workspaceFingerprint",
    "agentRunFingerprint",
    "tabFingerprint",
  ];
  if (
    item.kind !== "browser" ||
    item.schemaVersion !== 2 ||
    typeof item.eventId !== "string" ||
    !UUID_RE.test(item.eventId) ||
    !Number.isSafeInteger(item.timestamp) ||
    (item.timestamp as number) <= 0 ||
    !(BROWSER_AUDIT_EVENT_TYPES as readonly unknown[]).includes(
      item.eventType,
    ) ||
    typeof item.installationFingerprint !== "string" ||
    !FINGERPRINT_RE.test(item.installationFingerprint) ||
    !(BROWSER_AUDIT_REASON_CODES as readonly unknown[]).includes(
      item.reasonCode,
    ) ||
    !Number.isSafeInteger(item.seq) ||
    (item.seq as number) < 1 ||
    typeof item.prevHash !== "string" ||
    !HASH_RE.test(item.prevHash) ||
    typeof item.hash !== "string" ||
    !HASH_RE.test(item.hash)
  ) {
    return false;
  }
  if (
    optionalFingerprints.some(
      (key) =>
        item[key] !== undefined &&
        (typeof item[key] !== "string" ||
          !FINGERPRINT_RE.test(item[key] as string)),
    )
  ) {
    return false;
  }
  if (item.origin !== undefined) {
    if (typeof item.origin !== "string") return false;
    try {
      if (canonicalBrowserAuditOrigin(item.origin) !== item.origin) {
        return false;
      }
    } catch {
      return false;
    }
  }
  if (
    item.actionType !== undefined &&
    !(BROWSER_AUDIT_ACTION_TYPES as readonly unknown[]).includes(
      item.actionType,
    )
  ) {
    return false;
  }
  if (
    item.decisionSource !== undefined &&
    !(BROWSER_AUDIT_DECISION_SOURCES as readonly unknown[]).includes(
      item.decisionSource,
    )
  ) {
    return false;
  }
  if (
    item.outcome !== undefined &&
    !(BROWSER_AUDIT_OUTCOMES as readonly unknown[]).includes(item.outcome)
  ) {
    return false;
  }
  if (
    item.planHash !== undefined &&
    (typeof item.planHash !== "string" || !HASH_RE.test(item.planHash))
  ) {
    return false;
  }
  if (
    item.actionCount !== undefined &&
    (!Number.isSafeInteger(item.actionCount) ||
      (item.actionCount as number) < 1 ||
      (item.actionCount as number) > 8)
  ) {
    return false;
  }
  return true;
}

export interface BrowserAuditCheckpoint {
  kind: "browser-checkpoint";
  schemaVersion: 2;
  timestamp: number;
  droppedThroughSeq: number;
  droppedThroughHash: string;
  checksum: string;
}

export interface BrowserAuditMetadataExport {
  schemaVersion: 2;
  exportedAt: number;
  retentionMs: number;
  checkpoint?: BrowserAuditCheckpoint;
  entries: DurableBrowserAuditEntry[];
  verification: BrowserAuditListResult["verification"];
}

interface BrowserAuditState {
  checkpoint?: BrowserAuditCheckpoint;
  entries: DurableBrowserAuditEntry[];
}

export const DEFAULT_BROWSER_AUDIT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function checkpointChecksum(
  checkpoint: Omit<BrowserAuditCheckpoint, "checksum">,
): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        checkpoint.kind,
        checkpoint.schemaVersion,
        checkpoint.timestamp,
        checkpoint.droppedThroughSeq,
        checkpoint.droppedThroughHash,
      ]),
    )
    .digest("hex");
}

function createCheckpoint(
  droppedThroughSeq: number,
  droppedThroughHash: string,
  timestamp: number,
): BrowserAuditCheckpoint {
  const value = {
    kind: "browser-checkpoint" as const,
    schemaVersion: 2 as const,
    timestamp,
    droppedThroughSeq,
    droppedThroughHash,
  };
  return { ...value, checksum: checkpointChecksum(value) };
}

const CHECKPOINT_KEYS = new Set([
  "kind",
  "schemaVersion",
  "timestamp",
  "droppedThroughSeq",
  "droppedThroughHash",
  "checksum",
]);

function isCheckpoint(value: unknown): value is BrowserAuditCheckpoint {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as BrowserAuditCheckpoint;
  if (
    Object.keys(value).some((key) => !CHECKPOINT_KEYS.has(key)) ||
    item.kind !== "browser-checkpoint" ||
    item.schemaVersion !== 2 ||
    !Number.isSafeInteger(item.timestamp) ||
    item.timestamp <= 0 ||
    !Number.isSafeInteger(item.droppedThroughSeq) ||
    item.droppedThroughSeq < 1 ||
    !HASH_RE.test(item.droppedThroughHash) ||
    !HASH_RE.test(item.checksum)
  ) {
    return false;
  }
  const { checksum, ...withoutChecksum } = item;
  return checkpointChecksum(withoutChecksum) === checksum;
}

export class BrowserAuditLog {
  private readonly filepath: string;
  private readonly retentionMs: number;
  private readonly now: () => number;

  constructor(
    filepath = path.join(
      path.dirname(getAuditLogPath()),
      "browser-events-v2.jsonl",
    ),
    options: { retentionMs?: number; now?: () => number } = {},
  ) {
    this.filepath = filepath;
    this.retentionMs = Math.max(
      0,
      options.retentionMs ?? DEFAULT_BROWSER_AUDIT_RETENTION_MS,
    );
    this.now = options.now ?? Date.now;
  }

  private ensurePath() {
    const directory = path.dirname(this.filepath);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(directory);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid())
    ) {
      throw new Error("Browser audit directory is not trusted");
    }
    fs.chmodSync(directory, 0o700);
    try {
      const pathStat = fs.lstatSync(this.filepath);
      if (pathStat.isSymbolicLink()) {
        throw new Error("Refusing to use symlinked browser audit log");
      }
      const fd = fs.openSync(
        this.filepath,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
      );
      try {
        const fileStat = fs.fstatSync(fd);
        if (
          !fileStat.isFile() ||
          (typeof process.getuid === "function" &&
            fileStat.uid !== process.getuid())
        ) {
          throw new Error("Browser audit log is not a trusted regular file");
        }
        fs.fchmodSync(fd, 0o600);
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private readState(): BrowserAuditState {
    let fd: number | undefined;
    let contents: string;
    try {
      fd = fs.openSync(
        this.filepath,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
      );
      const stat = fs.fstatSync(fd);
      if (
        !stat.isFile() ||
        (typeof process.getuid === "function" && stat.uid !== process.getuid())
      ) {
        throw new Error("Browser audit log is not a trusted regular file");
      }
      contents = fs.readFileSync(fd, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { entries: [] };
      }
      throw error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }

    const lines = contents.split("\n").filter(Boolean);
    if (lines.length === 0) return { entries: [] };
    let checkpoint: BrowserAuditCheckpoint | undefined;
    let start = 0;
    let first: unknown;
    try {
      first = JSON.parse(lines[0]);
    } catch {
      throw new Error("Browser audit log is corrupt (invalid JSON)");
    }
    if (
      first &&
      typeof first === "object" &&
      (first as { kind?: unknown }).kind === "browser-checkpoint"
    ) {
      if (!isCheckpoint(first)) {
        throw new Error("Browser audit log is corrupt (invalid checkpoint)");
      }
      checkpoint = first;
      start = 1;
    }

    const entries: DurableBrowserAuditEntry[] = [];
    for (const line of lines.slice(start)) {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        throw new Error("Browser audit log is corrupt (invalid JSON)");
      }
      if (!isEntry(value)) {
        throw new Error("Browser audit log is corrupt (invalid record)");
      }
      entries.push(value);
    }
    return { ...(checkpoint ? { checkpoint } : {}), entries };
  }

  private verifyState(state: BrowserAuditState) {
    const { checkpoint, entries } = state;
    if (checkpoint && !isCheckpoint(checkpoint)) {
      return { ok: false, checked: 0, error: "invalid retention checkpoint" };
    }
    if (entries.length > 0) {
      const expectedSeq = (checkpoint?.droppedThroughSeq ?? 0) + 1;
      const expectedHash = checkpoint?.droppedThroughHash ?? GENESIS_HASH;
      if (
        entries[0].seq !== expectedSeq ||
        entries[0].prevHash !== expectedHash
      ) {
        return {
          ok: false,
          checked: 0,
          error: "retained chain does not match its checkpoint",
        };
      }
    }
    for (let i = 0; i < entries.length; i++) {
      const current = entries[i];
      const { hash, ...withoutHash } = current;
      if (hashEntry(withoutHash) !== hash) {
        return {
          ok: false,
          checked: i,
          error: "hash mismatch at seq " + current.seq,
        };
      }
      if (
        i > 0 &&
        (current.prevHash !== entries[i - 1].hash ||
          current.seq !== entries[i - 1].seq + 1)
      ) {
        return {
          ok: false,
          checked: i,
          error: "chain break at seq " + current.seq,
        };
      }
    }
    return { ok: true, checked: entries.length };
  }

  private writeState(state: BrowserAuditState): void {
    const directory = path.dirname(this.filepath);
    const lines = [
      ...(state.checkpoint ? [JSON.stringify(state.checkpoint)] : []),
      ...state.entries.map((entry) => JSON.stringify(entry)),
    ];
    const body = lines.length > 0 ? lines.join("\n") + "\n" : "";
    const temporaryPath =
      this.filepath + ".tmp-" + process.pid + "-" + crypto.randomUUID();
    const fd = fs.openSync(temporaryPath, "wx", 0o600);
    try {
      fs.writeSync(fd, body);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(temporaryPath, this.filepath);
      fs.chmodSync(this.filepath, 0o600);
      const dirFd = fs.openSync(directory, "r");
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch (error) {
      try {
        fs.unlinkSync(temporaryPath);
      } catch {}
      throw error;
    }
  }

  private compactExpired(state: BrowserAuditState): BrowserAuditState {
    const cutoff = this.now() - this.retentionMs;
    let keepFrom = 0;
    while (
      keepFrom < state.entries.length &&
      state.entries[keepFrom].timestamp < cutoff
    ) {
      keepFrom += 1;
    }
    if (keepFrom === 0) return state;

    const lastExpired = state.entries[keepFrom - 1];
    const checkpoint = createCheckpoint(
      lastExpired.seq,
      lastExpired.hash,
      lastExpired.timestamp,
    );
    const compacted = {
      checkpoint,
      entries: state.entries.slice(keepFrom),
    };
    this.writeState(compacted);
    return compacted;
  }

  async append(
    input: BrowserAuditAppendInput,
  ): Promise<DurableBrowserAuditEntry> {
    const sanitized = sanitizeBrowserAuditInput(input);
    this.ensurePath();
    return await withAuditProcessLock(path.dirname(this.filepath), () => {
      let state = this.readState();
      const verification = this.verifyState(state);
      if (!verification.ok) {
        throw new Error(
          "Browser audit verification failed (" +
            verification.error +
            "); refusing append",
        );
      }
      state = this.compactExpired(state);
      const last = state.entries[state.entries.length - 1];
      const latestTimestamp = last?.timestamp ?? state.checkpoint?.timestamp;
      // Concurrent writers can capture timestamps before waiting for the lock.
      // Clamp persisted event time to keep the serialized stream monotonic.
      const timestamp = Math.max(
        sanitized.timestamp,
        latestTimestamp ?? sanitized.timestamp,
      );
      const withoutHash: Omit<DurableBrowserAuditEntry, "hash"> = {
        kind: "browser",
        schemaVersion: 2,
        eventId: crypto.randomUUID(),
        ...sanitized,
        timestamp,
        seq: (last?.seq ?? state.checkpoint?.droppedThroughSeq ?? 0) + 1,
        prevHash:
          last?.hash ?? state.checkpoint?.droppedThroughHash ?? GENESIS_HASH,
      };
      const entry = { ...withoutHash, hash: hashEntry(withoutHash) };
      const existed = fs.existsSync(this.filepath);
      const fd = fs.openSync(
        this.filepath,
        fs.constants.O_APPEND |
          fs.constants.O_CREAT |
          fs.constants.O_WRONLY |
          (fs.constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      try {
        const stat = fs.fstatSync(fd);
        if (
          !stat.isFile() ||
          (typeof process.getuid === "function" &&
            stat.uid !== process.getuid())
        ) {
          throw new Error("Browser audit log is not a trusted regular file");
        }
        fs.writeSync(fd, JSON.stringify(entry) + "\n");
        fs.fsyncSync(fd);
        fs.fchmodSync(fd, 0o600);
      } finally {
        fs.closeSync(fd);
      }
      if (!existed) {
        const dirFd = fs.openSync(path.dirname(this.filepath), "r");
        try {
          fs.fsyncSync(dirFd);
        } finally {
          fs.closeSync(dirFd);
        }
      }
      state = { ...state, entries: [...state.entries, entry] };
      return entry;
    });
  }

  async list(limit = 100): Promise<BrowserAuditListResult> {
    this.ensurePath();
    return await withAuditProcessLock(path.dirname(this.filepath), () => {
      const capped = Math.max(
        1,
        Math.min(Number.isFinite(limit) ? Math.floor(limit) : 100, 500),
      );
      try {
        const state = this.compactExpired(this.readState());
        return {
          entries: state.entries.slice(-capped),
          total: state.entries.length,
          verification: this.verifyState(state),
        };
      } catch (error) {
        return {
          entries: [],
          total: 0,
          verification: {
            ok: false,
            checked: 0,
            error: error instanceof Error ? error.message : "read failed",
          },
        };
      }
    });
  }

  async verify() {
    this.ensurePath();
    return await withAuditProcessLock(path.dirname(this.filepath), () => {
      try {
        return this.verifyState(this.readState());
      } catch (error) {
        return {
          ok: false,
          checked: 0,
          error: error instanceof Error ? error.message : "read failed",
        };
      }
    });
  }

  async exportMetadata(): Promise<BrowserAuditMetadataExport> {
    this.ensurePath();
    return await withAuditProcessLock(path.dirname(this.filepath), () => {
      const state = this.compactExpired(this.readState());
      const verification = this.verifyState(state);
      if (!verification.ok) {
        throw new Error("Browser audit verification failed; refusing export");
      }
      return {
        schemaVersion: 2,
        exportedAt: this.now(),
        retentionMs: this.retentionMs,
        ...(state.checkpoint ? { checkpoint: state.checkpoint } : {}),
        entries: state.entries,
        verification,
      };
    });
  }
}

let singleton: BrowserAuditLog | undefined;
export function getBrowserAuditLog(): BrowserAuditLog {
  if (!singleton) singleton = new BrowserAuditLog();
  return singleton;
}
