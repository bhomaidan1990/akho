import * as crypto from "crypto";
import nodeFs, * as fs from "fs";
import { syncBuiltinESMExports } from "module";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AuditAppendInput, DurableAuditLog } from "./durableAuditLog";

let dir: string;
let file: string;

const entry = (over: Partial<AuditAppendInput> = {}): AuditAppendInput => ({
  timestamp: 1700000000000,
  toolName: "run_terminal_command",
  risk: "shell",
  mode: "autonomous",
  reason: "autonomous-auto",
  outcome: "auto-approved",
  argSummary: "make test",
  ...over,
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-test-"));
  file = path.join(dir, "audit", "permission-audit.jsonl");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("DurableAuditLog", () => {
  it("verifies a golden legacy v1 record without rewriting its bytes", async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const legacy =
      '{"timestamp":1700000000000,"toolName":"run_terminal_command","risk":"shell","mode":"autonomous","reason":"autonomous-auto","outcome":"auto-approved","argSummary":"make test","seq":1,"prevHash":"' +
      "0".repeat(64) +
      '","hash":"c2d8d52d50b39c3a70feb1ba23bb1030060f3010e4e1d2548179c77d45200bbd"}';
    fs.writeFileSync(file, legacy + "\n");
    const log = new DurableAuditLog(file);
    expect(await log.verify()).toEqual({ ok: true, checked: 1 });
    expect((await log.append(entry({ argSummary: "ls" }))).seq).toBe(2);
    expect(fs.readFileSync(file, "utf8").split("\n")[0]).toBe(legacy);
  });

  it("reads legacy subagent audit reasons and keeps appending", async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const legacy: any = {
      timestamp: 1700000000000,
      toolName: "run_terminal_command",
      risk: "shell",
      mode: "autonomous",
      reason: "subagent-approved",
      outcome: "auto-approved",
      argSummary: "make test",
      seq: 1,
      prevHash: "0".repeat(64),
    };
    legacy.hash = crypto
      .createHash("sha256")
      .update(
        JSON.stringify([
          legacy.seq,
          legacy.timestamp,
          legacy.toolName,
          legacy.risk,
          legacy.mode,
          legacy.reason,
          legacy.outcome,
          legacy.argSummary,
          "",
          legacy.prevHash,
        ]),
      )
      .digest("hex");
    fs.writeFileSync(file, JSON.stringify(legacy) + "\n");
    const log = new DurableAuditLog(file);
    expect(await log.verify()).toEqual({ ok: true, checked: 1 });
    expect((await log.append(entry({ argSummary: "ls" }))).seq).toBe(2);
    await expect(
      log.append(entry({ reason: "subagent-approved" as any })),
    ).rejects.toThrow();
  });

  it("appends hash-chained entries that survive a new instance", async () => {
    const log = new DurableAuditLog(file);
    const a = await log.append(entry());
    const b = await log.append(
      entry({ reason: "remembered-deny", outcome: "denied" }),
    );
    expect(a.seq).toBe(1);
    expect(b.seq).toBe(2);
    expect(b.prevHash).toBe(a.hash);

    const reopened = new DurableAuditLog(file);
    const listed = await reopened.list(10);
    expect(listed.total).toBe(2);
    expect(listed.verification).toEqual({ ok: true, checked: 2 });
    expect(listed.entries.map((e) => e.outcome)).toEqual([
      "auto-approved",
      "denied",
    ]);
    expect((await reopened.append(entry())).seq).toBe(3);
    expect((await new DurableAuditLog(file).verify()).ok).toBe(true);
  });

  it.each(["writeSync", "fsyncSync"] as const)(
    "rejects the append when %s fails and keeps the chain usable",
    async (operation) => {
      const log = new DurableAuditLog(file);
      await log.append(entry());
      const spy = vi.spyOn(nodeFs, operation).mockImplementation(() => {
        throw new Error("disk failure");
      });
      syncBuiltinESMExports();
      try {
        await expect(log.append(entry())).rejects.toThrow("disk failure");
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
      }
      expect((await log.verify()).ok).toBe(true);
      await log.append(entry());
      expect((await log.verify()).ok).toBe(true);
    },
  );

  it("writes 0600 and stores only a session fingerprint", async () => {
    const log = new DurableAuditLog(file);
    const stored = await log.append(entry({ sessionId: "session-secret-id" }));
    expect(stored.sessionFingerprint).toBeTruthy();
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).not.toContain("session-secret-id");
    if (process.platform !== "win32") {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it("re-redacts secrets and drops unknown fields (forged append)", async () => {
    const log = new DurableAuditLog(file);
    const forged = {
      ...entry({
        argSummary:
          "curl -H 'Authorization: Basic dXNlcjpwYXNz' --token ghp_1234567890abcdefghij",
      }),
      contents: "should-not-persist",
      apiKey: "sk-1234567890abcdefghij",
    } as AuditAppendInput;
    const stored = await log.append(forged);
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).not.toContain("dXNlcjpwYXNz");
    expect(raw).not.toContain("ghp_1234567890");
    expect(raw).not.toContain("should-not-persist");
    expect(raw).not.toContain("sk-1234567890");
    expect(stored.argSummary).toContain("[redacted]");
    expect(stored).not.toHaveProperty("contents");
  });

  it("rejects invalid enum/tool/timestamp values before creating the log", async () => {
    const log = new DurableAuditLog(file);
    await expect(log.append(entry({ mode: "yolo" as any }))).rejects.toThrow();
    await expect(
      log.append(entry({ reason: "whatever" as any })),
    ).rejects.toThrow();
    await expect(
      log.append(entry({ outcome: "allowed" as any })),
    ).rejects.toThrow();
    await expect(
      log.append(entry({ toolName: "a b" + String.fromCharCode(10) + "c" })),
    ).rejects.toThrow();
    await expect(log.append(entry({ timestamp: NaN }))).rejects.toThrow();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("detects tampering and refuses to extend a broken chain", async () => {
    const log = new DurableAuditLog(file);
    await log.append(entry());
    await log.append(entry({ argSummary: "ls" }));
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    const tampered = JSON.parse(lines[0]);
    tampered.argSummary = "rm -rf / # edited";
    fs.writeFileSync(
      file,
      [JSON.stringify(tampered), lines[1]].join("\n") + "\n",
    );

    const reopened = new DurableAuditLog(file);
    expect((await reopened.verify()).ok).toBe(false);
    expect((await reopened.list()).verification.ok).toBe(false);
    const recovered = await reopened.append(entry());
    expect(recovered.seq).toBe(2);
    expect((await reopened.verify()).ok).toBe(true);
  });

  it("detects a deleted middle entry", async () => {
    const log = new DurableAuditLog(file);
    await log.append(entry());
    await log.append(entry());
    await log.append(entry());
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    fs.writeFileSync(file, [lines[0], lines[2]].join("\n") + "\n");
    expect((await new DurableAuditLog(file).verify()).ok).toBe(false);
  });

  it("fails closed on a corrupt line", async () => {
    const log = new DurableAuditLog(file);
    await log.append(entry());
    fs.appendFileSync(file, "not json\n");
    const reopened = new DurableAuditLog(file);
    expect((await reopened.verify()).ok).toBe(false);
    await expect(reopened.append(entry())).resolves.toMatchObject({ seq: 2 });
    expect((await reopened.verify()).ok).toBe(true);
  });

  it("caps entries via atomic compaction, chain still verifies", async () => {
    const log = new DurableAuditLog(file, { maxEntries: 5 });
    for (let i = 0; i < 12; i++) {
      await log.append(entry({ argSummary: `cmd ${i}` }));
    }
    const listed = await new DurableAuditLog(file, { maxEntries: 5 }).list(50);
    expect(listed.total).toBeLessThanOrEqual(5);
    expect(listed.verification.ok).toBe(true);
    expect(listed.entries[listed.entries.length - 1].argSummary).toBe("cmd 11");
    expect(listed.entries[listed.entries.length - 1].seq).toBe(12);
  });

  it("caps bytes via compaction", async () => {
    const log = new DurableAuditLog(file, { maxBytes: 1500 });
    for (let i = 0; i < 20; i++) {
      await log.append(entry({ argSummary: `cmd ${i} ${"x".repeat(80)}` }));
    }
    expect(fs.statSync(file).size).toBeLessThanOrEqual(2000);
    expect((await new DurableAuditLog(file).verify()).ok).toBe(true);
  });

  it("rejects unknown persisted fields without changing the legacy hash format", async () => {
    const log = new DurableAuditLog(file);
    await log.append(entry());

    const persisted = JSON.parse(fs.readFileSync(file, "utf8").trim());
    persisted.pageText = "untrusted page content";
    fs.writeFileSync(file, JSON.stringify(persisted) + "\n");

    expect((await log.verify()).ok).toBe(false);
    expect((await log.list()).verification.ok).toBe(false);
    await expect(log.append(entry())).resolves.toMatchObject({ seq: 2 });
    expect(fs.readFileSync(file, "utf8")).not.toContain("pageText");
  });

  it("quarantines an invalid entry byte for byte and recovers once", async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const corrupt = Buffer.from('{"seq":1,"unexpected":true}\nnot json\n');
    fs.writeFileSync(file, corrupt, { mode: 0o600 });
    const log = new DurableAuditLog(file);
    const first = await log.append(entry({ argSummary: "after recovery" }));
    const second = await log.append(entry({ argSummary: "next" }));
    expect(first.seq).toBe(2);
    expect(second.seq).toBe(3);
    const recovery = log.consumeLastRecovery();
    expect(recovery).toBeTruthy();
    expect(fs.readFileSync(recovery!.quarantinePath)).toEqual(corrupt);
    expect(recovery!.quarantinedSha256).toBe(
      crypto.createHash("sha256").update(corrupt).digest("hex"),
    );
    const listed = await log.list(10);
    expect(listed.verification.ok).toBe(true);
    expect(listed.entries[0].toolName).toBe("audit-log-recovery");
    expect(listed.entries[0].prevHash).toBe(recovery!.quarantinedSha256);
    expect(listed.entries[0].argSummary).toContain(
      path.basename(recovery!.quarantinePath),
    );
    expect(log.consumeLastRecovery()).toBeUndefined();
    expect(
      fs
        .readdirSync(path.dirname(file))
        .filter((name) => name.includes(".corrupt-")),
    ).toHaveLength(1);
    if (process.platform !== "win32") {
      expect(fs.statSync(recovery!.quarantinePath).mode & 0o777).toBe(0o600);
    }
  });

  it.each([
    ["truncated tail", '{"timestamp":1700'],
    ["invalid schema", '{"seq":"one"}\n'],
  ])("recovers from %s", async (_name, corrupt) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, corrupt);
    const log = new DurableAuditLog(file);
    await expect(log.append(entry())).resolves.toMatchObject({ seq: 2 });
    expect((await log.verify()).ok).toBe(true);
    expect(log.consumeLastRecovery()?.reason).toBeTruthy();
  });

  it("does not quarantine a valid or empty log", async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
    const log = new DurableAuditLog(file);
    await log.append(entry());
    await log.append(entry());
    expect(log.consumeLastRecovery()).toBeUndefined();
    expect(
      fs
        .readdirSync(path.dirname(file))
        .some((name) => name.includes(".corrupt-")),
    ).toBe(false);
  });

  it("serializes concurrent appends racing recovery", async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "not json\n");
    const a = new DurableAuditLog(file);
    const b = new DurableAuditLog(file);
    const results = await Promise.all([
      a.append(entry({ argSummary: "first" })),
      b.append(entry({ argSummary: "second" })),
      a.append(entry({ argSummary: "third" })),
    ]);
    expect(results.map((result) => result.seq).sort()).toEqual([2, 3, 4]);
    expect((await a.verify()).ok).toBe(true);
    expect(
      fs
        .readdirSync(path.dirname(file))
        .filter((name) => name.includes(".corrupt-")),
    ).toHaveLength(1);
  });

  it("refuses an unsupported future schema without quarantining it", async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const future = JSON.stringify({ schemaVersion: 99, seq: 1 }) + "\n";
    fs.writeFileSync(file, future);
    const log = new DurableAuditLog(file);
    await expect(log.append(entry())).rejects.toThrow(/unsupported/i);
    expect(fs.readFileSync(file, "utf8")).toBe(future);
    expect(log.consumeLastRecovery()).toBeUndefined();
  });

  it("preserves the original log when quarantine rename fails", async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "not json\n");
    const spy = vi.spyOn(nodeFs, "renameSync").mockImplementation(() => {
      throw new Error("rename denied");
    });
    syncBuiltinESMExports();
    try {
      await expect(new DurableAuditLog(file).append(entry())).rejects.toThrow(
        /recovery failed.*auto-approvals remain blocked/i,
      );
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    expect(fs.readFileSync(file, "utf8")).toBe("not json\n");
  });

  it("refuses a symlinked log path", async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const target = path.join(dir, "elsewhere.jsonl");
    fs.writeFileSync(target, "");
    fs.symlinkSync(target, file);
    const log = new DurableAuditLog(file);
    await expect(log.append(entry())).rejects.toThrow(/symlink/);
    expect(fs.readFileSync(target, "utf8")).toBe("");
  });

  it("serializes interleaved writes from independent log instances", async () => {
    const a = new DurableAuditLog(file);
    const b = new DurableAuditLog(file);
    const results = await Promise.all([
      a.append(entry({ argSummary: "first" })),
      b.append(entry({ argSummary: "second" })),
      a.append(entry({ argSummary: "third" })),
      b.append(entry({ argSummary: "fourth" })),
    ]);
    expect(results.map((result) => result.seq).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4,
    ]);
    const listed = await new DurableAuditLog(file).list(10);
    expect(listed.entries.map((record) => record.seq)).toEqual([1, 2, 3, 4]);
    expect(listed.verification.ok).toBe(true);
  });
});

