import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { redactMcpSecrets } from "./mcpFingerprint";
import { recordFailure } from "../../diagnostics/failureLedger";
import { describeError } from "@continuedev/shared/util/errorReport";
import {
  CallToolResultSchema,
  ErrorCode,
  ListToolsResultSchema,
  McpError,
  ResourceUpdatedNotificationSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { JsonSchemaValidator } from "@modelcontextprotocol/sdk/validation";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  realpathSync,
  statSync,
} from "fs";
import { delimiter, isAbsolute, join, relative, resolve } from "path";
import { homedir } from "os";
import { fileURLToPath } from "url";

import {
  decodeSecretLocation,
  getTemplateVariables,
} from "../../config/yaml-schema";
import {
  SSEClientTransport,
  SseError,
} from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { WebSocketClientTransport } from "@modelcontextprotocol/sdk/client/websocket.js";
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { Agent as HttpsAgent } from "https";
import {
  IDE,
  InternalMcpOptions,
  InternalSseMcpOptions,
  InternalStdioMcpOptions,
  InternalStreamableHttpMcpOptions,
  InternalWebsocketMcpOptions,
  MCPConnectionStatus,
  MCPPrompt,
  MCPResource,
  MCPResourceTemplate,
  MCPServerStatus,
  MCPTool,
} from "../..";
import { resolveRelativePathInDir } from "@continuedev/shared/util/ideUtils";
import {
  GITHUB_MCP_SECRET_NAME,
  mcpPresetToolPolicy,
  type McpPresetToolPolicy,
} from "@continuedev/shared/context/mcp/mcpPresets";
import { getEnvPathFromUserShell } from "../../util/shellPath";
import { getContinueGlobalPath } from "../../util/paths";
import { maskMcpSessionRecoveryForDisplay } from "@continuedev/shared/context/mcp/mcpSessionRecovery";
import { getOauthToken } from "./MCPOauth";
import {
  MCP_ADVERTISED_CLIENT_CAPABILITIES,
  MCP_CLIENT_INFO,
  McpCallToolOptions,
  McpListChangeKind,
  McpPromptResult,
  McpReadResourceResult,
  McpServerAdapter,
  McpServerInfo,
  McpToolCallResult,
} from "./mcpAdapter";
import { collectMcpPages } from "./mcpPagination";
import { sanitizeChromeDevToolsToolResult } from "./chromeDevToolsPolicy";
import {
  adaptCodeReviewGraphPrompt,
  sanitizeCodeReviewGraphToolResult,
  scrubWithheldToolNames,
} from "./codeReviewGraphCompat";
import {
  mcpSecretLookup,
  resolveMcpSecretRecord,
  resolveMcpSecretRefs,
  resolveMcpUrlSecrets,
} from "./resolveMcpSecrets";

const DEFAULT_MCP_TIMEOUT = 20_000; // 20 seconds

export function resolveMcpCommand(
  command: string,
  pathEnv: string | undefined,
  home: string = homedir(),
): string {
  // Preserve explicit paths and let the process launcher report a missing
  // executable when it is not present in either search location.
  if (!command || command.includes("/") || command.includes("\\")) {
    return command;
  }
  if (process.platform === "win32") {
    // Leave PATHEXT and native executable lookup to Windows. The transport
    // setup below separately wraps known .cmd/.bat tools with cmd.exe.
    return command;
  }
  const directories = [
    ...(pathEnv ? pathEnv.split(delimiter).filter(Boolean) : []),
    join(home, ".local", "bin"),
  ];
  for (const directory of directories) {
    const candidate = join(directory, command);
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Continue through PATH and the conventional per-user bin directory.
    }
  }
  return command;
}

function isWithin(root: string, target: string): boolean {
  const relativePath = relative(root, target);
  return (
    relativePath === "" ||
    (!relativePath.startsWith("..") && !isAbsolute(relativePath))
  );
}

function resolvePluginPackagePath(root: string, value: string): string {
  const resolvedRoot = realpathSync(root);
  const target = realpathSync(resolve(resolvedRoot, value.slice(2)));
  const relativePath = relative(resolvedRoot, target);
  if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
    throw new Error("Agent Plugin path escapes its package root");
  }
  return target;
}

function resolvePluginWorkingDirectory(
  root: string,
  data: string,
  configured?: string,
): string {
  const rootPath = realpathSync(root);
  const dataPath = realpathSync(data);
  let target: string;
  let boundary: string;
  if (!configured || configured === "${PLUGIN_ROOT}") {
    target = rootPath;
    boundary = rootPath;
  } else if (configured === "${PLUGIN_DATA}") {
    target = dataPath;
    boundary = dataPath;
  } else if (configured.startsWith("${PLUGIN_ROOT}/")) {
    target = resolvePluginPackagePath(
      rootPath,
      `./${configured.slice("${PLUGIN_ROOT}/".length)}`,
    );
    boundary = rootPath;
  } else if (configured.startsWith("${PLUGIN_DATA}/")) {
    const candidate = resolve(
      dataPath,
      configured.slice("${PLUGIN_DATA}/".length),
    );
    if (!isWithin(dataPath, candidate)) {
      throw new Error("Agent Plugin working directory escapes PLUGIN_DATA");
    }
    let existingAncestor = candidate;
    while (!existsSync(existingAncestor) && existingAncestor !== dataPath) {
      existingAncestor = resolve(existingAncestor, "..");
    }
    if (!isWithin(dataPath, realpathSync(existingAncestor))) {
      throw new Error(
        "Agent Plugin working directory traverses a symlink outside PLUGIN_DATA",
      );
    }
    mkdirSync(candidate, { recursive: true, mode: 0o700 });
    target = realpathSync(candidate);
    boundary = dataPath;
  } else if (configured.startsWith("./")) {
    target = resolvePluginPackagePath(rootPath, configured);
    boundary = rootPath;
  } else {
    throw new Error("Invalid Agent Plugin working directory");
  }
  const relativePath = relative(boundary, target);
  if (
    relativePath.startsWith("..") ||
    isAbsolute(relativePath) ||
    !statSync(target).isDirectory()
  ) {
    throw new Error(
      "Agent Plugin working directory escapes its allowed root or is not a directory",
    );
  }
  return target;
}

