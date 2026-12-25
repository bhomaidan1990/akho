/**
 * Pure helpers for the MCP server manager GUI.
 *
 * Design adapted from aaif-goose/goose (Apache-2.0) extension manager
 * (ui/desktop/src/components/settings/extensions), reimplemented for
 * Continue's config sources. No goose code is copied.
 *
 * This module must stay free of Node/fs imports: the GUI imports it too.
 */

import type { McpServerOrigin } from "../..";
import {
  resolveMcpSessionRecoverySetting,
  type McpSessionRecoverySetting,
} from "./mcpSessionRecovery";

export type { McpServerOrigin };

export type McpTransportInputType = "stdio" | "sse" | "streamable-http";

export interface McpServerInput {
  name: string;
  type?: McpTransportInputType;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /**
   * HTTP/SSE credential. Stored as the YAML `apiKey` field; JSON
   * definitions have no apiKey field, so there it is written as an
   * `Authorization: Bearer …` header. Prefer a secret reference.
   */
  apiKey?: string;
  /** Declared session recovery metadata (issue 440). */
  sessionRecovery?: McpSessionRecoverySetting;
}

/**
 * Placeholder sent to the GUI instead of a sensitive plaintext value.
 * If the GUI sends it back unchanged, core keeps the value already on disk.
 */
export const MASKED_MCP_VALUE = "••••••••";

const SENSITIVE_KEY =
  /(key|token|secret|passw|pwd|auth|credential|cookie|session|bearer|dsn|private|signature)/i;
const URL_CREDENTIALS = /:\/\/[^/\s]*@/;
const SECRET_REF =
  /^(?:(?:Bearer|Basic|Token)\s+)?\$\{\{\s*secrets\.([^}\s]+)\s*\}\}$/i;

export function isSecretRef(value: string): boolean {
  return SECRET_REF.test(value.trim());
}

/** Mask sensitive plaintext values; secret references are safe to show. */
export function maskMcpRecord(
  record: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!record) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [
      key,
      (SENSITIVE_KEY.test(key) || URL_CREDENTIALS.test(value)) &&
      !isSecretRef(value)
        ? MASKED_MCP_VALUE
        : value,
    ]),
  );
}

/** Mask every header value that is not a bare secret reference. */
export function maskMcpHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  return (
    headers &&
    Object.fromEntries(
      Object.entries(headers).map(([key, value]) => [
        key,
        isSecretRef(value) ? value : MASKED_MCP_VALUE,
      ]),
    )
  );
}

/** Mask a single sensitive value (apiKey) for the GUI. */
export function maskMcpValue(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  return isSecretRef(value) ? value : MASKED_MCP_VALUE;
}

/**
 * Mask credentials embedded in a server URL for the GUI: sensitive
 * query parameters (Penpot's userToken, token, api_key, ...) and the
 * userinfo password. String-wise on purpose: parsing with URL would
 * percent-encode a ${{ secrets.NAME }} template and break it, and
 * secret references are safe to show as written.
 */
export function maskMcpUrl(url: string | undefined): string | undefined {
  if (!url) {
    return undefined;
  }
  const maskedUserinfo = url.replace(
    /^(\w[\w+.-]*:\/\/[^/@:\s]+:)([^/@\s]+)(@)/,
    (match, prefix: string, password: string, at: string) =>
      isSecretRef(password) ? match : `${prefix}${MASKED_MCP_VALUE}${at}`,
  );
  const queryStart = maskedUserinfo.indexOf("?");
  if (queryStart < 0) {
    return maskedUserinfo;
  }
  const hashStart = maskedUserinfo.indexOf("#", queryStart);
  const query = maskedUserinfo.slice(
    queryStart + 1,
    hashStart < 0 ? undefined : hashStart,
  );
  const maskedQuery = query
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq < 0) {
        return pair;
      }
      const key = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      let decoded = value;
      try {
        decoded = decodeURIComponent(value.replace(/\+/g, " "));
      } catch {
        // Keep the raw value; masking below still applies.
      }
      return SENSITIVE_KEY.test(key) &&
        value.length > 0 &&
        !isSecretRef(decoded)
        ? `${key}=${MASKED_MCP_VALUE}`
        : pair;
    })
    .join("&");
  return (
    maskedUserinfo.slice(0, queryStart + 1) +
    maskedQuery +
    (hashStart < 0 ? "" : maskedUserinfo.slice(hashStart))
  );
}

