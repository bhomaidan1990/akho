import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { FileType, IDE, InternalMcpOptions } from "../..";
import type { ConfigValidationError } from "../../config/yaml-schema";
import type { McpServerInput } from "@continuedev/shared/context/mcp/mcpServerInput";
import {
  dedupeMcpAuth,
  isSecretRef,
  normalizeMcpServerInput,
} from "@continuedev/shared/context/mcp/mcpServerInput";
import { joinPathsToUri } from "@continuedev/shared/util/uri";
import { resolveMcpSessionRecoverySetting } from "@continuedev/shared/context/mcp/mcpSessionRecovery";
import { getContinueGlobalPath } from "../../util/paths";
import { localPathToUri } from "../../util/pathToUri";
import type { RequestOptions } from "../../config/yaml-schema";

export const AGENT_PLUGIN_MANIFEST_SCHEMA =
  "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json";
export const AGENT_PLUGIN_MCP_SCHEMA =
  "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json";
const AKHO_EXTENSION = "com.akho.desktop";
const DIRECTORY = 2;
const SYMBOLIC_LINK = 64;
const SECRET_REFERENCE = /\$\{\{\s*secrets\.[^}\s]+\s*\}\}/;
const SENSITIVE_NAME =
  /(authorization|auth|bearer|jwt|cookie|password|passwd|secret|token|api[-_]?key|credential|private[-_]?key|access[-_]?key|client[-_]?secret|(?:^|[-_])key|dsn|connection[-_]?string|(?:database|db)[-_]?(?:url|uri|dsn|password))/i;

type RecordValue = Record<string, unknown>;
type PluginManifest = {
  $schema: string;
  name: string;
  displayName?: string;
  version?: string;
  description?: string;
  author?: { name?: string; email?: string; url?: string };
  homepage?: string;
  repository?: string;
  license?: string;
  privacyPolicyUrl?: string;
  termsOfServiceUrl?: string;
  keywords?: string[];
  extensions?: RecordValue;
};

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every((item) => typeof item === "string")
  );
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function packagePath(root: string, value: string): string {
  const resolvedRoot = fs.realpathSync(root);
  const target = fs.realpathSync(path.resolve(resolvedRoot, value.slice(2)));
  if (!isWithin(resolvedRoot, target)) {
    throw new Error("Package path escapes the plugin root");
  }
  return target;
}

function validatePluginPath(root: string, value: string, label: string): void {
  if (
    !value.startsWith("./") ||
    value.includes("\\") ||
    value.includes("\0") ||
    value.split("/").includes("..")
  ) {
    throw new Error(`${label} must be a contained plugin-relative path`);
  }
  packagePath(root, value);
}

function validNamespace(value: string): boolean {
  const segments = value.split(".");
  return (
    segments.length >= 2 &&
    segments.every((segment) =>
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(segment),
    )
  );
}

function validateExtensions(value: unknown): value is RecordValue {
  return (
    value === undefined ||
    (isRecord(value) &&
      Object.entries(value).every(
        ([namespace, extension]) =>
          validNamespace(namespace) && isRecord(extension),
      ))
  );
}

