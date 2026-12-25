import { ConfigValidationError } from "../../config/yaml-schema";
import { createHash } from "node:crypto";
import {
  classifyMcpServerOrigin,
  isIncompleteMcpServer,
  isWorkspaceMcpOrigin,
} from "@continuedev/shared/context/mcp/mcpServerInput";
import * as fs from "node:fs";
import * as path from "node:path";
import { IDE, InternalMcpOptions, McpTrustState } from "../..";
import { getContinueGlobalPath } from "../../util/paths";
import { localPathToUri } from "../../util/pathToUri";
import { MCPManagerSingleton } from "./MCPManagerSingleton";
import {
  diffMcpFingerprintFields,
  diffMcpFingerprintFieldsV1,
  McpFingerprintFields,
  McpFingerprintFieldsV1,
  mcpFingerprintFields,
  mcpFingerprintFromFields,
  mcpFingerprintFromFieldsV1,
  mcpServerFingerprint,
} from "./mcpFingerprint";

const promptedServers = new Set<string>();

/**
 * Prompt suppression is per server identity + definition, not per
 * fingerprint alone: two distinct servers (e.g. "echo" from .mcp.json
 * and "echo-yaml" from a YAML block) can share a fingerprint when
 * command/args match, and each must prompt for its own trust.
 */
function promptedKey(server: InternalMcpOptions): string {
  return `${server.id}\0${server.sourceFile ?? ""}\0${mcpServerFingerprint(server)}`;
}

/**
 * Workspace servers dropped by the trust filter on the last config load.
 * The MCP manager GUI lists these as "untrusted" instead of hiding them;
 * they are never started until the user explicitly trusts them.
 */
const untrustedServers = new Map<string, InternalMcpOptions>();

export function getUntrustedWorkspaceServers(): InternalMcpOptions[] {
  return Array.from(untrustedServers.values());
}

function trustStorePath() {
  return path.join(getContinueGlobalPath(), "trustedMcpServers.json");
}

/**
 * Trust store formats:
 * - v1 (legacy): a bare JSON array of unprefixed SHA-256 hashes over a
 *   field-picked definition that included env *values*, apiKey, name,
 *   timeout, source file and request options.
 * - v2 (current): `{ version: 2, entries: [...], legacyHashes?: [...] }`
 *   where each entry binds a fingerprint (security fields only, env
 *   key names only — see mcpFingerprint.ts) to a server identity
 *   (id + source file) and keeps the trusted security-field snapshot
 *   so a later change can be shown as a diff at re-consent.
 *   Not-yet-migrated v1 hashes are preserved verbatim in `legacyHashes`
 *   so writing the store for one server never drops another server's
 *   trust.
 *
 * Migration: a server whose current definition still matches a v1 hash
 * is trusted without re-prompting and its entry is rewritten with a
 * current fingerprint on first sight (comment/cosmetic-only edits
 * never changed the v1 hash either, so they do not cause a re-trust
 * storm). Entries written with a `mcp-fp-v1` fingerprint are different:
 * v1 never covered headers/apiKey, so they are recognized and diffed
 * but no longer trusted — one deliberate re-consent per workspace
 * server, after which the entry is rewritten as `mcp-fp-v2`. A
 * definition that changed in a way the v1 hash covered no longer
 * matches and fails closed to re-consent. Corrupt/unreadable stores
 * fail closed (nothing trusted), never crash.
 */
export interface TrustedMcpServerEntry {
  fingerprint: string;
  serverId: string;
  sourceFile: string;
  fields: McpFingerprintFields;
  /**
   * Snapshot written before mcp-fp-v2 (no headers/apiKey coverage).
   * Such an entry is diffed at re-consent but never trusted; it is
   * rewritten in v2 shape when the user re-trusts. Not persisted as a
   * flag — it is derived from the fingerprint prefix on read.
   */
  legacyFingerprintV1?: McpFingerprintFieldsV1;
}

interface TrustStore {
  entries: TrustedMcpServerEntry[];
  legacyHashes: string[];
}

