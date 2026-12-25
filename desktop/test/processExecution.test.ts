/**
 * Deny-path tests for processExecution (ADR-02 / PR-1.2).
 *
 * Lightweight by design: `node --test` with Node's type stripping, no
 * build/Electron/Ollama. Run from desktop:
 *   node --test test/processExecution.test.ts
 * (No package.json script added: PR-1.1/1.3 both edit that file; the
 * test:security script can include this file once they land.)
 *
 * Windows tree-kill (taskkill /T) is NOT RUN here; POSIX process-group
 * kill is exercised against real grandchildren.
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import {
  executeArgv,
  executeRawShell,
  ProcessExecutionError,
  type ProcessAuditEvent,
  type RawShellPermission,
} from "../src/security/processExecution.ts";

let base: string;
let ws: string;
let outside: string;

before(() => {
  base = mkdtempSync(path.join(tmpdir(), "process-exec-"));
  ws = path.join(base, "ws");
  outside = path.join(base, "outside");
  mkdirSync(ws);
  mkdirSync(outside);
});

after(() => {
  rmSync(base, { recursive: true, force: true });
});

const node = process.execPath;
const echoArgv = "console.log(JSON.stringify(process.argv.slice(1)))";

test("argv metacharacters are inert data, not shell", async () => {
  const marker = path.join(ws, "pwned");
  const args = [
    "; touch pwned",
    "$(touch pwned)",
    "`touch pwned`",
    "a b",
    "x && touch pwned",
    "*",
  ];
  const result = await executeArgv({
    executable: node,
    args: ["-e", echoArgv, ...args],
    cwd: ws,
    workspaceRoots: [ws],
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), args);
  assert.equal(existsSync(marker), false);
});

test("raw shell denied without explicit per-run user grant", async () => {
  const denied = (error: unknown): boolean =>
    error instanceof ProcessExecutionError &&
    error.code === "RAW_SHELL_NOT_PERMITTED";
  await assert.rejects(
    executeRawShell({ command: "echo hi", cwd: ws, workspaceRoots: [ws] }),
    denied,
  );
  // Remembered-rule / autonomous grants must never satisfy raw shell,
  // even if a caller casts them past the type.
  for (const grantedBy of ["rule", "autonomous", "remembered"]) {
    await assert.rejects(
      executeRawShell({
        command: "echo hi",
        cwd: ws,
        workspaceRoots: [ws],
        permission: {
          kind: "raw-shell",
          grantedBy,
        } as unknown as RawShellPermission,
      }),
      denied,
    );
  }
});

test("raw shell runs only with explicit user grant; audit redacts command", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX shell assertion; Windows cmd path NOT RUN");
    return;
  }
  const audits: ProcessAuditEvent[] = [];
  const result = await executeRawShell({
    command: "echo raw-ok && echo second",
    cwd: ws,
    workspaceRoots: [ws],
    permission: { kind: "raw-shell", grantedBy: "user-explicit" },
    onAudit: (event) => audits.push(event),
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /raw-ok/);
  assert.equal(audits.length, 1);
  assert.ok(!JSON.stringify(audits[0]).includes("raw-ok"));
});

test("provider secrets are not inherited; declared grants are, by name in audit", async () => {
  process.env.FAKE_PROVIDER_API_KEY = "sk-should-not-leak";
  process.env.FAKE_DECLARED_GRANT = "granted-value";
  try {
    const audits: ProcessAuditEvent[] = [];
    const script =
      "console.log(JSON.stringify({key:process.env.FAKE_PROVIDER_API_KEY??null," +
      "grant:process.env.FAKE_DECLARED_GRANT??null,path:typeof process.env.PATH," +
      "explicit:process.env.EXPLICIT_ONE??null}))";
    const result = await executeArgv({
      executable: node,
      args: ["-e", script],
      cwd: ws,
      workspaceRoots: [ws],
      envGrantNames: ["FAKE_DECLARED_GRANT"],
      env: { EXPLICIT_ONE: "explicit-value" },
      onAudit: (event) => audits.push(event),
    });
    assert.deepEqual(JSON.parse(result.stdout), {
      key: null,
      grant: "granted-value",
      path: "string",
      explicit: "explicit-value",
    });
    assert.deepEqual(audits[0].envNamesGranted, [
      "EXPLICIT_ONE",
      "FAKE_DECLARED_GRANT",
    ]);
    const auditJson = JSON.stringify(audits[0]);
    assert.ok(!auditJson.includes("sk-should-not-leak"));
    assert.ok(!auditJson.includes("granted-value"));
    assert.ok(!auditJson.includes("explicit-value"));
  } finally {
    delete process.env.FAKE_PROVIDER_API_KEY;
    delete process.env.FAKE_DECLARED_GRANT;
  }
});

test("output is bounded with truncation marker; total bytes counted", async () => {
  const result = await executeArgv({
    executable: node,
    args: ["-e", "process.stdout.write('x'.repeat(100000))"],
    cwd: ws,
    workspaceRoots: [ws],
    maxOutputBytesPerStream: 1000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdoutBytes, 100000);
  assert.equal(result.truncated.stdout, true);
  assert.ok(
    result.stdout.length < 1100,
    `stdout length ${result.stdout.length}`,
  );
  assert.match(result.stdout, /\[output truncated at 1000 bytes\]$/);
});

test("cwd outside workspace and symlink escape are denied", async () => {
  const denied = (error: unknown): boolean =>
    error instanceof ProcessExecutionError &&
    error.code === "CWD_OUTSIDE_WORKSPACE";
  await assert.rejects(
    executeArgv({
      executable: node,
      args: ["-e", "console.log(1)"],
      cwd: outside,
      workspaceRoots: [ws],
    }),
    denied,
  );
  const link = path.join(ws, "escape");
  symlinkSync(outside, link, "dir");
  await assert.rejects(
    executeArgv({
      executable: node,
      args: ["-e", "console.log(1)"],
      cwd: link,
      workspaceRoots: [ws],
    }),
    denied,
  );
  // Subdirectory inside the workspace is fine.
  const sub = path.join(ws, "sub");
  mkdirSync(sub);
  const ok = await executeArgv({
    executable: node,
    args: ["-e", "console.log(process.cwd())"],
    cwd: sub,
    workspaceRoots: [ws],
  });
  assert.equal(ok.exitCode, 0);
});

test("workspace-local executable denied without write+execute grant", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX script assertion; Windows NOT RUN");
    return;
  }
  writeFileSync(path.join(ws, "script.sh"), "#!/bin/sh\necho local-ok\n", {
    mode: 0o755,
  });
  await assert.rejects(
    executeArgv({
      executable: "./script.sh",
      cwd: ws,
      workspaceRoots: [ws],
    }),
    (error: unknown) =>
      error instanceof ProcessExecutionError &&
      error.code === "WORKSPACE_EXECUTABLE_NOT_PERMITTED",
  );
  const ok = await executeArgv({
    executable: "./script.sh",
    cwd: ws,
    workspaceRoots: [ws],
    allowWorkspaceExecutable: true,
  });
  assert.match(ok.stdout, /local-ok/);
});

// Parent spawns a grandchild (same process group) that writes a marker
// after 900ms, then sleeps. If tree-kill works, the marker never appears.
function grandchildScript(marker: string): string {
  return (
    `const {spawn}=require('node:child_process');` +
    `spawn(process.execPath,['-e',` +
    ` "setTimeout(()=>require('node:fs').writeFileSync('${marker}','x'),900)"],` +
    `{stdio:'ignore'});` +
    `setTimeout(()=>{},30000);`
  );
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

test("timeout kills the whole tree, grandchildren included", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process-group assertion; Windows NOT RUN");
    return;
  }
  const marker = path.join(ws, "grandchild-timeout");
  const result = await executeArgv({
    executable: node,
    args: ["-e", grandchildScript(marker)],
    cwd: ws,
    workspaceRoots: [ws],
    timeoutMs: 200,
    killGraceMs: 200,
  });
  assert.equal(result.killReason, "timeout");
  assert.equal(result.exitCode, null);
  await sleep(1200);
  assert.equal(existsSync(marker), false);
});

test("cancel (AbortSignal) kills the whole tree promptly", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process-group assertion; Windows NOT RUN");
    return;
  }
  const marker = path.join(ws, "grandchild-cancel");
  const controller = new AbortController();
  const started = Date.now();
  const run = executeArgv({
    executable: node,
    args: ["-e", grandchildScript(marker)],
    cwd: ws,
    workspaceRoots: [ws],
    timeoutMs: 30_000,
    killGraceMs: 200,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 200);
  const result = await run;
  assert.equal(result.killReason, "cancelled");
  assert.ok(Date.now() - started < 5000, "cancel must not wait for timeout");
  await sleep(1200);
  assert.equal(existsSync(marker), false);
});

test("audit redacts secret-looking argv values", async () => {
  const audits: ProcessAuditEvent[] = [];
  await executeArgv({
    executable: node,
    args: [
      "-e",
      "console.log('ok')",
      "--",
      "--api-key",
      "sk-live-secret",
      "TOKEN=abc123secret",
      "--verbose",
    ],
    cwd: ws,
    workspaceRoots: [ws],
    context: { sessionId: "s1", permissionMode: "argv", approver: "user" },
    onAudit: (event) => audits.push(event),
  });
  assert.equal(audits.length, 1);
  const json = JSON.stringify(audits[0]);
  assert.ok(!json.includes("sk-live-secret"));
  assert.ok(!json.includes("abc123secret"));
  assert.ok(audits[0].argv.includes("[redacted]"));
  assert.equal(audits[0].exitCode, 0);
});

test("non-zero exit and spawn failure surface distinctly", async () => {
  const result = await executeArgv({
    executable: node,
    args: ["-e", "console.error('boom');process.exit(3)"],
    cwd: ws,
    workspaceRoots: [ws],
  });
  assert.equal(result.exitCode, 3);
  assert.match(result.stderr, /boom/);
  await assert.rejects(
    executeArgv({
      executable: "definitely-not-a-real-binary-xyz",
      cwd: ws,
      workspaceRoots: [ws],
    }),
    (error: unknown) =>
      error instanceof ProcessExecutionError && error.code === "SPAWN_FAILED",
  );
});
