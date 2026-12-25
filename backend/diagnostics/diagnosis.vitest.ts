import type { FailureEvent } from "@continuedev/shared/contracts/diagnostics";
import { describe, expect, it } from "vitest";
import { canExplain, classifyNode } from "./dependencyGraph";
import {
  buildDiagnosisReport,
  detectPrecursors,
  groupCascades,
} from "./diagnosis";

let seq = 0;
function event(partial: Partial<FailureEvent>): FailureEvent {
  seq += 1;
  return {
    id: `event-${seq}`,
    timestamp: 1_700_000_000_000 + seq * 1000,
    fingerprint: `fp-${seq}`,
    category: "tool",
    source: "tools/call",
    severity: "warning",
    recovery: "failed",
    sessionFingerprint: "session-a",
    message: "failed",
    ...partial,
  };
}

describe("dependency graph", () => {
  it("explains through known edges only", () => {
    expect(canExplain("secret-store", "tool-call")).toBe(true);
    expect(canExplain("ssh-tunnel", "model")).toBe(true);
    expect(canExplain("engine", "ipc")).toBe(true);
    expect(canExplain("filesystem", "session-save")).toBe(true);
    expect(canExplain("tool-call", "mcp-server")).toBe(false);
    expect(canExplain("unknown", "tool-call")).toBe(false);
  });

  it("groups cascades by session and time gap", () => {
    const a = event({});
    const b = event({ timestamp: a.timestamp + 1000 });
    const c = event({ timestamp: a.timestamp + 60 * 60 * 1000 });
    const d = event({ sessionFingerprint: "session-b" });
    expect(groupCascades([a, b, c, d])).toHaveLength(3);
  });

  it("detects repeated precursor patterns", () => {
    const events: FailureEvent[] = [];
    for (const session of ["s1", "s2", "s3"]) {
      events.push(
        event({ fingerprint: "root", sessionFingerprint: session }),
        event({ fingerprint: "cascade", sessionFingerprint: session }),
      );
    }
    const pattern = detectPrecursors(events).find(
      (item) => item.afterFingerprint === "cascade",
    );
    expect(pattern?.cascadesWithBoth).toBe(3);
    expect(pattern?.reliability).toBe(1);
  });
});

