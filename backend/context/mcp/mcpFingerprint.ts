import { createHash } from "node:crypto";
import type { InternalMcpOptions } from "../..";
import {
  canonicalMcpSessionRecoveryHash,
  resolveMcpSessionRecoverySetting,
} from "@continuedev/shared/context/mcp/mcpSessionRecovery";

/**
 * Canonical MCP server fingerprint (ADR-05, PR-1.4; v2 in slice 3B).
 *
 * The fingerprint is SHA-256 over a canonical serialization of exactly
 * the security-relevant fields of a server definition:
 *
 *   command, args (ordered), cwd, url, env key *names* (never values),
 *   transport, apiKey presence/secret-ref identity, and canonical
 *   headers (names + non-sensitive values; sensitive values collapse
 *   to a presence/secret-ref marker)
 *
 * `mcp-fp-v1` did not cover headers/apiKey, so adding an Authorization
 * header or an apiKey to a trusted workspace server kept trust
 * silently. `mcp-fp-v2` adds those two fields without ever including
 * a secret value (ADR-05): a plaintext credential fingerprints as
 * "present", a `${{ secrets.NAME }}` reference as "secret-ref:NAME".
 * Adding/removing a header or apiKey, changing a non-sensitive header
 * value, or pointing a credential at a different secret therefore
 * forces re-consent; rotating a plaintext secret value, like env-value
 * rotation, deliberately does not.
 *
 * Everything else — name/id, source file, timeout, description/comment,
 * favicon, other request options, and live status fields (tools,
 * errors, the circular MCP client graph) — is ignored, so cosmetic
 * edits, renames, key reordering, and secret rotation do not force
 * re-consent, while any change to what would actually be executed,
 * connected to, or authenticated as does.
 *
 * The input format is versioned: changing canonicalization in a way
 * that alters any golden fixture (mcpFingerprint.golden.json) is a
 * breaking change that requires a new version and a deliberate
 * re-trust/migration path. The v1 canonicalization is retained below
 * only to integrity-check and diff pre-v2 trust entries; v1
 * fingerprints are never trusted anymore (see workspaceTrust.ts).
 */
export const MCP_FINGERPRINT_VERSION = "mcp-fp-v2";
export const MCP_FINGERPRINT_V1_VERSION = "mcp-fp-v1";

export interface McpFingerprintFields {
  /** null, "present", or "secret-ref:NAME". Never the key itself. */
  apiKey: string | null;
  args: string[];
  command: string | null;
  cwd: string | null;
  /** Sorted env var names only; values are never included. */
  envKeys: string[];
  /** Sorted canonical "name=value" strings; see canonicalHeader. */
  headers: string[];
  /**
   * Hash of canonical effective session recovery (issue 440):
   * explicit metadata, false opt-out, invalid explicit shapes and
   * preset metadata all hash distinctly, and explicit metadata
   * identical to the preset hashes the same as the preset alone.
   * Init argument values are covered by the hash and never printed.
   * Absent only when omitted with no preset metadata, so existing
   * fingerprints for other servers are unchanged.
   */
  sessionRecovery?: string;
  transport: string;
  url: string | null;
}

/** Pre-v2 snapshot shape, as stored in existing trust entries. */
export interface McpFingerprintFieldsV1 {
  args: string[];
  command: string | null;
  cwd: string | null;
  envKeys: string[];
  transport: string;
  url: string | null;
}

const KNOWN_TRANSPORTS = new Set([
  "stdio",
  "sse",
  "streamable-http",
  "websocket",
]);

const SENSITIVE_HEADER =
  /(auth|key|token|secret|password|passwd|credential|cookie)/i;
const SECRET_REF_GLOBAL =
  /\$\{\{\s*(?:secrets|inputs)\.([^}\s]+)\s*\}\}|\$\{([^}\s]+)\}/g;

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Path separators are normalized so the same definition fingerprints
 * identically across platforms. Relative paths are kept relative (the
 * fingerprint has no workspace context to resolve them against) and
 * `args` are deliberately not normalized: an argument is opaque data,
 * not necessarily a path.
 */
function normalizePath(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const normalized = value.replace(/\\/g, "/");
  // Strip trailing separators, but keep a bare root ("/" or "C:/").
  if (/^([a-zA-Z]:)?\/$/.test(normalized)) {
    return normalized;
  }
  return normalized.replace(/\/+$/, "");
}

