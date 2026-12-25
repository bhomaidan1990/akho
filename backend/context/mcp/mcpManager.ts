import * as JSONC from "comment-json";
import * as YAML from "yaml";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  IDE,
  InternalMcpOptions,
  ManagedMcpServer,
  MCPServerStatus,
} from "../..";
import { walkDirCache } from "../../indexing/walkDir";
import type { ToCoreProtocol } from "../../protocol";
import { getContinueGlobalPath } from "../../util/paths";
import { localPathToUri } from "../../util/pathToUri";
import { joinPathsToUri } from "@continuedev/shared/util/uri";
import { MCPManagerSingleton } from "./MCPManagerSingleton";
import {
  isMcpServerDisabled,
  readDisabledMcpServers,
  renameDisabledMcpServer,
  setMcpServerDisabled,
} from "./mcpDisabledStore";
import { mcpServerFingerprint } from "./mcpFingerprint";
import {
  classifyMcpServerOrigin,
  dedupeMcpAuth,
  isIncompleteMcpServer,
  maskMcpHeaders,
  maskMcpRecord,
  maskMcpUrl,
  maskMcpValue,
  mcpServerFileSlug,
  mcpServerInputToJsonConfig,
  McpServerInput,
  normalizeMcpServerInput,
  unmaskMcpRecord,
  unmaskMcpUrl,
  unmaskMcpValue,
} from "@continuedev/shared/context/mcp/mcpServerInput";
import {
  getMcpTrustDiff,
  getMcpTrustState,
  getUntrustedWorkspaceServers,
  isWorkspaceMcpServer,
  renameMcpTrustIdentity,
  revokeMcpTrustIdentity,
  revokeWorkspaceServerTrust,
  trustWorkspaceServer,
} from "./workspaceTrust";
import type {
  McpServerScope,
  McpServerUpdateResult,
} from "@continuedev/shared/contracts/mcp";
import { mcpSessionRecoveryForServer } from "@continuedev/shared/context/mcp/mcpPresets";
import {
  maskMcpSessionRecoveryForDisplay,
  unmaskMcpSessionRecovery,
} from "@continuedev/shared/context/mcp/mcpSessionRecovery";

/**
 * Backend for the MCP server manager GUI.
 *
 * Design adapted from aaif-goose/goose (Apache-2.0) extension manager
 * (ui/desktop/src/components/settings/extensions), reimplemented against
 * Continue's existing MCP loading, workspace trust (#24) and tool
 * pinning (#25). Adding/editing writes the same JSON/YAML files the
 * loader already reads; nothing here starts a server directly, so
 * trust and pinning are never bypassed. See MANAGE-RENAME-OAUTH.md
 * for the rename/YAML/OAuth rules (slice 3B).
 */

export type { McpServerScope, McpServerUpdateResult };

export interface McpManagerStores {
  trustStorePath?: string;
  disabledStorePath?: string;
}

function isEditableSourceFile(sourceFile: string | undefined): boolean {
  return !!sourceFile && /\.(json|ya?ml)$/i.test(sourceFile);
}

function isYamlSourceFile(sourceFile: string | undefined): boolean {
  return !!sourceFile && /\.ya?ml$/i.test(sourceFile);
}

function transportOf(
  options: InternalMcpOptions,
): ManagedMcpServer["transport"] {
  if ("command" in options) {
    return "stdio";
  }
  return options.type ?? "streamable-http";
}