function isValidFields(value: unknown): value is McpFingerprintFields {
  if (!value || typeof value !== "object") {
    return false;
  }
  const fields = value as Record<string, unknown>;
  const stringOrNull = (v: unknown) => v === null || typeof v === "string";
  const stringArray = (v: unknown) =>
    Array.isArray(v) && v.every((item) => typeof item === "string");
  return (
    stringOrNull(fields.apiKey) &&
    stringArray(fields.args) &&
    stringOrNull(fields.command) &&
    stringOrNull(fields.cwd) &&
    stringArray(fields.envKeys) &&
    stringArray(fields.headers) &&
    typeof fields.transport === "string" &&
    stringOrNull(fields.url)
  );
}

function isValidFieldsV1(value: unknown): value is McpFingerprintFieldsV1 {
  if (!value || typeof value !== "object") {
    return false;
  }
  const fields = value as Record<string, unknown>;
  const stringOrNull = (v: unknown) => v === null || typeof v === "string";
  const stringArray = (v: unknown) =>
    Array.isArray(v) && v.every((item) => typeof item === "string");
  return (
    stringArray(fields.args) &&
    stringOrNull(fields.command) &&
    stringOrNull(fields.cwd) &&
    stringArray(fields.envKeys) &&
    typeof fields.transport === "string" &&
    stringOrNull(fields.url)
  );
}

function parseEntry(value: unknown): TrustedMcpServerEntry | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  if (
    typeof entry.fingerprint !== "string" ||
    typeof entry.serverId !== "string" ||
    typeof entry.sourceFile !== "string"
  ) {
    return undefined;
  }
  // Integrity: an entry whose snapshot does not hash to its fingerprint
  // is dropped (fail closed) rather than trusted or diffed against.
  if (isValidFields(entry.fields)) {
    if (mcpFingerprintFromFields(entry.fields) !== entry.fingerprint) {
      return undefined;
    }
    return {
      fingerprint: entry.fingerprint,
      serverId: entry.serverId,
      sourceFile: entry.sourceFile,
      fields: entry.fields,
    };
  }
  if (isValidFieldsV1(entry.fields)) {
    if (mcpFingerprintFromFieldsV1(entry.fields) !== entry.fingerprint) {
      return undefined;
    }
    // Pre-v2 entry: keep the snapshot for the re-consent diff, but it
    // must not be trusted — v1 never saw headers/apiKey. `fields` is
    // filled with the v1 view so the entry round-trips unchanged if
    // the store is rewritten for another server.
    return {
      fingerprint: entry.fingerprint,
      serverId: entry.serverId,
      sourceFile: entry.sourceFile,
      fields: { ...entry.fields, apiKey: null, headers: [] },
      legacyFingerprintV1: entry.fields,
    };
  }
  return undefined;
}

/** Serialize an entry back to its on-disk shape (v1 entries stay v1). */
function serializeEntry(entry: TrustedMcpServerEntry) {
  return {
    fingerprint: entry.fingerprint,
    serverId: entry.serverId,
    sourceFile: entry.sourceFile,
    fields: entry.legacyFingerprintV1 ?? entry.fields,
  };
}

function readTrustStore(storePath: string): TrustStore {
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath, "utf8"));
    if (Array.isArray(parsed)) {
      // v1 store, or a mixed array: strings are legacy hashes.
      return {
        entries: parsed
          .map(parseEntry)
          .filter(
            (
              entry: TrustedMcpServerEntry | undefined,
            ): entry is TrustedMcpServerEntry => !!entry,
          ),
        legacyHashes: parsed.filter(
          (entry): entry is string => typeof entry === "string",
        ),
      };
    }
    if (parsed && typeof parsed === "object" && parsed.version === 2) {
      return {
        entries: Array.isArray(parsed.entries)
          ? parsed.entries
              .map(parseEntry)
              .filter(
                (
                  entry: TrustedMcpServerEntry | undefined,
                ): entry is TrustedMcpServerEntry => !!entry,
              )
          : [],
        legacyHashes: Array.isArray(parsed.legacyHashes)
          ? parsed.legacyHashes.filter(
              (entry: unknown): entry is string => typeof entry === "string",
            )
          : [],
      };
    }
    return { entries: [], legacyHashes: [] };
  } catch {
    return { entries: [], legacyHashes: [] };
  }
}

function writeTrustStore(store: TrustStore, storePath: string) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const serialized: Record<string, unknown> = {
    version: 2,
    entries: store.entries.map(serializeEntry),
  };
  if (store.legacyHashes.length > 0) {
    serialized.legacyHashes = store.legacyHashes;
  }
  fs.writeFileSync(storePath, JSON.stringify(serialized, null, 2), {
    mode: 0o600,
  });
}

