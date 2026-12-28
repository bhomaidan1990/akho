import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export interface LspDiagnostics {
  uri: string;
  diagnostics: unknown[];
}

const REQUEST_METHODS = new Set([
  "textDocument/hover",
  "textDocument/definition",
  "textDocument/references",
  "textDocument/prepareRename",
  "textDocument/rename",
  "textDocument/codeAction",
  "textDocument/formatting",
]);
const NOTIFY_METHODS = new Set([
  "textDocument/didOpen",
  "textDocument/didChange",
  "textDocument/didSave",
  "textDocument/didClose",
]);

export class LspClient {
  private child?: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private started?: Promise<void>;
  private failure?: Error;
  private retryAfter = 0;
  private retryAttempt = 0;
  private static readonly RETRY_BASE_DELAY_MS = 250;
  private static readonly RETRY_MAX_DELAY_MS = 5_000;

  private root: string;
  private onDiagnostics: (value: LspDiagnostics) => void;
  private command?: { file: string; args: string[]; env?: NodeJS.ProcessEnv };
  constructor(
    root: string,
    onDiagnostics: (value: LspDiagnostics) => void,
    command?: { file: string; args: string[]; env?: NodeJS.ProcessEnv },
  ) {
    this.root = root;
    this.onDiagnostics = onDiagnostics;
    this.command = command;
  }

  private launch() {
    if (this.child) return;
    const command = this.command ?? typescriptServerCommand();
    const child = spawn(command.file, command.args, {
      cwd: this.root,
      env: { ...process.env, ...command.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stdout.on("data", (chunk: Buffer) => {
      try {
        this.read(chunk);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    child.stderr.on("data", () => undefined);
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => this.fail(error));
    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      this.fail(
        new Error(
          `Language server exited (code ${code ?? "unknown"}, signal ${signal ?? "none"})`,
        ),
      );
    });
  }

  private fail(error: Error) {
    const child = this.child;
    if (!this.failure) {
      console.error(`LSP unavailable; retry scheduled: ${error.message}`);
      this.failure = error;
      this.retryAttempt += 1;
      const delay = Math.min(
        LspClient.RETRY_BASE_DELAY_MS * 2 ** (this.retryAttempt - 1),
        LspClient.RETRY_MAX_DELAY_MS,
      );
      this.retryAfter = Date.now() + delay;
    }
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.child = undefined;
    this.started = undefined;
    this.buffer = Buffer.alloc(0);
    child?.kill();
  }

  private canRetry(): boolean {
    if (!this.failure) return true;
    if (Date.now() < this.retryAfter) return false;
    this.failure = undefined;
    return true;
  }

  private read(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = this.buffer.subarray(0, headerEnd).toString("ascii");
      const length = Number(/Content-Length: (\d+)/i.exec(header)?.[1]);
      if (!Number.isFinite(length)) throw new Error("Invalid LSP header");
      const start = headerEnd + 4;
      if (this.buffer.length < start + length) return;
      const body = this.buffer.subarray(start, start + length).toString();
      this.buffer = this.buffer.subarray(start + length);
      const message = JSON.parse(body);
      if (message.id !== undefined && this.pending.has(message.id)) {
        const pending = this.pending.get(message.id)!;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result ?? null);
      } else if (message.method === "textDocument/publishDiagnostics") {
        this.onDiagnostics(message.params);
      } else if (message.id !== undefined && message.method) {
        const result =
          message.method === "workspace/configuration"
            ? (message.params?.items ?? []).map(() => null)
            : message.method === "workspace/applyEdit"
              ? { applied: false }
              : null;
        this.send({ jsonrpc: "2.0", id: message.id, result });
      }
    }
  }

  private send(message: unknown) {
    const body = JSON.stringify(message);
    this.child?.stdin.write(
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  }

  private rawRequest(method: string, params: unknown) {
    this.launch();
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private ensureStarted() {
    this.started ??= (async () => {
      await this.rawRequest("initialize", {
        processId: process.pid,
        rootUri: pathToFileURL(this.root).toString(),
        capabilities: {
          textDocument: {
            publishDiagnostics: { relatedInformation: true },
            hover: { contentFormat: ["markdown", "plaintext"] },
            definition: { linkSupport: true },
            references: {},
            rename: { prepareSupport: true },
            codeAction: {
              codeActionLiteralSupport: {
                codeActionKind: {
                  valueSet: ["quickfix", "refactor", "source"],
                },
              },
            },
            formatting: {},
            synchronization: { didSave: true },
          },
          workspace: { applyEdit: true, workspaceFolders: true },
        },
        workspaceFolders: [
          { uri: pathToFileURL(this.root).toString(), name: "workspace" },
        ],
      });
      this.failure = undefined;
      this.retryAttempt = 0;
      this.retryAfter = 0;
      this.send({ jsonrpc: "2.0", method: "initialized", params: {} });
    })().catch((error) => {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      throw this.failure;
    });
    return this.started;
  }

  async request(method: string, params: unknown) {
    if (!REQUEST_METHODS.has(method))
      throw new Error(`Unsupported LSP method: ${method}`);
    this.assertWorkspaceParams(params);
    if (!this.canRetry()) return null;
    try {
      await this.ensureStarted();
      return await this.rawRequest(method, params);
    } catch {
      return null;
    }
  }

  async notify(method: string, params: unknown) {
    if (!NOTIFY_METHODS.has(method))
      throw new Error(`Unsupported LSP method: ${method}`);
    this.assertWorkspaceParams(params);
    if (!this.canRetry()) return;
    try {
      await this.ensureStarted();
    } catch {
      return;
    }
    this.send({ jsonrpc: "2.0", method, params });
  }

  private assertWorkspaceParams(params: unknown) {
    const uri = (params as any)?.textDocument?.uri;
    if (typeof uri !== "string") throw new Error("LSP document URI required");
    const root = pathToFileURL(this.root).toString();
    if (
      uri !== root &&
      !uri.startsWith(root.endsWith("/") ? root : `${root}/`)
    ) {
      throw new Error("LSP document is outside the workspace");
    }
  }

  dispose() {
    const child = this.child;
    this.child = undefined;
    this.started = undefined;
    this.failure = undefined;
    this.retryAfter = 0;
    this.retryAttempt = 0;
    this.buffer = Buffer.alloc(0);
    for (const pending of this.pending.values())
      pending.reject(new Error("Language server disposed"));
    this.pending.clear();
    child?.stdin.end();
    child?.kill();
  }
}

export function typescriptServerCommand(base?: string) {
  const require = createRequire(
    base ??
      (typeof __filename === "string"
        ? __filename
        : `${process.cwd()}/package.json`),
  );
  const cli = require.resolve("typescript-language-server/lib/cli.mjs");
  const tsserver = join(
    dirname(require.resolve("typescript/package.json")),
    "lib",
    "tsserver.js",
  );
  return {
    file: process.execPath,
    args: [cli.replace("app.asar", "app.asar.unpacked"), "--stdio"],
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      TSSERVER_PATH: tsserver.replace("app.asar", "app.asar.unpacked"),
    },
  };
}