function toManaged(
  options: InternalMcpOptions,
  status: ManagedMcpServer["status"],
  workspaceDirs: string[],
  globalDirUri: string,
  disabled: Set<string>,
  extra?: Partial<ManagedMcpServer>,
): ManagedMcpServer {
  const origin = classifyMcpServerOrigin(
    options.sourceFile,
    globalDirUri,
    workspaceDirs,
  );
  const trust = getMcpTrustState(options, workspaceDirs);
  return {
    id: options.id,
    name: options.name,
    origin,
    sourceFile: options.sourceFile,
    status,
    trust,
    fingerprint: mcpServerFingerprint(options),
    // Only an untrusted-by-change server has a re-consent diff to show.
    trustDiff: trust === "untrusted" ? getMcpTrustDiff(options) : undefined,
    enabled: status !== "disabled" && !disabled.has(options.id),
    editable: isEditableSourceFile(options.sourceFile),
    transport: transportOf(options),
    command: "command" in options ? options.command : undefined,
    args: "command" in options ? options.args : undefined,
    cwd: "command" in options ? options.cwd : undefined,
    url: "url" in options ? maskMcpUrl(options.url) : undefined,
    env: maskMcpRecord("command" in options ? options.env : undefined),
    headers: maskMcpHeaders(
      "url" in options ? options.requestOptions?.headers : undefined,
    ),
    apiKey: maskMcpValue("apiKey" in options ? options.apiKey : undefined),
    sessionRecovery: maskMcpSessionRecoveryForDisplay(options.sessionRecovery),
    sessionRecoverySummary: maskMcpSessionRecoveryForDisplay(
      mcpSessionRecoveryForServer(options),
    ),
    tools: [],
    prompts: [],
    resources: [],
    errors: [],
    infos: [],
    isProtectedResource: false,
    ...extra,
  };
}

/**
 * Every known server: connected/disabled/errored ones from the manager,
 * plus workspace servers the trust filter refused to start.
 */
export async function listManagedMcpServers(
  ide: IDE,
): Promise<ManagedMcpServer[]> {
  const workspaceDirs = await ide.getWorkspaceDirs();
  const globalDirUri = localPathToUri(getContinueGlobalPath());
  const disabled = new Set(readDisabledMcpServers());
  const manager = MCPManagerSingleton.getInstance();

  const managed = manager.getStatuses().map((server: MCPServerStatus) =>
    toManaged(
      // Live options for fingerprint and trust; status masks init
      // argument values and must not change the fingerprint.
      manager.getConnection(server.id)?.options ?? server,
      server.status,
      workspaceDirs,
      globalDirUri,
      disabled,
      {
        tools: server.tools,
        prompts: server.prompts,
        resources: server.resources,
        errors: server.errors,
        infos: server.infos,
        isProtectedResource: server.isProtectedResource,
      },
    ),
  );

  const known = new Set(managed.map((server) => server.id));
  for (const server of getUntrustedWorkspaceServers()) {
    if (!known.has(server.id)) {
      const draft = isIncompleteMcpServer(server);
      managed.push(
        toManaged(
          server,
          draft ? "not-connected" : "untrusted",
          workspaceDirs,
          globalDirUri,
          disabled,
          {
            enabled: false,
            errors: draft
              ? [
                  "Incomplete server. Edit the command and arguments or remove this definition. It will not start.",
                ]
              : [],
          },
        ),
      );
    }
  }

  return managed.sort((a, b) => a.name.localeCompare(b.name));
}

function findServerOptions(id: string): InternalMcpOptions | undefined {
  const connection = MCPManagerSingleton.getInstance().getConnection(id);
  if (connection) {
    return connection.options;
  }
  return getUntrustedWorkspaceServers().find((server) => server.id === id);
}

function ensureParentDir(fileUri: string) {
  if (fileUri.startsWith("file://")) {
    try {
      fs.mkdirSync(path.dirname(fileURLToPath(fileUri)), {
        recursive: true,
      });
    } catch {
      // Remote/virtual workspaces: let ide.writeFile surface the error.
    }
  }
}

/**
 * Add servers as one JSON file per server in ~/.continue/mcpServers
 * (global, trusted by definition) or <workspace>/.continue/mcpServers
 * (workspace: still trust-gated on the next config load, by design).
 */