/**
 * All trusted fingerprints/hashes in the store (v2 fingerprints plus
 * not-yet-migrated v1 hashes). Kept for callers that only need the set.
 */
export function readTrustedServers(
  storePath: string = trustStorePath(),
): string[] {
  const store = readTrustStore(storePath);
  return [
    ...store.legacyHashes,
    ...store.entries.map((entry) => entry.fingerprint),
  ];
}

/**
 * Trust is pinned to the canonical fingerprint of the security-relevant
 * definition (command, args, cwd, url, env key names, transport,
 * headers, apiKey presence/secret-ref). Editing any of those changes
 * the fingerprint and requires trusting the server again; cosmetic
 * edits, renames, and secret-value rotation do not.
 * Field-picking inside the fingerprint also keeps live status objects
 * (tools, errors, the circular MCP client graph) out of the hash, so a
 * connected server keeps the fingerprint it was trusted with.
 */
export function mcpServerTrustHash(server: InternalMcpOptions) {
  return mcpServerFingerprint(server);
}

/**
 * The pre-1.4 (store v1) trust hash, reproduced exactly and used only
 * to recognize and migrate existing trust entries. Never write new
 * trust decisions with it: it covers env values and the apiKey.
 */
export function legacyMcpServerTrustHashV1(server: InternalMcpOptions) {
  const definition = {
    id: server.id,
    name: server.name,
    type: server.type,
    timeout: server.timeout,
    sourceFile: server.sourceFile,
    requestOptions: server.requestOptions,
    command: "command" in server ? server.command : undefined,
    args: "command" in server ? server.args : undefined,
    env: "command" in server ? server.env : undefined,
    cwd: "command" in server ? server.cwd : undefined,
    url: "url" in server ? server.url : undefined,
    apiKey: "apiKey" in server ? server.apiKey : undefined,
  };
  return createHash("sha256").update(JSON.stringify(definition)).digest("hex");
}

export function isWorkspaceMcpServer(
  server: InternalMcpOptions,
  workspaceDirs: string[],
  globalDirUri: string = localPathToUri(getContinueGlobalPath()),
): boolean {
  return isWorkspaceMcpOrigin(
    classifyMcpServerOrigin(server.sourceFile, globalDirUri, workspaceDirs),
  );
}

function entryFor(
  store: TrustStore,
  server: InternalMcpOptions,
): TrustedMcpServerEntry | undefined {
  return store.entries.find(
    (entry) =>
      entry.serverId === server.id &&
      entry.sourceFile === (server.sourceFile ?? ""),
  );
}

function upsertEntry(
  store: TrustStore,
  server: InternalMcpOptions,
): TrustStore {
  const fields = mcpFingerprintFields(server);
  const entry: TrustedMcpServerEntry = {
    fingerprint: mcpFingerprintFromFields(fields),
    serverId: server.id,
    sourceFile: server.sourceFile ?? "",
    fields,
  };
  return {
    entries: [
      ...store.entries.filter(
        (existing) =>
          existing.serverId !== entry.serverId ||
          existing.sourceFile !== entry.sourceFile,
      ),
      entry,
    ],
    legacyHashes: store.legacyHashes.filter(
      (hash) => hash !== legacyMcpServerTrustHashV1(server),
    ),
  };
}

/**
 * Is this exact definition trusted? A matching v1 hash migrates to a v2
 * entry in place (no re-prompt); a failed migration write still counts
 * as trusted for this load and is retried on the next one.
 */
function isTrustedAndMigrate(
  server: InternalMcpOptions,
  storePath: string,
): boolean {
  const store = readTrustStore(storePath);
  const entry = entryFor(store, server);
  if (
    entry &&
    !entry.legacyFingerprintV1 &&
    entry.fingerprint === mcpServerFingerprint(server)
  ) {
    return true;
  }
  if (store.legacyHashes.includes(legacyMcpServerTrustHashV1(server))) {
    try {
      writeTrustStore(upsertEntry(store, server), storePath);
    } catch {
      // Read-only store: keep honoring the v1 trust decision.
    }
    return true;
  }
  return false;
}

export function getMcpTrustState(
  server: InternalMcpOptions,
  workspaceDirs: string[],
  storePath: string = trustStorePath(),
): McpTrustState {
  if (!isWorkspaceMcpServer(server, workspaceDirs)) {
    return "not-required";
  }
  if (isIncompleteMcpServer(server)) {
    return "untrusted";
  }
  return isTrustedAndMigrate(server, storePath) ? "trusted" : "untrusted";
}