export function validateManifest(value: unknown): {
  manifest?: PluginManifest;
  errors: string[];
  warnings: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isRecord(value))
    return { errors: ["plugin.json must contain a JSON object"], warnings };
  const allowed = new Set([
    "$schema",
    "name",
    "displayName",
    "version",
    "description",
    "author",
    "homepage",
    "repository",
    "license",
    "privacyPolicyUrl",
    "termsOfServiceUrl",
    "keywords",
    "extensions",
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key))
      warnings.push(`Ignored non-standard plugin.json field: ${key}`);
  }
  if (value.$schema !== AGENT_PLUGIN_MANIFEST_SCHEMA)
    errors.push("plugin.json must target Agent Plugins 1.1.0");
  if (
    typeof value.name !== "string" ||
    !/^(?=.{1,64}$)(?!.*--)(?!.*\.\.)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(
      value.name,
    )
  ) {
    errors.push(
      "plugin.json name must be 1-64 lowercase letters, digits, dots or hyphens, with no repeated separators",
    );
  }
  for (const key of [
    "displayName",
    "version",
    "description",
    "homepage",
    "repository",
    "license",
    "privacyPolicyUrl",
    "termsOfServiceUrl",
  ]) {
    if (value[key] !== undefined && typeof value[key] !== "string")
      errors.push(`plugin.json ${key} must be a string`);
  }
  if (value.author !== undefined) {
    if (
      !isRecord(value.author) ||
      Object.keys(value.author).some(
        (key) => !["name", "email", "url"].includes(key),
      ) ||
      Object.values(value.author).some((field) => typeof field !== "string")
    ) {
      errors.push(
        "plugin.json author may contain only string name, email and url fields",
      );
    }
  }
  if (
    value.keywords !== undefined &&
    (!Array.isArray(value.keywords) ||
      value.keywords.some((item) => typeof item !== "string"))
  ) {
    errors.push("plugin.json keywords must be an array of strings");
  }
  if (!validateExtensions(value.extensions))
    errors.push("plugin.json extensions must use reverse-domain namespaces");
  return errors.length
    ? { errors, warnings }
    : { manifest: value as unknown as PluginManifest, errors, warnings };
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127\./.test(host);
}

