/**
 * Unit tests for the engine lifecycle manager (Phase 2 PR-2.2).
 * Lightweight: fake child process, no Electron/Ollama/build.
 * Run: npm run test:engine-lifecycle
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { MAX_MESSAGE_BYTES } from "../src/ipc/envelope.ts";
import {
  EngineManager,
  EngineManagerRegistry,
  EngineStoppedError,
  type EngineMessage,
} from "../src/main/engineManager.ts";

class FakeChild extends EventEmitter {
  pid = 424242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdout = new EventEmitter();
  written: any[] = [];
  stdin = {
    writable: true,
    write: (line: string) => {
      this.written.push(JSON.parse(line));
      return true;
    },
    end: () => {
      this.stdin.writable = false;
    },
    on: () => undefined,
  };

  emitLine(msg: object) {
    this.stdout.emit("data", Buffer.from(JSON.stringify(msg) + "\r\n"));
  }

  ready(generation: number, workspaceId = "ws-1") {
    this.emitLine({
      messageType: "engine/ready",
      messageId: `ready-${generation}`,
      data: { schemaVersion: 1, engineGeneration: generation, workspaceId },
      schemaVersion: 1,
      engineGeneration: generation,
      workspaceId,
    });
  }

  exit(code: number | null = 0, signal: NodeJS.Signals | null = null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}

function harness(extra: object = {}) {
  const children: FakeChild[] = [];
  const kills: { child: FakeChild; signal: string }[] = [];
  const messages: EngineMessage[] = [];
  const states: string[] = [];
  const manager = new EngineManager({
    workspaceId: "ws-1",
    workspacePath: "/tmp/ws",
    spawnSpec: () => ({ command: "engine", args: ["/tmp/ws"], env: {} }),
    onMessage: (msg) => messages.push(msg),
    onStateChange: (state) => states.push(state),
    spawnFn: (() => {
      const child = new FakeChild();
      child.pid = 1000 + children.length;
      children.push(child);
      return child;
    }) as any,
    killTreeFn: ((child: FakeChild, signal: string) => {
      kills.push({ child, signal });
      // SIGTERM is honoured immediately unless a test overrides by
      // replacing killTreeFn behaviour via `honourTerm=false` below.
      if ((harness as any).honourTerm !== false) {
        queueMicrotask(() => {
          if (child.exitCode === null) child.exit(null, signal as any);
        });
      }
    }) as any,
    stopGraceMs: 20,
    readyTimeoutMs: 50,
    ...extra,
  });
  return { manager, children, kills, messages, states };
}

test("start: starting -> ready, queue flushed, generation stamped, no duplicate spawn", async () => {
  const { manager, children } = harness();
  const p1 = manager.start();
  const p2 = manager.start();
  assert.equal(manager.state, "starting");
  manager.send({ messageType: "chat", messageId: "m1", data: {} });
  assert.equal(children.length, 1); // duplicate start did not spawn
  assert.equal(children[0].written.length, 0); // queued until ready
  children[0].ready(1);
  await Promise.all([p1, p2]);
  assert.equal(manager.state, "ready");
  assert.equal(manager.engineGeneration, 1);
  assert.equal(children[0].written.length, 1);
  assert.equal(children[0].written[0].engineGeneration, 1);
  assert.equal(children[0].written[0].workspaceId, "ws-1");
  assert.equal(children[0].written[0].schemaVersion, 1);
  await manager.start(); // ready: no-op
  assert.equal(children.length, 1);
  await manager.stop();
  assert.equal(manager.state, "stopped");
});

test("stdout keeps multi-byte characters split across chunks", async () => {
  const { manager, children, messages } = harness();
  const started = manager.start();
  children[0].ready(1);
  await started;
  const content = "مرحبا 你好 😀";
  const bytes = Buffer.from(
    JSON.stringify({
      messageType: "llm/streamChat",
      messageId: "utf8",
      data: { content },
      schemaVersion: 1,
      engineGeneration: 1,
      workspaceId: "ws-1",
    }) + "\r\n",
  );
  const split = bytes.indexOf(Buffer.from("你")) + 1;
  children[0].stdout.emit("data", bytes.subarray(0, split));
  children[0].stdout.emit("data", bytes.subarray(split));
  const received = messages.find((msg) => msg.messageId === "utf8");
  assert.equal((received?.data as { content: string }).content, content);
  await manager.stop();
});

test("busy while a tracked request is in flight; terminal frame settles it", async () => {
  const { manager, children, messages } = harness();
  const started = manager.start();
  children[0].ready(1);
  await started;
  const msg = { messageType: "llm/streamChat", messageId: "s1", data: {} };
  manager.send(msg);
  const pending = manager.trackRequest(msg)!;
  assert.equal(manager.state, "busy");
  children[0].emitLine({
    messageType: "llm/streamChat",
    messageId: "s1",
    data: { done: false, content: "chunk", status: "success" },
    engineGeneration: 1,
    workspaceId: "ws-1",
  });
  assert.equal(manager.state, "busy"); // streaming chunk does not settle
  children[0].emitLine({
    messageType: "llm/streamChat",
    messageId: "s1",
    data: { done: true, content: "end", status: "success" },
    engineGeneration: 1,
    workspaceId: "ws-1",
  });
  assert.equal((await pending).data.content, "end");
  assert.equal(manager.state, "ready");
  assert.equal(messages.length, 2);
  await manager.stop();
});

test("oversized chat history returns a terminal error without hanging or writing it", async () => {
  const { manager, children, messages } = harness();
  const started = manager.start();
  children[0].ready(1);
  await started;
  const msg = {
    messageType: "llm/streamChat",
    messageId: "images",
    data: { messages: ["a".repeat(MAX_MESSAGE_BYTES)] },
  };
  manager.send(msg);
  const reply = await manager.trackRequest(msg)!;
  assert.equal(reply.data.status, "error");
  assert.equal(reply.data.done, true);
  assert.match(reply.data.error, /IPC limit/);
  assert.equal(messages[0].messageId, msg.messageId);
  assert.equal(children[0].written.length, 0);
  assert.equal(manager.state, "ready");
  await manager.stop();
});

test("oversized screenshot replies return one bounded error to the engine without recapturing", async () => {
  const { manager, children, messages } = harness();
  const started = manager.start();
  const child = children[0];
  child.ready(1);
  await started;
  const request = { messageType: "captureScreenshot", messageId: "capture" };
  child.emitLine(request);
  const dataUrl = "data:image/jpeg;base64," + "A".repeat(MAX_MESSAGE_BYTES);
  manager.send({ ...messages[0], data: [{ dataUrl }] });
  await Promise.resolve();
  assert.equal(messages.length, 1);
  assert.equal(child.written.length, 1);
  const [reply] = child.written;
  assert.equal(reply.messageType, request.messageType);
  assert.equal(reply.messageId, request.messageId);
  assert.equal(reply.engineGeneration, 1);
  assert.equal(reply.workspaceId, "ws-1");
  assert.equal(reply.data.status, "error");
  assert.equal(reply.data.done, true);
  assert.match(reply.data.error, /IPC limit.*CONTINUE_SCREENSHOT_MAX_WIDTH/);
  assert.ok(Buffer.byteLength(JSON.stringify(reply)) < MAX_MESSAGE_BYTES);
  assert.equal(manager.state, "ready");
  await manager.stop();
});

test("restart: coalesced, awaited stop before spawn, generation bump, pending rejected", async () => {
  const { manager, children, kills, states } = harness();
  const started = manager.start();
  children[0].ready(1);
  await started;
  const msg = { messageType: "chat", messageId: "r1", data: {} };
  manager.send(msg);
  const pending = manager.trackRequest(msg)!;
  const rejection = assert.rejects(
    pending,
    (e: any) =>
      e instanceof EngineStoppedError && e.code === "engine-restarting",
  );

  const r1 = manager.restart();
  const r2 = manager.restart();
  const r3 = manager.restart();
  assert.equal(manager.state, "restarting");
  // Old engine must exit before the replacement spawns.
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(children.length, 2);
  assert.notEqual(children[0].exitCode ?? children[0].signalCode, null);
  assert.deepEqual(
    kills.map((k) => k.signal),
    ["SIGTERM"],
  );
  children[1].ready(2);
  await Promise.all([r1, r2, r3]);
  await rejection;
  assert.equal(manager.engineGeneration, 2);
  assert.equal(manager.state, "ready");
  assert.ok(states.includes("restarting"));

  // Stale-generation and replaced-child output is dropped.
  children[0].emitLine({
    messageType: "chat",
    messageId: "late",
    data: {},
    engineGeneration: 1,
    workspaceId: "ws-1",
  });
  children[1].emitLine({
    messageType: "chat",
    messageId: "stale",
    data: {},
    engineGeneration: 1,
    workspaceId: "ws-1",
  });
  await manager.stop();
});

test("crash: state crashed, pending rejected, send throws, manual restart recovers", async () => {
  let crashed: any;
  const { manager, children } = harness({
    onCrash: (info: any) => (crashed = info),
  });
  const started = manager.start();
  children[0].ready(1);
  await started;
  const msg = { messageType: "chat", messageId: "c1", data: {} };
  manager.send(msg);
  const pending = manager.trackRequest(msg)!;
  const rejection = assert.rejects(
    pending,
    (e: any) => e instanceof EngineStoppedError && e.code === "engine-crashed",
  );
  children[0].exit(1);
  await rejection;
  assert.equal(manager.state, "crashed");
  assert.equal(crashed.code, 1);
  assert.equal(crashed.expected, false);
  assert.throws(
    () => manager.send({ messageType: "chat", messageId: "x", data: {} }),
    EngineStoppedError,
  );
  const restarted = manager.restart();
  await new Promise((r) => setTimeout(r, 5));
  children[1].ready(2);
  await restarted;
  assert.equal(manager.state, "ready");
  await manager.stop();
});

test("stop: SIGTERM then SIGKILL escalation after grace, pending rejected, idempotent", async () => {
  (harness as any).honourTerm = false;
  try {
    const { manager, children, kills } = harness();
    // Override: only SIGKILL exits.
    (manager as any).opts.killTreeFn = (child: FakeChild, signal: string) => {
      kills.push({ child, signal });
      if (signal === "SIGKILL") {
        queueMicrotask(() => child.exit(null, "SIGKILL"));
      }
    };
    const started = manager.start();
    children[0].ready(1);
    await started;
    const msg = { messageType: "chat", messageId: "k1", data: {} };
    manager.send(msg);
    const pending = manager.trackRequest(msg)!;
    const rejection = assert.rejects(pending, /Engine stopped/);
    const s1 = manager.stop();
    const s2 = manager.stop();
    assert.equal(manager.state, "stopping");
    await Promise.all([s1, s2]);
    await rejection;
    assert.deepEqual(
      kills.map((k) => k.signal),
      ["SIGTERM", "SIGKILL"],
    );
    assert.equal(manager.state, "stopped");
    await manager.stop(); // idempotent
  } finally {
    (harness as any).honourTerm = true;
  }
});

for (const [platform, stdinOpenAtKill] of [
  ["win32", true],
  ["linux", false],
] as const) {
  test(`stop on ${platform} ${stdinOpenAtKill ? "keeps" : "closes"} engine stdin before the tree is killed`, async (t) => {
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    t.after(() => Object.defineProperty(process, "platform", original));
    Object.defineProperty(process, "platform", {
      ...original,
      value: platform,
    });
    const stdinOpen: boolean[] = [];
    const { manager, children } = harness({
      killTreeFn: (child: FakeChild) => {
        stdinOpen.push(child.stdin.writable);
        queueMicrotask(() => child.exit(0));
      },
    });
    const started = manager.start();
    children[0].ready(1);
    await started;
    await manager.stop();
    assert.deepEqual(stdinOpen, [stdinOpenAtKill]);
  });
}

test("ready timeout is a crash, not a hang; queue overflow throws", async () => {
  const { manager, children, kills } = harness({ maxQueuedMessages: 1 });
  const started = manager.start();
  const rejection = assert.rejects(started, /did not signal ready/);
  manager.send({ messageType: "a", messageId: "q1", data: {} });
  assert.throws(
    () => manager.send({ messageType: "b", messageId: "q2", data: {} }),
    /queue is full/,
  );
  await rejection;
  assert.equal(manager.state, "crashed");
  assert.ok(kills.some((k) => k.signal === "SIGTERM"));
  assert.equal(children.length, 1);
});

test("handshake mismatch refused fail-closed", async () => {
  const { manager, children } = harness();
  const started = manager.start();
  const rejection = assert.rejects(started, /handshake refused/);
  children[0].ready(99); // wrong generation
  await rejection;
  assert.equal(manager.state, "crashed");
});

test("auto-restart bounded with backoff, then stays crashed", async () => {
  const { manager, children } = harness({
    autoRestart: { maxAttempts: 2, backoffMs: 5, stableMs: 60_000 },
  });
  let started = manager.start();
  children[0].ready(1);
  await started;
  children[0].exit(1); // crash 1 -> auto restart (attempt 1)
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(children.length, 2);
  children[1].exit(1); // crash before ready -> attempt 2
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(children.length, 3);
  children[2].exit(1); // cap reached
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(children.length, 3);
  assert.equal(manager.state, "crashed");
  await manager.stop();
});

test("auto-restart stays bounded when the engine crashes shortly after ready", async () => {
  const { manager, children } = harness({
    autoRestart: { maxAttempts: 2, backoffMs: 1, stableMs: 60_000 },
  });
  const started = manager.start();
  children[0].ready(1);
  await started;
  for (let i = 0; i < 5; i++) {
    children.at(-1)!.exit(1);
    await new Promise((r) => setTimeout(r, 15));
    if (manager.state === "crashed") break;
    children.at(-1)!.ready(children.length);
  }
  assert.equal(children.length, 3);
  assert.equal(manager.state, "crashed");

  const restarted = manager.restart();
  await new Promise((r) => setTimeout(r, 5));
  children.at(-1)!.ready(children.length);
  await restarted;
  children.at(-1)!.exit(1);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(children.length, 5);
  await manager.stop();
});

test("a stable engine gets fresh auto-restart attempts", async () => {
  const { manager, children } = harness({
    autoRestart: { maxAttempts: 1, backoffMs: 1, stableMs: 20 },
  });
  const started = manager.start();
  children[0].ready(1);
  await started;
  for (let run = 2; run <= 4; run++) {
    await new Promise((r) => setTimeout(r, 30));
    children.at(-1)!.exit(1);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(children.length, run);
    children.at(-1)!.ready(run);
  }
  await manager.stop();
});

test("registry dedupes canonical paths (symlink/trailing slash) and stopAll stops trees", async () => {
  const dir = mkdtempSync(join(tmpdir(), "engine-mgr-"));
  const link = join(tmpdir(), `engine-mgr-link-${process.pid}`);
  symlinkSync(dir, link);
  const registry = new EngineManagerRegistry();
  let created = 0;
  const make = (canonical: string) => {
    created += 1;
    return new EngineManager({
      workspaceId: "ws-1",
      workspacePath: canonical,
      spawnSpec: () => ({ command: "engine", args: [], env: {} }),
      onMessage: () => undefined,
    });
  };
  const a = registry.acquire(dir, make);
  const b = registry.acquire(link + "/", make);
  const c = registry.acquire(join(dir, "sub", ".."), make);
  assert.equal(a.created, true);
  assert.equal(b.created, false);
  assert.equal(c.created, false);
  assert.equal(a.manager, b.manager);
  assert.equal(created, 1);
  await registry.stopAll(100);
  assert.equal(registry.size, 0);
});

test("registry reuses a manager acquired during shutdown", async () => {
  const registry = new EngineManagerRegistry();
  const { manager, children } = harness({
    killTreeFn: ((child: FakeChild, signal: string) => {
      setTimeout(() => {
        if (child.exitCode === null) child.exit(null, signal as any);
      }, 5);
    }) as any,
  });

  const first = registry.acquire("/tmp/ws", () => manager);
  assert.equal(first.created, true);
  const initialStart = manager.start();
  const initialStartRejected = assert.rejects(
    initialStart,
    /stopped before ready/,
  );
  const closing = registry.release("/tmp/ws");

  const reopened = registry.acquire("/tmp/ws", () => {
    throw new Error("reopen must reuse the stopping manager");
  });
  assert.equal(reopened.created, false);
  assert.equal(reopened.manager, manager);
  const reopenedStart = reopened.manager.start();
  assert.equal(manager.state, "restarting");
  manager.send({
    messageType: "chat",
    messageId: "reopen-queued",
    data: {},
  });

  await closing;
  await initialStartRejected;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(children.length, 2);
  children[1].ready(2);
  await reopenedStart;
  assert.equal(manager.state, "ready");
  assert.equal(children[1].written[0].messageId, "reopen-queued");
  assert.equal(registry.size, 1);

  await registry.release("/tmp/ws");
  assert.equal(manager.state, "stopped");
  assert.equal(registry.size, 0);
});

test("fire-and-forget and engine-originated replies are not tracked", async () => {
  const { manager, children } = harness();
  const started = manager.start();
  children[0].ready(1);
  await started;
  assert.equal(
    manager.trackRequest({ messageType: "abort", messageId: "s1", data: {} }),
    undefined,
  );
  // Engine-originated request reaches GUI; GUI reply with same id must
  // not become a pending entry that only settles on stop.
  children[0].emitLine({
    messageType: "showToast",
    messageId: "toast-1",
    data: ["info", "hi"],
    engineGeneration: 1,
    workspaceId: "ws-1",
  });
  assert.equal(
    manager.trackRequest({
      messageType: "showToast",
      messageId: "toast-1",
      data: "OK",
    }),
    undefined,
  );
  assert.equal(manager.pendingCount, 0);
  await manager.stop();
});

test("real tree cleanup: stop() reaps engine grandchildren (POSIX)", async (t) => {
  if (process.platform === "win32") {
    t.skip("Windows taskkill /T NOT RUN");
    return;
  }
  const script = `
    const { spawn } = require("node:child_process");
    const grandchild = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    process.stdout.write(JSON.stringify({
      messageType: "engine/ready", messageId: "ready-1",
      data: { schemaVersion: 1, engineGeneration: 1, workspaceId: "ws-1", grandchildPid: grandchild.pid },
      schemaVersion: 1, engineGeneration: 1, workspaceId: "ws-1",
    }) + "\\r\\n");
    setInterval(() => {}, 1000);
  `;
  let grandchildPid = 0;
  const manager = new EngineManager({
    workspaceId: "ws-1",
    workspacePath: "/tmp/ws",
    spawnSpec: () => ({
      command: process.execPath,
      args: ["-e", script],
      env: process.env,
    }),
    onMessage: () => undefined,
    stopGraceMs: 500,
    readyTimeoutMs: 5_000,
  });
  // Capture grandchild pid via a second ready-shaped probe: the ready
  // frame is consumed by the manager, so read it from /proc instead by
  // polling children of the engine pid.
  await manager.start();
  assert.equal(manager.state, "ready");
  const { execFileSync } = await import("node:child_process");
  const kids = execFileSync("pgrep", ["-P", String(manager.pid)], {
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(Number);
  assert.equal(kids.length, 1);
  grandchildPid = kids[0];
  await manager.stop();
  assert.equal(manager.state, "stopped");
  // Grandchild must be gone with the process group, not orphaned.
  await new Promise((r) => setTimeout(r, 100));
  assert.throws(() => process.kill(grandchildPid, 0), /ESRCH/);
});

test("stop during starting rejects the start waiter (no hang)", async () => {
  const { manager, children } = harness();
  const started = manager.start();
  const rejection = assert.rejects(started, /stopped before ready/);
  await manager.stop();
  await rejection;
  assert.equal(manager.state, "stopped");
  assert.equal(children.length, 1);
});

test("request queued during restarting settles from the new generation", async () => {
  const { manager, children } = harness();
  const started = manager.start();
  children[0].ready(1);
  await started;
  const restarted = manager.restart();
  assert.equal(manager.state, "restarting");
  const msg = { messageType: "chat", messageId: "q-restart", data: {} };
  manager.send(msg); // queued, flushed to generation 2
  const pending = manager.trackRequest(msg)!;
  await new Promise((r) => setTimeout(r, 5));
  children[1].ready(2);
  await restarted;
  assert.equal(children[1].written[0].messageId, "q-restart");
  assert.equal(children[1].written[0].engineGeneration, 2);
  children[1].emitLine({
    messageType: "chat",
    messageId: "q-restart",
    data: { done: true, content: "ok", status: "success" },
    engineGeneration: 2,
    workspaceId: "ws-1",
  });
  assert.equal((await pending).data.content, "ok");
  await manager.stop();
});
