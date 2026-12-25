import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  encodeNativeMessage,
  isAllowedExtensionOrigin,
  NativeMessageDecoder,
} from "../src/nativeHost/protocol.mjs";

const EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop";
const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const HOST_PATH = join(TEST_DIR, "../src/nativeHost/main.mjs");

function frameWithLength(length, body = Buffer.alloc(0)) {
  const header = Buffer.alloc(4);
  header.writeUInt32LE(length, 0);
  return Buffer.concat([header, body]);
}

function createRuntimeDirectory() {
  const directory = mkdtempSync(join(tmpdir(), "continue-native-host-test-"));
  chmodSync(directory, 0o700);
  return directory;
}

function invokeHostInput(origin, input) {
  const runtimeDirectory = createRuntimeDirectory();
  try {
    return spawnSync(
      process.execPath,
      [HOST_PATH, origin],
      {
        env: {
          ...process.env,
          CONTINUE_BROWSER_EXTENSION_ID: EXTENSION_ID,
          XDG_RUNTIME_DIR: runtimeDirectory,
        },
        input,
      },
    );
  } finally {
    rmSync(runtimeDirectory, { recursive: true, force: true });
  }
}

function invokeHost(origin, message) {
  return invokeHostInput(origin, encodeNativeMessage(message));
}

test("Native Messaging frames round-trip through the encoder and decoder", () => {
  const value = { type: "bridge:discover", requestId: "request-1" };
  const decoder = new NativeMessageDecoder();

  assert.deepEqual(decoder.push(encodeNativeMessage(value)), [value]);
  decoder.finish();
});

test("decoder accepts a frame split across arbitrary chunk boundaries", () => {
  const encoded = encodeNativeMessage({ type: "bridge:discover" });
  const decoder = new NativeMessageDecoder();

  assert.deepEqual(decoder.push(encoded.subarray(0, 2)), []);
  assert.deepEqual(decoder.push(encoded.subarray(2, 7)), []);
  assert.deepEqual(decoder.push(encoded.subarray(7)), [
    { type: "bridge:discover" },
  ]);
  decoder.finish();
});

test("decoder accepts multiple coalesced frames in one input chunk", () => {
  const first = { type: "bridge:discover", requestId: "one" };
  const second = { type: "bridge:select", requestId: "two" };
  const decoder = new NativeMessageDecoder();
  const encoded = Buffer.concat([
    encodeNativeMessage(first),
    encodeNativeMessage(second),
  ]);

  assert.deepEqual(decoder.push(encoded), [first, second]);
  decoder.finish();
});

test("encoder and decoder accept a payload exactly at the configured limit", () => {
  const maxBytes = 128;
  const emptyBytes = Buffer.byteLength(JSON.stringify({ value: "" }));
  const message = { value: "x".repeat(maxBytes - emptyBytes) };
  const decoder = new NativeMessageDecoder(maxBytes);
  const encoded = encodeNativeMessage(message, maxBytes);

  assert.equal(encoded.readUInt32LE(0), maxBytes);
  assert.deepEqual(decoder.push(encoded), [message]);
  decoder.finish();
});

test("encoder rejects non-object and oversized payloads", () => {
  assert.throws(() => encodeNativeMessage(null), /JSON object/);
  assert.throws(
    () => encodeNativeMessage(["not", "an", "object"]),
    /JSON object/,
  );
  assert.throws(
    () => encodeNativeMessage({ value: "x".repeat(64 * 1024) }),
    /byte limit/,
  );
});

test("decoder rejects zero-length and oversized frames", () => {
  for (const length of [0, 64 * 1024 + 1]) {
    const decoder = new NativeMessageDecoder();
    assert.throws(() => decoder.push(frameWithLength(length)), /frame length/);
    assert.throws(() => decoder.push(Buffer.alloc(0)), /unusable/);
  }
});