// Preset-specific setup guidance belongs here rather than growing
// product-specific conditionals in the generic MCP secret error path.
const MCP_SECRET_HINTS: Record<string, string> = {
  CRAWL4AI_API_KEY:
    "Save the Crawl4AI key under Settings > Web search > Web page reader, then retry.",
  [GITHUB_MCP_SECRET_NAME]:
    "Edit the server, replace the Authorization value with a GitHub token carrying only the permissions you want the agent to have, and save: it is stored in the system keychain, not in the server file. Then retry.",
  PENPOT_MCP_KEY:
    "In Penpot, open Your account > Integrations > MCP Server, enable it and generate an MCP key. Then edit this server, replace the userToken value in the URL with that key, and save: it is stored in the system keychain, not in the server file. Open a Penpot file and choose File > MCP Server > Connect before retrying.",
};

/** Debounce window coalescing bursts of `list_changed` notifications. */
const LIST_CHANGED_DEBOUNCE_MS = 250;
/** Bound on remembered `resources/updated` URIs (most recent kept). */
const MAX_UPDATED_RESOURCE_URIS = 256;
/** Server-reported identity strings are untrusted; cap before surfacing. */
const MAX_SERVER_INFO_LENGTH = 128;

function cappedServerInfoString(value: unknown): string {
  return typeof value === "string"
    ? value.slice(0, MAX_SERVER_INFO_LENGTH)
    : "";
}

// Commands that are batch scripts on Windows and need cmd.exe to execute
const WINDOWS_BATCH_COMMANDS = [
  "npx",
  "uv",
  "uvx",
  "pnpx",
  "dlx",
  "nx",
  "bunx",
];

const COMMONS_ENV_VARS = ["HOME", "USER", "USERPROFILE", "LOGNAME", "USERNAME"];

function is401Error(error: unknown) {
  return (
    (error instanceof SseError && error.code === 401) ||
    (error instanceof Error && error.message.includes("401")) ||
    (error instanceof Error && error.message.includes("Unauthorized"))
  );
}

export type MCPExtras = {
  ide: IDE;
};

/**
 * The `McpServerAdapter` implementation. The SDK `Client` and
 * transport are private: nothing outside this file may depend on SDK
 * types, so an SDK v2 migration stays confined here and in MCPOauth.
 */
class MCPConnection implements McpServerAdapter {
  private client: Client;
  public abortController: AbortController;
  public status: MCPConnectionStatus = "not-connected";
  public isProtectedResource = false;
  public errors: string[] = [];
  public infos: string[] = [];
  public prompts: MCPPrompt[] = [];
  public tools: MCPTool[] = [];
  private toolChecks = new Map<
    string,
    JsonSchemaValidator<unknown> | "task-required"
  >();
  public resources: MCPResource[] = [];
  public resourceTemplates: MCPResourceTemplate[] = [];
  public serverInfo: McpServerInfo | undefined = undefined;
  public connectionGeneration = 0;
  public updatedResourceUris: string[] = [];
  private listChangedListeners = new Set<(kind: McpListChangeKind) => void>();
  private resourceUpdatedListeners = new Set<(uri: string) => void>();
  private refreshInFlight = new Set<McpListChangeKind>();
  private refreshPending = new Set<McpListChangeKind>();
  private negotiatedProtocolVersion: string | undefined = undefined;
  private transport?: Transport;
  private oauthAccessToken?: string;
  private connectionPromise: Promise<unknown> | null = null;
  public onUnexpectedClose?: () => void;

  constructor(
    public options: InternalMcpOptions,
    public extras?: MCPExtras,
  ) {
    // Don't construct transport in constructor to avoid blocking.

    this.client = this.createClient();

    this.abortController = new AbortController();
  }

  async disconnect(disable = false) {
    this.connectionGeneration++;
    this.abortController.abort();
    this.connectionPromise = null;
    const closeOperations: Promise<unknown>[] = [];
    try {
      closeOperations.push(Promise.resolve(this.client.close()));
    } catch (error) {
      closeOperations.push(Promise.reject(error));
    }
    if (this.transport) {
      try {
        closeOperations.push(Promise.resolve(this.transport.close()));
      } catch (error) {
        closeOperations.push(Promise.reject(error));
      }
    }
    this.transport = undefined;
    this.refreshInFlight.clear();
    this.refreshPending.clear();
    this.toolChecks.clear();
    this.serverInfo = undefined;
    this.negotiatedProtocolVersion = undefined;
    this.updatedResourceUris = [];
    this.tools = [];
    this.prompts = [];
    this.resources = [];
    this.resourceTemplates = [];
    this.errors = [];
    this.infos = [];
    // A closed MCP Client cannot be reused when the user re-enables or refreshes
    // this server. Create a fresh client after every disconnect.
    this.client = this.createClient();
    this.status = disable ? "disabled" : "not-connected";
    await Promise.allSettled(closeOperations);
  }

  getStatus(): MCPServerStatus {
    const { agentPlugin: _agentPlugin, ...statusOptions } = this.options;
    return {
      ...statusOptions,
      // Init argument values never reach the GUI in status.
      sessionRecovery: maskMcpSessionRecoveryForDisplay(
        this.options.sessionRecovery,
      ),
      errors: this.errors.map((text) => redactMcpSecrets(text, this.options)),
      infos: this.infos.map((text) => redactMcpSecrets(text, this.options)),
      prompts: this.prompts,
      resources: this.resources,
      resourceTemplates: this.resourceTemplates,
      tools: this.tools,
      status: this.status,
      connectionGeneration: this.connectionGeneration,
      isProtectedResource: this.isProtectedResource,
      ...(this.serverInfo && { serverInfo: this.serverInfo }),
    };
  }

  private recordConnectFailure(message: string) {
    recordFailure({
      report: describeError("mcp/connect", new Error(message)),
      mcpServerId: this.options.name,
      recovery: "user_action_needed",
    });
  }