export async function addMcpServers(
  ide: IDE,
  inputs: McpServerInput[],
  scope: McpServerScope,
  options?: { disabled?: boolean; disabledStorePath?: string },
): Promise<string[]> {
  if (inputs.length === 0) {
    throw new Error("No MCP servers to add");
  }
  let dirUri: string;
  if (scope === "global") {
    dirUri = localPathToUri(path.join(getContinueGlobalPath(), "mcpServers"));
  } else {
    const workspaceDirs = await ide.getWorkspaceDirs();
    if (workspaceDirs.length === 0) {
      throw new Error("No workspace folder is open");
    }
    dirUri = joinPathsToUri(workspaceDirs[0], ".continue", "mcpServers");
  }

  const files = new Map<string, string>();
  const normalized = inputs.map(normalizeMcpServerInput);
  for (const input of normalized) {
    const slug = mcpServerFileSlug(input.name);
    const fileUri = joinPathsToUri(dirUri, `${slug}.json`);
    if (files.has(fileUri)) {
      throw new Error(`Duplicate MCP server name "${slug}"`);
    }
    if (
      findServerOptions(slug) ||
      (slug !== input.name && findServerOptions(input.name))
    ) {
      throw new Error(
        `An MCP server named "${input.name}" already exists; edit it instead of adding a duplicate`,
      );
    }
    if (await ide.fileExists(fileUri)) {
      throw new Error(
        `${fileUri} already exists; refusing to overwrite it. Rename the server or edit that file.`,
      );
    }
    files.set(
      fileUri,
      JSON.stringify(mcpServerInputToJsonConfig(input), null, 2) + "\n",
    );
  }
  const written: string[] = [];
  const disabledPersisted: string[] = [];
  try {
    for (const [fileUri, content] of files) {
      ensureParentDir(fileUri);
      await ide.writeFile(fileUri, content);
      written.push(fileUri);
    }
    if (options?.disabled) {
      // Persist disabled before the caller reloads config, so a preset
      // never starts (or injects its tools) until explicitly enabled.
      for (const input of normalized) {
        setMcpServerDisabled(input.name, true, options.disabledStorePath);
        disabledPersisted.push(input.name);
      }
    }
  } catch (error) {
    // Roll back: a server definition must never be left behind without
    // its intended disabled state (it could start on the next reload),
    // and a partial multi-server add must not leave orphan files.
    for (const name of disabledPersisted) {
      try {
        setMcpServerDisabled(name, false, options?.disabledStorePath);
      } catch {
        // Best effort; the original error is the one to surface.
      }
    }
    if (typeof ide.removeFile === "function") {
      for (const fileUri of written) {
        try {
          await ide.removeFile(fileUri);
        } catch {
          // Best effort; the original error is the one to surface.
        }
      }
    }
    walkDirCache.invalidate();
    throw error;
  }
  // loadJsonMcpConfigs walks the mcpServers dirs through a 30s directory
  // cache; without this a just-added server is invisible on reload.
  walkDirCache.invalidate();
  return [...files.keys()];
}

interface JsonFileEntry {
  root: Record<string, unknown>;
  /** Entry object for this server inside root (mutated in place). */
  entry: Record<string, unknown>;
  /** Replace the entry wholesale (single-server file vs mcpServers record). */
  replace: (next: Record<string, unknown>) => void;
  remove: () => void;
}

function locateJsonEntry(
  content: string,
  serverName: string,
  sourceFile: string,
): JsonFileEntry {
  let parsed: unknown;
  try {
    parsed = JSONC.parse(content);
  } catch {
    throw new Error(`Cannot edit ${sourceFile}: invalid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Cannot edit ${sourceFile}: expected a JSON object`);
  }
  const root = parsed as Record<string, unknown>;
  const record = root.mcpServers;
  if (record && typeof record === "object" && !Array.isArray(record)) {
    const servers = record as Record<string, unknown>;
    const entry = servers[serverName];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(
        `Cannot edit ${sourceFile}: no "mcpServers" entry named "${serverName}"`,
      );
    }
    return {
      root,
      entry: entry as Record<string, unknown>,
      replace: (next) => {
        servers[serverName] = next;
      },
      remove: () => {
        delete servers[serverName];
      },
    };
  }
  if ("projects" in root) {
    throw new Error(
      `Cannot edit ${sourceFile} from the MCP manager: per-project "projects" configuration must be edited by hand`,
    );
  }
  // Single-server file: the root object is the entry.
  return {
    root,
    entry: root,
    replace: (next) => {
      for (const key of Object.keys(root)) {
        delete root[key];
      }
      Object.assign(root, next);
    },
    remove: () => {
      throw new Error("single-server file");
    },
  };
}