/**
 * When a previously trusted server's security-relevant definition has
 * changed, the field-level diff to show at re-consent. Undefined when
 * the server was never trusted (or is still trusted).
 */
export function getMcpTrustDiff(
  server: InternalMcpOptions,
  storePath: string = trustStorePath(),
): string[] | undefined {
  const entry = entryFor(readTrustStore(storePath), server);
  if (!entry) {
    return undefined;
  }
  if (entry.legacyFingerprintV1) {
    // Always a diff: re-consent is required even if nothing else
    // changed, because headers/apiKey were never reviewed under v1.
    return diffMcpFingerprintFieldsV1(
      entry.legacyFingerprintV1,
      mcpFingerprintFields(server),
    );
  }
  const diff = diffMcpFingerprintFields(
    entry.fields,
    mcpFingerprintFields(server),
  );
  return diff.length > 0 ? diff : undefined;
}

/** Explicit user action from the MCP manager GUI (or the trust toast). */
export function trustWorkspaceServer(
  server: InternalMcpOptions,
  storePath: string = trustStorePath(),
) {
  writeTrustStore(upsertEntry(readTrustStore(storePath), server), storePath);
  untrustedServers.delete(server.id);
}

/** Remove every trust entry for an identity (manager remove path). */
export function revokeMcpTrustIdentity(
  serverId: string,
  sourceFile: string,
  storePath: string = trustStorePath(),
) {
  const store = readTrustStore(storePath);
  const entries = store.entries.filter(
    (entry) => entry.serverId !== serverId || entry.sourceFile !== sourceFile,
  );
  if (entries.length !== store.entries.length) {
    writeTrustStore({ ...store, entries }, storePath);
  }
  untrustedServers.delete(serverId);
}

/**
 * Re-key a trust entry after a manager rename. This moves identity
 * only: trust carries over iff the renamed definition's fingerprint
 * still equals the trusted fingerprint (rename alone never changes
 * the fingerprint). If the same edit changed a security field, the
 * re-keyed snapshot yields the usual untrusted + diff re-consent
 * state under the new name. Returns whether trust is preserved.
 */
export function renameMcpTrustIdentity(
  oldServerId: string,
  oldSourceFile: string,
  renamed: InternalMcpOptions,
  storePath: string = trustStorePath(),
): { hadEntry: boolean; trustPreserved: boolean } {
  const store = readTrustStore(storePath);
  const entry = store.entries.find(
    (candidate) =>
      candidate.serverId === oldServerId &&
      candidate.sourceFile === oldSourceFile,
  );
  if (!entry) {
    return { hadEntry: false, trustPreserved: false };
  }
  const trustPreserved =
    !entry.legacyFingerprintV1 &&
    entry.fingerprint === mcpServerFingerprint(renamed);
  writeTrustStore(
    {
      ...store,
      entries: store.entries.map((candidate) =>
        candidate === entry
          ? {
              ...candidate,
              serverId: renamed.id,
              sourceFile: renamed.sourceFile ?? "",
            }
          : candidate,
      ),
    },
    storePath,
  );
  untrustedServers.delete(oldServerId);
  return { hadEntry: true, trustPreserved };
}

export function revokeWorkspaceServerTrust(
  server: InternalMcpOptions,
  storePath: string = trustStorePath(),
) {
  const store = readTrustStore(storePath);
  writeTrustStore(
    {
      // Remove every entry for this identity, not just the current
      // fingerprint, so reverting to an older definition cannot
      // silently resurrect revoked trust. The legacy hash for the
      // current definition goes too, for the same reason.
      entries: store.entries.filter(
        (entry) =>
          entry.serverId !== server.id ||
          entry.sourceFile !== (server.sourceFile ?? ""),
      ),
      legacyHashes: store.legacyHashes.filter(
        (hash) => hash !== legacyMcpServerTrustHashV1(server),
      ),
    },
    storePath,
  );
  // It was already prompted for once; revoking in the GUI should not
  // immediately re-prompt with a toast on the next config load.
  promptedServers.add(promptedKey(server));
}

