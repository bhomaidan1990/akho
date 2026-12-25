/**
 * Record MCP tool failures in the failure ledger (issue #436).
 *
 * One allowlisted event per MCP tool failure path: local validation,
 * thrown MCP errors, isError results, unknown-tool denial, and
 * loop-blocked repeats. The stored record carries the classification
 * code, server, tool, failing field names only, and a session
 * fingerprint. Argument values, secrets, and raw error payloads are
 * never accepted here: the message is built from the code and field
 * names only, so a secret-looking argument value cannot reach disk
 * through this path. Dedupe window, snooze, clustering, and ledger
 * mode off behavior are the existing FailureLedger rules, unchanged.
 */
import { createHash } from "crypto";

import {
  MCP_LOOP_FAILURE_CODES,
  type FailureEvent,
  type McpLoopFailureCode,
} from "@continuedev/shared/contracts/diagnostics";
import {
  normalizeModelKindClass,
  type ModelKindClass,
} from "@continuedev/shared/llm/modelKind";
import { redactSecrets } from "@continuedev/shared/util/errorReport";

import {
  MCP_ERROR_CODES,
  type McpErrorCode,
} from "../context/mcp/mcpErrorClassification";
import {
  canonicalFieldNames,
  getFailureLedger,
  type FailureLedger,
  type RecordFailureResult,
} from "./failureLedger";

/**
 * Whether a server or tool identity was verified against the
 * configured MCP registry by the caller (config tools or a live
 * connection), as opposed to supplied by the model. Only verified
 * identities may be stored verbatim. Internal callers set this;
 * it is never accepted from frontend payloads.
 */
export interface McpIdentityTrust {
  serverIdKnown?: boolean;
  toolNameKnown?: boolean;
}

export interface McpToolFailureLedgerInput {
  classification: McpErrorCode;
  serverId?: string;
  toolName?: string;
  /** Failing argument field names only. Never argument values. */
  fieldNames?: string[];
  sessionId?: string;
  /**
   * Coarse model kind class (issue #477), derived with the shared
   * derivation by the frontend policy path or backend callTool.
   * Missing or invalid records as "unknown" without changing
   * policy. Never a model name, provider key, or workspace path.
   */
  modelKind?: ModelKindClass | string;
  /**
   * Originating tool call id for exact-delivery dedupe. Bounded
   * opaque value; only a hash reaches the ledger.
   */
  eventId?: string;
  /** Side effect may already have applied; raises severity. */
  sideEffectUnknown?: boolean;
  /** Session-state recovery outcome (issue 440). */
  sessionRecovery?: "recovered" | "failed" | "not-attempted";
  /** Init outcome; tool identity is stored only when trusted. */
  sessionRecoveryInit?: {
    toolName: string;
    classification: string;
    attempts: number;
    toolNameKnown?: boolean;
  };
  /** MCP connection lifecycle generation (issue 440). */
  connectionGeneration?: number;
  timestamp?: number;
  identityTrust?: McpIdentityTrust;
}

// Server and tool names are model-supplied on the unknown-tool path.
// A generic secret copied into a name matches no known token format,
// so redaction alone cannot keep it off disk. Only identities the
// caller verified against the configured MCP registry are stored
// verbatim. Any other name is replaced by a one-way placeholder,
// unknown plus a truncated SHA-256 of the name, so the same unknown
// name still clusters together and a high-entropy secret value is
// not recoverable from the stored placeholder.
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_FIELD_NAME_RE = /^[A-Za-z0-9_.$[\]-]{1,128}$/;
const MAX_UNTRUSTED_NAME_CHARS = 512;

function storedId(
  value: unknown,
  known: boolean | undefined,
): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (known && SAFE_ID_RE.test(value) && redactSecrets(value) === value) {
    return value;
  }
  if (value.length > MAX_UNTRUSTED_NAME_CHARS) return "unknown";
  const digest = createHash("sha256").update(value).digest("hex");
  return `unknown-${digest.slice(0, 12)}`;
}

function safeFieldNames(values: unknown): string[] | undefined {
  return canonicalFieldNames(values);
}

// Bounded opaque event id: no whitespace or control characters,
// length capped. The value is never interpreted and never stored
// verbatim, only hashed by the ledger, so provider id formats
// with punctuation stay valid.
const SAFE_EVENT_ID_RE = /^[^\s\u0000-\u001f\u007f]{1,256}$/;