interface YamlFileEntry {
  doc: YAML.Document;
  entry: YAML.YAMLMap;
  seq: YAML.YAMLSeq;
  index: number;
  /** Plain-object view of the entry, for previous env/headers/apiKey. */
  previous: Record<string, unknown>;
}

function locateYamlEntry(
  content: string,
  options: InternalMcpOptions,
  sourceFile: string,
): YamlFileEntry {
  const serverName = options.name;
  const doc = YAML.parseDocument(content);
  if (doc.errors.length > 0) {
    throw new Error(`Cannot edit ${sourceFile}: invalid YAML`);
  }
  const seq = doc.get("mcpServers", true);
  if (!YAML.isSeq(seq)) {
    throw new Error(
      `Cannot edit ${sourceFile}: no "mcpServers" list found for "${serverName}"`,
    );
  }
  for (let index = 0; index < seq.items.length; index++) {
    const item = seq.items[index];
    if (!YAML.isMap(item)) {
      continue;
    }
    if (item.get("name") === serverName) {
      const previous = item.toJSON() as Record<string, unknown>;
      if (
        isIncompleteMcpServer(options) &&
        "command" in options &&
        (previous.command !== options.command ||
          previous.cwd !== options.cwd ||
          JSON.stringify(previous.env ?? {}) !==
            JSON.stringify(options.env ?? {}) ||
          JSON.stringify(previous.args) !== JSON.stringify(options.args))
      ) {
        throw new Error(
          "This definition changed on disk. Refresh before editing or removing it.",
        );
      }
      return {
        doc,
        entry: item,
        seq,
        index,
        previous,
      };
    }
    // Hub block reference: name lives in the override, definition
    // elsewhere. Refuse explicitly instead of "not found".
    const override = item.get("override", true);
    if (
      item.has("uses") &&
      YAML.isMap(override) &&
      override.get("name") === serverName
    ) {
      throw new Error(
        `Cannot edit ${sourceFile} from the MCP manager: "${serverName}" is a "uses" block reference; edit that block or its override by hand`,
      );
    }
  }
  throw new Error(
    `Cannot edit ${sourceFile}: no "mcpServers" entry named "${serverName}"`,
  );
}

function stringRecordOrUndefined(
  value: unknown,
): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [
      k,
      String(v),
    ]),
  );
}

/** The definition as it will load after the edit, for fingerprinting. */
function optionsFromInput(
  base: InternalMcpOptions,
  input: McpServerInput,
  actualName: string,
  sourceFile: string,
): InternalMcpOptions {
  const shared = {
    id: actualName,
    name: actualName,
    sessionRecovery: input.sessionRecovery,
    timeout: base.timeout,
    faviconUrl: base.faviconUrl,
    sourceFile,
  };
  if (input.command) {
    return {
      ...shared,
      type: "stdio",
      command: input.command,
      args: input.args,
      cwd: input.cwd,
      env: input.env,
    };
  }
  return {
    ...shared,
    type: input.type === "sse" ? "sse" : "streamable-http",
    url: input.url!,
    apiKey: input.apiKey,
    requestOptions: input.headers ? { headers: input.headers } : undefined,
  };
}

async function disconnectConnection(id: string) {
  const connection = MCPManagerSingleton.getInstance().getConnection(id);
  if (connection) {
    await connection.disconnect().catch(() => undefined);
    MCPManagerSingleton.getInstance().connections.delete(id);
  }
}

/**
 * Edit a JSON- or YAML-defined server in place, preserving unknown
 * fields, comments, and other servers in the same file. The name may
 * change (rename): a JSON record key, a single-server JSON file
 * (renamed to `<slug>.json`, the name it loads under), or a YAML
 * `name:` field. Trust/disabled identity is re-keyed on rename, but
 * trust itself carries over only if the fingerprint is unchanged;
 * editing a workspace server's security-relevant fields (command/
 * args/cwd/url/env names/transport/headers/apiKey) changes its
 * fingerprint, so it will ask for trust again, with a diff, before
 * starting. Cosmetic or secret-value edits do not.
 */