test("decoder rejects invalid UTF-8 and malformed JSON", () => {
  const invalidUtf8 = frameWithLength(1, Buffer.from([0xff]));
  const malformedJson = frameWithLength(1, Buffer.from("{"));

  assert.throws(
    () => new NativeMessageDecoder().push(invalidUtf8),
    /Invalid Native Messaging JSON frame/,
  );
  assert.throws(
    () => new NativeMessageDecoder().push(malformedJson),
    /Invalid Native Messaging JSON frame/,
  );
});

test("decoder rejects JSON primitives and arrays", () => {
  for (const body of [
    Buffer.from("null"),
    Buffer.from("[]"),
    Buffer.from('"text"'),
  ]) {
    const decoder = new NativeMessageDecoder();
    assert.throws(
      () => decoder.push(frameWithLength(body.length, body)),
      /JSON object/,
    );
  }
});

test("decoder reports truncated frames at end of stream", () => {
  const encoded = encodeNativeMessage({ type: "bridge:discover" });
  const decoder = new NativeMessageDecoder();

  decoder.push(encoded.subarray(0, encoded.length - 1));
  assert.throws(() => decoder.finish(), /Truncated Native Messaging frame/);
  assert.throws(() => decoder.push(Buffer.alloc(0)), /unusable/);
});

test("decoder rejects data after a clean end of stream", () => {
  const decoder = new NativeMessageDecoder();
  decoder.finish();
  assert.throws(() => decoder.push(Buffer.alloc(0)), /already been closed/);
});

test("extension origin check accepts only the pinned canonical origin", () => {
  assert.equal(
    isAllowedExtensionOrigin(
      `chrome-extension://${EXTENSION_ID}/`,
      EXTENSION_ID,
    ),
    true,
  );
  for (const origin of [
    `chrome-extension://${EXTENSION_ID}`,
    `chrome-extension://${EXTENSION_ID}/extra`,
    `chrome-extension://${EXTENSION_ID}/?query=1`,
    `http://${EXTENSION_ID}/`,
    "chrome-extension://otherextensionidotherextensionid/",
    undefined,
  ]) {
    assert.equal(isAllowedExtensionOrigin(origin, EXTENSION_ID), false);
  }
  assert.equal(
    isAllowedExtensionOrigin(
      `chrome-extension://${EXTENSION_ID}/`,
      "*",
    ),
    false,
  );
});

test("host responds only to the non-sensitive pairing-state probe", () => {
  const result = invokeHost(
    `chrome-extension://${EXTENSION_ID}/`,
    { type: "bridge:ping" },
  );

  assert.equal(result.status, 0, result.stderr.toString("utf8"));
  const decoder = new NativeMessageDecoder();
  const messages = decoder.push(result.stdout);
  decoder.finish();
  assert.deepEqual(messages, [
    { type: "bridge:pong", protocolVersion: 1, state: "unpaired" },
  ]);
});

test("host fails closed for an unpinned extension origin", () => {
  const result = invokeHost(
    "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
    { type: "bridge:ping" },
  );

  assert.notEqual(result.status, 0);
  assert.equal(result.stdout.length, 0);
});

test("host rejects all operations beyond its unauthenticated probe", () => {
  const result = invokeHost(
    `chrome-extension://${EXTENSION_ID}/`,
    { type: "pair:start", secret: "must-not-be-reflected" },
  );

  assert.notEqual(result.status, 0);
  assert.equal(result.stdout.length, 0);
  assert.equal(result.stderr.includes("must-not-be-reflected"), false);
});

test("host handles coalesced control frames before connecting", () => {
  const input = Buffer.concat([
    encodeNativeMessage({ type: "bridge:ping" }),
    encodeNativeMessage({ type: "bridge:ping" }),
  ]);
  const result = invokeHostInput(
    `chrome-extension://${EXTENSION_ID}/`,
    input,
  );

  assert.equal(result.status, 0, result.stderr.toString("utf8"));
  const decoder = new NativeMessageDecoder();
  const messages = decoder.push(result.stdout);
  decoder.finish();
  assert.deepEqual(messages, [
    { type: "bridge:pong", protocolVersion: 1, state: "unpaired" },
    { type: "bridge:pong", protocolVersion: 1, state: "unpaired" },
  ]);
});