function safeEventId(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_EVENT_ID_RE.test(value)
    ? value
    : undefined;
}

/**
 * Runtime validation for untyped frontend payloads reporting an MCP
 * failure. Returns a sanitized input, or null when the payload is
 * not an object or the classification is not a known MCP error
 * code. Names stay untrusted here; the caller adds identity trust
 * from the configured registry, never from the payload itself.
 * Field names must be an array of bounded strings; anything else
 * is dropped. Never throws.
 */
export function sanitizeMcpFailureReport(
  data: unknown,
): McpToolFailureLedgerInput | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }
  const record = data as Record<string, unknown>;
  if (
    typeof record.classification !== "string" ||
    !MCP_ERROR_CODES.includes(record.classification as McpErrorCode)
  ) {
    return null;
  }
  const boundedString = (value: unknown): string | undefined =>
    typeof value === "string" && value.length > 0 && value.length <= 512
      ? value
      : undefined;
  return {
    classification: record.classification as McpErrorCode,
    serverId: boundedString(record.serverId),
    toolName: boundedString(record.toolName),
    fieldNames: canonicalFieldNames(record.fieldNames),
    sessionId: boundedString(record.sessionId),
    // Allowlist only: a model name or path in this field records
    // as "unknown", never verbatim (issue #477).
    modelKind: normalizeModelKindClass(record.modelKind),
    eventId: safeEventId(record.eventId),
  };
}

export interface McpLoopFailureReport {
  classification: McpLoopFailureCode;
  serverId?: string;
  toolName?: string;
  fieldNames?: string[];
  sessionId?: string;
  eventId?: string;
  detailCode?: string;
}

const SAFE_DETAIL_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Runtime validation for the awaited loop-accounting IPC payload.
 * Unlike the ledger report, POLICY_DENIED and PARSE_FAILED are
 * accepted here; POLICY_DENIED stays loop-only because this shape
 * is never passed to the ledger writer. Names stay untrusted and
 * are normalized by the loop guard, never stored verbatim when
 * unsafe. Returns null for a malformed report. Never throws.
 */
export function sanitizeMcpLoopFailureReport(
  data: unknown,
): McpLoopFailureReport | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }
  const record = data as Record<string, unknown>;
  if (
    typeof record.classification !== "string" ||
    !MCP_LOOP_FAILURE_CODES.includes(
      record.classification as McpLoopFailureCode,
    )
  ) {
    return null;
  }
  const boundedString = (value: unknown): string | undefined =>
    typeof value === "string" && value.length > 0 && value.length <= 512
      ? value
      : undefined;
  return {
    classification: record.classification as McpLoopFailureCode,
    serverId: boundedString(record.serverId),
    toolName: boundedString(record.toolName),
    fieldNames: canonicalFieldNames(record.fieldNames),
    sessionId: boundedString(record.sessionId),
    eventId: safeEventId(record.eventId),
    detailCode:
      typeof record.detailCode === "string" &&
      SAFE_DETAIL_CODE_RE.test(record.detailCode)
        ? record.detailCode
        : undefined,
  };
}

/**
 * Record one MCP tool failure with an explicit outcome, so loop
 * counting can tell an exact duplicate delivery (do not count
 * again) from a newly recorded failure and from a skipped write.
 * Never throws.
 */