export async function updateMcpServer(
  ide: IDE,
  id: string,
  input: McpServerInput,
  stores?: McpManagerStores,
): Promise<McpServerUpdateResult> {
  const options = findServerOptions(id);
  if (!options) {
    throw new Error(`MCP server "${id}" not found`);
  }
  if (!isEditableSourceFile(options.sourceFile)) {
    throw new Error(
      `MCP server "${options.name}" is defined in ${options.sourceFile ?? "config"} and cannot be edited here; edit that file instead`,
    );
  }
  const sourceFile = options.sourceFile!;
  const normalized = dedupeMcpAuth(normalizeMcpServerInput(input));
  const renaming = normalized.name !== options.name;
  if (renaming && findServerOptions(normalized.name)) {
    throw new Error(
      `An MCP server named "${normalized.name}" already exists; rename refused`,
    );
  }
  const connection = MCPManagerSingleton.getInstance().getConnection(id);
  const toolNames = connection?.tools.map((tool) => tool.name) ?? [];
  const content = await ide.readFile(sourceFile);

  let actualName = normalized.name;
  let newSourceFile = sourceFile;
  let withSecrets: McpServerInput;

  if (isYamlSourceFile(sourceFile)) {
    const located = locateYamlEntry(content, options, sourceFile);
    const previousRequestOptions =
      located.previous.requestOptions &&
      typeof located.previous.requestOptions === "object"
        ? (located.previous.requestOptions as Record<string, unknown>)
        : undefined;
    withSecrets = {
      ...normalized,
      sessionRecovery: unmaskMcpSessionRecovery(
        normalized.sessionRecovery,
        located.previous.sessionRecovery,
      ),
      url: unmaskMcpUrl(
        normalized.url,
        typeof located.previous.url === "string"
          ? located.previous.url
          : undefined,
      ),
      env: unmaskMcpRecord(
        normalized.env,
        stringRecordOrUndefined(located.previous.env),
      ),
      headers: unmaskMcpRecord(
        normalized.headers,
        stringRecordOrUndefined(previousRequestOptions?.headers),
      ),
      apiKey: unmaskMcpValue(
        normalized.apiKey,
        typeof located.previous.apiKey === "string"
          ? located.previous.apiKey
          : undefined,
      ),
    };
    const entry = located.entry;
    entry.set("name", actualName);
    if (withSecrets.sessionRecovery !== undefined) {
      entry.set("sessionRecovery", withSecrets.sessionRecovery);
    } else {
      entry.delete("sessionRecovery");
    }
    if (withSecrets.command) {
      entry.set("type", "stdio");
      entry.set("command", withSecrets.command);
      if (withSecrets.args?.length) entry.set("args", withSecrets.args);
      else entry.delete("args");
      if (withSecrets.cwd) entry.set("cwd", withSecrets.cwd);
      else entry.delete("cwd");
      if (withSecrets.env) entry.set("env", withSecrets.env);
      else entry.delete("env");
      entry.delete("url");
      entry.delete("apiKey");
      entry.delete("requestOptions");
    } else {
      entry.set("type", withSecrets.type === "sse" ? "sse" : "streamable-http");
      entry.set("url", withSecrets.url);
      if (withSecrets.apiKey) entry.set("apiKey", withSecrets.apiKey);
      else entry.delete("apiKey");
      // Preserve other requestOptions (timeout, proxy, …); only the
      // headers are manager-owned.
      const existingRequestOptions = entry.get("requestOptions", true);
      const requestOptions: YAML.YAMLMap = YAML.isMap(existingRequestOptions)
        ? existingRequestOptions
        : new YAML.YAMLMap();
      if (!YAML.isMap(existingRequestOptions)) {
        entry.set("requestOptions", requestOptions);
      }
      if (withSecrets.headers) {
        requestOptions.set("headers", withSecrets.headers);
      } else {
        requestOptions.delete("headers");
      }
      if (requestOptions.items.length === 0) {
        entry.delete("requestOptions");
      }
      entry.delete("command");
      entry.delete("args");
      entry.delete("cwd");
      entry.delete("env");
    }
    await ide.writeFile(sourceFile, located.doc.toString());
  } else {
    const located = locateJsonEntry(content, options.name, sourceFile);
    const previousEnv =
      located.entry.env && typeof located.entry.env === "object"
        ? (located.entry.env as Record<string, string>)
        : undefined;
    const previousHeaders =
      located.entry.headers && typeof located.entry.headers === "object"
        ? (located.entry.headers as Record<string, string>)
        : undefined;
    withSecrets = {
      ...normalized,
      sessionRecovery: unmaskMcpSessionRecovery(
        normalized.sessionRecovery,
        located.entry.sessionRecovery,
      ),
      url: unmaskMcpUrl(
        normalized.url,
        typeof located.entry.url === "string" ? located.entry.url : undefined,
      ),
      env: unmaskMcpRecord(normalized.env, previousEnv),
      headers: unmaskMcpRecord(normalized.headers, previousHeaders),
      // JSON has no apiKey field; a masked placeholder here can only
      // come from a YAML-shaped form state, so drop it rather than
      // storing the mask as a credential.
      apiKey: unmaskMcpValue(normalized.apiKey, undefined),
    };
    const nextEntry: Record<string, unknown> = {
      ...located.entry,
      ...mcpServerInputToJsonConfig(withSecrets),
    };
    // Drop fields that no longer apply after a transport switch / clearing.
    if (withSecrets.sessionRecovery === undefined) {
      delete nextEntry.sessionRecovery;
    }
    if (withSecrets.command) {
      delete nextEntry.url;
      delete nextEntry.headers;
      if (!withSecrets.args?.length) delete nextEntry.args;
      if (!withSecrets.cwd) delete nextEntry.cwd;
      if (!withSecrets.env) delete nextEntry.env;
    } else {
      delete nextEntry.command;
      delete nextEntry.args;
      delete nextEntry.cwd;
      delete nextEntry.env;
      delete nextEntry.envFile;
      if (!withSecrets.headers && !withSecrets.apiKey) {
        delete nextEntry.headers;
      }
    }
    if (located.entry === located.root) {
      // Single-server file: the loaded name is the filename slug.
      actualName = mcpServerFileSlug(normalized.name);
      located.replace(nextEntry);
      const serialized = JSONC.stringify(located.root, null, 2) + "\n";
      if (actualName !== options.id) {
        const dirUri = sourceFile.slice(0, sourceFile.lastIndexOf("/"));
        newSourceFile = joinPathsToUri(dirUri, `${actualName}.json`);
        if (await ide.fileExists(newSourceFile)) {
          throw new Error(
            `${newSourceFile} already exists; rename refused rather than overwriting it`,
          );
        }
        // Write the new file before removing the old, so a failure
        // cannot lose the definition.
        await ide.writeFile(newSourceFile, serialized);
        await ide.removeFile(sourceFile);
      } else {
        await ide.writeFile(sourceFile, serialized);
      }
    } else {
      if (renaming) {
        const record = located.root.mcpServers as Record<string, unknown>;
        if (actualName in record) {
          throw new Error(
            `${sourceFile} already has an "mcpServers" entry named "${actualName}"; rename refused`,
          );
        }
        // Rebuild preserving entry order and comment-json metadata.
        const nextRecord: Record<string, unknown> = {};
        for (const key of Object.keys(record)) {
          nextRecord[key === options.name ? actualName : key] =
            key === options.name ? nextEntry : record[key];
        }
        for (const symbol of Object.getOwnPropertySymbols(record)) {
          (nextRecord as any)[symbol] = (record as any)[symbol];
        }
        located.root.mcpServers = nextRecord;
      } else {
        located.replace(nextEntry);
      }
      await ide.writeFile(
        sourceFile,
        JSONC.stringify(located.root, null, 2) + "\n",
      );
    }
  }
  walkDirCache.invalidate();

  const renamedOptions = optionsFromInput(
    options,
    withSecrets,
    actualName,
    newSourceFile,
  );
  const fingerprintChanged =
    mcpServerFingerprint(options) !== mcpServerFingerprint(renamedOptions);
  const isRenamed = actualName !== options.id;
  let trustPreserved: boolean | undefined;
  if (isRenamed) {
    trustPreserved = renameMcpTrustIdentity(
      options.id,
      sourceFile,
      renamedOptions,
      stores?.trustStorePath,
    ).trustPreserved;
    renameDisabledMcpServer(options.id, actualName, stores?.disabledStorePath);
    await disconnectConnection(id);
  }
  const workspaceDirs = await ide.getWorkspaceDirs();
  const requiresReconsent =
    isWorkspaceMcpServer(renamedOptions, workspaceDirs) &&
    getMcpTrustState(renamedOptions, workspaceDirs, stores?.trustStorePath) ===
      "untrusted";
  return {
    renamed: isRenamed
      ? { oldName: options.id, newName: actualName, toolNames }
      : undefined,
    fingerprintChanged,
    requiresReconsent,
    trustPreserved,
  };
}

