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
import { loadJsonMcpConfigs } from "./json/loadJsonMcpConfigs";
import {
  agentPluginServerDisplayName,
  agentPluginServerId,
  createAgentPluginPackage,
  createAgentPluginServerConfig,
  isAkhoManagedAgentPluginManifest,
} from "./agentPlugins";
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
 * Backend for the MCP manager GUI. New managed integrations are stored
 * as Agent Plugins 1.1 packages; legacy JSON/YAML definitions remain
 * editable and load through the compatibility importers. Connections
 * still start only through config loading and the existing trust path.
 */

export type { McpServerScope, McpServerUpdateResult };

export interface McpManagerStores {
  trustStorePath?: string;
  disabledStorePath?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
    cwd:
      "command" in options
        ? (options.agentPlugin?.workingDirectory ?? options.cwd)
        : undefined,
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

function canonicalMcpServerIdentity(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

async function removeAgentPluginPackageFiles(
  ide: IDE,
  pluginRootUri: string,
): Promise<void> {
  const manifestUri = joinPathsToUri(pluginRootUri, "plugin.json");
  // Remove the manifest first. Skill discovery requires it, so a partial
  // cleanup cannot leave bundled instructions active.
  if (await ide.fileExists(manifestUri)) {
    await ide.removeFile(manifestUri);
  }

  const removeContents = async (directoryUri: string): Promise<void> => {
    const entries = await ide.listDir(directoryUri);
    for (const [name, type] of entries) {
      const childUri = joinPathsToUri(directoryUri, name);
      const isDirectory = (Number(type) & 2) !== 0;
      const isSymlink = (Number(type) & 64) !== 0;
      if (isDirectory && !isSymlink) {
        await removeContents(childUri);
      } else {
        await ide.removeFile(childUri);
      }
    }
  };
  await removeContents(pluginRootUri);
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
 * Store each added MCP integration as a standard Agent Plugin package
 * under the user or workspace plugins directory. Workspace packages
 * remain subject to the existing MCP fingerprint/trust gate.
 */
export async function addMcpServers(
  ide: IDE,
  inputs: McpServerInput[],
  scope: McpServerScope,
  options?: { disabled?: boolean; disabledStorePath?: string },
): Promise<string[]> {
  if (inputs.length === 0) throw new Error("No MCP servers to add");
  const existingConfig = await loadJsonMcpConfigs(ide, true);
  const existingServers = existingConfig.mcpServers;

  let dirUri: string;
  let workspaceCwd: string | undefined;
  if (scope === "global") {
    dirUri = localPathToUri(path.join(getContinueGlobalPath(), "plugins"));
  } else {
    const workspaceDirs = await ide.getWorkspaceDirs();
    if (workspaceDirs.length === 0)
      throw new Error("No workspace folder is open");
    dirUri = joinPathsToUri(workspaceDirs[0], ".continue", "plugins");
    workspaceCwd = workspaceDirs[0];
  }

  const files = new Map<string, string>();
  const serverIds: string[] = [];
  const packageConfigUris: string[] = [];
  for (const rawInput of inputs) {
    const input = normalizeMcpServerInput(rawInput);
    const plugin = createAgentPluginPackage(input, {
      workingDirectory: input.cwd ? undefined : workspaceCwd,
    });
    const candidateIdentities = new Set(
      [input.name, plugin.pluginName, plugin.serverId]
        .map(canonicalMcpServerIdentity)
        .filter(Boolean),
    );
    const legacyCollision = existingServers.find((server) =>
      [
        server.id,
        server.name,
        server.agentPlugin?.serverKey,
        server.agentPlugin?.pluginName,
      ]
        .filter((name): name is string => typeof name === "string")
        .some((name) =>
          candidateIdentities.has(canonicalMcpServerIdentity(name)),
        ),
    );
    if (legacyCollision) {
      throw new Error(
        `MCP server "${input.name}" conflicts with existing "${legacyCollision.name}" from ${legacyCollision.sourceFile ?? "another MCP configuration"}; rename or remove the existing definition first`,
      );
    }
    const pluginRoot = joinPathsToUri(dirUri, plugin.pluginName);
    const pluginJson = joinPathsToUri(pluginRoot, "plugin.json");
    const mcpJson = joinPathsToUri(pluginRoot, "mcp.json");
    if (files.has(pluginJson)) {
      throw new Error(
        `Duplicate MCP server name "${input.name}" in this request`,
      );
    }
    if (findServerOptions(plugin.serverId)) {
      throw new Error(`MCP server "${input.name}" already exists`);
    }
    if ((await ide.fileExists(pluginJson)) || (await ide.fileExists(mcpJson))) {
      throw new Error(
        `Agent Plugin package already exists at ${pluginRoot}; refusing to overwrite it`,
      );
    }
    files.set(pluginJson, plugin.pluginJson);
    files.set(mcpJson, plugin.mcpJson);
    serverIds.push(plugin.serverId);
    packageConfigUris.push(mcpJson);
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
      for (const id of serverIds) {
        setMcpServerDisabled(id, true, options.disabledStorePath);
        disabledPersisted.push(id);
      }
    }
  } catch (error) {
    for (const id of disabledPersisted) {
      try {
        setMcpServerDisabled(id, false, options?.disabledStorePath);
      } catch {}
    }
    if (typeof ide.removeFile === "function") {
      for (const fileUri of written) {
        try {
          await ide.removeFile(fileUri);
        } catch {}
      }
    }
    walkDirCache.invalidate();
    throw error;
  }
  walkDirCache.invalidate();
  return packageConfigUris;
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
  pluginWorkingDirectory?: string,
): InternalMcpOptions {
  const plugin = base.agentPlugin;
  const shared = {
    id: plugin
      ? agentPluginServerId(plugin.pluginName, actualName)
      : actualName,
    name: plugin
      ? agentPluginServerDisplayName(plugin.pluginName, actualName)
      : actualName,
    sessionRecovery: input.sessionRecovery,
    timeout: base.timeout,
    faviconUrl: base.faviconUrl,
    sourceFile,
    ...(plugin
      ? {
          agentPlugin: {
            ...plugin,
            serverKey: actualName,
            workingDirectory: pluginWorkingDirectory,
          },
        }
      : {}),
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
  // Omit cwd to keep the current Akho workingDirectory extension; pass
  // cwd: "" to explicitly clear it.
  const cwdWasProvided = Object.prototype.hasOwnProperty.call(input, "cwd");
  const normalized = dedupeMcpAuth(normalizeMcpServerInput(input));
  const plugin = options.agentPlugin;
  const oldServerKey = plugin?.serverKey ?? options.name;
  let actualName = plugin
    ? normalized.name === options.name
      ? oldServerKey
      : normalized.name.startsWith(`${plugin.pluginName}.`)
        ? normalized.name.slice(plugin.pluginName.length + 1)
        : normalized.name
    : normalized.name;
  const renaming = actualName !== oldServerKey;
  if (plugin && renaming) {
    throw new Error(
      "Renaming an Agent Plugin MCP server is not supported by the manager because the package folder and manifest identity must move together. Remove it and add a new package instead.",
    );
  }
  const targetId = plugin
    ? agentPluginServerId(plugin.pluginName, actualName)
    : actualName;
  if (renaming && findServerOptions(targetId)) {
    throw new Error(
      `An MCP server named "${normalized.name}" already exists; rename refused`,
    );
  }
  const connection = MCPManagerSingleton.getInstance().getConnection(id);
  const toolNames = connection?.tools.map((tool) => tool.name) ?? [];
  const content = await ide.readFile(sourceFile);

  let newSourceFile = sourceFile;
  let withSecrets: McpServerInput;
  let nextPluginWorkingDirectory: string | undefined;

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
    const located = locateJsonEntry(content, oldServerKey, sourceFile);
    const existingExtensions = isRecord(located.entry.extensions)
      ? located.entry.extensions
      : {};
    const previousAkho = isRecord(existingExtensions["com.akho.desktop"])
      ? existingExtensions["com.akho.desktop"]
      : {};
    const previousEnv = {
      ...(isRecord(located.entry.env)
        ? (located.entry.env as Record<string, string>)
        : {}),
      ...(isRecord(previousAkho.secretEnv)
        ? (previousAkho.secretEnv as Record<string, string>)
        : {}),
    };
    const previousHeaders = {
      ...(isRecord(located.entry.headers)
        ? (located.entry.headers as Record<string, string>)
        : {}),
      ...(isRecord(previousAkho.secretHeaders)
        ? (previousAkho.secretHeaders as Record<string, string>)
        : {}),
    };
    const previousUrl =
      typeof previousAkho.secretUrl === "string"
        ? previousAkho.secretUrl
        : typeof located.entry.url === "string"
          ? located.entry.url
          : undefined;
    withSecrets = {
      ...normalized,
      name: actualName,
      sessionRecovery: unmaskMcpSessionRecovery(
        normalized.sessionRecovery,
        previousAkho.sessionRecovery ?? located.entry.sessionRecovery,
      ),
      url: unmaskMcpUrl(normalized.url, previousUrl),
      env: unmaskMcpRecord(normalized.env, previousEnv),
      headers: unmaskMcpRecord(normalized.headers, previousHeaders),
      apiKey: unmaskMcpValue(
        normalized.apiKey,
        typeof previousAkho.apiKey === "string"
          ? previousAkho.apiKey
          : undefined,
      ),
    };
    if (plugin) {
      const nextConfig = createAgentPluginServerConfig(withSecrets, {
        workingDirectory: cwdWasProvided
          ? undefined
          : typeof previousAkho.workingDirectory === "string"
            ? previousAkho.workingDirectory
            : undefined,
        timeout: options.timeout,
      });
      const nextEntry: Record<string, unknown> = { ...nextConfig };
      const nextAkhoExtension =
        isRecord(nextConfig.extensions) &&
        isRecord(nextConfig.extensions["com.akho.desktop"])
          ? nextConfig.extensions["com.akho.desktop"]
          : {};
      nextPluginWorkingDirectory =
        typeof nextAkhoExtension.workingDirectory === "string"
          ? nextAkhoExtension.workingDirectory
          : undefined;
      const nextExtensions = { ...existingExtensions };
      delete nextExtensions["com.akho.desktop"];
      if (isRecord(nextConfig.extensions))
        Object.assign(nextExtensions, nextConfig.extensions);
      if (Object.keys(nextExtensions).length)
        nextEntry.extensions = nextExtensions;
      located.replace(nextEntry);
      await ide.writeFile(
        sourceFile,
        JSONC.stringify(located.root, null, 2) + "\n",
      );
    } else {
      const nextEntry: Record<string, unknown> = {
        ...located.entry,
        ...mcpServerInputToJsonConfig(withSecrets),
      };
      if (withSecrets.sessionRecovery === undefined)
        delete nextEntry.sessionRecovery;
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
        if (!withSecrets.headers && !withSecrets.apiKey)
          delete nextEntry.headers;
      }
      if (located.entry === located.root) {
        // Single-server file: the loaded name is the filename slug.
        const singleFileName = mcpServerFileSlug(normalized.name);
        actualName = singleFileName;
        located.replace(nextEntry);
        const serialized = JSONC.stringify(located.root, null, 2) + "\n";
        if (singleFileName !== options.id) {
          const dirUri = sourceFile.slice(0, sourceFile.lastIndexOf("/"));
          newSourceFile = joinPathsToUri(dirUri, `${singleFileName}.json`);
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
            nextRecord[key === oldServerKey ? actualName : key] =
              key === oldServerKey ? nextEntry : record[key];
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
  }
  walkDirCache.invalidate();

  const renamedOptions = optionsFromInput(
    options,
    withSecrets,
    actualName,
    newSourceFile,
    plugin ? nextPluginWorkingDirectory : undefined,
  );
  const fingerprintChanged =
    mcpServerFingerprint(options) !== mcpServerFingerprint(renamedOptions);
  const isRenamed = renamedOptions.id !== options.id;
  let trustPreserved: boolean | undefined;
  if (isRenamed) {
    trustPreserved = renameMcpTrustIdentity(
      options.id,
      sourceFile,
      renamedOptions,
      stores?.trustStorePath,
    ).trustPreserved;
    renameDisabledMcpServer(
      options.id,
      renamedOptions.id,
      stores?.disabledStorePath,
    );
    await disconnectConnection(id);
  }
  const workspaceDirs = await ide.getWorkspaceDirs();
  const requiresReconsent =
    isWorkspaceMcpServer(renamedOptions, workspaceDirs) &&
    getMcpTrustState(renamedOptions, workspaceDirs, stores?.trustStorePath) ===
      "untrusted";
  return {
    renamed: isRenamed
      ? { oldName: options.name, newName: renamedOptions.name, toolNames }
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
    const located = locateJsonEntry(
      content,
      options.agentPlugin?.serverKey ?? options.name,
      sourceFile,
    );
    if (options.agentPlugin) {
      located.remove();
      const remainingServers =
        located.root.mcpServers && typeof located.root.mcpServers === "object"
          ? Object.keys(located.root.mcpServers as Record<string, unknown>)
          : [];
      if (remainingServers.length === 0) {
        const pluginRootUri = sourceFile.slice(0, sourceFile.lastIndexOf("/"));
        const manifestUri = joinPathsToUri(pluginRootUri, "plugin.json");
        let managerOwned = false;
        if (await ide.fileExists(manifestUri)) {
          try {
            managerOwned = isAkhoManagedAgentPluginManifest(
              JSON.parse(await ide.readFile(manifestUri)),
            );
          } catch {
            // An unreadable or malformed manifest is never assumed to be ours.
          }
        }
        if (managerOwned) {
          await removeAgentPluginPackageFiles(ide, pluginRootUri);
        } else {
          // Third-party packages retain their manifest and Skills. Removing
          // an MCP component must not delete user-authored plugin content.
          await ide.writeFile(
            sourceFile,
            JSONC.stringify(located.root, null, 2) + "\n",
          );
        }
      } else {
        await ide.writeFile(
          sourceFile,
          JSONC.stringify(located.root, null, 2) + "\n",
        );
      }
    } else if (located.entry === located.root) {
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