  async connectClient(forceRefresh: boolean, externalSignal: AbortSignal) {
    if (this.status === "disabled" || externalSignal.aborted) {
      return;
    }
    if (forceRefresh && (this.status === "connected" || this.transport)) {
      const closing = this.disconnect();
      const nextClient = this.client;
      await closing;
      if (this.client !== nextClient || externalSignal.aborted) return;
    }
    if (!forceRefresh) {
      // Already connected
      if (this.status === "connected") {
        return;
      }

      // Connection is already in progress; wait for it to complete
      if (this.connectionPromise) {
        await this.connectionPromise;
        return;
      }
    }

    this.status = "connecting";
    this.tools = [];
    this.toolChecks.clear();
    this.prompts = [];
    this.resources = [];
    this.resourceTemplates = [];
    this.errors = [];
    this.infos = [];
    this.serverInfo = undefined;
    this.negotiatedProtocolVersion = undefined;
    this.updatedResourceUris = [];

    this.abortController.abort();
    this.abortController = new AbortController();
    const { signal: connectionSignal } = this.abortController;

    // OAuth is supported for HTTP-based transports. Keep the token separate
    // from configured headers so removing authentication cannot leave stale auth.
    this.oauthAccessToken = undefined;
    this.isProtectedResource = false;
    const ide = this.extras?.ide;
    if ("url" in this.options && this.options.type !== "websocket" && ide) {
      // An explicit apiKey outranks the OAuth token in getRequestHeaders,
      // so don't spend a network refresh on a token that won't be sent.
      const apiKeyWins = "apiKey" in this.options && !!this.options.apiKey;
      try {
        const token = await getOauthToken(this.options.url, ide, {
          refreshExpired: !apiKeyWins,
        });
        if (connectionSignal.aborted || externalSignal.aborted) return;
        this.oauthAccessToken = token;
        this.isProtectedResource = !!token;
      } catch {
        if (connectionSignal.aborted) return;
        this.status = "error";
        this.errors = [
          "Could not load authentication. Check the server URL and retry.",
        ];
        this.recordConnectFailure(this.errors[0]);
        return;
      }
    }

    // ${{ secrets.X }} in env/args/headers/URL is resolved at connect time
    // from ~/.continue/.env or the process environment (see
    // resolveMcpSecrets). Only references that resolve nowhere are errors.
    const lookup = mcpSecretLookup();
    const vars = getTemplateVariables(JSON.stringify(this.options));
    const unrendered = vars
      .map((v) => {
        const stripped = v.replace("secrets.", "");
        try {
          return decodeSecretLocation(stripped).secretName;
        } catch {
          return stripped;
        }
      })
      .filter((name) => lookup(name) === undefined);

    if (unrendered.length > 0) {
      this.status = "error";
      const secretHints = [
        ...new Set(
          unrendered.map((name) => MCP_SECRET_HINTS[name]).filter(Boolean),
        ),
      ];
      const setupHint =
        secretHints.length > 0 ? `\n${secretHints.join("\n")}` : "";
      this.errors.push(
        `${this.options.name} MCP Server has unresolved secrets: ${unrendered.join(", ")}.${setupHint}
Alternatively set them in ~/.continue/.env or the process environment.`,
      );
      this.recordConnectFailure(
        "MCP server has unresolved secrets. Check secret references and retry.",
      );
      return;
    }

    if (
      !("command" in this.options) &&
      this.options.type === "websocket" &&
      (("apiKey" in this.options && this.options.apiKey) ||
        Object.keys(this.options.requestOptions?.headers ?? {}).length)
    ) {
      this.status = "error";
      this.errors.push(
        `${this.options.name} MCP Server: the websocket transport cannot send authentication. Use streamable-http or sse, or remove apiKey and headers.`,
      );
      return;
    }

    this.connectionPromise = Promise.race([
      new Promise((resolve) => {
        connectionSignal.addEventListener("abort", () => {
          resolve(undefined);
        });
      }),
      (async () => {
        const timeoutController = new AbortController();
        const listSignal = AbortSignal.any([
          connectionSignal,
          timeoutController.signal,
        ]);
        const connectionTimeout = setTimeout(
          () => timeoutController.abort(),
          this.options.timeout ?? DEFAULT_MCP_TIMEOUT,
        );

        try {
          await Promise.race([
            new Promise((_, reject) => {
              timeoutController.signal.addEventListener("abort", () => {
                reject(new Error("Connection timed out"));
              });
            }),
            (async () => {
              if ("command" in this.options) {
                // STDIO: no need to check type, just if command is present.
                const transport = await this.constructStdioTransport(
                  this.options,
                );
                if (listSignal.aborted) return;
                this.transport = transport;
                this.captureProtocolVersion(transport);
                try {
                  await this.client.connect(transport, {});
                } catch (error) {
                  if (listSignal.aborted) return;
                  // Allow the case where for whatever reason is already connected.
                  if (
                    error instanceof Error &&
                    error.message.startsWith(
                      "StdioClientTransport already started",
                    )
                  ) {
                    await this.client.close();
                    if (listSignal.aborted) return;
                    await this.client.connect(transport);
                  } else {
                    this.transport = undefined;
                    await transport.close().catch(() => undefined);
                    throw error;
                  }
                }
              } else {
                // SSE/HTTP: if type isn't explicit, try HTTP and fall back to SSE.
                if (this.options.type === "sse") {
                  const transport = this.constructSseTransport(this.options);
                  await this.connectTransport(transport);
                } else if (this.options.type === "streamable-http") {
                  const transport = this.constructHttpTransport(this.options);
                  await this.connectTransport(transport);
                } else if (this.options.type === "websocket") {
                  const transport = this.constructWebsocketTransport(
                    this.options,
                  );
                  await this.connectTransport(transport);
                } else if (this.options.type) {
                  throw new Error(
                    `Unsupported transport type: ${this.options.type}`,
                  );
                } else {
                  try {
                    const transport = this.constructHttpTransport({
                      ...this.options,
                      type: "streamable-http",
                    });
                    await this.connectTransport(transport);
                  } catch (httpError) {
                    if (listSignal.aborted) return;
                    await this.resetClientAfterError();
                    if (listSignal.aborted) return;
                    try {
                      const transport = this.constructSseTransport({
                        ...this.options,
                        type: "sse",
                      });
                      await this.connectTransport(transport);
                    } catch (sseError) {
                      throw new Error(
                        `MCP config with URL and no type specified failed both transports. HTTP: ${httpError instanceof Error ? httpError.message : String(httpError)}. SSE: ${sseError instanceof Error ? sseError.message : String(sseError)}`,
                      );
                    }
                  }
                }
              }

              if (listSignal.aborted) return;
              this.client.onclose = () => {
                if (listSignal.aborted || !this.transport) return;
                void this.disconnect();
                this.status = "error";
                this.errors = [
                  "command" in this.options
                    ? "Server process exited. Check the command, arguments and working directory, then retry."
                    : "Server connection closed. Check the URL and network, then retry.",
                ];
                this.onUnexpectedClose?.();
              };
              // Negotiated identity (display/diagnostics only).
              const serverVersion = this.client.getServerVersion();
              if (serverVersion) {
                this.serverInfo = {
                  name: cappedServerInfoString(serverVersion.name),
                  version: cappedServerInfoString(serverVersion.version),
                  ...(this.negotiatedProtocolVersion && {
                    protocolVersion: this.negotiatedProtocolVersion,
                  }),
                };
              }

              const capabilities = this.client.getServerCapabilities();

              // MCP resources (read via getResource for MCP UI resources)
              if (capabilities?.resources) {
                try {
                  const resources = await this.listAllResources(listSignal);
                  if (listSignal.aborted) return;
                  this.resources = resources;
                } catch {
                  if (listSignal.aborted) return;
                  this.errors.push(this.listErrorMessage("resources"));
                }

                // Resource templates
                try {
                  const templates =
                    await this.listAllResourceTemplates(listSignal);
                  if (listSignal.aborted) return;
                  this.resourceTemplates = templates;
                } catch {
                  if (listSignal.aborted) return;
                  this.errors.push(this.listErrorMessage("resource templates"));
                }
              }

              // Tools <—> Tools
              if (capabilities?.tools) {
                try {
                  await this.loadTools(listSignal);
                } catch {
                  if (listSignal.aborted) return;
                  this.errors.push(this.listErrorMessage("tools"));
                }
              }

              // Prompts <—> Slash commands
              if (capabilities?.prompts) {
                try {
                  const prompts = await this.listAllPrompts(listSignal);
                  if (listSignal.aborted) return;
                  this.prompts = prompts;
                } catch {
                  if (listSignal.aborted) return;
                  this.errors.push(this.listErrorMessage("prompts"));
                }
              }

              if (listSignal.aborted) return;
              this.connectionGeneration++;
              this.status = "connected";
              await this.noteMissingCodeReviewGraph();
              // Flush list_changed notifications that arrived while
              // the initial lists were still loading.
              for (const kind of [...this.refreshPending]) {
                this.refreshPending.delete(kind);
                void this.refreshList(kind);
              }
            })(),
          ]);
        } catch (error) {
          if (connectionSignal.aborted) return;
          // Otherwise it's a connection error.
          await this.resetClientAfterError();
          if (connectionSignal.aborted) return;
          let reason: string;
          if (timeoutController.signal.aborted) {
            reason = `Connection timed out after ${(this.options.timeout ?? DEFAULT_MCP_TIMEOUT) / 1000}s. Check the server and retry.`;
          } else if ("command" in this.options) {
            if (error instanceof Error && error.message.includes("ENOENT")) {
              reason =
                this.toolPolicy()?.id === "code-review-graph"
                  ? "code-review-graph executable not found. Install it yourself with `uv tool install code-review-graph==2.4.0.1` (Python 3.10 or newer), then from the repository root run `code-review-graph build` and `code-review-graph status`, and retry. Nothing was installed automatically. Disable the server in the MCP manager if you do not want it; that choice persists."
                  : "Command or working directory not found. Check the executable path and working directory, then retry.";
            } else if (
              error instanceof McpError &&
              error.code === ErrorCode.ConnectionClosed
            ) {
              reason =
                this.toolPolicy()?.id === "code-review-graph"
                  ? "code-review-graph exited before initialization. Check that `code-review-graph status` works from the repository root; if the graph is missing, run `code-review-graph build` yourself, then retry. No graph was built automatically."
                  : "Server process exited before initialization. Check the command and arguments, then retry.";
            } else {
              reason =
                "Check the command, arguments and executable permissions, then retry.";
            }
          } else if (is401Error(error)) {
            this.isProtectedResource = true;
            reason =
              "Authentication required. Check credentials or authenticate and retry.";
          } else if (
            error instanceof Error &&
            error.message.startsWith("Unsupported transport type:")
          ) {
            reason = "Unsupported transport type. Edit the server and retry.";
          } else {
            reason = "Check the URL, transport and network, then retry.";
          }

          this.status = "error";
          this.errors = [
            `Failed to connect to "${this.options.name}". ${reason}`,
          ];
          this.recordConnectFailure(this.errors[0]);
        } finally {
          if (!connectionSignal.aborted) this.connectionPromise = null;
          clearTimeout(connectionTimeout);
        }
      })(),
    ]);

    await this.connectionPromise;
  }