/**
 * Remove a JSON- or YAML-defined server. Also revokes its trust entry
 * and clears disabled state, so re-adding a same-named server cannot
 * resurrect a previous trust decision.
 */
export async function removeMcpServer(
  ide: IDE,
  id: string,
  stores?: McpManagerStores,
): Promise<void> {
  const options = findServerOptions(id);
  if (!options) {
    throw new Error(`MCP server "${id}" not found`);
  }
  if (!isEditableSourceFile(options.sourceFile)) {
    throw new Error(
      `MCP server "${options.name}" is defined in ${options.sourceFile ?? "config"} and cannot be removed here; edit that file instead`,
    );
  }
  const sourceFile = options.sourceFile!;
  const content = await ide.readFile(sourceFile);
  if (isYamlSourceFile(sourceFile)) {
    const located = locateYamlEntry(content, options, sourceFile);
    located.seq.delete(located.index);
    await ide.writeFile(sourceFile, located.doc.toString());
  } else {
    const located = locateJsonEntry(content, options.name, sourceFile);
    if (located.entry === located.root) {
      await ide.removeFile(sourceFile);
    } else {
      located.remove();
      await ide.writeFile(
        sourceFile,
        JSONC.stringify(located.root, null, 2) + "\n",
      );
    }
  }
  walkDirCache.invalidate();
  revokeMcpTrustIdentity(id, sourceFile, stores?.trustStorePath);
  if (isMcpServerDisabled(id, stores?.disabledStorePath)) {
    setMcpServerDisabled(id, false, stores?.disabledStorePath);
  }
  await disconnectConnection(id);
}