export function validateServer(
  value: unknown,
  root: string,
): { server?: RecordValue; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(value)) return { errors: ["server entry must be an object"] };
  const type = value.type;
  const stdio = type === "stdio";
  const http = type === "streamable-http" || type === "sse";
  if (!stdio && !http)
    return { errors: ["unsupported Agent Plugins MCP transport"] };
  const allowed = stdio
    ? ["type", "command", "args", "env", "cwd", "extensions"]
    : ["type", "url", "headers", "extensions"];
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    errors.push("server entry contains fields not allowed by its transport");
  if (!validateExtensions(value.extensions))
    errors.push("server extensions must use reverse-domain namespaces");
  if (stdio) {
    if (
      typeof value.command !== "string" ||
      !value.command.trim() ||
      /\s/.test(value.command) ||
      value.command.includes("${")
    ) {
      errors.push(
        "stdio command must be one executable token without placeholders",
      );
    } else if (value.command.startsWith("./")) {
      try {
        validatePluginPath(root, value.command, "stdio command");
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    } else if (value.command.includes("/") || value.command.includes("\\")) {
      errors.push(
        "stdio command must be a bare executable or a contained ./ path",
      );
    }
    if (
      value.args !== undefined &&
      (!Array.isArray(value.args) ||
        value.args.some((item) => typeof item !== "string"))
    ) {
      errors.push("stdio args must be an array of strings");
    } else if (Array.isArray(value.args)) {
      try {
        assertNoPlaintextCredentialArgs(value.args as string[]);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (value.env !== undefined && !isStringRecord(value.env))
      errors.push("stdio env must be an object of strings");
    if (
      isStringRecord(value.env) &&
      Object.keys(value.env).some((key) =>
        ["PLUGIN_ROOT", "PLUGIN_DATA"].includes(key.toUpperCase()),
      )
    ) {
      errors.push(
        "stdio env cannot override reserved PLUGIN_ROOT or PLUGIN_DATA variables",
      );
    }
    if (
      isStringRecord(value.env) &&
      Object.entries(value.env).some(
        ([key, item]) =>
          SECRET_REFERENCE.test(item) || SENSITIVE_NAME.test(key),
      )
    ) {
      errors.push(
        "portable stdio env cannot contain credentials; use the Akho secret store",
      );
    }
    if (value.cwd !== undefined) {
      if (typeof value.cwd !== "string") {
        errors.push("stdio cwd must be a string");
      } else if (value.cwd.startsWith("./")) {
        try {
          validatePluginPath(root, value.cwd, "stdio cwd");
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
      } else if (
        value.cwd === "${PLUGIN_ROOT}" ||
        value.cwd.startsWith("${PLUGIN_ROOT}/")
      ) {
        const suffix = value.cwd.slice("${PLUGIN_ROOT}".length);
        if (suffix.split("/").includes(".."))
          errors.push("stdio cwd escapes PLUGIN_ROOT");
        else if (suffix) {
          try {
            packagePath(root, `.${suffix}`);
          } catch (error) {
            errors.push(error instanceof Error ? error.message : String(error));
          }
        }
      } else if (
        value.cwd === "${PLUGIN_DATA}" ||
        value.cwd.startsWith("${PLUGIN_DATA}/")
      ) {
        if (value.cwd.split("/").includes(".."))
          errors.push("stdio cwd escapes PLUGIN_DATA");
      } else {
        errors.push("stdio cwd must use ./, PLUGIN_ROOT or PLUGIN_DATA");
      }
    }
  } else {
    if (typeof value.url !== "string") {
      errors.push("HTTP MCP server url must be a string");
    } else {
      try {
        const url = new URL(value.url);
        if (
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.hash
        ) {
          errors.push(
            "HTTP MCP server url must be an absolute HTTP(S) URL without user information or a fragment",
          );
        } else if (url.protocol === "http:" && !isLoopback(url.hostname)) {
          errors.push("non-loopback MCP HTTP endpoints must use HTTPS");
        } else if (
          [...url.searchParams.keys()].some(
            (key) => SENSITIVE_NAME.test(key) && url.searchParams.get(key),
          )
        ) {
          errors.push(
            "portable MCP URLs cannot contain credential query parameters",
          );
        }
      } catch {
        errors.push("HTTP MCP server url must be an absolute HTTP(S) URL");
      }
    }
    if (value.headers !== undefined && !isStringRecord(value.headers))
      errors.push("HTTP MCP headers must be an object of strings");
    if (
      isStringRecord(value.headers) &&
      Object.entries(value.headers).some(
        ([key, item]) =>
          !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || /[\r\n]/.test(item),
      )
    ) {
      errors.push("HTTP MCP headers contain an invalid header name or value");
    }
    if (
      isStringRecord(value.headers) &&
      Object.entries(value.headers).some(
        ([key, item]) =>
          SENSITIVE_NAME.test(key) ||
          SECRET_REFERENCE.test(item) ||
          /[\r\n]/.test(key + item),
      )
    ) {
      errors.push(
        "portable MCP headers cannot contain credentials or invalid header fields",
      );
    }
    if (isStringRecord(value.headers)) {
      const names = Object.keys(value.headers).map((key) => key.toLowerCase());
      if (new Set(names).size !== names.length)
        errors.push("HTTP MCP headers contain duplicate names");
    }
  }
  return errors.length ? { errors } : { server: value, errors };
}

export function validateAkhoExtension(value: unknown): {
  extension?: RecordValue;
  errors: string[];
} {
  if (value === undefined) return { extension: {}, errors: [] };
  if (!isRecord(value))
    return { errors: ["com.akho.desktop extension must be an object"] };
  const allowed = new Set([
    "secretEnv",
    "secretHeaders",
    "secretUrl",
    "workingDirectory",
    "localCommand",
    "sessionRecovery",
    "timeout",
    "apiKey",
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    return {
      errors: ["com.akho.desktop extension contains an unsupported field"],
    };
  }
  for (const key of ["secretEnv", "secretHeaders"]) {
    if (
      value[key] !== undefined &&
      (!isStringRecord(value[key]) ||
        Object.values(value[key] as Record<string, string>).some(
          (item) => !SECRET_REFERENCE.test(item) || /[\r\n]/.test(item),
        ))
    ) {
      return {
        errors: [`com.akho.desktop ${key} values must be secret references`],
      };
    }
  }
  if (
    isStringRecord(value.secretEnv) &&
    Object.keys(value.secretEnv).some((key) =>
      ["PLUGIN_ROOT", "PLUGIN_DATA"].includes(key.toUpperCase()),
    )
  ) {
    return {
      errors: [
        "com.akho.desktop secretEnv cannot override PLUGIN_ROOT or PLUGIN_DATA",
      ],
    };
  }
  if (
    isStringRecord(value.secretHeaders) &&
    Object.keys(value.secretHeaders).some(
      (key) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key),
    )
  ) {
    return {
      errors: [
        "com.akho.desktop secretHeaders contains an invalid header name",
      ],
    };
  }
  if (
    value.apiKey !== undefined &&
    (typeof value.apiKey !== "string" || !isSecretRef(value.apiKey))
  ) {
    return { errors: ["com.akho.desktop apiKey must be a secret reference"] };
  }
  if (
    value.sessionRecovery !== undefined &&
    resolveMcpSessionRecoverySetting(value.sessionRecovery).kind === "invalid"
  ) {
    return { errors: ["com.akho.desktop sessionRecovery is invalid"] };
  }
  if (value.secretUrl !== undefined) {
    if (
      typeof value.secretUrl !== "string" ||
      !SECRET_REFERENCE.test(value.secretUrl)
    ) {
      return {
        errors: ["com.akho.desktop secretUrl must contain a secret reference"],
      };
    }
    try {
      const rawUrl = new URL(value.secretUrl);
      const url = new URL(
        value.secretUrl.replace(/\$\{\{\s*secrets\.[^}\s]+\s*\}\}/g, "secret"),
      );
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.hash ||
        (url.protocol === "http:" && !isLoopback(url.hostname)) ||
        [...rawUrl.searchParams.entries()].some(
          ([key, item]) => SENSITIVE_NAME.test(key) && !isSecretRef(item),
        )
      ) {
        return {
          errors: [
            "com.akho.desktop secretUrl must be an allowed HTTP(S) URL with credential values referenced from the secret store",
          ],
        };
      }
    } catch {
      return { errors: ["com.akho.desktop secretUrl must be an HTTP(S) URL"] };
    }
  }
  if (
    value.workingDirectory !== undefined &&
    (typeof value.workingDirectory !== "string" ||
      !value.workingDirectory.trim())
  ) {
    return {
      errors: ["com.akho.desktop workingDirectory must be a non-empty path"],
    };
  }
  if (
    value.localCommand !== undefined &&
    (typeof value.localCommand !== "string" ||
      !value.localCommand.trim() ||
      /[\0\r\n]/.test(value.localCommand))
  ) {
    return {
      errors: ["com.akho.desktop localCommand must be a non-empty command"],
    };
  }
  if (
    value.timeout !== undefined &&
    (typeof value.timeout !== "number" ||
      !Number.isFinite(value.timeout) ||
      value.timeout <= 0)
  ) {
    return { errors: ["com.akho.desktop timeout must be a positive number"] };
  }
  return { extension: value, errors: [] };
}

export function agentPluginServerId(
  pluginName: string,
  serverName: string,
): string {
  let normalizedServerName: string | undefined;
  try {
    normalizedServerName = pluginNameFromServerName(serverName);
  } catch {
    // Third-party server keys need not follow plugin-name constraints.
  }
  return normalizedServerName === pluginName
    ? serverName
    : `agent-plugin:${pluginName}/${serverName}`;
}

export function agentPluginServerDisplayName(
  pluginName: string,
  serverName: string,
): string {
  return agentPluginServerId(pluginName, serverName) === serverName
    ? serverName
    : `${pluginName}.${serverName}`;
}

export function getAgentPluginInstanceId(
  pluginRoot: string,
  scope: "workspace" | "user",
): string {
  return createHash("sha256")
    .update(scope)
    .update("\0")
    .update(path.resolve(pluginRoot))
    .digest("hex");
}

export function isAkhoManagedAgentPluginManifest(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.extensions)) return false;
  const extension = value.extensions[AKHO_EXTENSION];
  return isRecord(extension) && extension.managedBy === "mcp-manager";
}