/**
 * Scheme/host casing and default ports are normalized by the URL parser;
 * the path and query keep their case (they are case-sensitive). Any
 * userinfo is replaced by a presence marker so credentials embedded in
 * a URL never enter the fingerprint (rotating them, like env values,
 * does not break trust). Fragments are dropped: they are never sent to
 * the server. Unparseable URLs fingerprint as their raw string, so
 * distinct invalid definitions still get distinct fingerprints.
 */
function normalizeUrl(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  try {
    const url = new URL(value);
    if (url.username) {
      url.username = "present";
    }
    if (url.password) {
      url.password = "present";
    }
    for (const name of [...url.searchParams.keys()]) {
      if (SENSITIVE_HEADER.test(name)) url.searchParams.set(name, "present");
    }
    url.hash = "";
    return url.toString();
  } catch {
    return value;
  }
}

function secretArgValues(args: string[]): (string | undefined)[] {
  return args.map((arg, index) => {
    const assigned = /^([^=]+)=(.+)$/.exec(arg);
    if (assigned) {
      return SENSITIVE_HEADER.test(assigned[1]) ? assigned[2] : undefined;
    }
    const flag = args[index - 1];
    return flag?.startsWith("-") &&
      !flag.includes("=") &&
      !arg.startsWith("-") &&
      SENSITIVE_HEADER.test(flag)
      ? arg
      : undefined;
  });
}

function redactArgs(args: string[]): string[] {
  const secrets = secretArgValues(args);
  return args.map((arg, index) => {
    const secret = secrets[index];
    if (!secret || markSecretRefs(secret) !== secret) return arg;
    return `${arg.slice(0, arg.length - secret.length)}present`;
  });
}

export function redactMcpSecrets(
  text: string,
  server: InternalMcpOptions,
): string {
  const raw = server as unknown as {
    apiKey?: string;
    args?: string[];
    env?: Record<string, string>;
    requestOptions?: { headers?: Record<string, string> };
  };
  const secrets = [
    raw.apiKey,
    ...secretArgValues(raw.args ?? []),
    ...Object.entries({ ...raw.env, ...raw.requestOptions?.headers })
      .filter(([name]) => SENSITIVE_HEADER.test(name))
      .flatMap(([, value]) => [value, String(value).split(" ").at(-1)]),
  ];
  return secrets.reduce<string>(
    (result, secret) =>
      secret && secret.length >= 6
        ? result.replaceAll(secret, "[redacted]")
        : result,
    text,
  );
}

/** Replace every secret reference with its identity, never its value. */
function markSecretRefs(value: string): string {
  return value.replace(
    SECRET_REF_GLOBAL,
    (_match, templateName: string | undefined, shortName: string) =>
      `secret-ref:${templateName ?? shortName}`,
  );
}

/**
 * Canonical credential marker for an apiKey value: which secret it
 * points at is security-relevant, the secret itself never is.
 */
function canonicalApiKey(value: unknown): string | null {
  const raw = stringOrNull(value);
  if (raw === null) {
    return null;
  }
  const marked = markSecretRefs(raw.trim());
  return marked.includes("secret-ref:") ? marked : "present";
}

/**
 * Canonical "name=value" header. Names are lower-cased (HTTP header
 * names are case-insensitive, so a case-only edit must not re-prompt).
 * Sensitive values keep only an auth scheme word (Bearer/Basic/…)
 * plus a presence/secret-ref marker; anything else in a sensitive
 * header could be a credential and is collapsed. Non-sensitive values
 * are verbatim apart from secret-ref marking and trimming.
 */
function canonicalHeader(name: string, value: unknown): string {
  const canonicalName = name.trim().toLowerCase();
  const raw = typeof value === "string" ? value.trim() : String(value ?? "");
  const marked = markSecretRefs(raw);
  if (!SENSITIVE_HEADER.test(canonicalName)) {
    return `${canonicalName}=${marked}`;
  }
  const scheme = marked.match(/^([A-Za-z][A-Za-z0-9_-]*)\s+(.+)$/);
  const rest = scheme ? scheme[2] : marked;
  const marker = rest.includes("secret-ref:")
    ? rest
        .split(/\s+/)
        .filter((part) => part.includes("secret-ref:"))
        .join(" ")
    : "present";
  return scheme
    ? `${canonicalName}=${scheme[1]} ${marker}`
    : `${canonicalName}=${marker}`;
}

