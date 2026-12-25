import type { ContinueErrorReason } from "./errors.js";

export const KNOWN_SECRET_FORMATS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-(ant-)?[A-Za-z0-9_-]{8,}\b/g,
  /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{8,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const PROVIDER_KEY = /\b(?:glpat-|hf_|gsk_|AIza)[A-Za-z0-9_-]{16,}/g;
const URL_CREDENTIALS = /(:\/\/)[^\s/:@]+:[^\s/@]+@/g;
const AUTH_SCHEME = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const ASSIGNMENT =
  /((?:api[_-]?key|access[_-]?key|private[_-]?key|token|secret|password|passwd|authorization|cookie)\\*["']?\s*[:=]\s*)(?:\\*"[^"]*"|'[^']*'|[^\s"',;})\]]+)/gi;

export function redactSecrets(text: string): string {
  let out = text
    .replace(PRIVATE_KEY_BLOCK, "[redacted]")
    .replace(URL_CREDENTIALS, "$1[redacted]@")
    .replace(AUTH_SCHEME, "$1 [redacted]")
    .replace(ASSIGNMENT, "$1[redacted]")
    .replace(PROVIDER_KEY, "[redacted]");
  for (const pattern of KNOWN_SECRET_FORMATS) {
    out = out.replace(pattern, "[redacted]");
  }
  return out;
}

export type ErrorCategory =
  "provider" | "tool" | "context" | "ipc" | "filesystem";

export interface ErrorReport {
  category: ErrorCategory;
  source: string;
  message: string;
  reason?: string;
  popup: boolean;
}

const SHOWN_BY_CALLER_OR_BACKGROUND =
  /^(llm|chatDescriber|tools|mcp|memory|scheduler|docs|models|stats|audit|process|autocomplete|nextEdit|files|devdata|index|indexing|edit)\/|^config\/\w*CustomProvider|^context\/(getSymbolsForFiles|loadSubmenuItems)$|^(streamDiffLines|didChangeSelectedProfile|cancelApply|ping|abort)$/;

const FILE_REASONS: ReadonlySet<string> = new Set<`${ContinueErrorReason}`>([
  "file_already_exists",
  "file_not_found",
  "file_write_error",
  "file_is_security_concern",
  "parent_directory_not_found",
  "file_too_large",
  "path_resolution_failed",
  "directory_not_found",
]);

const TITLES: Record<ErrorCategory, string> = {
  provider: "The model provider reported a problem",
  tool: "A tool failed",
  context: "The context could not be prepared",
  ipc: "Something went wrong in the app",
  filesystem: "A file could not be read or written",
};

function categoryOf(
  source: string,
  message: string,
  reason: string | undefined,
): ErrorCategory {
  if (
    (reason && FILE_REASONS.has(reason)) ||
    /^E(NOENT|ACCES|PERM|EXIST|ISDIR|NOTDIR|NOTEMPTY|NOSPC|ROFS|MFILE|BUSY)$/.test(
      reason ?? "",
    )
  ) {
    return "filesystem";
  }
  if (
    /^(llm\/compileChat|context\/|conversation\/|isItemTooBig)/.test(source) ||
    message.includes("Not enough context")
  ) {
    return "context";
  }
  if (/^(tools|mcp)\//.test(source)) return "tool";
  if (
    /^(llm|chatDescriber|models|autocomplete|nextEdit)\/|^streamDiffLines$|CustomProvider/.test(
      source,
    )
  ) {
    return "provider";
  }
  return "ipc";
}

export function describeError(source: string, error: unknown): ErrorReport {
  const message = redactSecrets(
    error instanceof Error ? error.message : String(error),
  );
  const { reason: known, code } = (error ?? {}) as Record<string, unknown>;
  const reason = [known, code].find((value) => typeof value === "string") as
    string | undefined;
  const shutdownRace = isEngineShutdownNoise(source, message, reason);
  return {
    category: categoryOf(source, message, reason),
    source,
    message,
    ...(reason ? { reason } : {}),
    popup: !shutdownRace && !SHOWN_BY_CALLER_OR_BACKGROUND.test(source),
  };
}

export function errorNotice(report: ErrorReport): string {
  if (/request expired|model changed|model loading/i.test(report.message)) {
    return "The model was still loading. Your message was kept, please resend it.";
  }
  if (/espeak|text-to-speech/i.test(report.message)) {
    return "Text-to-speech is unavailable. Install espeak-ng or turn off text-to-speech in settings.";
  }
  return `${TITLES[report.category]}: ${report.message}`;
}

export function errorLogLine(report: ErrorReport): string {
  return `[error] ${JSON.stringify(report)}`;
}

/**
 * Expected engine shutdown or restart races. These are lifecycle
 * noise, not recurring failures, and must never enter the failure
 * ledger or create a recurring-issue card (issue #394).
 */
export function isEngineShutdownNoise(
  source: string,
  message: string,
  reason?: string,
): boolean {
  return (
    reason === "engine-stopped" ||
    reason === "engine-restarting" ||
    /engine (stopped|restarting); request terminated|engine is (stopped|stopping|restarting)/i.test(
      message,
    ) ||
    (/^desktop\//.test(source) && /object has been destroyed/i.test(message))
  );
}

const MAX_NORMALIZED_MESSAGE_CHARS = 300;

/**
 * Normalize a failure message for fingerprinting and bounded local
 * storage. Redacts secrets first, then replaces variable values
 * (paths, quoted user values, ids, numbers, ports) with placeholders
 * so the same cause clusters across sessions. The result must never
 * contain a full private path or a quoted user value.
 */
export function normalizeFailureMessage(message: string): string {
  const normalized = redactSecrets(message)
    .toLowerCase()
    .replace(/[a-z]:\\[^\s"']+/g, "<path>")
    .replace(/(?:~|\.{1,2})?\/[^\s"':]+(?:\/[^\s"':]+)*/g, "<path>")
    .replace(/"[^"]*"|'[^']*'/g, "<value>")
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g,
      "<id>",
    )
    .replace(/\b[0-9a-f]{16,}\b/g, "<id>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|kb|mb|gb|bytes?)?\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.slice(0, MAX_NORMALIZED_MESSAGE_CHARS);
}

/** Deterministic 64-bit FNV-1a hash, hex encoded. Not cryptographic. */
export function stableHash64(text: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < text.length; i++) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

export interface FailureFingerprintInput {
  category: string;
  source: string;
  reason?: string;
  toolName?: string;
  mcpServerId?: string;
  providerKind?: string;
  fieldNames?: string[];
  message: string;
}

/**
 * Stable fingerprint for one failure cause. Category, source, and
 * tool or server identity are inputs, so an MCP timeout and a
 * provider timeout never cluster together even when their message
 * text is similar.
 */
export function fingerprintFailure(input: FailureFingerprintInput): string {
  const parts = [
    input.category,
    input.source,
    input.reason ?? "",
    input.toolName ?? "",
    input.mcpServerId ?? "",
    input.providerKind ?? "",
  ];
  // Only present when field names exist, so fingerprints of events
  // recorded before field names were stored stay unchanged.
  if (input.fieldNames?.length) parts.push(input.fieldNames.join(","));
  parts.push(normalizeFailureMessage(input.message));
  return stableHash64(parts.join("|"));
}

/** Fingerprint a raw id so the raw value is never persisted. */
export function fingerprintId(kind: string, id: string): string {
  return stableHash64(`${kind}|${id}`);
}