export async function loadAgentPluginMcpServers(
  ide: IDE,
  globalRequestOptions?: RequestOptions,
  includeGlobal = true,
): Promise<{
  mcpServers: InternalMcpOptions[];
  errors: ConfigValidationError[];
}> {
  const errors: ConfigValidationError[] = [];
  const workspaceDirs = await ide.getWorkspaceDirs();
  const pluginDirs: { uri: string; scope: "workspace" | "user" }[] =
    workspaceDirs.map((dir) => ({
      uri: joinPathsToUri(dir, ".continue", "plugins"),
      scope: "workspace",
    }));
  if (includeGlobal) {
    pluginDirs.push({
      uri: localPathToUri(path.join(getContinueGlobalPath(), "plugins")),
      scope: "user",
    });
  }
  const mcpServers: InternalMcpOptions[] = [];
  const seenServerIds = new Set<string>();
  for (const { uri: pluginsDir, scope } of pluginDirs) {
    if (!(await ide.fileExists(pluginsDir))) continue;
    let entries: [string, FileType][];
    try {
      entries = await ide.listDir(pluginsDir);
    } catch (error) {
      errors.push({
        fatal: false,
        message: `Failed to list Agent Plugins in ${pluginsDir}: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    for (const [folder, fileType] of entries.sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (!(Number(fileType) & DIRECTORY) || Number(fileType) & SYMBOLIC_LINK)
        continue;
      const pluginRoot = joinPathsToUri(pluginsDir, folder);
      let rootEntries: [string, FileType][];
      try {
        rootEntries = await ide.listDir(pluginRoot);
      } catch {
        continue;
      }
      const manifestEntry = rootEntries.find(
        ([name]) => name === "plugin.json",
      );
      if (!manifestEntry) continue;
      const mcpEntry = rootEntries.find(([name]) => name === "mcp.json");
      if ((Number(manifestEntry[1]) & (DIRECTORY | SYMBOLIC_LINK)) !== 0) {
        errors.push({
          fatal: false,
          message: `Agent Plugin manifest is not a regular file: ${pluginRoot}/plugin.json`,
        });
        continue;
      }
      let manifest: PluginManifest;
      try {
        const parsed = validateManifest(
          JSON.parse(
            await ide.readFile(joinPathsToUri(pluginRoot, "plugin.json")),
          ),
        );
        errors.push(
          ...parsed.warnings.map((message) => ({
            fatal: false,
            message,
            uri: joinPathsToUri(pluginRoot, "plugin.json"),
          })),
        );
        if (!parsed.manifest) throw new Error(parsed.errors.join("; "));
        manifest = parsed.manifest;
      } catch (error) {
        errors.push({
          fatal: false,
          message: `Invalid Agent Plugin manifest at ${pluginRoot}: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }
      if (!mcpEntry) continue;
      if ((Number(mcpEntry[1]) & (DIRECTORY | SYMBOLIC_LINK)) !== 0) {
        errors.push({
          fatal: false,
          message: `Agent Plugin mcp.json is not a regular file: ${pluginRoot}/mcp.json`,
        });
        continue;
      }
      const mcpUri = joinPathsToUri(pluginRoot, "mcp.json");
      let config: unknown;
      try {
        config = JSON.parse(await ide.readFile(mcpUri));
      } catch (error) {
        errors.push({
          fatal: false,
          message: `Invalid Agent Plugin MCP JSON at ${mcpUri}: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }
      if (
        !isRecord(config) ||
        config.$schema !== AGENT_PLUGIN_MCP_SCHEMA ||
        !isRecord(config.mcpServers) ||
        Object.keys(config).some(
          (key) => !["$schema", "mcpServers"].includes(key),
        )
      ) {
        errors.push({
          fatal: false,
          message: `Agent Plugin MCP config must use the 1.1.0 schema and contain only $schema and mcpServers: ${mcpUri}`,
        });
        continue;
      }
      const rootPath = (() => {
        try {
          return fs.realpathSync(fileURLToPath(pluginRoot));
        } catch {
          return undefined;
        }
      })();
      for (const [serverName, rawServer] of Object.entries(config.mcpServers)) {
        if (
          !serverName.trim() ||
          serverName.length > 256 ||
          /[\u0000-\u001f\u007f]/.test(serverName)
        ) {
          errors.push({
            fatal: false,
            message: `Skipped Agent Plugin MCP server in ${manifest.name}: invalid server key`,
            uri: mcpUri,
          });
          continue;
        }
        const validated = validateServer(rawServer, rootPath ?? "");
        if (!validated.server) {
          errors.push({
            fatal: false,
            message: `Skipped Agent Plugin MCP server ${manifest.name}/${serverName}: ${validated.errors.join("; ")}`,
            uri: mcpUri,
          });
          continue;
        }
        const server = validated.server;
        const extensions = isRecord(server.extensions) ? server.extensions : {};
        const extensionResult = validateAkhoExtension(
          extensions[AKHO_EXTENSION],
        );
        if (!extensionResult.extension) {
          errors.push({
            fatal: false,
            message: `Skipped Agent Plugin MCP server ${manifest.name}/${serverName}: ${extensionResult.errors.join("; ")}`,
            uri: mcpUri,
          });
          continue;
        }
        const extension = extensionResult.extension;
        const serverId = agentPluginServerId(manifest.name, serverName);
        if (seenServerIds.has(serverId)) {
          errors.push({
            fatal: false,
            message: `Duplicate Agent Plugin MCP server ${manifest.name}/${serverName} at ${mcpUri} ignored; an earlier plugin package has precedence`,
            uri: mcpUri,
          });
          continue;
        }
        seenServerIds.add(serverId);
        const pluginRuntime = {
          root: rootPath ?? "",
          instanceId: rootPath ? getAgentPluginInstanceId(rootPath, scope) : "",
          scope,
          pluginName: manifest.name,
          serverKey: serverName,
          workingDirectory:
            typeof extension.workingDirectory === "string"
              ? extension.workingDirectory
              : undefined,
        };
        if (server.type === "stdio") {
          if (!rootPath) {
            errors.push({
              fatal: false,
              message: `Skipped Agent Plugin stdio server ${manifest.name}/${serverName}: plugin root must be a local filesystem path`,
              uri: mcpUri,
            });
            continue;
          }
          mcpServers.push({
            id: serverId,
            name: agentPluginServerDisplayName(manifest.name, serverName),
            sourceFile: mcpUri,
            type: "stdio",
            command:
              typeof extension.localCommand === "string"
                ? extension.localCommand
                : (server.command as string),
            args: server.args as string[] | undefined,
            env: {
              ...(server.env as Record<string, string> | undefined),
              ...(extension.secretEnv as Record<string, string> | undefined),
            },
            cwd: server.cwd as string | undefined,
            agentPlugin: pluginRuntime,
            sessionRecovery:
              extension.sessionRecovery as InternalMcpOptions["sessionRecovery"],
            timeout: extension.timeout as number | undefined,
          });
        } else {
          const headers = {
            ...(server.headers as Record<string, string> | undefined),
            ...(extension.secretHeaders as Record<string, string> | undefined),
          };
          mcpServers.push({
            id: serverId,
            name: agentPluginServerDisplayName(manifest.name, serverName),
            sourceFile: mcpUri,
            type: server.type as "streamable-http" | "sse",
            url:
              (extension.secretUrl as string | undefined) ??
              (server.url as string),
            apiKey: extension.apiKey as string | undefined,
            requestOptions: {
              ...globalRequestOptions,
              ...(Object.keys(headers).length
                ? {
                    headers: {
                      ...(globalRequestOptions?.headers ?? {}),
                      ...headers,
                    },
                  }
                : {}),
            },
            agentPlugin: pluginRuntime,
            sessionRecovery:
              extension.sessionRecovery as InternalMcpOptions["sessionRecovery"],
            timeout: extension.timeout as number | undefined,
          });
        }
      }
    }
  }
  return { mcpServers, errors };
}

function pluginNameFromServerName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/\.\.+/g, ".")
    .replace(/^[.-]+|[.-]+$/g, "");
  if (
    !slug ||
    slug.length > 64 ||
    !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(slug)
  ) {
    throw new Error(
      `Cannot derive a valid Agent Plugin name from MCP server "${name}"`,
    );
  }
  return slug;
}

function secretOnly(value: string, label: string): void {
  if (
    !isSecretRef(value) &&
    !/^(?:Bearer|Basic|Token)\s+\$\{\{\s*secrets\.[^}\s]+\s*\}\}$/.test(value)
  ) {
    throw new Error(
      `${label} must use a secret reference; plaintext credentials cannot be written to plugin packages`,
    );
  }
}

function portableUrl(value: string): { url: string; secretUrl?: string } {
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new Error(
      "Agent Plugin MCP URLs must be absolute HTTP(S) URLs without credentials or fragments",
    );
  }
  if (url.protocol === "http:" && !isLoopback(url.hostname)) {
    throw new Error("Non-loopback Agent Plugin MCP URLs must use HTTPS");
  }
  let secretUrl: string | undefined;
  for (const [key, item] of [...url.searchParams.entries()]) {
    if (SENSITIVE_NAME.test(key)) {
      secretOnly(item, `URL parameter ${key}`);
      secretUrl = value;
      url.searchParams.delete(key);
    }
  }
  if (url.username || url.password)
    throw new Error(
      "Plugin URLs cannot contain credentials in user information",
    );
  url.hash = "";
  return { url: url.toString(), secretUrl };
}

function assertNoPlaintextCredentialArgs(args: string[]): void {
  const requireSecretReference = (value: string, label: string) => {
    if (!isSecretRef(value)) {
      throw new Error(
        `${label} contains a plaintext credential; use a secret reference instead`,
      );
    }
  };
  const validateHeader = (value: string | undefined, label: string) => {
    if (!value) return;
    const separator = value.indexOf(":");
    if (separator <= 0) return;
    const headerName = value.slice(0, separator).trim();
    if (SENSITIVE_NAME.test(headerName)) {
      requireSecretReference(value.slice(separator + 1).trim(), label);
    }
  };

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const separator = argument.indexOf("=");
    if (separator > 0) {
      const key = argument.slice(0, separator).replace(/^-+/, "");
      const value = argument.slice(separator + 1);
      if (SENSITIVE_NAME.test(key)) {
        requireSecretReference(value, `Argument ${key}`);
      } else if (/^(?:header|H)$/i.test(key)) {
        validateHeader(value, `Argument ${key}`);
      }
      continue;
    }

    const flag = argument.replace(/^-+/, "");
    const value = args[index + 1];
    if (/^(?:header|H)$/i.test(flag)) {
      validateHeader(value, `Argument ${argument}`);
    } else if (
      SENSITIVE_NAME.test(flag) &&
      argument.startsWith("-") &&
      value !== undefined
    ) {
      requireSecretReference(value, `Argument ${argument}`);
    }
  }
}

export function createAgentPluginServerConfig(
  input: McpServerInput,
  options: { workingDirectory?: string; timeout?: number } = {},
): RecordValue {
  const normalized = dedupeMcpAuth(normalizeMcpServerInput(input));
  const extension: RecordValue = {};
  const config: RecordValue = {
    type: normalized.command
      ? "stdio"
      : normalized.type === "sse"
        ? "sse"
        : "streamable-http",
  };
  if (normalized.command) {
    if (
      !normalized.command.startsWith("./") &&
      (normalized.command.includes("/") || normalized.command.includes("\\"))
    ) {
      const portableCommand = normalized.command
        .split(/[\\/]/)
        .filter(Boolean)
        .pop();
      if (!portableCommand || /\s/.test(portableCommand)) {
        throw new Error(
          "Agent Plugin commands must be bare executable names or ./ package-relative paths",
        );
      }
      extension.localCommand = normalized.command;
      config.command = portableCommand;
    } else {
      config.command = normalized.command;
    }
    if (normalized.args?.length) {
      assertNoPlaintextCredentialArgs(normalized.args);
      config.args = normalized.args;
    }
    const env: Record<string, string> = {};
    const secretEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(normalized.env ?? {})) {
      if (["PLUGIN_ROOT", "PLUGIN_DATA"].includes(key.toUpperCase())) {
        throw new Error(
          `Environment variable ${key} is reserved by Agent Plugins`,
        );
      }
      if (SECRET_REFERENCE.test(value)) secretEnv[key] = value;
      else if (SENSITIVE_NAME.test(key))
        secretOnly(value, `Environment variable ${key}`);
      else env[key] = value;
    }
    if (Object.keys(env).length) config.env = env;
    if (Object.keys(secretEnv).length) extension.secretEnv = secretEnv;
    if (
      normalized.cwd &&
      (normalized.cwd.startsWith("./") ||
        normalized.cwd === "${PLUGIN_ROOT}" ||
        normalized.cwd.startsWith("${PLUGIN_ROOT}/") ||
        normalized.cwd === "${PLUGIN_DATA}" ||
        normalized.cwd.startsWith("${PLUGIN_DATA}/"))
    )
      config.cwd = normalized.cwd;
    else if (normalized.cwd) extension.workingDirectory = normalized.cwd;
  } else {
    const { url, secretUrl } = portableUrl(normalized.url!);
    config.url = url;
    if (secretUrl) extension.secretUrl = secretUrl;
    const headers: Record<string, string> = {};
    const secretHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(normalized.headers ?? {})) {
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || /[\r\n]/.test(value)) {
        throw new Error(`Invalid HTTP header: ${key}`);
      }
      if (SECRET_REFERENCE.test(value) || /\$\{\{\s*secrets\./.test(value)) {
        secretOnly(value, `HTTP header ${key}`);
        secretHeaders[key] = value;
      } else if (SENSITIVE_NAME.test(key)) {
        secretOnly(value, `HTTP header ${key}`);
        secretHeaders[key] = value;
      } else headers[key] = value;
    }
    if (normalized.apiKey) {
      secretOnly(normalized.apiKey, "MCP API key");
      extension.apiKey = normalized.apiKey;
    }
    const headerNames = Object.keys(headers)
      .concat(Object.keys(secretHeaders))
      .map((key) => key.toLowerCase());
    if (new Set(headerNames).size !== headerNames.length) {
      throw new Error(
        "Agent Plugin MCP headers must have unique case-insensitive names",
      );
    }
    if (Object.keys(headers).length) config.headers = headers;
    if (Object.keys(secretHeaders).length)
      extension.secretHeaders = secretHeaders;
  }
  if (normalized.sessionRecovery !== undefined)
    extension.sessionRecovery = normalized.sessionRecovery;
  if (options.timeout !== undefined) extension.timeout = options.timeout;
  if (options.workingDirectory && !config.cwd && !extension.workingDirectory)
    extension.workingDirectory = options.workingDirectory;
  if (Object.keys(extension).length)
    config.extensions = { [AKHO_EXTENSION]: extension };
  return config;
}

export function createAgentPluginPackage(
  input: McpServerInput,
  options: { workingDirectory?: string } = {},
): {
  pluginName: string;
  serverId: string;
  pluginJson: string;
  mcpJson: string;
} {
  const normalized = dedupeMcpAuth(normalizeMcpServerInput(input));
  const pluginName = pluginNameFromServerName(normalized.name);
  const config = createAgentPluginServerConfig(normalized, options);
  const plugin: PluginManifest = {
    $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
    name: pluginName,
    displayName: normalized.name,
    version: "1.0.0",
    extensions: {
      [AKHO_EXTENSION]: { managedBy: "mcp-manager" },
    },
  };
  return {
    pluginName,
    serverId: agentPluginServerId(pluginName, normalized.name),
    pluginJson: JSON.stringify(plugin, null, 2) + "\n",
    mcpJson:
      JSON.stringify(
        {
          $schema: AGENT_PLUGIN_MCP_SCHEMA,
          mcpServers: { [normalized.name]: config },
        },
        null,
        2,
      ) + "\n",
  };
}
