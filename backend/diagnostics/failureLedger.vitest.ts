import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  fingerprintFailure,
  normalizeFailureMessage,
} from "@continuedev/shared/util/errorReport";

import { defaultDiagnosticsDir, FailureLedger } from "./failureLedger";

const DAY = 24 * 60 * 60 * 1000;

describe("failure fingerprinting", () => {
  it("clusters the same cause across numbers, ports, ids, and paths", () => {
    const a = fingerprintFailure({
      category: "tool",
      source: "mcp/connect",
      mcpServerId: "blender-lab",
      message:
        'Failed to connect to "blender-lab" at /home/belal/tools/bridge.py port 9876 after 20000ms id 123e4567-e89b-12d3-a456-426614174000',
    });
    const b = fingerprintFailure({
      category: "tool",
      source: "mcp/connect",
      mcpServerId: "blender-lab",
      message:
        'Failed to connect to "other" at /tmp/run-42/bridge.py port 1234 after 5000ms id 123e4567-e89b-12d3-a456-426614174999',
    });
    expect(a).toBe(b);
  });

  it("separates MCP timeout from provider timeout", () => {
    const mcp = fingerprintFailure({
      category: "tool",
      source: "mcp/connect",
      mcpServerId: "blender-lab",
      message: "Connection timed out",
    });
    const provider = fingerprintFailure({
      category: "provider",
      source: "llm/streamChat",
      providerKind: "ollama",
      message: "Connection timed out",
    });
    expect(mcp).not.toBe(provider);
  });

  it("normalization removes secrets, paths, and quoted values", () => {
    const normalized = normalizeFailureMessage(
      'apiKey: "sk-secretvalue123" failed for "my private prompt" at /home/belal/private/file.txt',
    );
    expect(normalized).not.toContain("sk-secretvalue123");
    expect(normalized).not.toContain("my private prompt");
    expect(normalized).not.toContain("/home/belal");
  });
});