function urlQueryPairs(url: string): Map<string, string> {
  const pairs = new Map<string, string>();
  const queryStart = url.indexOf("?");
  if (queryStart < 0) {
    return pairs;
  }
  const hashStart = url.indexOf("#", queryStart);
  for (const pair of url
    .slice(queryStart + 1, hashStart < 0 ? undefined : hashStart)
    .split("&")) {
    const eq = pair.indexOf("=");
    if (eq > 0) {
      pairs.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
  }
  return pairs;
}

/**
 * Restore masked URL credentials from the definition on disk, the
 * URL counterpart of unmaskMcpRecord: editing the host of a Penpot
 * server while its userToken shows as the mask keeps the stored
 * secret reference. A mask with nothing on disk is dropped.
 */
export function unmaskMcpUrl(
  next: string | undefined,
  previous: string | undefined,
): string | undefined {
  if (!next || !next.includes(MASKED_MCP_VALUE)) {
    return next;
  }
  const previousPairs = previous ? urlQueryPairs(previous) : new Map();
  const previousPassword = previous?.match(
    /^\w[\w+.-]*:\/\/[^/@:\s]+:([^/@\s]+)@/,
  )?.[1];
  let restored = next.replace(
    /^(\w[\w+.-]*:\/\/[^/@:\s]+:)(\u2022+)(@)/,
    (match, prefix: string, _mask: string, at: string) =>
      previousPassword ? `${prefix}${previousPassword}${at}` : match,
  );
  const queryStart = restored.indexOf("?");
  if (queryStart >= 0) {
    const hashStart = restored.indexOf("#", queryStart);
    const query = restored
      .slice(queryStart + 1, hashStart < 0 ? undefined : hashStart)
      .split("&")
      .flatMap((pair) => {
        const eq = pair.indexOf("=");
        if (eq < 0 || pair.slice(eq + 1) !== MASKED_MCP_VALUE) {
          return [pair];
        }
        const key = pair.slice(0, eq);
        const previousValue = previousPairs.get(key);
        return previousValue === undefined ? [] : [`${key}=${previousValue}`];
      })
      .join("&");
    restored =
      restored.slice(0, queryStart + 1) +
      query +
      (hashStart < 0 ? "" : restored.slice(hashStart));
  }
  return restored;
}

/** Restore a masked placeholder from the value currently on disk. */
export function unmaskMcpValue(
  next: string | undefined,
  previous: string | undefined,
): string | undefined {
  if (!next) {
    return undefined;
  }
  return next === MASKED_MCP_VALUE ? previous : next;
}

/** Restore masked placeholders from the values currently on disk. */
export function unmaskMcpRecord(
  next: Record<string, string> | undefined,
  previous: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!next) {
    return undefined;
  }
  const restored: Record<string, string> = {};
  for (const [key, value] of Object.entries(next)) {
    if (value === MASKED_MCP_VALUE) {
      if (previous && key in previous) {
        restored[key] = previous[key];
      }
      // A masked placeholder with nothing on disk is dropped, never stored.
    } else {
      restored[key] = value;
    }
  }
  return Object.keys(restored).length > 0 ? restored : undefined;
}

export function validateMcpServerName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error("MCP server name is required");
  }
  if (/[/\\]/.test(trimmed) || trimmed === "." || trimmed === "..") {
    throw new Error(
      `Invalid MCP server name "${trimmed}": path separators are not allowed`,
    );
  }
  return trimmed;
}

/** File name (without extension) used for a server in an mcpServers folder. */
export function mcpServerFileSlug(name: string): string {
  const slug = validateMcpServerName(name)
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) {
    throw new Error(
      `Invalid MCP server name "${name}": cannot derive a file name`,
    );
  }
  return slug;
}