  /**
   * Resolves the command and arguments for the current platform
   * On Windows, batch script commands need to be executed via cmd.exe
   * UNLESS we're connected to a WSL remote (where Linux commands should run)
   * @param originalCommand The original command
   * @param originalArgs The original command arguments
   * @returns An object with the resolved command and arguments
   */
  private async resolveCommandForPlatform(
    originalCommand: string,
    originalArgs: string[],
  ): Promise<{ command: string; args: string[] }> {
    // Check if we're on Windows host connected to WSL remote
    const ideInfo = await this.extras?.ide?.getIdeInfo();
    const isWindowsHostWithWslRemote =
      process.platform === "win32" && ideInfo?.remoteName === "wsl";

    // If not on Windows, or connected to WSL, or not a batch command, return as-is
    if (
      process.platform !== "win32" ||
      isWindowsHostWithWslRemote ||
      !WINDOWS_BATCH_COMMANDS.includes(originalCommand)
    ) {
      return { command: originalCommand, args: originalArgs };
    }

    // On Windows (local), we need to execute batch commands via cmd.exe
    // Format: cmd.exe /c command [args]
    return {
      command: "cmd.exe",
      args: ["/c", originalCommand, ...originalArgs],
    };
  }

  /**
   * Resolves the current working directory of the current workspace.
   * @param cwd The cwd parameter provided by user.
   * @returns Current working directory (user-provided cwd or workspace root).
   */
  private async resolveCwd(cwd?: string) {
    if (!cwd) {
      return this.resolveWorkspaceCwd(undefined);
    }

    if (cwd.startsWith("file://")) {
      return fileURLToPath(cwd);
    }

    // Return cwd if cwd is an absolute path.
    if (cwd.charAt(0) === "/") {
      return cwd;
    }

    return this.resolveWorkspaceCwd(cwd);
  }