function canonicalSessionRecovery(
  server: Record<string, unknown>,
): string | undefined {
  const explicit = resolveMcpSessionRecoverySetting(server.sessionRecovery);
  if (explicit.kind === "omitted") {
    // Preset-derived recovery metadata is internal app behavior, not a
    // user definition field. Including it invalidated existing trust
    // when the app added it. Only explicit user metadata fingerprints.
    return undefined;
  }
  return canonicalMcpSessionRecoveryHash(server.sessionRecovery);
}

function canonicalHeaders(server: Record<string, unknown>): string[] {
  const requestOptions =
    server.requestOptions && typeof server.requestOptions === "object"
      ? (server.requestOptions as Record<string, unknown>)
      : undefined;
  const headers =
    requestOptions?.headers &&
    typeof requestOptions.headers === "object" &&
    !Array.isArray(requestOptions.headers)
      ? (requestOptions.headers as Record<string, unknown>)
      : {};
  // Code-unit sort, never localeCompare (host-locale independence).
  return Object.entries(headers)
    .map(([name, value]) => canonicalHeader(name, value))
    .sort();
}

/**
 * Extract exactly the security-relevant fields from a server definition.
 * Fields are picked explicitly (never spread), so extra properties on
 * live status objects — including circular ones — cannot affect or
 * break fingerprinting. Absent and empty `args`/`env`/`cwd` normalize
 * to the same value: they spawn/connect identically.
 */
export function mcpFingerprintFields(
  server: InternalMcpOptions,
): McpFingerprintFields {
  const raw = server as unknown as Record<string, unknown>;
  const command = normalizePath(stringOrNull(raw.command));
  const url = normalizeUrl(stringOrNull(raw.url));
  const env =
    raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)
      ? (raw.env as Record<string, unknown>)
      : {};
  const agentPlugin =
    raw.agentPlugin &&
    typeof raw.agentPlugin === "object" &&
    !Array.isArray(raw.agentPlugin)
      ? (raw.agentPlugin as Record<string, unknown>)
      : {};
  // Match MCPConnection: the Akho workingDirectory extension overrides
  // portable mcp.json cwd when both are present.
  const configuredWorkingDirectory =
    stringOrNull(agentPlugin.workingDirectory) ?? stringOrNull(raw.cwd);
  const explicitType =
    typeof raw.type === "string" && KNOWN_TRANSPORTS.has(raw.type)
      ? raw.type
      : undefined;
  // Key order here is the canonical order (alphabetical); do not reorder.
  return {
    apiKey: canonicalApiKey(raw.apiKey),
    // Non-string args cannot occur in a validated config; if one slips
    // through, fingerprint a marker instead of silently dropping it, so
    // distinct definitions cannot collide onto the empty-args hash.
    args: Array.isArray(raw.args)
      ? redactArgs(
          raw.args.map((arg) =>
            typeof arg === "string"
              ? arg
              : `\u0000non-string:${JSON.stringify(arg) ?? String(arg)}`,
          ),
        )
      : [],
    command,
    cwd: normalizePath(configuredWorkingDirectory),
    // Code-unit sort, never localeCompare: fingerprints must not depend
    // on the host locale.
    envKeys: Object.keys(env).sort(),
    headers: canonicalHeaders(raw),
    sessionRecovery: canonicalSessionRecovery(raw),
    transport: explicitType ?? (command ? "stdio" : "streamable-http"),
    url,
  };
}

/**
 * Canonical input string: version line + compact JSON with fixed key
 * order and explicit nulls. Golden fixtures pin this byte-for-byte.
 */
export function canonicalMcpFingerprintInput(
  fields: McpFingerprintFields,
): string {
  // Rebuild in canonical key order so callers cannot smuggle in a
  // different property order via a hand-constructed fields object.
  const canonical: McpFingerprintFields = {
    apiKey: fields.apiKey,
    args: [...fields.args],
    command: fields.command,
    cwd: fields.cwd,
    envKeys: [...fields.envKeys].sort(),
    headers: [...fields.headers].sort(),
    sessionRecovery: fields.sessionRecovery,
    transport: fields.transport,
    url: fields.url,
  };
  return `${MCP_FINGERPRINT_VERSION}\n${JSON.stringify(canonical)}`;
}