function cleanRecord(
  record: Record<string, string> | undefined,
  label: string,
): Record<string, string> | undefined {
  if (!record) {
    return undefined;
  }
  const entries = Object.entries(record)
    .map(([key, value]) => [key.trim(), String(value)] as const)
    .filter(([key]) => key.length > 0);
  for (const [key] of entries) {
    if (/\s|=/.test(key)) {
      throw new Error(`Invalid ${label} name: spaces and "=" are not allowed`);
    }
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function isIncompleteMcpServer({
  command,
  args,
  url,
}: Pick<McpServerInput, "command" | "args" | "url">): boolean {
  return (
    (!command?.trim() && !url?.trim()) ||
    [command, url, ...(args ?? [])].some((value) =>
      value?.includes("<your-mcp-server>"),
    ) ||
    (command?.trim() === "npx" &&
      (args ?? []).every(
        (arg) => !arg.trim() || ["-y", "--yes"].includes(arg.trim()),
      ))
  );
}

/**
 * A server must carry one credential, not two. When the Authorization
 * header already holds a secret reference (the GitHub preset shape),
 * it wins and apiKey is cleared. Desktop main stores a token typed
 * into either field under that reference's name for GitHub, so
 * rotation through the apiKey field still updates the same secret.
 */
export function dedupeMcpAuth(input: McpServerInput): McpServerInput {
  if (!input.apiKey) return input;
  const authorization = Object.entries(input.headers ?? {}).find(
    ([key]) => key.toLowerCase() === "authorization",
  )?.[1];
  if (authorization && isSecretRef(authorization)) {
    return { ...input, apiKey: undefined };
  }
  return input;
}

function normalizeSessionRecoverySetting(
  value: unknown,
): McpSessionRecoverySetting | undefined {
  const resolution = resolveMcpSessionRecoverySetting(value);
  if (resolution.kind === "enabled") return resolution.metadata;
  if (resolution.kind === "disabled") return false;
  if (resolution.kind === "invalid") {
    throw new Error(
      "Invalid sessionRecovery: use false to opt out, or an object with a valid initTool",
    );
  }
  return undefined;
}

/** Validate and normalize a server definition from the form or JSON paste. */
export function normalizeMcpServerInput(input: McpServerInput): McpServerInput {
  const name = validateMcpServerName(input.name ?? "");
  if (isIncompleteMcpServer(input)) {
    throw new Error(
      `MCP server "${name}" needs either a command (stdio) or a URL (http/sse). Replace placeholders and supply the package for npx.`,
    );
  }
  // Accept Claude-style ${VAR} in env and normalize to the secret template
  // used everywhere else in Continue config.
  const env = cleanRecord(
    input.env
      ? Object.fromEntries(
          Object.entries(input.env).map(([key, value]) => [
            key,
            value.replace(/\$\{(?!\{)([^}]+)\}/g, "${{ secrets.$1 }}"),
          ]),
        )
      : undefined,
    "environment variable",
  );
  const headers = cleanRecord(input.headers, "header");

  if (input.command?.trim()) {
    if (input.apiKey?.trim()) {
      throw new Error(
        `MCP server "${name}" is a stdio server; apiKey only applies to URL servers (use env for credentials)`,
      );
    }
    if (input.url?.trim()) {
      throw new Error(
        `MCP server "${name}" has both a command and a URL; keep only one`,
      );
    }
    if ((input.type && input.type !== "stdio") || headers) {
      throw new Error(
        "A local command requires stdio and cannot use HTTP headers.",
      );
    }
    return {
      name,
      type: "stdio",
      command: input.command.trim(),
      args: input.args?.map((arg) => String(arg)),
      cwd: input.cwd?.trim() || undefined,
      env,
      sessionRecovery: normalizeSessionRecoverySetting(input.sessionRecovery),
    };
  }

  if (input.type === "stdio" || input.args?.length || input.cwd || env) {
    throw new Error(
      "URL servers cannot use stdio, arguments, cwd or environment variables.",
    );
  }
  const url = input.url!.trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`MCP server "${name}" has an invalid URL`);
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error(
      `MCP server "${name}" URL must start with http:// or https://`,
    );
  }
  return {
    name,
    type: input.type === "sse" ? "sse" : "streamable-http",
    url,
    headers,
    sessionRecovery: normalizeSessionRecoverySetting(input.sessionRecovery),
    apiKey: input.apiKey?.trim() || undefined,
  };
}