describe("incident fixtures", () => {
  it("Blender bridge cascade names bridge as root", () => {
    const bridge = event({
      fingerprint: "bridge",
      source: "mcp/connect",
      mcpServerId: "blender",
      message: "Blender bridge unavailable, connection refused",
    });
    const tool = event({
      fingerprint: "tool",
      source: "tools/call",
      toolName: "execute_blender_code",
      mcpServerId: "blender",
      message: "execute_blender_code failed",
    });
    const wander = event({
      fingerprint: "wander",
      category: "provider",
      source: "llm/chat",
      modelKind: "local/unknown-tools",
      message: "model invented tools after failure",
    });
    const report = buildDiagnosisReport([bridge, tool, wander], "bridge");
    expect(report.likelyRoot).toBe("Blender bridge unavailable");
    expect(report.confidence).toBe("high");
    expect(report.suggestedRepairId).toBe("mcp-reconnect");
    expect(report.evidence.map((item) => item.eventId)).toEqual([
      bridge.id,
      tool.id,
      wander.id,
    ]);
    expect(report.downstreamSymptoms.join(" ")).toContain(
      "execute_blender_code",
    );
    expect(report.verificationCheck).toContain("read-only Blender tool");
  });

  it("GitHub MCP secret mismatch is the root", () => {
    const secret = event({
      fingerprint: "secret",
      source: "mcp/secret",
      mcpServerId: "github",
      message: "secret unresolved in keychain",
    });
    const config = event({
      fingerprint: "config",
      category: "filesystem",
      source: "config/save",
      message: "duplicate apiKey and Authorization blocks",
    });
    const report = buildDiagnosisReport([secret, config], "secret");
    expect(report.likelyRoot).toBe("Secret name and auth shape mismatch");
    expect(report.suggestedRepairId).toBe("mcp-secret-reresolve");
    expect(report.evidence.length).toBeGreaterThanOrEqual(2);
  });

  it("engine shutdown IPC noise invents no recurring root", () => {
    const stop = event({
      fingerprint: "stop",
      category: "ipc",
      source: "desktop/engine",
      reason: "engine-stopped",
      message: "engine stopped",
    });
    const ipc1 = event({
      fingerprint: "ipc",
      category: "ipc",
      source: "desktop/ipc",
      message: "navigateTo failed, object has been destroyed",
    });
    const ipc2 = event({
      fingerprint: "ipc",
      category: "ipc",
      source: "desktop/ipc",
      message: "navigateTo failed again",
    });
    const report = buildDiagnosisReport([stop, ipc1, ipc2], "ipc");
    expect(report.likelyRoot).toBeNull();
    expect(report.rootKind).toBe("engine-shutdown-noise");
    expect(report.suggestedRepairId).toBeUndefined();
  });

  it("missing espeak names missing speech backend", () => {
    const first = event({
      fingerprint: "speech",
      source: "tts/speak",
      message: "espeak not found, speech failed",
    });
    const second = event({
      fingerprint: "speech",
      source: "tts/speak",
      message: "espeak missing, speech failed again",
      sessionFingerprint: "session-b",
    });
    const report = buildDiagnosisReport([first, second], "speech");
    expect(report.likelyRoot).toBe("Missing speech backend");
    expect(report.suggestedRepairId).toBe("speech-backend-select");
    expect(report.sessionsAffected).toBe(2);
  });

  it("chat autosave shutdown states unknowns", () => {
    const save = event({
      fingerprint: "save",
      category: "filesystem",
      source: "history/save",
      severity: "severe",
      message: "chat autosave failed during shutdown",
    });
    const again = event({
      fingerprint: "save",
      category: "filesystem",
      source: "history/save",
      severity: "severe",
      message: "session save failed on shutdown",
    });
    const report = buildDiagnosisReport([save, again], "save");
    expect(report.likelyRoot).toContain("lifecycle ordering");
    expect(report.unknowns.join(" ")).toContain("corruption");
    expect(report.codeFixArea).toContain("shutdown ordering");
  });
});

describe("weak evidence and redaction", () => {
  it("single unknown failure is low confidence with unknowns", () => {
    const only = event({
      fingerprint: "mystery",
      category: "context",
      source: "misc/thing",
      message: "something odd happened",
    });
    const report = buildDiagnosisReport([only], "mystery");
    expect(report.confidence).toBe("low");
    expect(report.likelyRoot).toBeNull();
    expect(report.unknowns.length).toBeGreaterThan(0);
  });

  it("time order alone does not create a root claim", () => {
    const first = event({
      fingerprint: "a",
      category: "context",
      source: "misc/a",
      message: "unrelated first failure",
    });
    const second = event({
      fingerprint: "b",
      category: "context",
      source: "misc/b",
      message: "unrelated second failure",
    });
    const report = buildDiagnosisReport([first, second], "a");
    expect(report.confidence).toBe("low");
    expect(report.likelyRoot).toBeNull();
  });

  it("report and markdown contain no secrets, paths, or raw ids", () => {
    const secret = event({
      fingerprint: "secret",
      source: "mcp/secret",
      mcpServerId: "github",
      sessionFingerprint: "raw-session-fingerprint-value",
      message:
        "secret unresolved token=sk-1234567890abcdefghij at /home/belal/private/config.json duplicate Authorization",
    });
    const config = event({
      fingerprint: "config",
      source: "config/save",
      message: "duplicate apiKey and Authorization blocks",
    });
    const report = buildDiagnosisReport([secret, config], "secret");
    const text = `${JSON.stringify(report)} ${report.markdown} ${report.githubIssueDraft}`;
    expect(text).not.toContain("sk-1234567890");
    expect(text).not.toContain("/home/belal");
    expect(text).not.toContain("raw-session-fingerprint-value");
    expect(report.markdown).not.toMatch(/```|sudo|rm -rf|npm /);
  });

  it("classifies nodes from allowlisted fields", () => {
    expect(
      classifyNode(event({ source: "tts/speak", message: "espeak missing" })),
    ).toBe("speech-backend");
    expect(
      classifyNode(event({ source: "history/save", message: "save failed" })),
    ).toBe("session-save");
  });
});