  private async resolveWorkspaceCwd(cwd: string | undefined) {
    const IDE = this.extras?.ide;
    if (IDE) {
      const target = cwd ?? ".";
      const resolved = await resolveRelativePathInDir(target, IDE);
      if (resolved) {
        if (resolved.startsWith("file://")) {
          return fileURLToPath(resolved);
        }
        // Remote URIs (e.g. vscode-remote://ssh-remote+host/path) cannot be
        // used as a local cwd for child_process.spawn(). When the extension
        // runs in the Local Extension Host on Windows while connected to a
        // remote workspace, fall back to the user's home directory.
        if (resolved.includes("://")) {
          return homedir();
        }
        return resolved;
      }
      return resolved;
    }
    return cwd;
  }

  private constructWebsocketTransport(
    options: InternalWebsocketMcpOptions,
  ): WebSocketClientTransport {
    return new WebSocketClientTransport(
      new URL(resolveMcpUrlSecrets(options.url, mcpSecretLookup()).value),
    );
  }

  private constructSseTransport(
    options: InternalSseMcpOptions,
  ): SSEClientTransport {
    const sseAgent =
      options.requestOptions?.verifySsl === false
        ? new HttpsAgent({ rejectUnauthorized: false })
        : undefined;

    // Merge apiKey into headers if provided
    const headers = this.getRequestHeaders(options);

    return new SSEClientTransport(
      new URL(resolveMcpUrlSecrets(options.url, mcpSecretLookup()).value),
      {
        eventSourceInit: {
          fetch: (input, init) =>
            fetch(input, {
              ...init,
              headers: {
                ...init?.headers,
                ...headers,
              },
              ...(options.agentPlugin && { redirect: "error" as const }),
              ...(sseAgent && { agent: sseAgent }),
            }),
        },
        requestInit: {
          headers,
          ...(options.agentPlugin && { redirect: "error" as const }),
          ...(sseAgent && { agent: sseAgent }),
        },
      },
    );
  }

  private constructHttpTransport(
    options: InternalStreamableHttpMcpOptions,
  ): StreamableHTTPClientTransport {
    const { url, requestOptions } = options;
    const streamableAgent =
      requestOptions?.verifySsl === false
        ? new HttpsAgent({ rejectUnauthorized: false })
        : undefined;

    // Merge apiKey into headers if provided
    const headers = this.getRequestHeaders(options);

    return new StreamableHTTPClientTransport(
      new URL(resolveMcpUrlSecrets(url, mcpSecretLookup()).value),
      {
        requestInit: {
          headers,
          ...(options.agentPlugin && { redirect: "error" as const }),
          ...(streamableAgent && { agent: streamableAgent }),
        },
      },
    );
  }

  private async constructStdioTransport(
    options: InternalStdioMcpOptions,
  ): Promise<StdioClientTransport> {
    const commonEnvVars: Record<string, string> = Object.fromEntries(
      COMMONS_ENV_VARS.filter((key) => process.env[key] !== undefined).map(
        (key) => [key, process.env[key] as string],
      ),
    );

    const lookup = mcpSecretLookup();
    const plugin = options.agentPlugin;
    let expandPluginValues = (value: string) => value;
    let pluginRoot: string | undefined;
    let pluginData: string | undefined;
    if (plugin) {
      pluginRoot = realpathSync(plugin.root);
      const dataRoot = join(getContinueGlobalPath(), "plugin-data");
      mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
      const realDataRoot = realpathSync(dataRoot);
      if (!/^[a-f0-9]{64}$/.test(plugin.instanceId)) {
        throw new Error("Agent Plugin instance identity is invalid");
      }
      const dataDirectory = resolve(realDataRoot, plugin.instanceId);
      if (!isWithin(realDataRoot, dataDirectory)) {
        throw new Error(
          "Agent Plugin data directory escapes the managed plugin-data root",
        );
      }
      let existingAncestor = dataDirectory;
      while (
        !existsSync(existingAncestor) &&
        existingAncestor !== realDataRoot
      ) {
        existingAncestor = resolve(existingAncestor, "..");
      }
      if (!isWithin(realDataRoot, realpathSync(existingAncestor))) {
        throw new Error(
          "Agent Plugin data directory traverses a symlink outside plugin-data",
        );
      }
      mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
      pluginData = realpathSync(dataDirectory);
      if (!isWithin(realDataRoot, pluginData)) {
        throw new Error(
          "Agent Plugin data directory escapes the managed plugin-data root",
        );
      }
      expandPluginValues = (value) =>
        value.replace(
          /\$\{(PLUGIN_ROOT|PLUGIN_DATA)\}/g,
          (_match, variable: string) =>
            variable === "PLUGIN_ROOT" ? pluginRoot! : pluginData!,
        );
    }
    const expandedEnv = plugin
      ? Object.fromEntries(
          Object.entries(options.env ?? {}).map(([key, value]) => [
            key,
            expandPluginValues(value),
          ]),
        )
      : options.env;
    const env = {
      ...commonEnvVars,
      ...(resolveMcpSecretRecord(expandedEnv, lookup).record ?? {}),
    };
    if (plugin && pluginRoot && pluginData) {
      env.PLUGIN_ROOT = pluginRoot;
      env.PLUGIN_DATA = pluginData;
    }

    if (process.env.PATH !== undefined) {
      // Set the initial PATH from process.env
      env.PATH = process.env.PATH;

      // For non-Windows platforms or WSL remotes, try to get the PATH from user shell
      const ideInfo = await this.extras?.ide?.getIdeInfo();
      const isWindowsHostWithWslRemote =
        process.platform === "win32" && ideInfo?.remoteName === "wsl";
      if (process.platform !== "win32" || isWindowsHostWithWslRemote) {
        try {
          const shellEnvPath = await getEnvPathFromUserShell(
            ideInfo?.remoteName,
          );
          if (shellEnvPath && shellEnvPath !== process.env.PATH) {
            env.PATH = shellEnvPath;
          }
        } catch (err) {
          console.error("Error getting PATH:", err);
        }
      }
    }

    const configuredCommand =
      plugin && options.command.startsWith("./")
        ? resolvePluginPackagePath(pluginRoot!, options.command)
        : options.command;
    const { command, args } = await this.resolveCommandForPlatform(
      resolveMcpCommand(configuredCommand, env.PATH),
      (options.args || []).map(
        (arg) => resolveMcpSecretRefs(expandPluginValues(arg), lookup).value,
      ),
    );

    const cwd = plugin
      ? plugin.workingDirectory
        ? await this.resolveCwd(plugin.workingDirectory)
        : resolvePluginWorkingDirectory(pluginRoot!, pluginData!, options.cwd)
      : await this.resolveCwd(options.cwd);

    return new StdioClientTransport({
      command,
      args,
      env,
      cwd,
      stderr: "ignore",
    });
  }

