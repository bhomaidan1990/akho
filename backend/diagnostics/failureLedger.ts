/**
 * Recurring failure ledger (issue #394).
 *
 * Bounded local JSONL of allowlisted, redacted failure events under
 * Electron userData `diagnostics/failures.jsonl` (desktop passes
 * CONTINUE_USER_DATA_DIR to the engine; headless runs fall back to
 * the Continue global dir). Consent mode and per-fingerprint snoozes
 * live in `diagnostics/state.json` beside it.
 *
 * Invariants:
 * - Never persist prompts, chat content, tool arguments or results,
 *   secrets, file contents, screenshots, full private paths, or raw
 *   session, workspace, or lease ids. Messages are normalized and
 *   bounded, ids are fingerprinted.
 * - Engine-shutdown IPC noise is never recorded.
 * - Corrupt lines are skipped and counted. A corrupt ledger never
 *   blocks chat, tools, or startup.
 * - Write failure is fail-open and logged once. Diagnostics must
 *   never break the run it observes.
 * - Retention: 90 days and 5000 events, whichever is reached first.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { randomUUID } from "crypto";
import { fileURLToPath } from "url";

import type {
  DiagnosticsListResult,
  DiagnosticsMode,
  FailureEvent,
  FailureRecoveryOutcome,
  FailureSeverity,
  RecurringFailureIssue,
} from "@continuedev/shared/contracts/diagnostics";
import {
  isModelKindClass,
  normalizeModelKindClass,
} from "@continuedev/shared/llm/modelKind";
import {
  fingerprintFailure,
  redactSecrets,
  fingerprintId,
  isEngineShutdownNoise,
  normalizeFailureMessage,
  type ErrorReport,
} from "@continuedev/shared/util/errorReport";

export const MAX_FAILURE_EVENTS = 5000;
export const MAX_FAILURE_AGE_MS = 90 * 24 * 60 * 60 * 1000;
export const SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;
const DEDUPE_WINDOW_MS = 2000;
const MAX_EVIDENCE_PER_ISSUE = 10;
const LOCK_STALE_MS = 5000;
const LOCK_RETRIES = 100;
const SAFE_NAME_RE = /^[^\s\u0000-\u001f\u007f]{1,128}$/;

export interface RecordFailureInput {
  report: ErrorReport;
  severity?: FailureSeverity;
  recovery?: FailureRecoveryOutcome;
  toolName?: string;
  mcpServerId?: string;
  /** Failing argument field names only. Never argument values. */
  fieldNames?: string[];
  providerKind?: string;
  modelKind?: string;
  sessionId?: string;
  sessionRecovery?: FailureEvent["sessionRecovery"];
  sessionRecoveryInit?: FailureEvent["sessionRecoveryInit"];
  connectionGeneration?: number;
  workspaceId?: string;
  /**
   * Originating tool call id for exact-delivery dedupe. Only a
   * hash is stored (eventFingerprint), never the raw id.
   */
  eventId?: string;
  appVersion?: string;
  engineGeneration?: number;
  timestamp?: number;
}

/**
 * Outcome of a ledger record attempt, so callers that count
 * failures (for example the MCP loop guard) can tell an exact
 * duplicate delivery from a newly recorded failure and from a
 * skipped write (monitoring off, shutdown noise, write failure).
 */
export type RecordFailureResult =
  | { status: "recorded"; event: FailureEvent }
  | { status: "duplicate" }
  | { status: "skipped" };

interface Dismissal {
  dismissedAt: number;
  until: number;
  severity: FailureSeverity;
}

interface LedgerState {
  mode: DiagnosticsMode;
  dismissals: Record<string, Dismissal>;
  resolved?: Record<string, { resolvedAt: number; source: string }>;
}

const SEVERITY_RANK: Record<FailureSeverity, number> = {
  info: 0,
  warning: 1,
  severe: 2,
};

function inferSeverity(input: RecordFailureInput): FailureSeverity {
  if (input.severity) return input.severity;
  const { source, reason } = input.report;
  if (
    source === "history/save" ||
    source.startsWith("audit/") ||
    source === "desktop/engine-crash" ||
    reason === "unknown-outcome"
  ) {
    return "severe";
  }
  return "warning";
}

function safeName(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_NAME_RE.test(value)
    ? value
    : undefined;
}

const SAFE_FIELD_NAME_RE = /^[A-Za-z0-9_.$[\]-]{1,128}$/;

