import assert from "node:assert/strict";
import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import test, { afterEach } from "node:test";

import { BrowserBridgeServer } from "../src/main/browser/browserBridge.ts";
import {
  encodeNativeMessage,
  NativeMessageDecoder,
} from "../src/nativeHost/protocol.mjs";

const runtimeDirectories: string[] = [];
const previousRuntimeDirectory = process.env.XDG_RUNTIME_DIR;

afterEach(() => {
  if (previousRuntimeDirectory === undefined) {
    delete process.env.XDG_RUNTIME_DIR;
  } else {
    process.env.XDG_RUNTIME_DIR = previousRuntimeDirectory;
  }
  for (const directory of runtimeDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("publishes an owner-only descriptor and serves framed socket messages", async () => {
  if (process.platform !== "linux") return;
  const runtimeDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "continue-runtime-"),
  );
  fs.chmodSync(runtimeDirectory, 0o700);
  runtimeDirectories.push(runtimeDirectory);
  process.env.XDG_RUNTIME_DIR = runtimeDirectory;

  const installationId = "7e0c3f49-16b2-44c9-85c1-a6d64d76f170";
  let received: Record<string, unknown> | undefined;
  let receivedResolve: (() => void) | undefined;
  const receivedMessage = new Promise<void>((resolve) => {
    receivedResolve = resolve;
  });
  const bridge = new BrowserBridgeServer(
    installationId,
    "2.10.0",
    (message) => {
      received = message;
      receivedResolve?.();
    },
  );

  try {
    const descriptor = await bridge.start();
    assert.equal(descriptor.protocolVersion, 1);
    assert.equal(fs.statSync(descriptor.socketPath).mode & 0o777, 0o600);
    const descriptorPath = path.join(
      runtimeDirectory,
      "continue-browser",
      "instances",
      installationId + ".json",
    );
    assert.equal(fs.statSync(descriptorPath).mode & 0o777, 0o600);
    const parsed = JSON.parse(fs.readFileSync(descriptorPath, "utf8"));
    assert.deepEqual(parsed, descriptor);

    const socket = net.createConnection({ path: descriptor.socketPath });
    await once(socket, "connect");
    socket.write(encodeNativeMessage({ type: "test:message", value: 7 }));
    await receivedMessage;
    assert.deepEqual(received, { type: "test:message", value: 7 });
    socket.destroy();
  } finally {
    await bridge.stop();
  }

  assert.equal(
    fs.existsSync(
      path.join(
        runtimeDirectory,
        "continue-browser",
        "sockets",
        installationId + ".sock",
      ),
    ),
    false,
  );
  assert.equal(
    fs.existsSync(
      path.join(
        runtimeDirectory,
        "continue-browser",
        "instances",
        installationId + ".json",
      ),
    ),
    false,
  );
});

test("rejects a shared or foreign XDG runtime directory", async () => {
  if (process.platform !== "linux") return;
  const runtimeDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "continue-runtime-"),
  );
  fs.chmodSync(runtimeDirectory, 0o755);
  runtimeDirectories.push(runtimeDirectory);
  process.env.XDG_RUNTIME_DIR = runtimeDirectory;
  const bridge = new BrowserBridgeServer(
    "8e0c3f49-16b2-44c9-85c1-a6d64d76f170",
    "2.10.0",
    () => undefined,
  );
  await assert.rejects(bridge.start(), /owner-only permissions/);
});

test("decodes a framed request from the Unix socket as one object", async () => {
  const decoder = new NativeMessageDecoder();
  const encoded = encodeNativeMessage({ type: "bridge:request", value: "x" });
  assert.deepEqual(decoder.push(encoded), [
    { type: "bridge:request", value: "x" },
  ]);
  decoder.finish();
});

test("keeps an idle connection open only while the broker has work", async (t) => {
  if (process.platform !== "linux") return;
  const runtimeDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "continue-runtime-"),
  );
  runtimeDirectories.push(runtimeDirectory);
  process.env.XDG_RUNTIME_DIR = runtimeDirectory;
  let busy = true;
  let connected: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => (connected = resolve));
  const bridge = new BrowserBridgeServer(
    "7e0c3f49-16b2-44c9-85c1-a6d64d76f170",
    "2.10.0",
    () => connected?.(),
    undefined,
    () => busy,
  );
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { socketPath } = await bridge.start();
    const socket = net.createConnection({ path: socketPath });
    const closed = once(socket, "close");
    socket.write(encodeNativeMessage({ type: "test:message" }));
    await ready;
    t.mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(socket.destroyed, false);
    busy = false;
    t.mock.timers.tick(60_000);
    await closed;
  } finally {
    await bridge.stop();
  }
});