  private async connectTransport(transport: Transport): Promise<void> {
    this.transport = transport;
    this.captureProtocolVersion(transport);
    try {
      await this.client.connect(transport, {});
    } catch (error) {
      if (this.transport === transport) {
        this.transport = undefined;
      }
      try {
        await transport.close();
      } catch {
        // The transport can already have been closed by the SDK.
      }
      throw error;
    }
  }

  private async resetClientAfterError(): Promise<void> {
    const client = this.client;
    const transport = this.transport;
    this.transport = undefined;
    try {
      await client.close();
    } catch {
      // The client may not have completed its initialization.
    }
    if (transport) {
      try {
        await transport.close();
      } catch {
        // The client may already have closed the transport.
      }
    }
    if (this.client === client) this.client = this.createClient();
  }

  /**
   * The SDK reports the negotiated protocol version only through
   * `transport.setProtocolVersion`. Wrap it (defining it where the
   * transport lacks one, e.g. stdio) so the selected version can be
   * surfaced in status; the transport's own behavior is preserved.
   */
  private captureProtocolVersion(transport: Transport): void {
    const original = transport.setProtocolVersion?.bind(transport);
    transport.setProtocolVersion = (version: string) => {
      this.negotiatedProtocolVersion = cappedServerInfoString(version);
      original?.(version);
    };
  }

  private createClient(): Client {
    // `listChanged` handlers are registered by the SDK only when the
    // server advertises the matching `listChanged` capability.
    // autoRefresh stays off: the SDK fetcher reads a single page, so
    // refresh here goes through our paginated list helpers instead.
    let client: Client;
    client = new Client(MCP_CLIENT_INFO, {
      capabilities: MCP_ADVERTISED_CLIENT_CAPABILITIES,
      listChanged: {
        tools: {
          autoRefresh: false,
          debounceMs: LIST_CHANGED_DEBOUNCE_MS,
          onChanged: () => this.onListChangedNotification(client, "tools"),
        },
        prompts: {
          autoRefresh: false,
          debounceMs: LIST_CHANGED_DEBOUNCE_MS,
          onChanged: () => this.onListChangedNotification(client, "prompts"),
        },
        resources: {
          autoRefresh: false,
          debounceMs: LIST_CHANGED_DEBOUNCE_MS,
          onChanged: () => this.onListChangedNotification(client, "resources"),
        },
      },
    });
    client.setNotificationHandler(
      ResourceUpdatedNotificationSchema,
      (notification) => {
        if (this.client !== client || this.abortController.signal.aborted) {
          return;
        }
        this.onResourceUpdatedNotification(notification.params.uri);
      },
    );
    return client;
  }

  onListChanged(listener: (kind: McpListChangeKind) => void): () => void {
    this.listChangedListeners.add(listener);
    return () => {
      this.listChangedListeners.delete(listener);
    };
  }

  onResourceUpdated(listener: (uri: string) => void): () => void {
    this.resourceUpdatedListeners.add(listener);
    return () => {
      this.resourceUpdatedListeners.delete(listener);
    };
  }

  private onResourceUpdatedNotification(uri: string): void {
    if (this.status !== "connected" && this.status !== "connecting") {
      return;
    }
    // Bounded, de-duplicated, most-recent-last. URI is server-sent;
    // cap its length so a hostile server cannot bloat memory/status.
    uri = uri.slice(0, 2048);
    this.updatedResourceUris = [
      ...this.updatedResourceUris.filter((u) => u !== uri),
      uri,
    ].slice(-MAX_UPDATED_RESOURCE_URIS);
    for (const listener of this.resourceUpdatedListeners) {
      try {
        listener(uri);
      } catch {
        // Listener bugs must not break notification handling.
      }
    }
  }

  private onListChangedNotification(
    client: Client,
    kind: McpListChangeKind,
  ): void {
    if (this.client !== client || this.abortController.signal.aborted) {
      return;
    }
    if (this.status === "connecting") {
      // Initial listing is in flight; refresh once connected so the
      // notification is not lost (flushed in connectClient).
      this.refreshPending.add(kind);
      return;
    }
    if (this.status !== "connected") {
      return;
    }
    if (this.refreshInFlight.has(kind)) {
      // Coalesce bursts: one follow-up refresh after the current one.
      this.refreshPending.add(kind);
      return;
    }
    void this.refreshList(kind);
  }