export function recordMcpToolFailureDetailed(
  input: McpToolFailureLedgerInput,
  ledger: FailureLedger = getFailureLedger(),
): RecordFailureResult {
  try {
    if (!MCP_ERROR_CODES.includes(input.classification)) {
      return { status: "skipped" };
    }
    const fieldNames = safeFieldNames(input.fieldNames);
    return ledger.recordDetailed({
      report: {
        category: "tool",
        source: "mcp/tool-failure",
        reason: input.classification,
        message: [
          input.classification,
          ...(input.sessionRecovery
            ? [`session-recovery: ${input.sessionRecovery}`]
            : []),
          ...(input.sessionRecoveryInit
            ? [
                `init: ${storedId(input.sessionRecoveryInit.toolName, input.sessionRecoveryInit.toolNameKnown) ?? "unknown"} ${input.sessionRecoveryInit.classification} attempts:${input.sessionRecoveryInit.attempts}`,
              ]
            : []),
          ...(fieldNames ? [`fields: ${fieldNames.join(", ")}`] : []),
        ].join(" "),
        popup: false,
      },
      severity: input.sideEffectUnknown ? "severe" : "warning",
      recovery: input.sessionRecovery === "recovered" ? "recovered" : "failed",
      sessionRecovery: input.sessionRecovery,
      sessionRecoveryInit: input.sessionRecoveryInit
        ? {
            toolName:
              storedId(
                input.sessionRecoveryInit.toolName,
                input.sessionRecoveryInit.toolNameKnown,
              ) ?? "unknown",
            classification: input.sessionRecoveryInit.classification,
            attempts: input.sessionRecoveryInit.attempts,
          }
        : undefined,
      connectionGeneration: input.connectionGeneration,
      toolName: storedId(input.toolName, input.identityTrust?.toolNameKnown),
      mcpServerId: storedId(input.serverId, input.identityTrust?.serverIdKnown),
      fieldNames,
      sessionId:
        typeof input.sessionId === "string" ? input.sessionId : undefined,
      modelKind: normalizeModelKindClass(input.modelKind),
      eventId: safeEventId(input.eventId),
      timestamp:
        typeof input.timestamp === "number" && Number.isFinite(input.timestamp)
          ? input.timestamp
          : undefined,
    });
  } catch {
    // Diagnostics must never break the run it observes.
    return { status: "skipped" };
  }
}

/**
 * Record one MCP tool failure. Returns the stored event, or null when
 * the classification is not a known MCP error code, ledger mode is
 * off, the event is a duplicate delivery, or the write failed.
 * Never throws. Callers that count failures should use
 * recordMcpToolFailureDetailed so duplicates are not counted twice.
 */
export function recordMcpToolFailure(
  input: McpToolFailureLedgerInput,
  ledger: FailureLedger = getFailureLedger(),
): FailureEvent | null {
  const result = recordMcpToolFailureDetailed(input, ledger);
  return result.status === "recorded" ? result.event : null;
}

/**
 * Ledger-write rate limit for frontend-reported MCP failures.
 *
 * Token bucket per failure fingerprint (classification, server,
 * tool, field names) plus a global bucket, in memory only. This
 * gate applies to the ledger write only: it must never block
 * policy decisions or loop counting, which run outside and before
 * this check. A burst of identical frontend reports therefore
 * cannot flood the ledger or force repeated prune rewrites, while
 * normal failure rates pass untouched.
 */
const RATE_LIMIT_PER_KEY_BURST = 10;
const RATE_LIMIT_GLOBAL_BURST = 60;
const RATE_LIMIT_REFILL_MS = 60 * 1000;
const RATE_LIMIT_MAX_KEYS = 1024;

interface TokenBucket {
  tokens: number;
  updatedAt: number;
}

export class McpFailureLedgerRateLimiter {
  private readonly perKey = new Map<string, TokenBucket>();
  private global: TokenBucket = {
    tokens: RATE_LIMIT_GLOBAL_BURST,
    updatedAt: 0,
  };

  private refill(bucket: TokenBucket, burst: number, now: number): TokenBucket {
    if (bucket.updatedAt === 0) {
      return { tokens: burst, updatedAt: now };
    }
    const elapsed = Math.max(0, now - bucket.updatedAt);
    const tokens = Math.min(
      burst,
      bucket.tokens + (elapsed / RATE_LIMIT_REFILL_MS) * burst,
    );
    return { tokens, updatedAt: now };
  }

  /** True when this report may write to the ledger now. */
  tryAcquire(
    input: Pick<
      McpToolFailureLedgerInput,
      "classification" | "serverId" | "toolName" | "fieldNames"
    >,
    now: number = Date.now(),
  ): boolean {
    // Fingerprint-ish key, hashed so model-supplied names are not
    // retained verbatim in memory.
    const key = createHash("sha256")
      .update(
        [
          input.classification,
          input.serverId ?? "",
          input.toolName ?? "",
          (canonicalFieldNames(input.fieldNames) ?? []).join(","),
        ].join("|"),
      )
      .digest("hex");
    this.global = this.refill(this.global, RATE_LIMIT_GLOBAL_BURST, now);
    let bucket = this.perKey.get(key);
    bucket = bucket
      ? this.refill(bucket, RATE_LIMIT_PER_KEY_BURST, now)
      : { tokens: RATE_LIMIT_PER_KEY_BURST, updatedAt: now };
    const allowed = bucket.tokens >= 1 && this.global.tokens >= 1;
    if (allowed) {
      bucket.tokens -= 1;
      this.global.tokens -= 1;
    }
    this.perKey.delete(key);
    this.perKey.set(key, bucket);
    while (this.perKey.size > RATE_LIMIT_MAX_KEYS) {
      const oldest = this.perKey.keys().next().value;
      if (oldest === undefined) break;
      this.perKey.delete(oldest);
    }
    return allowed;
  }
}

