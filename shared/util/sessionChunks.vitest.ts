import { describe, expect, it } from "vitest";

import {
  SESSION_CHUNK_CHARS,
  SessionTransfers,
  sessionChunkAt,
  splitSessionJson,
} from "./sessionChunks.js";

const chunk = (index: number, count: number, data: string) => ({
  index,
  count,
  data,
});

describe("sessionChunks", () => {
  it("round-trips a >8MB serialized session", () => {
    const serialized = JSON.stringify({ content: "x".repeat(9_000_000) });
    const transfers = new SessionTransfers();
    let assembled: { sessionId: string; serialized: string } | undefined;
    for (const part of splitSessionJson(serialized)) {
      assembled = transfers.addChunk("s1", "t1", part) ?? assembled;
    }
    expect(assembled).toEqual({ sessionId: "s1", serialized });
    expect(sessionChunkAt(serialized, 0).total).toBe(serialized.length);
    expect(transfers.pendingTransfers).toBe(0);
    expect(transfers.pendingCharCount).toBe(0);
  });

  it("slices one chunk at a time from a large session, never the whole payload per chunk", () => {
    let sliceCalls = 0;
    let slicedChars = 0;
    class CountingString extends String {
      override slice(start?: number, end?: number): string {
        sliceCalls += 1;
        slicedChars += (end ?? this.length) - (start ?? 0);
        return super.slice(start, end);
      }
    }
    const serialized = new CountingString(
      "x".repeat(SESSION_CHUNK_CHARS * 32),
    ) as unknown as string;
    for (let index = 0; index < 32; index++) {
      const part = sessionChunkAt(serialized, index);
      expect(part.data).toHaveLength(SESSION_CHUNK_CHARS);
      expect(part.count).toBe(32);
    }
    expect(sliceCalls).toBe(32);
    expect(slicedChars).toBe(SESSION_CHUNK_CHARS * 32);
  });

  it("isolates concurrent transfers for the same session", () => {
    const transfers = new SessionTransfers();
    const a = splitSessionJson("a".repeat(SESSION_CHUNK_CHARS + 3));
    const b = splitSessionJson("b".repeat(SESSION_CHUNK_CHARS + 5));
    expect(transfers.addChunk("s1", "ta", a[0])).toBeUndefined();
    expect(transfers.addChunk("s1", "tb", b[0])).toBeUndefined();
    expect(transfers.addChunk("s1", "ta", a[1])?.serialized).toBe(
      "a".repeat(SESSION_CHUNK_CHARS + 3),
    );
    expect(transfers.addChunk("s1", "tb", b[1])?.serialized).toBe(
      "b".repeat(SESSION_CHUNK_CHARS + 5),
    );
  });

  it("rejects a chunk whose session does not match its transfer", () => {
    const transfers = new SessionTransfers();
    transfers.addChunk(
      "s1",
      "t1",
      chunk(0, 2, "x".repeat(SESSION_CHUNK_CHARS)),
    );
    expect(() => transfers.addChunk("s2", "t1", chunk(1, 2, "y"))).toThrow(
      "another session",
    );
    expect(transfers.addChunk("s1", "t1", chunk(1, 2, "y"))?.sessionId).toBe(
      "s1",
    );
  });

  it("bounds concurrent transfers and aggregate pending chars, then recovers", () => {
    const transfers = new SessionTransfers({
      maxTransfers: 2,
      maxPendingChars: SESSION_CHUNK_CHARS * 2,
    });
    const full = "x".repeat(SESSION_CHUNK_CHARS);
    transfers.addChunk("s1", "t1", chunk(0, 2, full));
    transfers.addChunk("s2", "t2", chunk(0, 2, full));
    expect(() => transfers.addChunk("s3", "t3", chunk(0, 2, full))).toThrow(
      "Too many session transfers",
    );
    expect(transfers.pendingCharCount).toBe(SESSION_CHUNK_CHARS * 2);
    transfers.discard("t1");
    expect(transfers.pendingCharCount).toBe(SESSION_CHUNK_CHARS);
    expect(() =>
      transfers.addChunk("s3", "t3", chunk(0, 2, full)),
    ).not.toThrow();
    expect(() => transfers.addChunk("s2", "t2", chunk(1, 2, "y"))).toThrow(
      "memory limit",
    );
    expect(transfers.pendingTransfers).toBe(1);
  });

  it("releases expired and interrupted transfers", () => {
    let now = 1_000;
    const transfers = new SessionTransfers({
      maxTransfers: 1,
      ttlMs: 100,
      now: () => now,
    });
    const full = "x".repeat(SESSION_CHUNK_CHARS);
    transfers.addChunk("s1", "t1", chunk(0, 2, full));
    now += 101;
    expect(() =>
      transfers.addChunk("s2", "t2", chunk(0, 2, full)),
    ).not.toThrow();
    expect(transfers.pendingCharCount).toBe(SESSION_CHUNK_CHARS);
    transfers.discard("t2");
    expect(transfers.pendingTransfers).toBe(0);
    expect(transfers.pendingCharCount).toBe(0);
  });

  it("serializes a load snapshot once per transfer and releases it at the end", () => {
    const transfers = new SessionTransfers();
    const serialized = "z".repeat(SESSION_CHUNK_CHARS + 4);
    let loads = 0;
    const load = () => {
      loads += 1;
      return serialized;
    };
    expect(transfers.loadChunk("t1", "s1", 0, load).data).toHaveLength(
      SESSION_CHUNK_CHARS,
    );
    expect(transfers.loadChunk("t1", "s1", 1, load).data).toBe("zzzz");
    expect(loads).toBe(1);
    expect(transfers.pendingTransfers).toBe(0);
    expect(() => transfers.loadChunk("t1", "s1", 1, load)).toThrow("expired");
  });

  it("rejects malformed chunks", () => {
    const transfers = new SessionTransfers();
    expect(() => transfers.addChunk("s1", "t1", chunk(2, 2, "x"))).toThrow(
      "Invalid session chunk",
    );
    expect(() => transfers.addChunk("s1", "", chunk(0, 1, "x"))).toThrow(
      "Invalid session chunk",
    );
    expect(() => transfers.addChunk("s1", "t1", chunk(0, 2, "short"))).toThrow(
      "Invalid session chunk",
    );
    expect(() => sessionChunkAt("abc", 1)).toThrow("Invalid session chunk");
  });
});