  private async refreshList(kind: McpListChangeKind): Promise<void> {
    this.refreshInFlight.add(kind);
    const controller = new AbortController();
    const { signal: connectionSignal } = this.abortController;
    const signal = AbortSignal.any([connectionSignal, controller.signal]);
    const timer = setTimeout(
      () => controller.abort(),
      this.options.timeout ?? DEFAULT_MCP_TIMEOUT,
    );
    try {
      let failure: PromiseRejectedResult | undefined;
      if (kind === "tools") {
        await this.loadTools(signal);
      } else if (kind === "prompts") {
        const prompts = await this.listAllPrompts(signal);
        signal.throwIfAborted();
        this.prompts = prompts;
      } else {
        // resources/list_changed also covers resource templates.
        // Update each list independently so one failure keeps the
        // other list fresh; report the first failure.
        const [resources, resourceTemplates] = await Promise.allSettled([
          this.listAllResources(signal),
          this.listAllResourceTemplates(signal),
        ]);
        if (connectionSignal.aborted) return;
        if (resources.status === "fulfilled") {
          this.resources = resources.value;
        }
        if (resourceTemplates.status === "fulfilled") {
          this.resourceTemplates = resourceTemplates.value;
        }
        failure = [resources, resourceTemplates].find(
          (r): r is PromiseRejectedResult => r.status === "rejected",
        );
        if (
          resources.status === "rejected" &&
          resourceTemplates.status === "rejected"
        ) {
          throw resources.reason;
        }
      }
      if (connectionSignal.aborted) return;
      if (failure) {
        this.setRefreshError(kind, failure.reason);
      } else {
        this.clearRefreshError(kind);
      }
      for (const listener of this.listChangedListeners) {
        try {
          listener(kind);
        } catch {
          // Listener bugs must not break notification handling.
        }
      }
    } catch (e) {
      // Keep the previous cache; surface one error per kind.
      if (!connectionSignal.aborted) {
        this.setRefreshError(kind, e);
      }
    } finally {
      clearTimeout(timer);
      if (!connectionSignal.aborted) {
        this.refreshInFlight.delete(kind);
        if (this.refreshPending.delete(kind) && this.status === "connected") {
          void this.refreshList(kind);
        }
      }
    }
  }

  private refreshErrorPrefix(kind: McpListChangeKind): string {
    return `Error refreshing ${kind} for MCP Server ${this.options.name}`;
  }

  private setRefreshError(kind: McpListChangeKind, e: unknown): void {
    const prefix = this.refreshErrorPrefix(kind);
    this.errors = this.errors.filter((err) => !err.startsWith(prefix));
    this.errors.push(
      e instanceof Error &&
        e.message === "MCP pagination returned a repeated cursor"
        ? `${prefix}: ${e.message}`
        : `${prefix}. Check the server and retry.`,
    );
  }

  private clearRefreshError(kind: McpListChangeKind): void {
    const prefix = this.refreshErrorPrefix(kind);
    this.errors = this.errors.filter((err) => !err.startsWith(prefix));
  }

  private listErrorMessage(what: string): string {
    return `Error loading ${what} for MCP Server ${this.options.name}. Check the server and retry.`;
  }

  private async loadTools(signal: AbortSignal): Promise<void> {
    const tools = await collectMcpPages<Tool>(
      async (cursor, pageSignal) => {
        const page = await this.client.request(
          { method: "tools/list", params: cursor ? { cursor } : {} },
          ListToolsResultSchema,
          { signal: pageSignal },
        );
        return { items: page.tools, nextCursor: page.nextCursor };
      },
      { signal, dedupeKey: (tool) => tool.name },
    );
    signal.throwIfAborted();
    const validator = new AjvJsonSchemaValidator();
    const checks: typeof this.toolChecks = new Map();
    const policy = this.toolPolicy();
    this.tools = tools.filter(({ name, execution, outputSchema }) => {
      if (policy?.allowedTools && !policy.allowedTools.includes(name)) {
        return false;
      }
      if (execution?.taskSupport === "required") {
        checks.set(name, "task-required");
        return false;
      }
      if (outputSchema) {
        checks.set(name, validator.getValidator(outputSchema));
      }
      return true;
    });
    this.toolChecks = checks;
  }

  private async listAllPrompts(signal: AbortSignal): Promise<MCPPrompt[]> {
    const prompts = await collectMcpPages(
      async (cursor, pageSignal) => {
        const page = await this.client.listPrompts(cursor ? { cursor } : {}, {
          signal: pageSignal,
        });
        return { items: page.prompts, nextCursor: page.nextCursor };
      },
      { signal, dedupeKey: (prompt) => prompt.name },
    );
    if (this.toolPolicy()?.id !== "code-review-graph") {
      return prompts;
    }
    // Upstream prompt descriptions can name withheld tools; the
    // retrieved prompt text is adapted in getPrompt.
    return prompts.map((prompt) =>
      prompt.description
        ? { ...prompt, description: scrubWithheldToolNames(prompt.description) }
        : prompt,
    );
  }

  private listAllResources(signal: AbortSignal): Promise<MCPResource[]> {
    return collectMcpPages(
      async (cursor, pageSignal) => {
        const page = await this.client.listResources(cursor ? { cursor } : {}, {
          signal: pageSignal,
        });
        return { items: page.resources, nextCursor: page.nextCursor };
      },
      { signal, dedupeKey: (resource) => resource.uri },
    );
  }

  private listAllResourceTemplates(
    signal: AbortSignal,
  ): Promise<MCPResourceTemplate[]> {
    return collectMcpPages(
      async (cursor, pageSignal) => {
        const page = await this.client.listResourceTemplates(
          cursor ? { cursor } : {},
          { signal: pageSignal },
        );
        return {
          items: page.resourceTemplates,
          nextCursor: page.nextCursor,
        };
      },
      { signal, dedupeKey: (template) => template.uriTemplate },
    );
  }

  private getRequestHeaders(options: {
    requestOptions?: InternalSseMcpOptions["requestOptions"];
    apiKey?: string;
  }): Record<string, string> {
    const lookup = mcpSecretLookup();
    return {
      ...resolveMcpSecretRecord(options.requestOptions?.headers, lookup).record,
      ...(this.oauthAccessToken && {
        Authorization: `Bearer ${this.oauthAccessToken}`,
      }),
      ...(options.apiKey && {
        Authorization: `Bearer ${resolveMcpSecretRefs(options.apiKey, lookup).value}`,
      }),
    };
  }