test("host preserves a partial frame across the desktop socket handoff", async () => {
  const runtimeDirectory = await mkdtemp(join(tmpdir(), "continue-native-host-"));
  await chmod(runtimeDirectory, 0o700);
  const baseDirectory = join(runtimeDirectory, "continue-browser");
  const instancesDirectory = join(baseDirectory, "instances");
  const socketsDirectory = join(baseDirectory, "sockets");
  await mkdir(instancesDirectory, { recursive: true, mode: 0o700 });
  await mkdir(socketsDirectory, { recursive: true, mode: 0o700 });

  const installationId = "11111111-2222-4333-8444-555555555555";
  const socketPath = join(socketsDirectory, "desktop.sock");
  const server = createServer();
  server.listen(socketPath);
  await once(server, "listening");
  await chmod(socketPath, 0o600);
  await writeFile(
    join(instancesDirectory, installationId + ".json"),
    JSON.stringify({
      installationId,
      protocolVersion: 1,
      socketPath,
      desktopVersion: "test",
      pid: process.pid,
      createdAt: Date.now(),
    }),
    { mode: 0o600 },
  );

  const child = spawn(
    process.execPath,
    [HOST_PATH, `chrome-extension://${EXTENSION_ID}/`],
    {
      env: {
        ...process.env,
        CONTINUE_BROWSER_EXTENSION_ID: EXTENSION_ID,
        XDG_RUNTIME_DIR: runtimeDirectory,
      },
    },
  );
  const stderr = [];
  child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
  const receivedMessage = new Promise((resolve, reject) => {
    server.on("connection", (socket) => {
      const decoder = new NativeMessageDecoder();
      socket.on("data", (chunk) => {
        try {
          const messages = decoder.push(chunk);
          if (messages.length > 0) resolve(messages[0]);
        } catch (error) {
          reject(error);
        }
      });
      socket.on("error", reject);
    });
  });
  const connected = once(server, "connection");
  const connectFrame = encodeNativeMessage({
    type: "bridge:connect",
    installationId,
  });
  const request = { type: "browser/request", requestId: "handoff-1" };
  const requestFrame = encodeNativeMessage(request);
  child.stdin.write(
    Buffer.concat([connectFrame, requestFrame.subarray(0, 5)]),
  );
  await connected;
  child.stdin.end(requestFrame.subarray(5));

  try {
    assert.deepEqual(await receivedMessage, request);
    const [status] = await once(child, "close");
    assert.equal(status, 0, Buffer.concat(stderr).toString("utf8"));
  } finally {
    if (child.exitCode === null) child.kill();
    server.close();
    await once(server, "close");
    await rm(runtimeDirectory, { recursive: true, force: true });
  }
});

test("host buffers a Native Messaging frame split across stdin chunks", async () => {
  const runtimeDirectory = createRuntimeDirectory();
  const child = spawn(
    process.execPath,
    [HOST_PATH, `chrome-extension://${EXTENSION_ID}/`],
    {
      env: {
        ...process.env,
        CONTINUE_BROWSER_EXTENSION_ID: EXTENSION_ID,
        XDG_RUNTIME_DIR: runtimeDirectory,
      },
    },
  );
  const stdout = [];
  const stderr = [];
  child.stdout.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
  child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
  const closed = once(child, "close");
  const encoded = encodeNativeMessage({ type: "bridge:ping" });
  child.stdin.write(encoded.subarray(0, 2));
  await new Promise((resolve) => setTimeout(resolve, 10));
  child.stdin.end(encoded.subarray(2));
  const [status] = await closed;
  rmSync(runtimeDirectory, { recursive: true, force: true });

  assert.equal(status, 0, Buffer.concat(stderr).toString("utf8"));
  const decoder = new NativeMessageDecoder();
  const messages = decoder.push(Buffer.concat(stdout));
  decoder.finish();
  assert.deepEqual(messages, [
    { type: "bridge:pong", protocolVersion: 1, state: "unpaired" },
  ]);
});
