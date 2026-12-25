import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalFieldNames, FailureLedger } from "./failureLedger";
import {
  fieldNamesFromValidationMessage,
  recordMcpToolFailure,
  sanitizeMcpFailureReport,
} from "./mcpFailureLedger";
import * as mcpLedger from "./mcpFailureLedger";

describe("recordMcpToolFailure (issue 436)", () => {
  let dir: string;
  let ledger: FailureLedger;
  const now = Date.now();
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-ledger-"));
    ledger = new FailureLedger(dir);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("clusters 3 validation failures on the same tool into one issue with count 3", () => {
    for (let i = 0; i < 3; i++) {
      recordMcpToolFailure(
        {
          classification: "VALIDATION_FAILED",
          serverId: "next-ai-draw-io",
          toolName: "create_new_diagram",
          identityTrust: { serverIdKnown: true, toolNameKnown: true },
          fieldNames: ["xml"],
          sessionId: "session-a",
          timestamp: now + i * 3000,
        },
        ledger,
      );
    }
    const result = ledger.list(now + 10000);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].count).toBe(3);
    expect(result.issues[0].attention).toBe(true);
    const event = result.issues[0].evidence[0];
    expect(event.mcpServerId).toBe("next-ai-draw-io");
    expect(event.toolName).toBe("create_new_diagram");
    expect(event.reason).toBe("VALIDATION_FAILED");
    expect(event.fieldNames).toEqual(["xml"]);
    expect(event.sessionFingerprint).toBeTruthy();
    expect(event.sessionFingerprint).not.toContain("session-a");
  });

  it("stores field names only and never argument values", () => {
    recordMcpToolFailure(
      {
        classification: "VALIDATION_FAILED",
        serverId: "srv",
        toolName: "create_new_diagram",
        fieldNames: ["xml", "session_id", "bad field with spaces", "xml"],
        sessionId: "s1",
        timestamp: now,
      },
      ledger,
    );
    const raw = fs.readFileSync(path.join(dir, "failures.jsonl"), "utf8");
    const event = JSON.parse(raw.trim());
    expect(event.fieldNames).toEqual(["session_id", "xml"]);
    expect(raw).not.toContain("bad field");
  });

  it("records nothing when ledger mode is off", () => {
    ledger.setMode("off");
    const stored = recordMcpToolFailure(
      {
        classification: "TOOL_NOT_FOUND",
        serverId: "srv",
        toolName: "nope",
        sessionId: "s1",
        timestamp: now,
      },
      ledger,
    );
    expect(stored).toBeNull();
    expect(fs.existsSync(path.join(dir, "failures.jsonl"))).toBe(false);
  });

  it("rejects unknown classification codes and unsafe names", () => {
    expect(
      recordMcpToolFailure(
        { classification: "MADE_UP", serverId: "srv", toolName: "x" } as any,
        ledger,
      ),
    ).toBeNull();
    const stored = recordMcpToolFailure(
      {
        classification: "UNKNOWN_FAILURE",
        serverId: "srv with spaces",
        toolName: "tool",
        timestamp: now,
      },
      ledger,
    );
    // Unverified identities are never stored verbatim, even when
    // they look like plain identifiers.
    expect(stored?.mcpServerId).toMatch(/^unknown-[0-9a-f]{12}$/);
    expect(stored?.toolName).toMatch(/^unknown-[0-9a-f]{12}$/);
    const secretNamed = recordMcpToolFailure(
      {
        classification: "TOOL_NOT_FOUND",
        serverId: "srv",
        toolName: "ghp_1234567890abcdefghij",
        timestamp: now + 3000,
      },
      ledger,
    );
    expect(secretNamed?.toolName).toMatch(/^unknown-[0-9a-f]{12}$/);
    const raw = fs.readFileSync(path.join(dir, "failures.jsonl"), "utf8");
    expect(raw).not.toContain("srv with spaces");
    expect(raw).not.toContain("ghp_1234567890abcdefghij");
  });

  it("clusters reordered fields and array index variants as one issue", () => {
    const base = {
      classification: "VALIDATION_FAILED" as const,
      serverId: "srv",
      toolName: "create_new_diagram",
      identityTrust: { serverIdKnown: true, toolNameKnown: true },
    };
    recordMcpToolFailure(
      {
        ...base,
        fieldNames: ["xml", "items[0].name"],
        sessionId: "s1",
        timestamp: now,
      },
      ledger,
    );
    recordMcpToolFailure(
      {
        ...base,
        fieldNames: ["items[1].name", "xml"],
        sessionId: "s2",
        timestamp: now + 3000,
      },
      ledger,
    );
    recordMcpToolFailure(
      {
        ...base,
        fieldNames: ["items[].name", "xml", "xml"],
        sessionId: "s3",
        timestamp: now + 6000,
      },
      ledger,
    );
    const result = ledger.list(now + 10000);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].count).toBe(3);
    expect(result.issues[0].evidence[0].fieldNames).toEqual([
      "items[].name",
      "xml",
    ]);
  });

  it("never stores an untrusted model-supplied tool name verbatim", () => {
    const secretName = "generic-secret-value-1234567890";
    const first = recordMcpToolFailure(
      {
        classification: "TOOL_NOT_FOUND",
        serverId: "srv",
        toolName: secretName,
        identityTrust: { serverIdKnown: true },
        sessionId: "s1",
        timestamp: now,
      },
      ledger,
    );
    const second = recordMcpToolFailure(
      {
        classification: "TOOL_NOT_FOUND",
        serverId: "srv",
        toolName: secretName,
        identityTrust: { serverIdKnown: true },
        sessionId: "s2",
        timestamp: now + 3000,
      },
      ledger,
    );
    expect(first?.mcpServerId).toBe("srv");
    expect(first?.toolName).toMatch(/^unknown-[0-9a-f]{12}$/);
    expect(second?.toolName).toBe(first?.toolName);
    const raw = fs.readFileSync(path.join(dir, "failures.jsonl"), "utf8");
    expect(raw).not.toContain(secretName);
    const result = ledger.list(now + 10000);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].count).toBe(2);
  });

  it("stores known configured identities verbatim", () => {
    const stored = recordMcpToolFailure(
      {
        classification: "VALIDATION_FAILED",
        serverId: "next-ai-draw-io",
        toolName: "create_new_diagram",
        identityTrust: { serverIdKnown: true, toolNameKnown: true },
        fieldNames: ["xml"],
        timestamp: now,
      },
      ledger,
    );
    expect(stored?.mcpServerId).toBe("next-ai-draw-io");
    expect(stored?.toolName).toBe("create_new_diagram");
  });

  it("does not store non-string field names from untyped payloads", () => {
    const stored = recordMcpToolFailure(
      {
        classification: "VALIDATION_FAILED",
        serverId: "srv",
        toolName: "tool",
        identityTrust: { serverIdKnown: true, toolNameKnown: true },
        fieldNames: [123, "xml", null, "x".repeat(200)],
        timestamp: now,
      } as any,
      ledger,
    );
    expect(stored?.fieldNames).toEqual(["xml"]);
    const raw = fs.readFileSync(path.join(dir, "failures.jsonl"), "utf8");
    expect(raw).not.toContain("123");
  });

  it("dedupes identical failures inside the existing window", () => {
    const input = {
      classification: "VALIDATION_FAILED" as const,
      serverId: "srv",
      toolName: "create_new_diagram",
      identityTrust: { serverIdKnown: true, toolNameKnown: true },
      fieldNames: ["xml"],
      sessionId: "s1",
    };
    expect(
      recordMcpToolFailure({ ...input, timestamp: now }, ledger),
    ).not.toBeNull();
    expect(
      recordMcpToolFailure({ ...input, timestamp: now + 500 }, ledger),
    ).toBeNull();
    expect(ledger.list(now + 500).totalEvents).toBe(1);
  });
});