/**
 * Canonical failing field names: identifier-like strings only, array
 * indices normalized (items[0].name, items[1].name and items[].name
 * are one field), deduped, sorted and bounded. Canonical form is
 * what gets stored and fingerprinted, so the same recurring failure
 * clusters together regardless of field order, array index, or
 * whether the names came from local validation or server text.
 * Non-string values from untyped payloads are dropped, never stored.
 */
const SECRET_FIELD_SEGMENT =
  /^(?:[0-9a-f]{32,}|(?=.*[0-9])(?=.*[A-Za-z])[A-Za-z0-9+/=-]{32,})$/i;

export function canonicalFieldNames(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const safe = [
    ...new Set(
      values
        .filter(
          (v): v is string =>
            typeof v === "string" &&
            SAFE_FIELD_NAME_RE.test(v) &&
            redactSecrets(v) === v &&
            !v
              .split(/[.\[\]]/)
              .some((segment) => SECRET_FIELD_SEGMENT.test(segment)),
        )
        .map((v) => v.replace(/\[\d+\]/g, "[]")),
    ),
  ]
    .sort()
    .slice(0, 12);
  return safe.length ? safe : undefined;
}

function safeFieldNames(values: unknown): string[] | undefined {
  return canonicalFieldNames(values);
}

// Mirrors getContinueGlobalPath in ../util/paths without importing it:
// that module pulls the whole config graph through extensionless
// imports, which desktop Node tests cannot load in strip-only
// TypeScript mode when they import IpcMessenger directly. The ledger
// mkdirs its directory recursively, so the global dir creation that
// getContinueGlobalPath performs is covered here.
function continueGlobalDir(): string {
  const configPath = process.env.CONTINUE_GLOBAL_DIR;
  if (configPath) {
    if (configPath.startsWith("file://")) {
      try {
        return fileURLToPath(configPath);
      } catch {
        // fall through to plain-path handling
      }
    }
    return path.isAbsolute(configPath)
      ? configPath
      : path.resolve(process.cwd(), configPath);
  }
  return path.join(os.homedir(), ".continue");
}

export function defaultDiagnosticsDir(): string {
  const userData = process.env.CONTINUE_USER_DATA_DIR;
  if (userData) return path.join(userData, "diagnostics");
  return path.join(continueGlobalDir(), "diagnostics");
}

export class FailureLedger {
  private writeFailureLogged = false;
  private readonly dir: string;

  // Explicit field, not a parameter property: desktop Node tests load
  // this file in strip-only TypeScript mode, which rejects those.
  constructor(dir: string = defaultDiagnosticsDir()) {
    this.dir = dir;
  }

  private get eventsPath(): string {
    return path.join(this.dir, "failures.jsonl");
  }

  private get statePath(): string {
    return path.join(this.dir, "state.json");
  }

