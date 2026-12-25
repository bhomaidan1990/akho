import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join, relative, sep, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";

import {
  encodeNativeMessage,
  NativeMessageDecoder,
} from "../../nativeHost/protocol.mjs";

export interface BrowserBridgeDescriptor {
  installationId: string;
  protocolVersion: 1;
  desktopVersion: string;
  pid: number;
  createdAt: number;
  socketPath: string;
}

export interface BrowserBridgeClient {
  send(message: Record<string, unknown>): void;
  close(): void;
}

export type BrowserBridgeMessageHandler = (
  message: Record<string, unknown>,
  client: BrowserBridgeClient,
) => void | Promise<void>;

const MAX_FRAME_BYTES = 64 * 1024;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isInside(parent: string, candidate: string): boolean {
  const relativePath = relative(parent, candidate);
  return (
    relativePath === "" ||
    (relativePath !== ".." &&
      !relativePath.startsWith(".." + sep) &&
      !isAbsolute(relativePath))
  );
}

function assertOwnedDirectory(directory: string): void {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Browser bridge path must be a real directory");
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error("Browser bridge directory is not owned by this user");
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(
      "Browser bridge directory must have owner-only permissions (mode 0700)",
    );
  }
}

function fsyncDirectory(directory: string): void {
  const fd = openSync(directory, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export class BrowserBridgeServer {
  private server: Server | undefined;
  private readonly clients = new Set<Socket>();
  private descriptor: BrowserBridgeDescriptor | undefined;
  private socketPath: string | undefined;
  private descriptorPath: string | undefined;
  private stopped = false;
  private readonly installationId: string;
  private readonly desktopVersion: string;
  private readonly onMessage: BrowserBridgeMessageHandler;
  private readonly onDisconnect: () => void;
  private readonly hasPendingWork: () => boolean;

  constructor(
    installationId: string,
    desktopVersion: string,
    onMessage: BrowserBridgeMessageHandler,
    onDisconnect: () => void = () => undefined,
    hasPendingWork: () => boolean = () => false,
  ) {
    if (!ID_RE.test(installationId)) {
      throw new Error("Invalid browser bridge installation ID");
    }
    this.installationId = installationId;
    this.desktopVersion = desktopVersion;
    this.onMessage = onMessage;
    this.onDisconnect = onDisconnect;
    this.hasPendingWork = hasPendingWork;
  }

  get status(): "stopped" | "listening" {
    return this.server?.listening ? "listening" : "stopped";
  }

  get publishedDescriptor(): BrowserBridgeDescriptor | undefined {
    return this.descriptor;
  }

  async start(): Promise<BrowserBridgeDescriptor> {
    if (process.platform !== "linux") {
      throw new Error(
        "The Chrome browser bridge is currently supported on Linux only",
      );
    }
    if (this.server?.listening && this.descriptor) {
      return this.descriptor;
    }
    this.stopped = false;

    const runtimeDirectory = process.env.XDG_RUNTIME_DIR;
    if (!runtimeDirectory || !isAbsolute(runtimeDirectory)) {
      throw new Error(
        "XDG_RUNTIME_DIR is required; the browser bridge will not use /tmp",
      );
    }
    assertOwnedDirectory(runtimeDirectory);

    const root = join(runtimeDirectory, "continue-browser");
    const socketsDirectory = join(root, "sockets");
    const instancesDirectory = join(root, "instances");
    for (const directory of [root, socketsDirectory, instancesDirectory]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      chmodSync(directory, 0o700);
      assertOwnedDirectory(directory);
    }

    const socketPath = join(socketsDirectory, this.installationId + ".sock");
    if (Buffer.byteLength(socketPath) >= 100) {
      throw new Error(
        "XDG_RUNTIME_DIR is too long for a Unix-domain socket path",
      );
    }
    const descriptorPath = join(
      instancesDirectory,
      this.installationId + ".json",
    );

    this.removeStaleSocket(socketPath);
    this.socketPath = socketPath;
    this.descriptorPath = descriptorPath;

    const server = createServer((socket) => this.accept(socket));
    this.server = server;
    await new Promise<void>((resolvePromise, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.removeListener("error", reject);
        resolvePromise();
      });
    });
    chmodSync(socketPath, 0o600);

    const descriptor: BrowserBridgeDescriptor = {
      installationId: this.installationId,
      protocolVersion: 1,
      desktopVersion: this.desktopVersion,
      pid: process.pid,
      createdAt: Date.now(),
      socketPath,
    };
    this.publishDescriptor(descriptorPath, instancesDirectory, descriptor);
    this.descriptor = descriptor;
    return descriptor;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const socket of this.clients) socket.destroy();
    this.clients.clear();

    const server = this.server;
    this.server = undefined;
    if (server?.listening) {
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    }
    if (this.descriptorPath) {
      this.removeOwnedFile(this.descriptorPath);
    }
    if (this.socketPath) {
      this.removeOwnedFile(this.socketPath);
    }
    this.descriptor = undefined;
    this.socketPath = undefined;
    this.descriptorPath = undefined;
  }

  private accept(socket: Socket): void {
    if (this.stopped || this.clients.size > 0) {
      socket.destroy();
      return;
    }
    this.clients.add(socket);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 10_000);
    const decoder = new NativeMessageDecoder(MAX_FRAME_BYTES);
    const client: BrowserBridgeClient = {
      send: (message) => {
        if (!socket.destroyed && socket.writable) {
          socket.write(encodeNativeMessage(message, MAX_FRAME_BYTES));
        }
      },
      close: () => socket.destroy(),
    };

    let idleTimer: ReturnType<typeof setTimeout>;
    const refreshIdleTimer = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (this.hasPendingWork()) refreshIdleTimer();
        else socket.destroy();
      }, 60_000);
      idleTimer.unref?.();
    };
    refreshIdleTimer();

    socket.on("data", (chunk) => {
      refreshIdleTimer();
      let messages: Record<string, unknown>[];
      try {
        messages = decoder.push(Buffer.from(chunk));
      } catch {
        socket.destroy();
        return;
      }
      for (const message of messages) {
        void Promise.resolve(this.onMessage(message, client)).catch(() => {
          socket.destroy();
        });
      }
    });
    socket.once("end", () => {
      try {
        decoder.finish();
      } catch {
        socket.destroy();
      }
    });
    socket.once("close", () => {
      clearTimeout(idleTimer);
      this.clients.delete(socket);
      this.onDisconnect();
    });
    socket.once("error", () => {
      socket.destroy();
    });
  }

  private removeStaleSocket(socketPath: string): void {
    try {
      const stat = lstatSync(socketPath);
      if (stat.isSymbolicLink() || !stat.isSocket()) {
        throw new Error("Refusing to remove an unexpected browser socket path");
      }
      if (
        typeof process.getuid === "function" &&
        stat.uid !== process.getuid()
      ) {
        throw new Error("Refusing to remove a socket owned by another user");
      }
      unlinkSync(socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private publishDescriptor(
    descriptorPath: string,
    directory: string,
    descriptor: BrowserBridgeDescriptor,
  ): void {
    const temporaryPath = join(
      directory,
      "." +
        this.installationId +
        "." +
        process.pid +
        "." +
        randomUUID() +
        ".tmp",
    );
    const fd = openSync(temporaryPath, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(descriptor) + "\n", "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      renameSync(temporaryPath, descriptorPath);
      chmodSync(descriptorPath, 0o600);
      fsyncDirectory(directory);
    } catch (error) {
      this.removeOwnedFile(temporaryPath);
      throw error;
    }
  }

  private removeOwnedFile(filePath: string): void {
    try {
      const stat = lstatSync(filePath);
      if (stat.isSymbolicLink()) return;
      if (
        typeof process.getuid === "function" &&
        stat.uid !== process.getuid()
      ) {
        return;
      }
      unlinkSync(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
}
