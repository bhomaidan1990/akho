import { beforeEach, describe, expect, it } from "vitest";
import {
  clearToolingTrace,
  listToolingTrace,
  MAX_TOOLING_TRACE_EVENTS,
  recordToolingTrace,
  redactToolingTraceText,
} from "./toolingTrace";

describe("toolingTrace", () => {
  beforeEach(() => clearToolingTrace());

  it("records a discovery event with candidates and server states", () => {
    recordToolingTrace({
      kind: "mcp_discovery",
      query: "create pull request",
      serverStates: { connected: 2, disabled: 1 },
      candidates: [
        { serverId: "gh", toolName: "create_pull_request", score: 17 },
      ],
      candidateCount: 1,
      resultClass: "matched",
    });
    const [event] = listToolingTrace();
    expect(event.kind).toBe("mcp_discovery");
    // Raw query is not stored by default, only length and hash.
    expect(event.query).toBeUndefined();
    expect(event.queryChars).toBe("create pull request".length);
    expect(event.queryHash).toMatch(/^[0-9a-f]{16}$/);
    expect(event.serverStates).toEqual({ connected: 2, disabled: 1 });
    expect(event.candidates?.[0].toolName).toBe("create_pull_request");
    expect(event.timestamp).toBeTruthy();
  });

  it("redacts secret-shaped substrings and caps the query", () => {
    const query = `find api_key=supersecretvalue and Bearer abcdefghijklmnop ${"x".repeat(300)}`;
    recordToolingTrace({
      kind: "mcp_discovery",
      query,
      candidateCount: 0,
      resultClass: "no_match",
    });
    const [event] = listToolingTrace();
    expect(event.query).toBeUndefined();
    expect(JSON.stringify(event)).not.toContain("supersecretvalue");
    expect(JSON.stringify(event)).not.toContain("abcdefghijklmnop");
    expect(redactToolingTraceText("token ghp_1234567890abcdef")).not.toContain(
      "ghp_1234567890abcdef",
    );
  });

  it("never stores terminal command text, only its length", () => {
    recordToolingTrace({
      kind: "terminal_command",
      commandChars: 42,
      waitForCompletion: true,
      candidateCount: 0,
      resultClass: "started",
    });
    const [event] = listToolingTrace();
    expect(event.commandChars).toBe(42);
    expect(event.query).toBeUndefined();
    expect(JSON.stringify(event)).not.toContain("rm -rf");
  });

  it("bounds the ring buffer and candidate list", () => {
    for (let i = 0; i < MAX_TOOLING_TRACE_EVENTS + 25; i++) {
      recordToolingTrace({
        kind: "mcp_discovery",
        query: `q${i}`,
        candidates: Array.from({ length: 20 }, (_, j) => ({
          serverId: "s",
          toolName: `t${j}`,
          score: j,
        })),
        candidateCount: 20,
        resultClass: "matched",
      });
    }
    const all = listToolingTrace();
    expect(all).toHaveLength(MAX_TOOLING_TRACE_EVENTS);
    expect(all[0].query).toBeUndefined();
    expect(all[0].queryChars).toBe(3);
    expect(all[0].candidates).toHaveLength(5);
  });

  it("does not throw on malformed input", () => {
    expect(() =>
      recordToolingTrace({
        kind: "mcp_discovery",
        // @ts-expect-error deliberate malformed input
        query: 123,
        // @ts-expect-error deliberate malformed input
        candidates: "nope",
        // @ts-expect-error deliberate malformed input
        candidateCount: "many",
        resultClass: "",
      }),
    ).not.toThrow();
    expect(listToolingTrace()[0].resultClass).toBe("unknown");
  });

  it("stores raw query only on explicit opt-in, still redacted", () => {
    process.env.CONTINUE_TOOLING_TRACE_RAW_QUERY = "1";
    try {
      recordToolingTrace({
        kind: "mcp_discovery",
        query: "find api_key=supersecretvalue please",
        candidateCount: 0,
        resultClass: "no_match",
      });
    } finally {
      delete process.env.CONTINUE_TOOLING_TRACE_RAW_QUERY;
    }
    const [event] = listToolingTrace();
    expect(event.query).toContain("find");
    expect(event.query).not.toContain("supersecretvalue");
  });

  it("returns defensive deep copies", () => {
    recordToolingTrace({
      kind: "mcp_discovery",
      query: "create pull request",
      serverStates: { connected: 2 },
      candidates: [{ serverId: "gh", toolName: "t", score: 1 }],
      candidateCount: 1,
      resultClass: "matched",
    });
    const first = listToolingTrace();
    first[0].serverStates!.connected = 999;
    first[0].candidates![0].toolName = "mutated";
    const second = listToolingTrace();
    expect(second[0].serverStates?.connected).toBe(2);
    expect(second[0].candidates?.[0].toolName).toBe("t");
  });

  it("bounds counts and total event size", () => {
    recordToolingTrace({
      kind: "mcp_discovery",
      query: "x".repeat(5000),
      serverStates: Object.fromEntries(
        Array.from({ length: 16 }, (_, i) => [
          `state-${i}-${"y".repeat(90)}`,
          1e9,
        ]),
      ),
      candidates: Array.from({ length: 5 }, () => ({
        serverId: "s".repeat(200),
        toolName: "t".repeat(200),
        score: 1e12,
      })),
      candidateCount: 1e12,
      resultClass: "matched",
    });
    const [event] = listToolingTrace();
    expect(event.candidateCount).toBeLessThanOrEqual(100_000);
    expect(JSON.stringify(event).length).toBeLessThanOrEqual(2048);
  });
});