describe("session recovery ledger outcome (issue 440)", () => {
  it("records reason class, recovery outcome and generation without values", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-ledger-440-"));
    const ledger = new FailureLedger(dir);
    const event = recordMcpToolFailure(
      {
        classification: "RESOURCE_NOT_FOUND",
        serverId: "draw",
        toolName: "get_diagram",
        sessionId: "chat-session-secret",
        sessionRecovery: "recovered",
        connectionGeneration: 4,
      },
      ledger,
    );
    expect(event?.sessionRecovery).toBe("recovered");
    expect(event?.recovery).toBe("recovered");
    expect(event?.connectionGeneration).toBe(4);
    expect(event?.message).toContain("session-recovery: recovered");
    const raw = fs.readFileSync(path.join(dir, "failures.jsonl"), "utf8");
    expect(raw).not.toContain("chat-session-secret");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("fieldNamesFromValidationMessage nested schema", () => {
  const schema = {
    type: "object",
    properties: {
      config: {
        type: "object",
        properties: { api_key: { type: "string" } },
      },
      items: {
        type: "array",
        items: {
          type: "object",
          properties: { name: { type: "string" } },
        },
      },
      $schema: { type: "string" },
      "field-name": { type: "string" },
    },
  };
  it("extracts nested and array item paths, never values", () => {
    expect(
      fieldNamesFromValidationMessage(
        "config.api_key must be string; items[].name is required",
        schema,
      ),
    ).toEqual(["config.api_key", "items[].name"]);
  });
  it("matches punctuation names", () => {
    expect(
      fieldNamesFromValidationMessage(
        "$schema and field-name are invalid",
        schema,
      ),
    ).toEqual(expect.arrayContaining(["$schema", "field-name"]));
  });
});

describe("sanitizeMcpFailureReport", () => {
  it("rejects non-objects and unknown classifications", () => {
    expect(sanitizeMcpFailureReport(null)).toBeNull();
    expect(sanitizeMcpFailureReport("x")).toBeNull();
    expect(sanitizeMcpFailureReport({ classification: 42 })).toBeNull();
    expect(sanitizeMcpFailureReport({ classification: "MADE_UP" })).toBeNull();
  });

  it("drops non-string names and field names, caps field count", () => {
    const sanitized = sanitizeMcpFailureReport({
      classification: "TOOL_NOT_FOUND",
      serverId: 42,
      toolName: "invented",
      fieldNames: [
        123,
        "xml",
        null,
        ...Array.from({ length: 20 }, (_, i) => `f${i}`),
      ],
      sessionId: { nested: true },
      identityTrust: { serverIdKnown: true, toolNameKnown: true },
    });
    expect(sanitized?.serverId).toBeUndefined();
    expect(sanitized?.toolName).toBe("invented");
    expect(sanitized?.sessionId).toBeUndefined();
    expect(sanitized?.fieldNames).toHaveLength(12);
    expect(sanitized?.fieldNames).not.toContain(123 as any);
    // Trust is never taken from the payload.
    expect(sanitized?.identityTrust).toBeUndefined();
  });
});

describe("event identity dedupe (coherence 7 and 11)", () => {
  let dir: string;
  let ledger: FailureLedger;
  const now = Date.now();
  const base = {
    classification: "VALIDATION_FAILED" as const,
    serverId: "srv",
    toolName: "create_new_diagram",
    identityTrust: { serverIdKnown: true, toolNameKnown: true },
    fieldNames: ["xml"],
  };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-event-id-"));
    ledger = new FailureLedger(dir);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("same eventId and session records once, raw id never stored", () => {
    const detailed = (mcpLedger as any).recordMcpToolFailureDetailed;
    expect(typeof detailed).toBe("function");
    const first = detailed(
      { ...base, sessionId: "s1", eventId: "call-abc-123", timestamp: now },
      ledger,
    );
    const second = detailed(
      {
        ...base,
        sessionId: "s1",
        eventId: "call-abc-123",
        timestamp: now + 10000,
      },
      ledger,
    );
    expect(first.status).toBe("recorded");
    expect(first.event.eventFingerprint).toBeTruthy();
    expect(second.status).toBe("duplicate");
    expect(ledger.list(now + 10000).totalEvents).toBe(1);
    const raw = fs.readFileSync(path.join(dir, "failures.jsonl"), "utf8");
    expect(raw).not.toContain("call-abc-123");
    // After retention expiry the same identity records again.
    const later = detailed(
      {
        ...base,
        sessionId: "s1",
        eventId: "call-abc-123",
        timestamp: now + 91 * 24 * 60 * 60 * 1000,
      },
      ledger,
    );
    expect(later.status).toBe("recorded");
  });

  it("distinct parallel eventIds inside 2s both record", () => {
    expect(
      recordMcpToolFailure(
        { ...base, sessionId: "s1", eventId: "call-1", timestamp: now } as any,
        ledger,
      ),
    ).not.toBeNull();
    expect(
      recordMcpToolFailure(
        {
          ...base,
          sessionId: "s1",
          eventId: "call-2",
          timestamp: now + 500,
        } as any,
        ledger,
      ),
    ).not.toBeNull();
    expect(ledger.list(now + 500).totalEvents).toBe(2);
  });

  it("sessionless eventIds do not dedupe across contexts", () => {
    expect(
      recordMcpToolFailure(
        { ...base, eventId: "call-1", timestamp: now } as any,
        ledger,
      ),
    ).not.toBeNull();
    expect(
      recordMcpToolFailure(
        { ...base, eventId: "call-1", timestamp: now + 500 } as any,
        ledger,
      ),
    ).not.toBeNull();
    expect(ledger.list(now + 500).totalEvents).toBe(2);
  });

  it("same eventId in different sessions both record", () => {
    recordMcpToolFailure(
      { ...base, sessionId: "s1", eventId: "call-1", timestamp: now } as any,
      ledger,
    );
    recordMcpToolFailure(
      {
        ...base,
        sessionId: "s2",
        eventId: "call-1",
        timestamp: now + 500,
      } as any,
      ledger,
    );
    expect(ledger.list(now + 500).totalEvents).toBe(2);
  });

  it("legacy no-eventId keeps window but future events do not suppress", () => {
    recordMcpToolFailure(
      { ...base, sessionId: "s1", timestamp: now + 10000 },
      ledger,
    );
    const earlier = recordMcpToolFailure(
      { ...base, sessionId: "s1", timestamp: now },
      ledger,
    );
    expect(earlier).not.toBeNull();
    expect(ledger.list(now + 10000).totalEvents).toBe(2);
  });

  it("future-dated same eventId does not suppress earlier event", () => {
    recordMcpToolFailure(
      {
        ...base,
        sessionId: "s1",
        eventId: "call-1",
        timestamp: now + 10000,
      } as any,
      ledger,
    );
    const earlier = recordMcpToolFailure(
      { ...base, sessionId: "s1", eventId: "call-1", timestamp: now } as any,
      ledger,
    );
    expect(earlier).not.toBeNull();
    expect(ledger.list(now + 10000).totalEvents).toBe(2);
    const sameTime = recordMcpToolFailure(
      { ...base, sessionId: "s1", eventId: "call-1", timestamp: now } as any,
      ledger,
    );
    expect(sameTime).toBeNull();
  });

  it("sanitize keeps bounded opaque eventId and drops invalid", () => {
    const ok = sanitizeMcpFailureReport({
      classification: "TOOL_NOT_FOUND",
      eventId: "call_abc-123:xyz",
    } as any);
    expect((ok as any)?.eventId).toBe("call_abc-123:xyz");
    for (const bad of ["has spaces", "x".repeat(300), 42, ""]) {
      const dropped = sanitizeMcpFailureReport({
        classification: "TOOL_NOT_FOUND",
        eventId: bad,
      } as any);
      expect((dropped as any)?.eventId).toBeUndefined();
    }
  });

  it("throwing ledger stub never throws and reports skipped", () => {
    const throwing = {
      record: () => {
        throw new Error("disk on fire");
      },
      recordDetailed: () => {
        throw new Error("disk on fire");
      },
    };
    expect(() =>
      recordMcpToolFailure({ ...base, sessionId: "s1" }, throwing as any),
    ).not.toThrow();
    expect(
      recordMcpToolFailure({ ...base, sessionId: "s1" }, throwing as any),
    ).toBeNull();
    const detailed = (mcpLedger as any).recordMcpToolFailureDetailed;
    expect(detailed({ ...base, sessionId: "s1" }, throwing).status).toBe(
      "skipped",
    );
  });
});

describe("schema scan cap (coherence 12)", () => {
  it("caps collected paths so fields beyond the cap are not matched", () => {
    const properties: Record<string, unknown> = {};
    for (let i = 0; i < 5000; i++) properties[`f${i}`] = { type: "string" };
    const schema = { type: "object", properties };
    expect(
      fieldNamesFromValidationMessage("f4999 is invalid", schema),
    ).toBeUndefined();
    expect(fieldNamesFromValidationMessage("f0 is invalid", schema)).toEqual([
      "f0",
    ]);
  });

  it("stops matching after 12 field names on a large schema", () => {
    const properties: Record<string, unknown> = {};
    for (let i = 0; i < 5000; i++) properties[`f${i}`] = { type: "string" };
    const schema = { type: "object", properties };
    const message = Array.from({ length: 100 }, (_, i) => `f${i} invalid`).join(
      "; ",
    );
    const names = fieldNamesFromValidationMessage(message, schema);
    expect(names).toBeDefined();
    expect(names!.length).toBeLessThanOrEqual(12);
  });
});

describe("frontend ledger rate limit (coherence 16)", () => {
  it("normal passes, burst per key is limited, refill recovers", () => {
    const Limiter = (mcpLedger as any).McpFailureLedgerRateLimiter;
    expect(typeof Limiter).toBe("function");
    const limiter = new Limiter();
    const input = {
      classification: "TOOL_NOT_FOUND",
      serverId: "srv",
      toolName: "invented",
      sessionId: "s1",
    };
    const t0 = 1000000;
    expect(limiter.tryAcquire(input, t0)).toBe(true);
    let allowed = 1;
    for (let i = 0; i < 99; i++) {
      if (limiter.tryAcquire(input, t0)) allowed++;
    }
    expect(allowed).toBeLessThan(100);
    expect(allowed).toBeLessThanOrEqual(20);
    expect(limiter.tryAcquire(input, t0 + 61000)).toBe(true);
  });

  it("global cap limits distinct keys", () => {
    const Limiter = (mcpLedger as any).McpFailureLedgerRateLimiter;
    const limiter = new Limiter();
    const t0 = 2000000;
    let allowed = 0;
    for (let i = 0; i < 500; i++) {
      if (
        limiter.tryAcquire(
          {
            classification: "TOOL_NOT_FOUND",
            serverId: "srv",
            toolName: `tool_${i}`,
            sessionId: `s${i}`,
          },
          t0,
        )
      ) {
        allowed++;
      }
    }
    expect(allowed).toBeGreaterThan(0);
    expect(allowed).toBeLessThan(500);
  });
});

describe("session recovery init ledger outcome", () => {
  it("records trusted init identity, classification and attempts only", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-ledger-init-"));
    const ledger = new FailureLedger(dir);
    const event: any = recordMcpToolFailure(
      {
        classification: "RESOURCE_NOT_FOUND",
        serverId: "draw",
        toolName: "get_diagram",
        sessionId: "chat-secret",
        sessionRecovery: "failed",
        sessionRecoveryInit: {
          toolName: "start_session",
          classification: "UNKNOWN_FAILURE",
          attempts: 1,
          toolNameKnown: true,
        },
        identityTrust: { serverIdKnown: true, toolNameKnown: true },
      } as any,
      ledger,
    );
    expect(event.sessionRecoveryInit).toEqual({
      toolName: "start_session",
      classification: "UNKNOWN_FAILURE",
      attempts: 1,
    });
    const raw = fs.readFileSync(path.join(dir, "failures.jsonl"), "utf8");
    expect(raw).not.toContain("chat-secret");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("secret-looking field names", () => {
  it("drops secret formats and long opaque segments from the ledger", () => {
    expect(
      canonicalFieldNames([
        "xml",
        "sk-1234567890abcdef1234567890",
        "0123456789abcdef0123456789abcdef",
        "config.session_id",
      ]),
    ).toEqual(["config.session_id", "xml"]);
  });
});

describe("model kind class (issue 477)", () => {
  it("stores coarse kind, defaults missing to unknown, and never stores names or paths", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-ledger-kind-"));
    const ledger = new FailureLedger(dir);
    const base = {
      classification: "VALIDATION_FAILED" as const,
      serverId: "srv",
      toolName: "create_new_diagram",
      identityTrust: { serverIdKnown: true, toolNameKnown: true },
      fieldNames: ["xml"],
    };
    const local = recordMcpToolFailure(
      {
        ...base,
        sessionId: "s1",
        timestamp: Date.now(),
        modelKind: "local/system-message",
      } as any,
      ledger,
    );
    const missing = recordMcpToolFailure(
      { ...base, sessionId: "s2", timestamp: Date.now() + 3000 } as any,
      ledger,
    );
    const hostile = recordMcpToolFailure(
      {
        ...base,
        sessionId: "s3",
        timestamp: Date.now() + 6000,
        modelKind: "secret-model-name /home/user/private-workspace",
      } as any,
      ledger,
    );
    expect(local?.modelKind).toBe("local/system-message");
    expect(missing?.modelKind).toBe("unknown");
    expect(hostile?.modelKind).toBe("unknown");
    // Kind does not split the fingerprint: one recurring issue with
    // a per-kind breakdown, so snooze and resolved state stay shared.
    expect(local?.fingerprint).toBe(missing?.fingerprint);
    const result = ledger.list(Date.now() + 10000);
    expect(result.issues).toHaveLength(1);
    expect((result.issues[0] as any).modelKinds).toEqual({
      "local/system-message": 1,
      unknown: 2,
    });
    const raw = fs.readFileSync(path.join(dir, "failures.jsonl"), "utf8");
    expect(raw).not.toContain("secret-model-name");
    expect(raw).not.toContain("/home/user/private-workspace");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("sanitizes frontend modelKind to the allowlist only", () => {
    expect(
      sanitizeMcpFailureReport({
        classification: "TOOL_NOT_FOUND",
        serverId: "srv",
        toolName: "nope",
        modelKind: "cloud/native-tool",
      })?.modelKind,
    ).toBe("cloud/native-tool");
    expect(
      sanitizeMcpFailureReport({
        classification: "TOOL_NOT_FOUND",
        modelKind: "my-private-model",
      })?.modelKind,
    ).toBe("unknown");
    expect(
      sanitizeMcpFailureReport({ classification: "TOOL_NOT_FOUND" })?.modelKind,
    ).toBe("unknown");
  });

  it("monitoring off still records nothing with a kind present", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-ledger-kind-off-"));
    const ledger = new FailureLedger(dir);
    ledger.setMode("off");
    expect(
      recordMcpToolFailure(
        {
          classification: "TOOL_NOT_FOUND",
          serverId: "srv",
          toolName: "nope",
          modelKind: "local/native-tool",
        } as any,
        ledger,
      ),
    ).toBeNull();
    expect(fs.existsSync(path.join(dir, "failures.jsonl"))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
