import { describe, expect, it } from "vitest";

import {
  SessionChunkAssembler,
  sessionChunkAt,
  splitSessionJson,
} from "./sessionChunks.js";

describe("sessionChunks", () => {
  it("round-trips a >8MB serialized session", () => {
    const serialized = JSON.stringify({ content: "x".repeat(9_000_000) });
    const assembler = new SessionChunkAssembler();
    let assembled: string | undefined;
    for (const chunk of splitSessionJson(serialized)) {
      assembled = assembler.add("s1", chunk) ?? assembled;
    }
    expect(assembled).toBe(serialized);
    expect(sessionChunkAt(serialized, 0).total).toBe(serialized.length);
  });

  it("rejects malformed chunks", () => {
    const assembler = new SessionChunkAssembler();
    expect(() =>
      assembler.add("s1", { index: 2, count: 2, data: "x" }),
    ).toThrow("Invalid session chunk");
  });
});