/**
 * Serialize a normalized input as the single-server JSON format understood
 * by loadJsonMcpConfigs (mcpServersJsonSchema in backend/config/yaml-schema).
 * Secret references are stored as written, e.g. ${{ secrets.MY_TOKEN }} in
 * env values are converted by the loader; headers keep the template and are
 * resolved at connect time.
 */
export function mcpServerInputToJsonConfig(
  input: McpServerInput,
): Record<string, unknown> {
  const normalized = dedupeMcpAuth(normalizeMcpServerInput(input));
  if (normalized.command) {
    return {
      type: "stdio",
      ...(normalized.sessionRecovery !== undefined
        ? { sessionRecovery: normalized.sessionRecovery }
        : {}),
      command: normalized.command,
      ...(normalized.args && normalized.args.length > 0
        ? { args: normalized.args }
        : {}),
      ...(normalized.cwd ? { cwd: normalized.cwd } : {}),
      // JSON env uses Claude-style ${VAR}; the loader converts it back to
      // ${{ secrets.VAR }}. Writing the template verbatim would be mangled
      // by that conversion in older loaders, so store the short form.
      ...(normalized.env
        ? {
            env: Object.fromEntries(
              Object.entries(normalized.env).map(([key, value]) => [
                key,
                value.replace(
                  /\$\{\{\s*(?:secrets|inputs)\.([^}\s]+)\s*\}\}/g,
                  "${$1}",
                ),
              ]),
            ),
          }
        : {}),
    };
  }
  // JSON definitions have no apiKey field (see mcpServersJsonSchema);
  // store it as the Authorization header the loader/connection would
  // derive from apiKey anyway. An Authorization secret reference was
  // already preferred by dedupeMcpAuth; a plaintext Authorization
  // header still refuses to be clobbered.
  let headers = normalized.headers;
  if (normalized.apiKey) {
    const existing = Object.keys(headers ?? {}).find(
      (key) => key.toLowerCase() === "authorization",
    );
    if (existing) {
      throw new Error(
        `MCP server "${normalized.name}" has both an apiKey and an Authorization header; keep only one`,
      );
    }
    headers = {
      ...(headers ?? {}),
      Authorization: `Bearer ${normalized.apiKey}`,
    };
  }
  return {
    type: normalized.type === "sse" ? "sse" : "http",
    url: normalized.url,
    ...(normalized.sessionRecovery !== undefined
      ? { sessionRecovery: normalized.sessionRecovery }
      : {}),
    ...(headers ? { headers } : {}),
  };
}

function inputFromJsonEntry(name: string, entry: unknown): McpServerInput {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`MCP server "${name}" must be a JSON object`);
  }
  const record = entry as Record<string, unknown>;
  if (
    record.args !== undefined &&
    (!Array.isArray(record.args) ||
      record.args.some((arg) => typeof arg !== "string"))
  ) {
    throw new Error("MCP server arguments must be an array of strings");
  }
  for (const field of ["command", "url", "cwd", "apiKey"]) {
    if (record[field] !== undefined && typeof record[field] !== "string") {
      throw new Error(`MCP server ${field} must be a string`);
    }
  }
  const stringRecord = (
    value: unknown,
    label: string,
  ): Record<string, string> | undefined => {
    if (value === undefined) {
      return undefined;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`MCP server "${name}": ${label} must be an object`);
    }
    if (Object.values(value).some((v) => typeof v !== "string")) {
      throw new Error(`MCP server ${label} values must be strings`);
    }
    return value as Record<string, string>;
  };
  const type =
    record.type === "sse"
      ? "sse"
      : record.type === "http" || record.type === "streamable-http"
        ? "streamable-http"
        : record.type === "stdio" || record.type === undefined
          ? record.type
          : (() => {
              throw new Error(
                `MCP server "${name}": unsupported type (use stdio, http or sse)`,
              );
            })();
  return normalizeMcpServerInput({
    name,
    type,
    command: typeof record.command === "string" ? record.command : undefined,
    args: record.args as string[] | undefined,
    cwd: typeof record.cwd === "string" ? record.cwd : undefined,
    env: stringRecord(record.env, "env"),
    url: typeof record.url === "string" ? record.url : undefined,
    sessionRecovery: normalizeSessionRecoverySetting(record.sessionRecovery),
    headers: stringRecord(record.headers, "headers"),
    apiKey: typeof record.apiKey === "string" ? record.apiKey : undefined,
  });
}