describe("computer control audit fields (issue #216)", () => {
  it("persists metadata-only fields and keeps the chain verifiable", async () => {
    const log = new DurableAuditLog(file);
    await log.append(entry());
    const cc = await log.append(
      entry({
        toolName: "computer_control",
        risk: "sensitive",
        reason: "computer-control-ask",
        outcome: "ask",
        argSummary: "args: action, displayId",
        computerEvent: "action-requested",
        actionClass: "click",
        leaseFingerprint: "0123456789abcdef",
        workspaceFingerprint: "fedcba9876543210",
        adapter: "x11",
        displayId: "display-1",
        correlationId: "corr-1",
      }),
    );
    expect(cc.computerEvent).toBe("action-requested");
    expect(cc.actionClass).toBe("click");
    const reopened = new DurableAuditLog(file);
    expect((await reopened.verify()).ok).toBe(true);
    expect((await reopened.list(10)).entries[1].leaseFingerprint).toBe(
      "0123456789abcdef",
    );
  });

  it("rejects off-spec computer fields instead of persisting them", async () => {
    const log = new DurableAuditLog(file);
    await expect(
      log.append(entry({ computerEvent: "typed-text" as never })),
    ).rejects.toThrow(/computerEvent/);
    await expect(
      log.append(entry({ leaseFingerprint: "raw-lease-id" })),
    ).rejects.toThrow(/leaseFingerprint/);
    await expect(
      log.append(entry({ adapter: "x11; rm -rf /" })),
    ).rejects.toThrow(/adapter/);
  });
  it("60 concurrent appends all land with unique seq, no SQLITE_BUSY", async () => {
    const log = new DurableAuditLog(file);
    const results = await Promise.all(
      Array.from({ length: 60 }, (_, i) =>
        log.append(entry({ argSummary: `cmd ${i}` })),
      ),
    );
    expect(new Set(results.map((r) => r.seq)).size).toBe(60);
    expect(await log.verify()).toEqual({ ok: true, checked: 60 });
  });
});
