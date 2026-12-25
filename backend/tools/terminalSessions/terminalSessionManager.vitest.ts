import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildPosixWrapper,
  buildPowerShellWrapper,
  TerminalSessionManager,
} from "./terminalSessionManager";

const scope = { workspaceKey: "ws-a", chatScope: "chat-1" };
const otherScope = { workspaceKey: "ws-a", chatScope: "chat-2" };

describe("TerminalSessionManager", () => {
  let dir: string;
  let manager: TerminalSessionManager;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-session-test-"));
    fs.mkdirSync(path.join(dir, "sub"));
    manager = new TerminalSessionManager({
      shell: "/bin/bash",
      killGraceMs: 300,
      baseEnv: { ...process.env, SHELL: "/bin/bash" },
    });
  });

  afterEach(() => {
    manager.closeAllSessions();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const run = (
    command: string,
    sessionId?: string,
    extra: Record<string, unknown> = {},
  ) =>
    manager.run({
      scope,
      initialCwd: dir,
      sessionId,
      command,
      ...(extra as object),
    });

  it("persists cwd and environment across commands", async () => {
    const first = await run("cd sub && export MODE430=hello");
    expect(first.status).toBe("completed");
    expect(first.cwd).toBe(path.join(dir, "sub"));
    expect(first.envDeltaNames).toContain("MODE430");

    const second = await run("pwd; echo val=$MODE430", first.sessionId);
    expect(second.output).toContain(path.join(dir, "sub"));
    expect(second.output).toContain("val=hello");
  });

  it("persists virtual environment activation", async () => {
    const venv = path.join(dir, ".venv");
    fs.mkdirSync(path.join(venv, "bin"), { recursive: true });
    fs.writeFileSync(
      path.join(venv, "bin", "activate"),
      `VIRTUAL_ENV=${venv}\nexport VIRTUAL_ENV\nPATH=${venv}/bin:$PATH\nexport PATH\n`,
    );
    const first = await run("source .venv/bin/activate");
    expect(first.virtualEnv).toBe(venv);
    const second = await run("echo venv=$VIRTUAL_ENV", first.sessionId);
    expect(second.output).toContain(`venv=${venv}`);
  });

  it("keeps concurrent sessions isolated and scope-checked", async () => {
    const a = await run("cd sub && export WHO=a");
    const b = await run("export WHO=b");
    const aOut = await run("pwd; echo who=$WHO", a.sessionId);
    const bOut = await run("pwd; echo who=$WHO", b.sessionId);
    expect(aOut.output).toContain(path.join(dir, "sub"));
    expect(aOut.output).toContain("who=a");
    expect(bOut.output).not.toContain(path.join(dir, "sub"));
    expect(bOut.output).toContain("who=b");

    await expect(
      manager.run({
        scope: otherScope,
        initialCwd: dir,
        sessionId: a.sessionId,
        command: "pwd",
      }),
    ).rejects.toThrow(/different workspace or chat scope/);
  });

  it("rejects overlapping commands in one session", async () => {
    const bg = await run("sleep 5", undefined, { background: true });
    expect(bg.status).toBe("running");
    await expect(run("pwd", bg.sessionId)).rejects.toThrow(
      /already has a running command/,
    );
    const interrupted = await manager.interrupt({
      scope,
      sessionId: bg.sessionId,
    });
    expect(interrupted.status).not.toBe("running");
  });

  it("background poll returns incremental output, interrupt kills tree", async () => {
    const bg = await run(
      "echo first; sleep 0.3; echo second; sleep 30",
      undefined,
      { background: true },
    );
    expect(bg.pid).toBeGreaterThan(0);
    let accumulated = "";
    let poll = manager.poll({ scope, sessionId: bg.sessionId, offset: 0 });
    accumulated += poll.output;
    for (let i = 0; i < 50 && !accumulated.includes("second"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      poll = manager.poll({
        scope,
        sessionId: bg.sessionId,
        offset: poll.nextOffset,
      });
      accumulated += poll.output;
    }
    expect(accumulated).toContain("first");
    expect(accumulated).toContain("second");
    const incremental = manager.poll({
      scope,
      sessionId: bg.sessionId,
      offset: poll.nextOffset,
    });
    expect(incremental.output).toBe("");
    expect(incremental.status).toBe("running");

    const interrupted = await manager.interrupt({
      scope,
      sessionId: bg.sessionId,
    });
    expect(interrupted.status).not.toBe("running");
    expect(() => process.kill(bg.pid as number, 0)).toThrow();
  });

  it("expires idle sessions and cleans up by scope", async () => {
    let now = 1_000_000;
    const timed = new TerminalSessionManager({
      shell: "/bin/bash",
      idleTtlMs: 1000,
      now: () => now,
      baseEnv: { ...process.env, SHELL: "/bin/bash" },
    });
    const first = await timed.run({
      scope,
      initialCwd: dir,
      command: "pwd",
    });
    now += 2000;
    expect(timed.sessionCount).toBe(0);
    await expect(
      timed.run({
        scope,
        initialCwd: dir,
        sessionId: first.sessionId,
        command: "pwd",
      }),
    ).rejects.toThrow(/not found/);

    const second = await timed.run({ scope, initialCwd: dir, command: "pwd" });
    expect(timed.closeSessionsForScope({ workspaceKey: "ws-a" })).toEqual([
      second.sessionId,
    ]);
    expect(timed.sessionCount).toBe(0);
  });

  it("caps session count, evicting oldest idle", async () => {
    const capped = new TerminalSessionManager({
      shell: "/bin/bash",
      maxSessions: 2,
      baseEnv: { ...process.env, SHELL: "/bin/bash" },
    });
    const one = await capped.run({ scope, initialCwd: dir, command: "pwd" });
    await capped.run({ scope, initialCwd: dir, command: "pwd" });
    await capped.run({ scope, initialCwd: dir, command: "pwd" });
    expect(capped.sessionCount).toBe(2);
    await expect(
      capped.run({
        scope,
        initialCwd: dir,
        sessionId: one.sessionId,
        command: "pwd",
      }),
    ).rejects.toThrow(/not found/);
    capped.closeAllSessions();
  });

  it("never stores secret environment values in deltas", async () => {
    const secretManager = new TerminalSessionManager({
      shell: "/bin/bash",
      baseEnv: {
        ...process.env,
        SHELL: "/bin/bash",
        CONTINUE_SECRET_ENV_NAMES: "PROVIDER_API_KEY",
        PROVIDER_API_KEY: "should-not-leak",
      },
    });
    const first = await secretManager.run({
      scope,
      initialCwd: dir,
      command:
        "export MY_API_KEY=topsecretvalue; export PLAIN430=visible; echo key=$PROVIDER_API_KEY",
    });
    expect(first.output).toContain("key=\n");
    expect(first.envDeltaNames).toContain("PLAIN430");
    expect(first.envDeltaNames).not.toContain("MY_API_KEY");
    expect(JSON.stringify(first)).not.toContain("topsecretvalue");
    expect(JSON.stringify(first)).not.toContain("should-not-leak");
    const second = await secretManager.run({
      scope,
      initialCwd: dir,
      sessionId: first.sessionId,
      command: "echo plain=$PLAIN430 key=$MY_API_KEY",
    });
    expect(second.output).toContain("plain=visible");
    expect(second.output).toContain("key=\n");
    secretManager.closeAllSessions();
  });

  it("blocks security-disabled commands without changing state", async () => {
    const first = await run("cd sub");
    await expect(run("rm -rf /", first.sessionId)).rejects.toThrow(
      /blocked by terminal command security/,
    );
    const after = await run("pwd", first.sessionId);
    expect(after.output).toContain(path.join(dir, "sub"));
  });

  it("timeout terminates a process that ignores SIGTERM", async () => {
    const result = await run("trap '' TERM; echo ready; sleep 30", undefined, {
      timeoutMs: 500,
    });
    expect(result.status).toBe("timed_out");
    expect(result.output).toContain("ready");
    expect(() => process.kill(result.pid as number, 0)).toThrow();
  }, 15_000);

  it("truncation keeps poll offsets consistent", async () => {
    const small = new TerminalSessionManager({
      shell: "/bin/bash",
      maxOutputChars: 50,
      baseEnv: { ...process.env, SHELL: "/bin/bash" },
    });
    const result = await small.run({
      scope,
      initialCwd: dir,
      command: "printf 'a%.0s' $(seq 1 200); echo END430",
    });
    expect(result.output.length).toBeLessThanOrEqual(60);
    expect(result.output).toContain("END430");
    const poll = small.poll({
      scope,
      sessionId: result.sessionId,
      offset: 0,
    });
    expect(poll.truncated).toBe(true);
    expect(poll.nextOffset).toBeGreaterThan(200);
    small.closeAllSessions();
  });

  it("exit code and stderr are structured", async () => {
    const result = await run("echo out430; echo err430 >&2; exit 3");
    expect(result.status).toBe("failed");
    expect(result.exitCode).toBe(3);
    expect(result.output).toContain("out430");
    expect(result.output).toContain("err430");
  });

  it("wrapper captures on separate channels, not stdout", () => {
    const posix = buildPosixWrapper("pwd");
    expect(posix).toContain(">&4");
    expect(posix).toContain(">&3");
    expect(posix).toContain("env -0");
    const ps = buildPowerShellWrapper(
      "Get-Location",
      "C:\\tmp\\pre",
      "C:\\tmp\\post",
    );
    expect(ps).toContain("Get-ChildItem Env:");
    expect(ps).toContain("$LASTEXITCODE");
  });
});