/**
 * Trust or revoke trust for a workspace server. This only records the
 * user's explicit decision; the server starts on the config reload that
 * follows, through the same filter as every other load.
 *
 * Revoking also disables the server (persisted) and disconnects any live
 * connection, so it cannot keep running or restart on the next reload.
 * Trusting clears that disabled flag again ("Trust & start").
 */
export async function setMcpServerTrust(
  {
    id,
    trusted,
    sourceFile,
    fingerprint,
  }: ToCoreProtocol["mcp/setServerTrust"][0],
  stores?: McpManagerStores,
): Promise<void> {
  const options = findServerOptions(id);
  if (
    !options ||
    !sourceFile ||
    options.sourceFile !== sourceFile ||
    mcpServerFingerprint(options) !== fingerprint
  ) {
    throw new Error(
      "MCP server definition changed. Refresh and review it again before changing trust.",
    );
  }
  if (trusted) {
    if (isIncompleteMcpServer(options)) {
      throw new Error(
        "Edit this incomplete MCP definition before trusting it.",
      );
    }
    trustWorkspaceServer(options, stores?.trustStorePath);
    setMcpServerDisabled(id, false, stores?.disabledStorePath);
  } else {
    revokeWorkspaceServerTrust(options, stores?.trustStorePath);
    setMcpServerDisabled(id, true, stores?.disabledStorePath);
    const connection = MCPManagerSingleton.getInstance().getConnection(id);
    if (connection) {
      await connection.disconnect().catch(() => undefined);
      MCPManagerSingleton.getInstance().connections.delete(id);
    }
  }
}