  /**
   * Cross-process write lock. Several engine processes (one per
   * project) share this ledger; without serialization a prune
   * rewrite in one process can drop an append from another, and
   * both would clobber the same tmp file. The lock is a directory
   * created atomically; a stale lock from a crashed holder is
   * reclaimed. Failing to acquire fails open: diagnostics must
   * never break the run it observes.
   */
  private withWriteLock<T>(fn: () => T): T {
    const lockDir = path.join(this.dir, ".write.lock");
    let acquired = false;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      for (let attempt = 0; attempt < LOCK_RETRIES && !acquired; attempt++) {
        try {
          fs.mkdirSync(lockDir, { mode: 0o700 });
          acquired = true;
        } catch {
          try {
            const age = Date.now() - fs.statSync(lockDir).mtimeMs;
            if (age > LOCK_STALE_MS) {
              fs.rmSync(lockDir, { recursive: true, force: true });
              continue;
            }
          } catch {
            continue;
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
    } catch {
      // Fall through unlocked; the write itself will fail open.
    }
    try {
      return fn();
    } finally {
      if (acquired) {
        try {
          fs.rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // Stale-lock reclaim covers a leftover lock dir.
        }
      }
    }
  }

  private readState(): LedgerState {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.statePath, "utf8"),
      ) as Partial<LedgerState>;
      return {
        mode:
          parsed.mode === "off" || parsed.mode === "safe-repairs"
            ? parsed.mode
            : "monitor",
        dismissals:
          parsed.dismissals && typeof parsed.dismissals === "object"
            ? (parsed.dismissals as Record<string, Dismissal>)
            : {},
        resolved:
          parsed.resolved && typeof parsed.resolved === "object"
            ? (parsed.resolved as LedgerState["resolved"])
            : {},
      };
    } catch {
      return { mode: "monitor", dismissals: {} };
    }
  }

  private writeState(state: LedgerState): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.statePath}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, this.statePath);
  }

  getMode(): DiagnosticsMode {
    return this.readState().mode;
  }

  setMode(mode: DiagnosticsMode): DiagnosticsListResult {
    return this.withWriteLock(() => this.setModeLocked(mode));
  }

  private setModeLocked(mode: DiagnosticsMode): DiagnosticsListResult {
    const state = this.readState();
    state.mode = mode === "off" || mode === "safe-repairs" ? mode : "monitor";
    try {
      this.writeState(state);
    } catch (error) {
      this.logWriteFailureOnce(error);
    }
    return this.list();
  }

  dismiss(fingerprint: string, now = Date.now()): DiagnosticsListResult {
    return this.withWriteLock(() => this.dismissLocked(fingerprint, now));
  }

  private dismissLocked(
    fingerprint: string,
    now: number,
  ): DiagnosticsListResult {
    const state = this.readState();
    const issue = this.list(now).issues.find(
      (item) => item.fingerprint === fingerprint,
    );
    state.dismissals[fingerprint] = {
      dismissedAt: now,
      until: now + SNOOZE_MS,
      severity: issue?.severity ?? "warning",
    };
    try {
      this.writeState(state);
    } catch (error) {
      this.logWriteFailureOnce(error);
    }
    return this.list(now);
  }

  /**
   * Mark matching historical failures resolved after a verified
   * recovery. Events remain as evidence; they no longer need
   * attention unless the same failure recurs after resolvedAt.
   */
  resolveMatching(
    source: string,
    messageIncludes: string,
    now = Date.now(),
  ): number {
    return this.withWriteLock(() => {
      const state = this.readState();
      state.resolved ??= {};
      let resolved = 0;
      for (const event of this.readEvents().events) {
        if (
          event.source === source &&
          event.message.includes(normalizeFailureMessage(messageIncludes)) &&
          event.timestamp <= now
        ) {
          state.resolved[event.fingerprint] = { resolvedAt: now, source };
          resolved++;
        }
      }
      if (resolved > 0) {
        try {
          this.writeState(state);
        } catch (error) {
          this.logWriteFailureOnce(error);
          return 0;
        }
      }
      return resolved;
    });
  }

  private readEvents(): { events: FailureEvent[]; corruptLines: number } {
    let raw: string;
    try {
      raw = fs.readFileSync(this.eventsPath, "utf8");
    } catch {
      return { events: [], corruptLines: 0 };
    }
    const events: FailureEvent[] = [];
    let corruptLines = 0;
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as FailureEvent;
        if (
          typeof parsed.fingerprint !== "string" ||
          typeof parsed.timestamp !== "number" ||
          typeof parsed.message !== "string"
        ) {
          corruptLines++;
          continue;
        }
        events.push(parsed);
      } catch {
        corruptLines++;
      }
    }
    return { events, corruptLines };
  }

  private prune(events: FailureEvent[], now: number): FailureEvent[] {
    const fresh = events.filter(
      (event) => now - event.timestamp <= MAX_FAILURE_AGE_MS,
    );
    return fresh.slice(-MAX_FAILURE_EVENTS);
  }

  private rewrite(events: FailureEvent[]): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.eventsPath}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(
      tmp,
      events.map((event) => JSON.stringify(event)).join("\n") +
        (events.length ? "\n" : ""),
      { mode: 0o600 },
    );
    fs.renameSync(tmp, this.eventsPath);
  }

  private logWriteFailureOnce(error: unknown): void {
    if (this.writeFailureLogged) return;
    this.writeFailureLogged = true;
    console.warn(
      "Diagnostics failure ledger write failed; continuing without recording:",
      error instanceof Error ? error.message : String(error),
    );
  }

  /**
   * Record one failure. Returns the stored event, or null when
   * monitoring is off, the event is shutdown noise, an identical
   * event was just recorded by another layer, or the write failed.
   * Never throws.
   */
  record(input: RecordFailureInput): FailureEvent | null {
    const result = this.recordDetailed(input);
    return result.status === "recorded" ? result.event : null;
  }

  /** Record with an explicit duplicate versus recorded outcome. */
  recordDetailed(input: RecordFailureInput): RecordFailureResult {
    return this.withWriteLock(() => this.recordLocked(input));
  }

  private recordLocked(input: RecordFailureInput): RecordFailureResult {
    try {
      const { report } = input;
      if (isEngineShutdownNoise(report.source, report.message, report.reason)) {
        return { status: "skipped" };
      }
      if (this.readState().mode === "off") return { status: "skipped" };

      const timestamp = input.timestamp ?? Date.now();
      const toolName = safeName(input.toolName);
      const mcpServerId = safeName(input.mcpServerId);
      const fieldNames = safeFieldNames(input.fieldNames);
      const providerKind = safeName(input.providerKind);
      const event: FailureEvent = {
        id: randomUUID(),
        timestamp,
        fingerprint: fingerprintFailure({
          category: report.category,
          source: report.source,
          reason: report.reason,
          toolName,
          mcpServerId,
          providerKind,
          fieldNames,
          message: report.message,
        }),
        category: report.category,
        source: report.source.slice(0, 128),
        ...(report.reason ? { reason: report.reason.slice(0, 128) } : {}),
        severity: inferSeverity(input),
        ...(toolName ? { toolName } : {}),
        ...(mcpServerId ? { mcpServerId } : {}),
        ...(fieldNames ? { fieldNames } : {}),
        ...(providerKind ? { providerKind } : {}),
        // Coarse class only (issue #477): a provided value that is
        // not allowlisted, for example a model name or path from a
        // buggy caller, records as "unknown" and is never stored
        // verbatim. Absent stays absent for non-MCP recorders.
        ...(input.modelKind !== undefined
          ? { modelKind: normalizeModelKindClass(input.modelKind) }
          : {}),
        ...(typeof input.sessionId === "string" && input.sessionId
          ? { sessionFingerprint: fingerprintId("session", input.sessionId) }
          : {}),
        ...(typeof input.workspaceId === "string" && input.workspaceId
          ? {
              workspaceFingerprint: fingerprintId(
                "workspace",
                input.workspaceId,
              ),
            }
          : {}),
        ...(typeof input.eventId === "string" && input.eventId
          ? { eventFingerprint: fingerprintId("event", input.eventId) }
          : {}),
        recovery: input.recovery ?? "failed",
        ...(input.sessionRecovery
          ? { sessionRecovery: input.sessionRecovery }
          : {}),
        ...(input.sessionRecoveryInit &&
        safeName(input.sessionRecoveryInit.toolName) &&
        /^[A-Z][A-Z0-9_]{0,63}$/.test(
          input.sessionRecoveryInit.classification,
        ) &&
        Number.isInteger(input.sessionRecoveryInit.attempts) &&
        input.sessionRecoveryInit.attempts >= 1 &&
        input.sessionRecoveryInit.attempts <= 16
          ? {
              sessionRecoveryInit: {
                toolName: safeName(input.sessionRecoveryInit.toolName)!,
                classification: input.sessionRecoveryInit.classification,
                attempts: input.sessionRecoveryInit.attempts,
              },
            }
          : {}),
        ...(input.connectionGeneration !== undefined &&
        Number.isInteger(input.connectionGeneration) &&
        input.connectionGeneration >= 0
          ? { connectionGeneration: input.connectionGeneration }
          : {}),
        ...(input.appVersion
          ? { appVersion: input.appVersion.slice(0, 64) }
          : {}),
        ...(input.engineGeneration !== undefined
          ? { engineGeneration: input.engineGeneration }
          : {}),
        message: normalizeFailureMessage(report.message),
      };

      const { events } = this.readEvents();
      // Exact-delivery dedupe: the same eventId in the same session
      // is one failure delivered twice, however far apart the
      // deliveries land. Distinct eventIds are distinct parallel
      // calls and both record, even inside the legacy window.
      // Sessionless eventIds never dedupe: without a session the
      // same id may belong to unrelated contexts that reuse ids.
      // Legacy senders without an eventId keep the short window:
      // the same handler error can surface in engine, core, and
      // main within milliseconds, and one failure counts once.
      // A future-dated existing event never suppresses an earlier
      // one, so the window only looks backwards.
      const duplicate = events.some((existing) => {
        if (event.eventFingerprint) {
          if (!event.sessionFingerprint) return false;
          if (existing.eventFingerprint) {
            return (
              existing.eventFingerprint === event.eventFingerprint &&
              existing.sessionFingerprint === event.sessionFingerprint &&
              timestamp - existing.timestamp >= 0 &&
              timestamp - existing.timestamp <= MAX_FAILURE_AGE_MS
            );
          }
          // Mixed legacy and identified delivery of one failure:
          // fall through to the window check below.
        }
        return (
          existing.fingerprint === event.fingerprint &&
          existing.sessionFingerprint === event.sessionFingerprint &&
          timestamp - existing.timestamp >= 0 &&
          timestamp - existing.timestamp <= DEDUPE_WINDOW_MS
        );
      });
      if (duplicate) return { status: "duplicate" };

      const retained = this.prune([...events, event], timestamp);
      if (retained.length !== events.length + 1) {
        this.rewrite(retained);
      } else {
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        fs.appendFileSync(this.eventsPath, `${JSON.stringify(event)}\n`, {
          mode: 0o600,
        });
      }
      return { status: "recorded", event };
    } catch (error) {
      this.logWriteFailureOnce(error);
      return { status: "skipped" };
    }
  }

  /** Retained events for diagnosis. Read-only, never mutates. */
  allEvents(now = Date.now()): FailureEvent[] {
    return this.prune(this.readEvents().events, now);
  }

  list(now = Date.now()): DiagnosticsListResult {
    const state = this.readState();
    const { events, corruptLines } = this.readEvents();
    const retained = this.prune(events, now);
    const byFingerprint = new Map<string, FailureEvent[]>();
    for (const event of retained) {
      const group = byFingerprint.get(event.fingerprint) ?? [];
      group.push(event);
      byFingerprint.set(event.fingerprint, group);
    }

    const issues: RecurringFailureIssue[] = [];
    for (const [fingerprint, group] of byFingerprint) {
      const sorted = [...group].sort((a, b) => a.timestamp - b.timestamp);
      const severity = sorted.reduce<FailureSeverity>(
        (max, event) =>
          SEVERITY_RANK[event.severity] > SEVERITY_RANK[max]
            ? event.severity
            : max,
        "info",
      );
      const inWindow = (ms: number) =>
        sorted.filter((event) => now - event.timestamp <= ms).length;
      const thresholdCrossed =
        severity === "severe" ||
        inWindow(7 * 24 * 60 * 60 * 1000) >= 3 ||
        inWindow(24 * 60 * 60 * 1000) >= 5;
      const dismissal = state.dismissals[fingerprint];
      const snoozed =
        dismissal !== undefined &&
        dismissal.until > now &&
        SEVERITY_RANK[severity] <= SEVERITY_RANK[dismissal.severity];
      const latest = sorted[sorted.length - 1];
      const resolvedAt = state.resolved?.[fingerprint]?.resolvedAt;
      const resolved =
        resolvedAt !== undefined && latest.timestamp <= resolvedAt;
      issues.push({
        fingerprint,
        title: `${latest.source}: ${latest.message}`,
        category: latest.category,
        source: latest.source,
        severity,
        count: sorted.length,
        firstSeen: sorted[0].timestamp,
        lastSeen: latest.timestamp,
        sessionsAffected: new Set(
          sorted
            .map((event) => event.sessionFingerprint)
            .filter((value): value is string => value !== undefined),
        ).size,
        // Per-kind breakdown (issue #477). Kind is not part of
        // the fingerprint, so this is where local versus cloud
        // attribution lives. Old events without a kind, and any
        // invalid stored value, group as "unknown".
        modelKinds: sorted.reduce<Record<string, number>>((counts, event) => {
          const kind = isModelKindClass(event.modelKind)
            ? event.modelKind
            : "unknown";
          counts[kind] = (counts[kind] ?? 0) + 1;
          return counts;
        }, {}),
        recoveryRate:
          sorted.filter((event) => event.recovery === "recovered").length /
          sorted.length,
        attention:
          state.mode !== "off" && thresholdCrossed && !snoozed && !resolved,
        ...(snoozed ? { snoozedUntil: dismissal.until } : {}),
        ...(resolved ? { resolvedAt } : {}),
        evidence: [...sorted].reverse().slice(0, MAX_EVIDENCE_PER_ISSUE),
      });
    }
    issues.sort((a, b) => b.lastSeen - a.lastSeen);

    return {
      mode: state.mode,
      issues,
      attentionCount: issues.filter((issue) => issue.attention).length,
      totalEvents: retained.length,
      corruptLines,
    };
  }
}

const ledgers = new Map<string, FailureLedger>();

export function getFailureLedger(dir?: string): FailureLedger {
  const key = dir ?? defaultDiagnosticsDir();
  let ledger = ledgers.get(key);
  if (!ledger) {
    ledger = new FailureLedger(key);
    ledgers.set(key, ledger);
  }
  return ledger;
}

/** Fire-and-forget record helper for error paths. Never throws. */
export function recordFailure(input: RecordFailureInput): void {
  try {
    getFailureLedger().record(input);
  } catch {
    // FailureLedger.record already fails open. This guard keeps an
    // unexpected diagnostics error out of the observed run.
  }
}