describe("FailureLedger", () => {
  let dir: string;
  let ledger: FailureLedger;
  const now = Date.now();

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "failure-ledger-"));
    ledger = new FailureLedger(dir);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const recordMcp = (sessionId: string, timestamp: number) =>
    ledger.record({
      report: {
        category: "tool",
        source: "mcp/connect",
        message: `Failed to connect to "blender-lab" after ${timestamp % 9000}ms`,
        popup: false,
      },
      mcpServerId: "blender-lab",
      sessionId,
      timestamp,
    });

  it("clusters three failures from separate sessions into one issue", () => {
    recordMcp("session-a", now - 2 * DAY);
    recordMcp("session-b", now - DAY);
    expect(ledger.list(now).attentionCount).toBe(0);
    recordMcp("session-c", now);

    const result = ledger.list(now);
    expect(result.issues).toHaveLength(1);
    expect(result.attentionCount).toBe(1);
    const issue = result.issues[0];
    expect(issue.count).toBe(3);
    expect(issue.sessionsAffected).toBe(3);
    expect(issue.firstSeen).toBe(now - 2 * DAY);
    expect(issue.lastSeen).toBe(now);
    expect(issue.evidence).toHaveLength(3);
  });

  it("marks recovered audit failures resolved until they recur", () => {
    for (let i = 0; i < 7; i++) {
      ledger.record({
        report: {
          category: "filesystem",
          source: "audit/append",
          message: "Durable audit log is corrupt (invalid entry)",
          popup: true,
        },
        sessionId: `session-${i}`,
        timestamp: now - (7 - i) * 60_000,
      });
    }
    expect(ledger.list(now).attentionCount).toBe(1);
    expect(
      ledger.resolveMatching("audit/append", "Durable audit log", now),
    ).toBe(7);
    const resolved = ledger.list(now);
    expect(resolved.attentionCount).toBe(0);
    expect(resolved.issues[0].resolvedAt).toBe(now);
    expect(resolved.issues[0].count).toBe(7);

    ledger.record({
      report: {
        category: "filesystem",
        source: "audit/append",
        message: "Durable audit log is corrupt (invalid entry)",
        popup: true,
      },
      sessionId: "session-new",
      timestamp: now + 60_000,
    });
    expect(ledger.list(now + 60_000).attentionCount).toBe(1);
  });

  it("never persists secrets, prompts, tool arguments, or full paths", () => {
    ledger.record({
      report: {
        category: "tool",
        source: "tools/call_mcp_tool",
        message:
          'token: "ghp_secretvalue123" prompt "rename my private photo" args {"path":"/home/belal/Deutsch/vokable/photo.jpg"}',
        popup: false,
      },
      toolName: "call_mcp_tool",
      sessionId: "raw-session-id",
      workspaceId: "raw-workspace-id",
      timestamp: now,
    });
    const raw = fs.readFileSync(path.join(dir, "failures.jsonl"), "utf8");
    expect(raw).not.toContain("ghp_secretvalue123");
    expect(raw).not.toContain("rename my private photo");
    expect(raw).not.toContain("/home/belal");
    expect(raw).not.toContain("raw-session-id");
    expect(raw).not.toContain("raw-workspace-id");
  });

  it("does not record engine-shutdown IPC noise", () => {
    const stored = ledger.record({
      report: {
        category: "ipc",
        source: "navigateTo",
        message: "Engine is stopping; request not sent",
        reason: "engine-stopped",
        popup: false,
      },
      timestamp: now,
    });
    expect(stored).toBeNull();
    expect(ledger.list(now).issues).toHaveLength(0);
  });

  it("severe event crosses threshold immediately and snooze reopens on severity increase", () => {
    const warning = ledger.record({
      report: {
        category: "filesystem",
        source: "history/save",
        message: "Could not save session",
        popup: true,
      },
      severity: "warning",
      sessionId: "session-a",
      timestamp: now - DAY,
    });
    expect(warning).not.toBeNull();
    const fingerprint = warning!.fingerprint;
    expect(ledger.dismiss(fingerprint, now).attentionCount).toBe(0);

    ledger.record({
      report: {
        category: "filesystem",
        source: "history/save",
        message: "Could not save session",
        popup: true,
      },
      sessionId: "session-b",
      timestamp: now,
    });
    const result = ledger.list(now);
    expect(result.issues[0].severity).toBe("severe");
    expect(result.attentionCount).toBe(1);
  });

  it("dismiss snoozes for 30 days", () => {
    recordMcp("session-a", now - 2 * DAY);
    recordMcp("session-b", now - DAY);
    const third = recordMcp("session-c", now);
    const dismissed = ledger.dismiss(third!.fingerprint, now);
    expect(dismissed.attentionCount).toBe(0);
    expect(dismissed.issues[0].snoozedUntil).toBe(now + 30 * DAY);
    expect(ledger.list(now + 31 * DAY).attentionCount).toBe(0);
  });

  it("monitoring off stops new ledger writes", () => {
    ledger.setMode("off");
    expect(recordMcp("session-a", now)).toBeNull();
    expect(fs.existsSync(path.join(dir, "failures.jsonl"))).toBe(false);
    ledger.setMode("monitor");
    expect(recordMcp("session-a", now)).not.toBeNull();
  });

  it("skips and counts corrupt lines without breaking append or list", () => {
    recordMcp("session-a", now - DAY);
    fs.appendFileSync(path.join(dir, "failures.jsonl"), "not json\n{}\n");
    recordMcp("session-b", now);
    const result = ledger.list(now);
    expect(result.corruptLines).toBe(2);
    expect(result.totalEvents).toBe(2);
    expect(result.issues).toHaveLength(1);
  });

  it("retention prunes events older than 90 days", () => {
    recordMcp("session-old", now - 91 * DAY);
    recordMcp("session-new", now);
    const result = ledger.list(now);
    expect(result.totalEvents).toBe(1);
    const raw = fs.readFileSync(path.join(dir, "failures.jsonl"), "utf8");
    expect(raw.trim().split("\n")).toHaveLength(1);
  });

  it("reclaims a stale cross-process write lock and leaves no tmp files", () => {
    const lockDir = path.join(dir, ".write.lock");
    fs.mkdirSync(lockDir);
    const stale = new Date(Date.now() - 60_000);
    fs.utimesSync(lockDir, stale, stale);
    expect(recordMcp("session-a", now)).not.toBeNull();
    expect(fs.existsSync(lockDir)).toBe(false);
    expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual(
      [],
    );
  });

  it("fails open without stealing a fresh write lock held elsewhere", () => {
    const lockDir = path.join(dir, ".write.lock");
    fs.mkdirSync(lockDir);
    expect(recordMcp("session-a", now)).not.toBeNull();
    // The other holder's lock is untouched; stale reclaim frees it later.
    expect(fs.existsSync(lockDir)).toBe(true);
  });

  it("collapses identical cross-layer duplicates inside the dedupe window", () => {
    expect(recordMcp("session-a", now)).not.toBeNull();
    expect(recordMcp("session-a", now + 500)).toBeNull();
    expect(ledger.list(now).totalEvents).toBe(1);
  });
});