function describeServer(server: InternalMcpOptions) {
  // A workspace-controlled MCP definition can put credentials in
  // argv or URL userinfo/query parameters. The trust card must never
  // echo those values, even in its expandable details.
  if ("command" in server) {
    return `${server.command} · Local command (arguments hidden)`;
  }
  try {
    return `${new URL(server.url).host} · Remote server`;
  } catch {
    return "Remote server";
  }
}

function serverDisplayName(server: InternalMcpOptions): string {
  const raw = (server.name || server.id || "MCP").trim();
  const titled = raw.charAt(0).toUpperCase() + raw.slice(1);
  return /mcp$/i.test(titled) ? titled : `${titled} MCP`;
}

function serverMeta(server: InternalMcpOptions): string {
  if ("command" in server) {
    return `${server.command} · Local command`;
  }
  try {
    return `${new URL(server.url).host} · Remote server`;
  } catch {
    return "Remote server";
  }
}

async function askToTrust(
  ide: IDE,
  server: InternalMcpOptions,
  storePath: string = trustStorePath(),
) {
  const diff = getMcpTrustDiff(server, storePath);
  const display = serverDisplayName(server);
  const raw = server as unknown as {
    env?: Record<string, unknown>;
    headers?: Record<string, unknown>;
    requestOptions?: { headers?: Record<string, unknown> };
    apiKey?: unknown;
  };
  const secretNames = [
    ...Object.keys(raw.env ?? {}),
    ...Object.keys(raw.headers ?? {}),
    ...Object.keys(raw.requestOptions?.headers ?? {}),
    ...(raw.apiKey !== undefined ? ["apiKey"] : []),
  ].sort();
  // Fingerprint diffs can contain old/new command arguments or URL
  // values. Show only which security fields changed, never the values.
  const changedFields = diff
    ? [...new Set(diff.map((entry) => entry.split(":")[0].trim()))]
    : [];
  const details = [
    `Source: ${server.sourceFile ?? "workspace config"}`,
    `Server: ${describeServer(server)}`,
    ...(secretNames.length
      ? [`Credential names only: ${secretNames.join(", ")}`]
      : []),
    ...(changedFields.length
      ? [`Changed fields: ${changedFields.join(", ")}`]
      : []),
    "Command arguments and credential values are hidden.",
    "Only trust it if you trust this workspace.",
  ].join("\n");
  const choice = await ide.showToast(
    "warning",
    diff
      ? "Its settings changed since you trusted it, so it is paused."
      : `This workspace defines ${server.id}. It has not started yet.`,
    diff ? "Keep stopped" : "Not now",
    "Trust and start",
    {
      detail: details,
      notice: {
        title: diff ? `${display} changed` : `Start ${display}?`,
        meta: serverMeta(server),
        dedupeKey: `mcp-trust:${promptedKey(server)}`,
      },
    },
  );
  const pending = untrustedServers.get(server.id);
  if (
    choice !== "Trust and start" ||
    !pending ||
    promptedKey(pending) !== promptedKey(server)
  ) {
    return;
  }
  trustWorkspaceServer(server, storePath);
  MCPManagerSingleton.getInstance().onConnectionsRefreshed?.();
}

export async function filterUntrustedWorkspaceServers(
  ide: IDE,
  servers: InternalMcpOptions[],
  _errors: ConfigValidationError[],
  storePath: string = trustStorePath(),
) {
  const workspaceDirs = await ide.getWorkspaceDirs();
  const seenUntrusted = new Set<string>();
  const allowed = servers.filter((server) => {
    if (isIncompleteMcpServer(server)) {
      seenUntrusted.add(server.id);
      untrustedServers.set(server.id, server);
      return false;
    }
    if (
      !isWorkspaceMcpServer(server, workspaceDirs) ||
      isTrustedAndMigrate(server, storePath)
    ) {
      untrustedServers.delete(server.id);
      return true;
    }
    seenUntrusted.add(server.id);
    untrustedServers.set(server.id, server);
    const key = promptedKey(server);
    if (!promptedServers.has(key)) {
      promptedServers.add(key);
      void askToTrust(ide, server, storePath).catch(() => undefined);
    }
    return false;
  });
  // Forget servers that disappeared from config entirely.
  for (const id of Array.from(untrustedServers.keys())) {
    if (!seenUntrusted.has(id) && !servers.some((server) => server.id === id)) {
      untrustedServers.delete(id);
    }
  }
  return allowed;
}
