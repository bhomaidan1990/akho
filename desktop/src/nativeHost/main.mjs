import { lstat, readFile, readdir } from "node:fs/promises";
import { createConnection } from "node:net";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  encodeNativeMessage,
  isAllowedExtensionOrigin,
  NativeMessageDecoder,
} from "./protocol.mjs";

const MAX_MESSAGE_BYTES = 64 * 1024;
const extensionId = process.env.CONTINUE_BROWSER_EXTENSION_ID;
const originArgument = process.argv[2];
const runtimeDirectory = process.env.XDG_RUNTIME_DIR;

function fail(message) {
  process.stderr.write(message + "\n");
  process.exitCode = 1;
  process.stdin.pause();
}

function inside(parent, candidate) {
  const relativePath = relative(parent, candidate);
  return (
    relativePath === "" ||
    (!relativePath.startsWith(".." + sep) &&
      relativePath !== ".." &&
      !isAbsolute(relativePath))
  );
}

async function currentUserId() {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

async function checkedRuntimeDirectory() {
  if (
    process.platform !== "linux" ||
    !runtimeDirectory ||
    !isAbsolute(runtimeDirectory)
  ) {
    throw new Error("Linux XDG_RUNTIME_DIR is required for the browser bridge");
  }
  const stat = await lstat(runtimeDirectory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("XDG_RUNTIME_DIR is not a trusted directory");
  }
  const uid = await currentUserId();
  if (uid !== undefined && stat.uid !== uid) {
    throw new Error("XDG_RUNTIME_DIR is not owned by the current user");
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error("XDG_RUNTIME_DIR must have owner-only permissions");
  }
  return resolve(runtimeDirectory, "continue-browser");
}

async function readInstanceDescriptor(baseDirectory, installationId) {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      installationId,
    )
  ) {
    throw new Error("Invalid desktop installation identifier");
  }
  const instancesDirectory = join(baseDirectory, "instances");
  const descriptorPath = join(instancesDirectory, installationId + ".json");
  const descriptorStat = await lstat(descriptorPath);
  const uid = await currentUserId();
  if (
    !descriptorStat.isFile() ||
    descriptorStat.isSymbolicLink() ||
    (uid !== undefined && descriptorStat.uid !== uid) ||
    (descriptorStat.mode & 0o077) !== 0
  ) {
    throw new Error("Desktop instance descriptor is not trusted");
  }
  const descriptor = JSON.parse(await readFile(descriptorPath, "utf8"));
  if (
    descriptor.installationId !== installationId ||
    descriptor.protocolVersion !== 1 ||
    typeof descriptor.socketPath !== "string" ||
    !isAbsolute(descriptor.socketPath)
  ) {
    throw new Error("Desktop instance descriptor is invalid");
  }

  const socketsDirectory = join(baseDirectory, "sockets");
  const socketPath = resolve(descriptor.socketPath);
  if (!inside(socketsDirectory, socketPath)) {
    throw new Error("Desktop socket path escapes its discovery directory");
  }
  const socketStat = await lstat(socketPath);
  if (
    !socketStat.isSocket() ||
    (uid !== undefined && socketStat.uid !== uid) ||
    (socketStat.mode & 0o077) !== 0
  ) {
    throw new Error("Desktop socket is not trusted");
  }

  return {
    installationId,
    protocolVersion: descriptor.protocolVersion,
    desktopVersion: String(descriptor.desktopVersion ?? "unknown").slice(0, 64),
    pid: Number.isSafeInteger(descriptor.pid) ? descriptor.pid : 0,
    createdAt: Number.isSafeInteger(descriptor.createdAt)
      ? descriptor.createdAt
      : 0,
    socketPath,
  };
}

async function discoverInstances(baseDirectory) {
  const instancesDirectory = join(baseDirectory, "instances");
  const entries = await readdir(instancesDirectory, { withFileTypes: true });
  const result = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const installationId = entry.name.slice(0, -5);
    try {
      const descriptor = await readInstanceDescriptor(
        baseDirectory,
        installationId,
      );
      result.push({
        installationId: descriptor.installationId,
        desktopVersion: descriptor.desktopVersion,
        pid: descriptor.pid,
        createdAt: descriptor.createdAt,
      });
    } catch {
      // Invalid, stale or foreign descriptors are not advertised.
    }
  }
  return result;
}

if (!isAllowedExtensionOrigin(originArgument, extensionId)) {
  fail("Native Messaging host rejected the extension origin");
} else {
  // Wrapped in an async function so the host can be bundled as CommonJS
  // for the packaged Electron Node runtime (no top-level await).
  void runNativeHost();
}

async function runNativeHost() {
  let baseDirectory;
  try {
    baseDirectory = await checkedRuntimeDirectory();
    const decoder = new NativeMessageDecoder(MAX_MESSAGE_BYTES);
    let socket;

    async function handleControlMessage(message) {
      if (message.type === "bridge:ping") {
        process.stdout.write(
          encodeNativeMessage({
            type: "bridge:pong",
            protocolVersion: 1,
            state: "unpaired",
          }),
        );
        return;
      }
      if (message.type === "bridge:discover") {
        const instances = await discoverInstances(baseDirectory);
        process.stdout.write(
          encodeNativeMessage({
            type: "bridge:instances",
            protocolVersion: 1,
            instances,
          }),
        );
        return;
      }
      if (message.type === "bridge:connect") {
        const descriptor = await readInstanceDescriptor(
          baseDirectory,
          message.installationId,
        );
        socket = createConnection({ path: descriptor.socketPath });
        socket.once("connect", () => {
          process.stdout.write(
            encodeNativeMessage({
              type: "bridge:connected",
              protocolVersion: 1,
              installationId: descriptor.installationId,
            }),
          );
        });
        socket.on("data", (data) => process.stdout.write(data));
        socket.on("error", () => {
          process.stderr.write("Desktop browser bridge disconnected\\n");
          process.exitCode = 1;
          process.stdin.pause();
        });
        socket.on("close", () => {
          process.stdin.pause();
        });
        return;
      }
      throw new Error("Unsupported Native Messaging operation");
    }

    let incoming = Promise.resolve();
    process.stdin.on("data", (chunk) => {
      incoming = incoming
        .then(async () => {
          // Native Messaging is a byte stream: chunks may split a frame or
          // contain multiple frames. Keep decoding after the desktop socket is
          // connected so partial frames are never forwarded or dropped.
          const messages = decoder.push(chunk);
          for (const message of messages) {
            if (socket) {
              socket.write(encodeNativeMessage(message));
            } else {
              await handleControlMessage(message);
            }
          }
        })
        .catch((error) => {
          fail(
            error instanceof Error ? error.message : "Native Messaging failure",
          );
        });
    });

    process.stdin.on("end", async () => {
      await incoming;
      try {
        decoder.finish();
      } catch (error) {
        fail(
          error instanceof Error
            ? error.message
            : "Truncated Native Messaging frame",
        );
      }
      socket?.end();
    });
    process.stdin.on("error", () => {
      socket?.destroy();
      fail("Native Messaging input failed");
    });
  } catch (error) {
    fail(error instanceof Error ? error.message : "Browser bridge unavailable");
  }
}