/**
 * Parse pasted JSON: a single server object, or a Claude Desktop/Code style
 * { "mcpServers": { name: {...} } } file. Returns one input per server.
 */
export function parseMcpServerJsonPaste(
  text: string,
  fallbackName?: string,
): McpServerInput[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Invalid JSON: check quotes, commas and braces.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Pasted MCP configuration must be a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  if ("mcpServers" in record) {
    const servers = record.mcpServers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
      throw new Error('"mcpServers" must be an object keyed by server name');
    }
    const entries = Object.entries(servers as Record<string, unknown>);
    if (entries.length === 0) {
      throw new Error('"mcpServers" is empty');
    }
    return entries.map(([name, entry]) => inputFromJsonEntry(name, entry));
  }
  if ("projects" in record) {
    throw new Error(
      'Per-project "projects" MCP configuration cannot be added from here; paste a single server or an "mcpServers" object',
    );
  }
  const name =
    typeof record.name === "string" ? record.name : (fallbackName ?? "");
  if (!name.trim()) {
    throw new Error(
      'Pasted single-server JSON needs a name: fill in the name field or use an "mcpServers" object',
    );
  }
  return [inputFromJsonEntry(name, record)];
}

/** Parse KEY=VALUE lines (env / headers form fields). Blank and # lines are ignored. */
export function parseKeyValueLines(
  text: string,
  label: string,
): Record<string, string> | undefined {
  const record: Record<string, string> = {};
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) {
      throw new Error(`Invalid ${label} line: expected KEY=VALUE`);
    }
    record[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return Object.keys(record).length > 0 ? record : undefined;
}

export function formatKeyValueLines(
  record: Record<string, string> | undefined,
): string {
  return Object.entries(record ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}

/** One argument per line, so arguments containing spaces survive intact. */
export function parseArgsLines(text: string): string[] | undefined {
  const args = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return args.length > 0 ? args : undefined;
}

function normalizeUri(uri: string): string {
  return uri.replace(/\/+$/, "");
}

/** Where a server definition came from, for display and trust decisions. */
export function classifyMcpServerOrigin(
  sourceFile: string | undefined,
  globalDirUri: string,
  workspaceDirUris: string[],
): McpServerOrigin {
  if (!sourceFile) {
    return "unknown";
  }
  const source = normalizeUri(sourceFile);
  if (source.startsWith(normalizeUri(globalDirUri) + "/")) {
    return "global";
  }
  for (const dir of workspaceDirUris) {
    const base = normalizeUri(dir);
    if (!source.startsWith(base + "/")) {
      continue;
    }
    const relative = source.slice(base.length + 1);
    if (relative === ".mcp.json") {
      return "workspace-mcp-json";
    }
    if (relative === ".cursor/mcp.json") {
      return "workspace-cursor";
    }
    if (relative.startsWith(".continue/mcpServers/")) {
      return "workspace-continue";
    }
    return "workspace-config";
  }
  return "config";
}

export function isWorkspaceMcpOrigin(origin: McpServerOrigin): boolean {
  return origin.startsWith("workspace");
}