export function mcpFingerprintFromFields(fields: McpFingerprintFields): string {
  const hash = createHash("sha256")
    .update(canonicalMcpFingerprintInput(fields), "utf8")
    .digest("hex");
  return `${MCP_FINGERPRINT_VERSION}:${hash}`;
}

/** `mcp-fp-v2:<sha256 hex>` fingerprint of a server definition. */
export function mcpServerFingerprint(server: InternalMcpOptions): string {
  return mcpFingerprintFromFields(mcpFingerprintFields(server));
}

/**
 * Retained v1 canonicalization, used only to integrity-check trust
 * entries written before v2 and to diff against their snapshots.
 * Never write new trust decisions with it: it does not cover
 * headers/apiKey.
 */
export function canonicalMcpFingerprintInputV1(
  fields: McpFingerprintFieldsV1,
): string {
  const canonical: McpFingerprintFieldsV1 = {
    args: [...fields.args],
    command: fields.command,
    cwd: fields.cwd,
    envKeys: [...fields.envKeys].sort(),
    transport: fields.transport,
    url: fields.url,
  };
  return `${MCP_FINGERPRINT_V1_VERSION}\n${JSON.stringify(canonical)}`;
}

export function mcpFingerprintFromFieldsV1(
  fields: McpFingerprintFieldsV1,
): string {
  const hash = createHash("sha256")
    .update(canonicalMcpFingerprintInputV1(fields), "utf8")
    .digest("hex");
  return `${MCP_FINGERPRINT_V1_VERSION}:${hash}`;
}

/** The v1 view of a current definition (for diffing v1 snapshots). */
export function mcpFingerprintFieldsV1(
  fields: McpFingerprintFields,
): McpFingerprintFieldsV1 {
  return {
    args: fields.args,
    command: fields.command,
    cwd: fields.cwd,
    envKeys: fields.envKeys,
    transport: fields.transport,
    url: fields.url,
  };
}

function formatFieldValue(value: string | string[] | null | undefined): string {
  return JSON.stringify(value ?? null);
}

/**
 * Field-level diff between the trusted fields and the current fields,
 * for the re-consent prompt. Env is diffed by key name only and
 * headers/apiKey by their canonical markers, so no secret value can
 * appear. Returns an empty array when the security-relevant
 * definition is unchanged.
 */
export function diffMcpFingerprintFields(
  trusted: McpFingerprintFields,
  current: McpFingerprintFields,
): string[] {
  const diff: string[] = [];
  const keys = [
    "transport",
    "command",
    "args",
    "cwd",
    "url",
    "envKeys",
    "headers",
    "apiKey",
    "sessionRecovery",
  ] as const;
  for (const key of keys) {
    if (JSON.stringify(trusted[key]) !== JSON.stringify(current[key])) {
      diff.push(
        key === "sessionRecovery"
          ? "session recovery settings changed"
          : `${key}: ${formatFieldValue(trusted[key])} -> ${formatFieldValue(current[key])}`,
      );
    }
  }
  return diff;
}

/**
 * Diff for a pre-v2 trust entry: the fingerprint format itself changed
 * (headers/apiKey are covered now and were invisible to v1), plus any
 * v1-visible field changes. Current headers/apiKey are shown so the
 * user reviews exactly what v1 never checked before re-trusting.
 */
export function diffMcpFingerprintFieldsV1(
  trusted: McpFingerprintFieldsV1,
  current: McpFingerprintFields,
): string[] {
  const diff = [
    `fingerprint: ${MCP_FINGERPRINT_V1_VERSION} -> ${MCP_FINGERPRINT_VERSION} (headers/apiKey are covered now; review them before re-trusting)`,
  ];
  const currentV1 = mcpFingerprintFieldsV1(current);
  const keys = [
    "transport",
    "command",
    "args",
    "cwd",
    "url",
    "envKeys",
  ] as const;
  for (const key of keys) {
    if (JSON.stringify(trusted[key]) !== JSON.stringify(currentV1[key])) {
      diff.push(
        `${key}: ${formatFieldValue(trusted[key])} -> ${formatFieldValue(currentV1[key])}`,
      );
    }
  }
  diff.push(
    `headers: (not covered by ${MCP_FINGERPRINT_V1_VERSION}) -> ${formatFieldValue(current.headers)}`,
    `apiKey: (not covered by ${MCP_FINGERPRINT_V1_VERSION}) -> ${formatFieldValue(current.apiKey)}`,
  );
  return diff;
}