  /**
   * Enabled-by-default must degrade gracefully: a missing graph is a
   * single actionable info notice, never a chat-blocking error. The
   * server still connects; its tools report the missing graph and
   * agents fall back to search. Nothing is built automatically.
   */
  private async noteMissingCodeReviewGraph(): Promise<void> {
    if (this.toolPolicy()?.id !== "code-review-graph") {
      return;
    }
    if (!("command" in this.options)) {
      return;
    }
    try {
      const cwd = await this.resolveCwd(this.options.cwd);
      if (!cwd || cwd.includes("://")) {
        return;
      }
      if (!existsSync(join(cwd, ".code-review-graph"))) {
        this.infos = [
          "code-review-graph graph not built for this workspace yet. Run `code-review-graph build` and `code-review-graph status` from the repository root yourself, then restart this server. Until then its tools report the missing graph and agents fall back to search and the repository map. No graph was built automatically.",
        ];
      }
    } catch {
      // A notice must never break a working connection.
    }
  }

  private toolPolicy(): McpPresetToolPolicy | undefined {
    return mcpPresetToolPolicy(
      "url" in this.options
        ? { url: this.options.url }
        : "command" in this.options
          ? { command: this.options.command, args: this.options.args }
          : {},
    );
  }

  private capToolResult(
    policy: McpPresetToolPolicy,
    result: McpToolCallResult,
  ): McpToolCallResult {
    const cap = policy.maxOutputChars;
    if (cap === undefined) {
      return result;
    }
    const note = `\n[Output truncated at ${cap} characters by Continue]`;
    // The 8,000-character budget measures this JSON representation,
    // including keys, punctuation, and encoded binary payloads; it is
    // intentionally not a sum of human-readable text lengths.
    const serialized = JSON.stringify({
      content: result.content,
      structuredContent: result.structuredContent,
      _meta: result._meta,
    });
    if (!serialized || serialized.length <= cap) {
      return result;
    }

    // Enforce one budget across the complete response, including every
    // content item, structured output, and encoded image/audio/resource data.
    // Return a text preview rather than passing oversized opaque payloads on.
    return {
      ...result,
      content: [
        {
          type: "text",
          text: serialized.slice(0, Math.max(0, cap - note.length)) + note,
        },
      ],
      structuredContent: undefined,
      _meta: undefined,
    } as McpToolCallResult;
  }

  async callTool(
    name: string,
    args: Record<string, unknown> | undefined,
    options?: McpCallToolOptions,
  ): Promise<McpToolCallResult> {
    const policy = this.toolPolicy();
    if (policy?.allowedTools && !policy.allowedTools.includes(name)) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `Tool "${name}" is not allowed for this MCP preset. Allowed tools: ${policy.allowedTools.join(", ")}`,
      );
    }
    const check = this.toolChecks.get(name);
    if (check === "task-required") {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `Tool "${name}" requires task-based execution`,
      );
    }
    // Same request, result-schema validation, and timeout the raw
    // client call in backend/tools/callTool.ts used before the adapter.
    // Authorization stays with the caller; see mcpAdapter.ts.
    // The caller's signal (and disconnect, via abortController) cancel
    // the in-flight request: the SDK sends notifications/cancelled.
    const combined = combineAbortSignals([
      options?.signal,
      this.abortController.signal,
    ]);
    try {
      const result = (await this.namingTimeout(`tool "${name}"`, () =>
        this.client.callTool({ name, arguments: args }, CallToolResultSchema, {
          timeout: this.options.timeout ?? policy?.callTimeoutMs,
          signal: combined.signal,
          ...(options?.onProgress && {
            onprogress: (progress) => {
              try {
                options.onProgress?.({
                  progress: progress.progress,
                  ...(progress.total !== undefined && {
                    total: progress.total,
                  }),
                  ...(progress.message !== undefined && {
                    message: progress.message.slice(0, 500),
                  }),
                });
              } catch {
                // Progress listeners must not break the tool call.
              }
            },
          }),
        }),
      )) as McpToolCallResult;
      if (check && !result.structuredContent && !result.isError) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `Tool ${name} has an output schema but did not return structured content`,
        );
      }
      if (check && result.structuredContent) {
        const validation = check(result.structuredContent);
        if (!validation.valid) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `Structured content does not match the tool's output schema: ${validation.errorMessage}`,
          );
        }
      }
      if (!policy) {
        return result;
      }
      const sanitized =
        policy.id === "code-review-graph"
          ? sanitizeCodeReviewGraphToolResult(result)
          : policy.id === "chrome-devtools"
            ? sanitizeChromeDevToolsToolResult(result)
            : result;
      const capped = this.capToolResult(policy, sanitized);
      return policy.outputNotice
        ? {
            ...capped,
            content: [
              { type: "text", text: policy.outputNotice },
              ...capped.content,
            ],
          }
        : capped;
    } finally {
      combined.cleanup();
    }
  }

  async getPrompt(
    name: string,
    args: Record<string, string> = {},
  ): Promise<McpPromptResult> {
    const result = (await this.namingTimeout(`prompt "${name}"`, () =>
      this.client.getPrompt(
        { name, arguments: args },
        { timeout: this.options.timeout },
      ),
    )) as McpPromptResult;
    // Upstream code-review-graph prompts reference tools withheld by
    // the preset allowlist; adapt them to the exposed catalogue.
    return this.toolPolicy()?.id === "code-review-graph"
      ? adaptCodeReviewGraphPrompt(name, args, result)
      : result;
  }

  async getResource(uri: string): Promise<McpReadResourceResult> {
    return (await this.namingTimeout("resource read", () =>
      this.client.readResource({ uri }, { timeout: this.options.timeout }),
    )) as McpReadResourceResult;
  }

  private async namingTimeout<T>(
    operation: string,
    request: () => Promise<T>,
  ): Promise<T> {
    try {
      return await request();
    } catch (error) {
      if (
        error instanceof McpError &&
        error.code === ErrorCode.RequestTimeout
      ) {
        const limit = this.options.timeout ?? DEFAULT_REQUEST_TIMEOUT_MSEC;
        throw new McpError(
          ErrorCode.RequestTimeout,
          `MCP ${operation} timed out after ${limit / 1000}s`,
        );
      }
      throw error;
    }
  }
}

/** Abort when any input signal aborts; removes listeners on cleanup. */
function combineAbortSignals(signals: (AbortSignal | undefined)[]): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const present = signals.filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const onAbort = () => controller.abort();
  for (const signal of present) {
    if (signal.aborted) {
      controller.abort();
      break;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const signal of present) {
        signal.removeEventListener("abort", onAbort);
      }
    },
  };
}

export default MCPConnection;