/** Process-wide limiter for the core frontend-report handler. */
export const mcpFailureLedgerRateLimiter = new McpFailureLedgerRateLimiter();

// A hostile or generated schema can declare unbounded properties
// and branches. Cap collected paths so one validation message
// cannot force an unbounded scan; fields beyond the cap simply
// do not gain field names in the ledger.
const MAX_SCHEMA_FIELD_PATHS = 512;
const MAX_MATCHED_FIELD_NAMES = 12;

/**
 * Failing field names from a local validation message, for example
 * "missing required: xml" or "session_id must be string". Only the
 * field path is returned, never the rejected value. The structured
 * validator in searchMcpTools is the primary source; this covers
 * server-reported validation text that names schema fields.
 */

function schemaFieldPaths(
  schema: unknown,
  prefix = "",
  depth = 0,
  out: string[] = [],
): string[] {
  if (
    !schema ||
    typeof schema !== "object" ||
    depth > 8 ||
    out.length >= MAX_SCHEMA_FIELD_PATHS
  ) {
    return out;
  }
  const node = schema as Record<string, unknown>;
  const props = node.properties;
  if (props && typeof props === "object" && !Array.isArray(props)) {
    let scanned = 0;
    for (const name in props as Record<string, unknown>) {
      if (!Object.prototype.hasOwnProperty.call(props, name)) continue;
      if (
        out.length >= MAX_SCHEMA_FIELD_PATHS ||
        ++scanned > MAX_SCHEMA_FIELD_PATHS
      ) {
        return out;
      }
      const child = (props as Record<string, unknown>)[name];
      const path = prefix ? `${prefix}.${name}` : name;
      if (SAFE_FIELD_NAME_RE.test(path)) out.push(path);
      schemaFieldPaths(child, path, depth + 1, out);
    }
  }
  const items = node.items;
  if (items && typeof items === "object") {
    schemaFieldPaths(items, prefix ? `${prefix}[]` : "[]", depth + 1, out);
  }
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = node[key];
    if (Array.isArray(branches)) {
      for (const branch of branches.slice(0, 64)) {
        if (out.length >= MAX_SCHEMA_FIELD_PATHS) return out;
        schemaFieldPaths(branch, prefix, depth + 1, out);
      }
    }
  }
  return out;
}

export function fieldNamesFromValidationMessage(
  rawMessage: string,
  schema: unknown,
): string[] | undefined {
  const message = rawMessage.slice(0, 8000);
  // Longest paths first so config.api_key wins over api_key alone.
  // Boundary check is manual: word boundaries fail for names with
  // punctuation such as $schema or field-name.
  const paths = [...new Set(schemaFieldPaths(schema))].sort(
    (a, b) => b.length - a.length,
  );
  // Longest paths first, stop once enough names matched: the
  // ledger stores at most 12 field names, so scanning the rest
  // of a large schema against the message is wasted work.
  const names: string[] = [];
  for (const path of paths) {
    if (names.length >= MAX_MATCHED_FIELD_NAMES) break;
    let from = 0;
    for (;;) {
      const at = message.indexOf(path, from);
      if (at < 0) break;
      const before = at === 0 ? "" : message[at - 1];
      const after = message[at + path.length] ?? "";
      if (!/[A-Za-z0-9_.$-]/.test(before) && !/[A-Za-z0-9_.$-]/.test(after)) {
        names.push(path);
        break;
      }
      from = at + 1;
    }
  }
  // Drop a leaf already covered by a matched nested path.
  const uncovered = names.filter(
    (name) =>
      !names.some(
        (other) =>
          (other !== name && other.endsWith(`.${name}`)) ||
          other.startsWith(`${name}.`) ||
          other.startsWith(`${name}[`),
      ),
  );
  return safeFieldNames(uncovered);
}