describe("default diagnostics dir", () => {
  const savedUserData = process.env.CONTINUE_USER_DATA_DIR;
  const savedGlobal = process.env.CONTINUE_GLOBAL_DIR;

  afterEach(() => {
    if (savedUserData === undefined) delete process.env.CONTINUE_USER_DATA_DIR;
    else process.env.CONTINUE_USER_DATA_DIR = savedUserData;
    if (savedGlobal === undefined) delete process.env.CONTINUE_GLOBAL_DIR;
    else process.env.CONTINUE_GLOBAL_DIR = savedGlobal;
  });

  it("prefers the Electron userData dir, then the Continue global dir", () => {
    process.env.CONTINUE_USER_DATA_DIR = "/tmp/user-data";
    process.env.CONTINUE_GLOBAL_DIR = "/tmp/global";
    expect(defaultDiagnosticsDir()).toBe(
      path.join("/tmp/user-data", "diagnostics"),
    );
    delete process.env.CONTINUE_USER_DATA_DIR;
    expect(defaultDiagnosticsDir()).toBe(
      path.join("/tmp/global", "diagnostics"),
    );
    process.env.CONTINUE_GLOBAL_DIR = "file:///tmp/global-uri";
    expect(defaultDiagnosticsDir()).toBe(
      path.join("/tmp/global-uri", "diagnostics"),
    );
  });
});

describe("model kind breakdown (issue 477)", () => {
  it("old records without modelKind load and group as unknown", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "failure-ledger-kind-"));
    const now = Date.now();
    const oldEvent = {
      id: "old-1",
      timestamp: now - 1000,
      fingerprint: "fp-old",
      category: "tool",
      source: "mcp/tool-failure",
      reason: "VALIDATION_FAILED",
      severity: "warning",
      toolName: "create_new_diagram",
      mcpServerId: "srv",
      recovery: "failed",
      message: "VALIDATION_FAILED fields: xml",
    };
    fs.writeFileSync(
      path.join(dir, "failures.jsonl"),
      `${JSON.stringify(oldEvent)}\n${JSON.stringify({
        ...oldEvent,
        id: "new-1",
        timestamp: now,
        modelKind: "cloud/native-tool",
      })}\n`,
    );
    const ledger = new FailureLedger(dir);
    const result = ledger.list(now + 1000);
    expect(result.totalEvents).toBe(2);
    expect(result.issues).toHaveLength(1);
    expect((result.issues[0] as any).modelKinds).toEqual({
      unknown: 1,
      "cloud/native-tool": 1,
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("invalid stored modelKind values group as unknown, never verbatim", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "failure-ledger-kind2-"));
    const now = Date.now();
    fs.writeFileSync(
      path.join(dir, "failures.jsonl"),
      `${JSON.stringify({
        id: "bad-1",
        timestamp: now,
        fingerprint: "fp-bad",
        category: "tool",
        source: "mcp/tool-failure",
        severity: "warning",
        recovery: "failed",
        modelKind: "private-model-name",
        message: "VALIDATION_FAILED",
      })}\n`,
    );
    const result = new FailureLedger(dir).list(now + 1000);
    expect((result.issues[0] as any).modelKinds).toEqual({ unknown: 1 });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
