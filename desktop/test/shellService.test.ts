/**
 * Deny-path tests for the shell panel service
 * (Phase 3 slice 3E). Lightweight: `node --test` with type stripping,
 * no build/Electron/Ollama. Run from desktop:
 *   node --test test/shellService.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import {
  argvNeedsConfirmation,
  ShellRunManager,
  ShellServiceError,
  SHELL_PANEL_LIMITS,
} from "../src/main/shellService.ts";
import type { ProcessAuditEvent } from "../src/security/processExecution.ts";

let base: string;
let ws: string;
let outside: string;

before(() => {
  base = mkdtempSync(path.join(tmpdir(), "shell-service-"));
  ws = path.join(base, "ws");
  outside = path.join(base, "outside");
  mkdirSync(ws, { recursive: true });
  mkdirSync(outside);
});

after(() => {
  rmSync(base, { recursive: true, force: true });
});

const node = process.execPath;
const deniedWith =
  (code: string) =>
  (error: unknown): boolean =>
    error instanceof ShellServiceError && error.code === code;

test("argv run: metacharacters are inert args, cwd confined to workspace", async () => {
  const manager = new ShellRunManager();
  const outcome = await manager.startArgv(ws, {
    executable: node,
    args: [
      "-e",
      "console.log(JSON.stringify(process.argv.slice(1)))",
      "; rm -rf /",
      "$(id)",
      "a|b",
    ],
  }).done;
  assert.equal(outcome.kind, "argv");
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(JSON.parse(outcome.stdout), ["; rm -rf /", "$(id)", "a|b"]);

  // CWD escape is denied by processExecution workspaceRoots.
  await assert.rejects(
    manager.startArgv(ws, {
      executable: node,
      args: ["-e", ""],
      cwd: outside,
    }).done,
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === "CWD_OUTSIDE_WORKSPACE",
  );
});

test("shells and destructive commands need confirmation in argv mode", async () => {
  for (const argv of [
    ["sh", "-c", "id"],
    ["/bin/bash", "-lc", "id"],
    ["cmd.exe", "/c", "dir"],
    ["C:\\Windows\\System32\\CMD.EXE", "/c", "dir"],
    ["env", "A=1", "sh", "-c", "id"],
    ["env", "-Ssh -c id"],
    ["find", ".", "-exec", "sh", "-c", "id", ";"],
    ["rm", "-rf", "build"],
    ["sudo", "ls"],
    ["format.com", "D:"],
  ]) {
    assert.equal(argvNeedsConfirmation(argv), true, argv.join(" "));
  }
  for (const argv of [
    ["git", "status", "--short"],
    ["npm", "run", "format"],
    ["echo", "; rm -rf /"],
    ["cat", "deploy.sh"],
  ]) {
    assert.equal(argvNeedsConfirmation(argv), false, argv.join(" "));
  }

  const request = { executable: "sh", args: ["-c", "echo hi there"] };
  await assert.rejects(
    new ShellRunManager().startArgv(ws, request).done,
    deniedWith("RAW_SHELL_NOT_GRANTED"),
  );
  const asked: string[] = [];
  const manager = (allow: boolean) =>
    new ShellRunManager({
      confirmRawShell: async ({ command }) => {
        asked.push(command);
        return allow;
      },
    });
  await assert.rejects(
    manager(false).startArgv(ws, request).done,
    deniedWith("RAW_SHELL_NOT_GRANTED"),
  );
  if (process.platform !== "win32") {
    const outcome = await manager(true).startArgv(ws, request).done;
    assert.equal(outcome.stdout.trim(), "hi there");
  }
  assert.equal(asked[0], 'sh -c "echo hi there"');
});

test("renderer-supplied grant/env fields are denied, not ignored", async () => {
  const manager = new ShellRunManager({
    confirmRawShell: async () => true,
  });
  for (const field of [
    "permission",
    "grant",
    "grantedBy",
    "autoApprove",
    "remember",
    "env",
    "envGrantNames",
    "shell",
    "allowWorkspaceExecutable",
  ]) {
    assert.throws(
      () =>
        manager.startRawShell(ws, {
          command: "echo hi",
          [field]: { kind: "raw-shell", grantedBy: "user-explicit" },
        } as never),
      deniedWith("FORBIDDEN_FIELD"),
      field,
    );
    assert.throws(
      () =>
        manager.startArgv(ws, {
          executable: "echo",
          [field]: true,
        } as never),
      deniedWith("FORBIDDEN_FIELD"),
      field,
    );
  }
});

test("raw shell denied without a confirmation channel", async () => {
  const manager = new ShellRunManager();
  await assert.rejects(
    manager.startRawShell(ws, { command: "echo hi" }).done,
    deniedWith("RAW_SHELL_NOT_GRANTED"),
  );
});

test("raw shell denied when confirmation declines or throws; grant never remembered", async () => {
  let calls = 0;
  const manager = new ShellRunManager({
    confirmRawShell: async () => {
      calls++;
      return calls === 1; // approve first run only
    },
  });
  const first = await manager.startRawShell(ws, {
    command: "echo raw-ok",
  }).done;
  assert.equal(first.exitCode, 0);
  assert.match(first.stdout, /raw-ok/);
  // Second identical command re-confirms and is denied: no remembered rule.
  await assert.rejects(
    manager.startRawShell(ws, { command: "echo raw-ok" }).done,
    deniedWith("RAW_SHELL_NOT_GRANTED"),
  );
  assert.equal(calls, 2);

  const broken = new ShellRunManager({
    confirmRawShell: async () => {
      throw new Error("dialog failed");
    },
  });
  await assert.rejects(
    broken.startRawShell(ws, { command: "echo hi" }).done,
    deniedWith("RAW_SHELL_NOT_GRANTED"),
  );
});

test("output caps are clamped to panel limits and truncation is reported", async () => {
  const audits: ProcessAuditEvent[] = [];
  const manager = new ShellRunManager({
    onAudit: (event) => audits.push(event),
  });
  const outcome = await manager.startArgv(ws, {
    executable: node,
    args: ["-e", "process.stdout.write('x'.repeat(100000))"],
    timeoutMs: 999_999_999,
    maxOutputBytesPerStream: 999_999_999,
  }).done;
  assert.equal(audits.length, 1);
  assert.equal(audits[0].timeoutMs, SHELL_PANEL_LIMITS.maxTimeoutMs);
  assert.equal(
    audits[0].maxOutputBytesPerStream,
    SHELL_PANEL_LIMITS.maxOutputBytesPerStream,
  );
  assert.equal(outcome.truncated.stdout, false); // 100k < 1MiB cap

  const capped = await manager.startArgv(ws, {
    executable: node,
    args: ["-e", "process.stdout.write('y'.repeat(5000))"],
    maxOutputBytesPerStream: 100,
  }).done;
  assert.equal(capped.truncated.stdout, true);
  assert.equal(capped.stdoutBytes, 5000);
  assert.match(capped.stdout, /output truncated at 100 bytes/);

  assert.throws(
    () =>
      manager.startArgv(ws, {
        executable: node,
        args: [],
        timeoutMs: 0,
      }),
    deniedWith("INVALID_REQUEST"),
  );
});

test("cancel kills a running run; unknown/finished ids are no-ops", async () => {
  const manager = new ShellRunManager();
  const handle = manager.startArgv(ws, {
    executable: node,
    args: ["-e", "setTimeout(() => {}, 30000)"],
  });
  assert.equal(manager.activeRuns, 1);
  assert.equal(manager.cancel("no-such-run"), false);
  assert.equal(manager.cancel(handle.runId), true);
  const outcome = await handle.done;
  assert.equal(outcome.killReason, "cancelled");
  assert.equal(manager.activeRuns, 0);
  assert.equal(manager.cancel(handle.runId), false);
});

test("concurrency cap denies excess runs", async () => {
  const manager = new ShellRunManager();
  const handles = Array.from(
    { length: SHELL_PANEL_LIMITS.maxConcurrentRuns },
    () =>
      manager.startArgv(ws, {
        executable: node,
        args: ["-e", "setTimeout(() => {}, 30000)"],
      }),
  );
  assert.throws(
    () => manager.startArgv(ws, { executable: node, args: ["-e", ""] }),
    deniedWith("TOO_MANY_RUNS"),
  );
  for (const handle of handles) {
    manager.cancel(handle.runId);
  }
  await Promise.all(handles.map((h) => h.done));
});
