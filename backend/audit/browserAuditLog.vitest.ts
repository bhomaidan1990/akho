import nodeFs, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BrowserAuditLog,
  canonicalBrowserAuditOrigin,
  sanitizeBrowserAuditInput,
} from "./browserAuditLog";

const directories: string[] = [];

function temporaryLog() {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "browser-audit-test-"),
  );
  directories.push(directory);
  return path.join(directory, "audit", "browser-events.jsonl");
}

function event(overrides: Record<string, unknown> = {}) {
  return {
    timestamp: Date.now(),
    eventType: "request",
    installationId: "installation-secret-id",
    sessionId: "session-secret-id",
    workspaceId: "workspace-id",
    agentRunId: "agent-run-id",
    origin: "https://example.com:8443",
    tabId: 7,
    actionType: "read-page",
    decisionSource: "broker",
    outcome: "completed",
    reasonCode: "none",
    ...overrides,
  } as any;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("BrowserAuditLog", () => {
  it("appends a durable v2 event chain using fingerprints only", async () => {
    const file = temporaryLog();
    const log = new BrowserAuditLog(file);
    const first = await log.append(event());
    const second = await log.append(
      event({ eventType: "stop", actionType: undefined, outcome: "completed" }),
    );

    expect(first.kind).toBe("browser");
    expect(first.schemaVersion).toBe(2);
    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
    expect(second.prevHash).toBe(first.hash);
    expect(first.origin).toBe("https://example.com:8443");
    expect(first.installationFingerprint).not.toContain(
      "installation-secret-id",
    );
    expect(first.sessionFingerprint).not.toContain("session-secret-id");

    const raw = fs.readFileSync(file, "utf8");
    for (const secret of [
      "installation-secret-id",
      "session-secret-id",
      "workspace-id",
      "agent-run-id",
    ]) {
      expect(raw).not.toContain(secret);
    }
    const listed = await new BrowserAuditLog(file).list();
    expect(listed.total).toBe(2);
    expect(listed.verification).toEqual({ ok: true, checked: 2 });
  });

  it("normalizes the exact origin and effective port", () => {
    expect(canonicalBrowserAuditOrigin("https://Example.com")).toBe(
      "https://example.com:443",
    );
    expect(canonicalBrowserAuditOrigin("http://example.com:8080/")).toBe(
      "http://example.com:8080",
    );
    expect(() =>
      canonicalBrowserAuditOrigin("https://example.com/path"),
    ).toThrow();
    expect(() =>
      canonicalBrowserAuditOrigin("https://example.com/?token=secret"),
    ).toThrow();
    expect(() =>
      canonicalBrowserAuditOrigin("https://user:pass@example.com"),
    ).toThrow();
    expect(() => canonicalBrowserAuditOrigin("file:///etc/passwd")).toThrow();
  });

  it("rejects unrecognized fields and invalid event metadata", () => {
    expect(() =>
      sanitizeBrowserAuditInput(event({ pageText: "never store this" })),
    ).toThrow(/not allowed/);
    expect(() =>
      sanitizeBrowserAuditInput(
        event({ origin: "https://example.com/path?q=secret" }),
      ),
    ).toThrow(/origin/);
    expect(() =>
      sanitizeBrowserAuditInput(event({ actionType: "execute-javascript" })),
    ).toThrow(/actionType/);
    expect(() =>
      sanitizeBrowserAuditInput(event({ eventType: "page-content" })),
    ).toThrow(/eventType/);
    expect(() => sanitizeBrowserAuditInput(event({ actionCount: 9 }))).toThrow(
      /actionCount/,
    );
    expect(() =>
      sanitizeBrowserAuditInput(event({ planHash: "not-a-hash" })),
    ).toThrow(/planHash/);
  });

  it.each(["writeSync", "fsyncSync"] as const)(
    "rejects the append when %s fails and keeps the chain usable",
    async (operation) => {
      const log = new BrowserAuditLog(temporaryLog());
      await log.append(event());
      const spy = vi.spyOn(nodeFs, operation).mockImplementation(() => {
        throw new Error("disk failure");
      });
      syncBuiltinESMExports();
      try {
        await expect(log.append(event())).rejects.toThrow("disk failure");
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
      }
      expect((await log.verify()).ok).toBe(true);
      await log.append(event());
      expect((await log.verify()).ok).toBe(true);
    },
  );

  it("detects tampering and refuses to append to a corrupt chain", async () => {
    const file = temporaryLog();
    const log = new BrowserAuditLog(file);
    await log.append(event());
    const line = JSON.parse(fs.readFileSync(file, "utf8").trim());
    line.reasonCode = "approval-denied";
    fs.writeFileSync(file, JSON.stringify(line) + "\n");

    expect((await log.verify()).ok).toBe(false);
    await expect(log.append(event())).rejects.toThrow(/verification failed/);
  });

  it("serializes concurrent appends from independent log instances", async () => {
    const file = temporaryLog();
    const a = new BrowserAuditLog(file);
    const b = new BrowserAuditLog(file);
    const results = await Promise.all([
      a.append(event({ eventType: "connect" })),
      b.append(event({ eventType: "disconnect" })),
      a.append(event({ eventType: "grant" })),
      b.append(event({ eventType: "deny" })),
    ]);

    expect(results.map((entry) => entry.seq).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4,
    ]);
    const result = await new BrowserAuditLog(file).list(10);
    expect(result.entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4]);
    expect(result.entries.map((entry) => entry.timestamp)).toEqual(
      [...result.entries.map((entry) => entry.timestamp)].sort((a, b) => a - b),
    );
    expect(result.verification.ok).toBe(true);
  });

  it("expires browser events after the retention window with a verifiable checkpoint", async () => {
    const file = temporaryLog();
    let now = Date.now();
    const log = new BrowserAuditLog(file, {
      retentionMs: 30_000,
      now: () => now,
    });
    const first = await log.append(event({ timestamp: now }));
    now += 31_000;
    const second = await log.append(
      event({ timestamp: now, eventType: "stop", actionType: undefined }),
    );

    const listed = await log.list();
    expect(listed.total).toBe(1);
    expect(listed.entries).toEqual([second]);
    expect(listed.verification.ok).toBe(true);

    const exported = await log.exportMetadata();
    expect(exported.schemaVersion).toBe(2);
    expect(exported.checkpoint?.droppedThroughSeq).toBe(first.seq);
    expect(exported.checkpoint?.droppedThroughHash).toBe(first.hash);
    expect(exported.entries).toEqual([second]);
    expect(JSON.stringify(exported)).not.toContain("session-secret-id");
  });

  it("rejects unknown persisted retention-checkpoint fields", async () => {
    const file = temporaryLog();
    let now = Date.now();
    const log = new BrowserAuditLog(file, {
      retentionMs: 30_000,
      now: () => now,
    });
    await log.append(event({ timestamp: now }));
    now += 31_000;
    await log.append(
      event({ timestamp: now, eventType: "stop", actionType: undefined }),
    );

    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    const checkpoint = JSON.parse(lines[0]);
    checkpoint.pageText = "untrusted page content";
    fs.writeFileSync(
      file,
      [JSON.stringify(checkpoint), lines[1]].join("\n") + "\n",
    );

    expect((await log.verify()).ok).toBe(false);
    await expect(log.exportMetadata()).rejects.toThrow(/invalid checkpoint/);
  });

  it("refuses export when the retained chain is corrupt", async () => {
    const file = temporaryLog();
    const log = new BrowserAuditLog(file);
    await log.append(event());
    const line = JSON.parse(fs.readFileSync(file, "utf8").trim());
    line.reasonCode = "approval-denied";
    fs.writeFileSync(file, JSON.stringify(line) + "\n");

    await expect(log.exportMetadata()).rejects.toThrow(/verification failed/);
  });

  it("rejects unknown persisted fields before verification, append, or export", async () => {
    const file = temporaryLog();
    const log = new BrowserAuditLog(file);
    await log.append(event());

    const line = JSON.parse(fs.readFileSync(file, "utf8").trim());
    line.pageText = "untrusted page content";
    fs.writeFileSync(file, JSON.stringify(line) + "\n");

    expect((await log.verify()).ok).toBe(false);
    await expect(log.append(event())).rejects.toThrow(/invalid record/);
    await expect(log.exportMetadata()).rejects.toThrow(/invalid record/);
  });

  it("refuses a symlinked browser audit log", async () => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "browser-audit-link-"),
    );
    directories.push(directory);
    const file = path.join(directory, "browser-events.jsonl");
    const target = path.join(directory, "target.jsonl");
    fs.writeFileSync(target, "");
    fs.symlinkSync(target, file);

    const log = new BrowserAuditLog(file);
    await expect(log.append(event())).rejects.toThrow(/symlinked/);
    expect(fs.readFileSync(target, "utf8")).toBe("");
  });
});
