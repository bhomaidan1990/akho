/**
 * Deny-path tests for IPC envelope hardening (ADR-04 / PR-1.5).
 * Lightweight: node --test with type stripping. Run: npm run test:ipc
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  checkHandshake,
  IPC_SCHEMA_VERSION,
  LineBuffer,
  PendingRequests,
  stampEnvelope,
  validateEnvelope,
} from "../src/ipc/envelope.ts";
import { IPCMessengerBase } from "../src/engine/IpcMessenger.ts";

const good = { messageType: "chat", messageId: "m1", data: { x: 1 } };

test("accepts current traffic and stamped envelope", () => {
  assert.equal(validateEnvelope(good).ok, true);
  const stamped = stampEnvelope(good, {
    engineGeneration: 3,
    workspaceId: "w1",
  });
  assert.equal(stamped.schemaVersion, IPC_SCHEMA_VERSION);
  assert.equal(
    validateEnvelope(stamped, { engineGeneration: 3, workspaceId: "w1" }).ok,
    true,
  );
  assert.equal(validateEnvelope(JSON.stringify(stamped)).ok, true);
});

test("rejects malformed", () => {
  for (const raw of [
    "not json",
    "{}",
    '{"messageType":1,"messageId":"x"}',
    42,
    null,
  ]) {
    const r = validateEnvelope(raw as any);
    assert.equal(r.ok, false, String(raw));
    if (!r.ok) assert.equal(r.reason, "malformed");
  }
});

test("rejects oversized before parse", () => {
  const r = validateEnvelope("x".repeat(100), { maxBytes: 10 });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "oversized");
});

test("line buffer joins split lines and drops one that never ends", () => {
  const lines = new LineBuffer(10);
  assert.deepEqual(lines.push("one\r\ntw"), ["one"]);
  assert.deepEqual(lines.push("o\r"), []);
  assert.deepEqual(lines.push("\n"), ["two"]);
  assert.deepEqual(lines.push("x".repeat(11)), []);
  assert.deepEqual(lines.push("y".repeat(11) + "\r"), []);
  assert.deepEqual(lines.push("\nthree\r\n"), ["three"]);
});

test("rejects unsupported version and stale generation and wrong workspace", () => {
  const v = validateEnvelope({ ...good, schemaVersion: 99 });
  assert.equal(v.ok, false);
  if (!v.ok) assert.equal(v.reason, "unsupported-version");
  const g = validateEnvelope(
    { ...good, engineGeneration: 1 },
    { engineGeneration: 2 },
  );
  assert.equal(g.ok, false);
  if (!g.ok) assert.equal(g.reason, "stale-generation");
  const w = validateEnvelope(
    { ...good, workspaceId: "a" },
    { workspaceId: "b" },
  );
  assert.equal(w.ok, false);
  if (!w.ok) assert.equal(w.reason, "wrong-workspace");
});

test("handshake fail-closed", () => {
  assert.equal(
    checkHandshake({ schemaVersion: IPC_SCHEMA_VERSION, engineGeneration: 1 })
      .ok,
    true,
  );
  assert.equal(
    checkHandshake({ schemaVersion: 2, engineGeneration: 1 }).ok,
    false,
  );
  assert.equal(checkHandshake({}).ok, false);
  assert.equal(checkHandshake(null).ok, false);
});

test("pending: settle, stale response dropped, timeout, exit rejects all", async () => {
  const p = new PendingRequests<string>(20);
  const a = p.register("a", 2);
  assert.equal(p.settle("a", "stale", 1), false); // dropped
  assert.equal(p.settle("unknown", "x", 2), false);
  assert.equal(p.settle("a", "ok", 2), true);
  assert.equal(await a, "ok");

  const t = p.register("t", 2);
  await assert.rejects(t, /timed out/);

  const e1 = p.register("e1", 2);
  const e2 = p.register("e2", 2);
  p.rejectAll("engine-exit", "engine exited");
  await assert.rejects(e1, /engine exited/);
  await assert.rejects(e2, /engine exited/);
  assert.equal(p.size, 0);
});

test("an aborted handler answers with an error but is not reported as a failure", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const frames: any[] = [];
  const ipc = new (class extends IPCMessengerBase<any, any> {
    _sendMsg(msg: any) {
      frames.push(msg);
    }
  })();
  const failures: unknown[] = [];
  ipc.onError((_msg, err) => failures.push(err));
  ipc.on("llm/compileChat", async () => {
    throw new DOMException("This operation was aborted", "AbortError");
  });
  ipc.on("history/list", async () => {
    throw new Error("disk full");
  });
  for (const messageType of ["llm/compileChat", "history/list"]) {
    (ipc as any)._handleData(
      JSON.stringify({ messageType, messageId: messageType }) + "\r\n",
    );
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    frames.map((frame) => [frame.messageType, frame.data.status]),
    [
      ["llm/compileChat", "error"],
      ["history/list", "error"],
    ],
  );
  assert.deepEqual(
    failures.map((err) => (err as Error).message),
    ["disk full"],
  );
  assert.equal(warn.mock.callCount(), 1);
  assert.match(
    String(warn.mock.calls[0].arguments[0]),
    /^\[error\] \{"category":"ipc","source":"history\/list","message":"disk full","popup":true\}\n/,
  );
});

test("oversized success result answers error without failure reporting", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const frames: any[] = [];
  const ipc = new (class extends IPCMessengerBase<any, any> {
    _sendMsg(msg: any) {
      if (msg.data?.status === "success") {
        throw new Error(
          "Result exceeds the 8388608-byte IPC limit. Use smaller batches or downscale large images before reading them.",
        );
      }
      frames.push(msg);
    }
  })();
  const failures: unknown[] = [];
  ipc.onError((_msg, err) => failures.push(err));
  ipc.on("history/load", async () => ({ history: "x".repeat(100) }));
  (ipc as any)._handleData(
    JSON.stringify({ messageType: "history/load", messageId: "big" }) + "\r\n",
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].data.status, "error");
  assert.match(frames[0].data.error, /IPC limit/);
  assert.deepEqual(failures, []);
  assert.equal(warn.mock.callCount(), 0);
});
