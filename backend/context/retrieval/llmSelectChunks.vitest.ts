import { afterEach, describe, expect, it, vi } from "vitest";

import type { ChatMessage, Chunk } from "../..";

import { parseLlmSelection, selectChunksWithLlm } from "./llmSelectChunks";
import type { LlmSelectionClient } from "./llmSelectChunks";

function makeChunk(filepath: string, content = "const value = 1;"): Chunk {
  return {
    filepath,
    content,
    startLine: 0,
    endLine: 1,
    digest: filepath,
    index: 0,
  };
}

function makeLlm(
  answer: string,
  contextLength = 8192,
  countTokens = (value: string) => Math.ceil(value.length / 4),
): LlmSelectionClient {
  return {
    contextLength,
    countTokens: vi.fn(countTokens),
    chat: vi.fn(async () => ({
      role: "assistant",
      content: answer,
    })) as unknown as LlmSelectionClient["chat"],
  };
}

function baselineChunks() {
  return {
    fts: [makeChunk("fts-0.ts"), makeChunk("fts-1.ts")],
    embeddings: [
      makeChunk("embedding-0.ts"),
      makeChunk("embedding-1.ts"),
      makeChunk("embedding-2.ts"),
    ],
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("parseLlmSelection", () => {
  it("accepts comma-separated and bracketed indices", () => {
    expect(parseLlmSelection("4, [2], 0", new Set([0, 2, 4]), 2)).toEqual([
      4, 2,
    ]);
  });

  it("removes duplicate indices", () => {
    expect(parseLlmSelection("2, 2, 0", new Set([0, 2]), 3)).toEqual([2, 0]);
  });

  it("rejects prose, empty output, and indices that were not shown", () => {
    const allowed = new Set([0, 1, 2]);
    expect(parseLlmSelection("", allowed, 2)).toBeUndefined();
    expect(parseLlmSelection("I choose 1 and 2", allowed, 2)).toBeUndefined();
    expect(parseLlmSelection("1, 9", allowed, 2)).toBeUndefined();
  });

  it("accepts a fenced numeric list", () => {
    const fence = String.fromCharCode(96).repeat(3);
    const answer = fence + "text\n1, 0\n" + fence;
    expect(parseLlmSelection(answer, new Set([0, 1]), 2)).toEqual([1, 0]);
  });
});

describe("selectChunksWithLlm", () => {
  it("uses the model ranking and fills partial responses from the legacy order", async () => {
    const { fts, embeddings } = baselineChunks();
    const llm = makeLlm("4");

    const result = await selectChunksWithLlm(
      "find the parser",
      fts,
      embeddings,
      1,
      1,
      llm,
    );

    expect(result.map((chunk) => chunk.filepath)).toEqual([
      "embedding-2.ts",
      "fts-0.ts",
    ]);
  });

  it("returns the exact legacy fallback for an empty or malformed response", async () => {
    const { fts, embeddings } = baselineChunks();
    const fallback = [fts[0], embeddings[0]];

    for (const answer of ["", "Relevant files: [4]", "4, 99"]) {
      const result = await selectChunksWithLlm(
        "find the parser",
        fts,
        embeddings,
        1,
        1,
        makeLlm(answer),
      );
      expect(result).toEqual(fallback);
    }
  });

  it("returns the exact legacy fallback when the model throws", async () => {
    const { fts, embeddings } = baselineChunks();
    const llm = makeLlm("4");
    llm.chat = vi.fn(async () => {
      throw new Error("provider unavailable");
    }) as unknown as LlmSelectionClient["chat"];

    const result = await selectChunksWithLlm(
      "find the parser",
      fts,
      embeddings,
      1,
      1,
      llm,
    );

    expect(result).toEqual([fts[0], embeddings[0]]);
  });

  it("returns the legacy fallback when token counting throws", async () => {
    const { fts, embeddings } = baselineChunks();
    const llm = makeLlm("4");
    llm.countTokens = vi.fn(() => {
      throw new Error("tokenizer unavailable");
    });

    const result = await selectChunksWithLlm(
      "find the parser",
      fts,
      embeddings,
      1,
      1,
      llm,
    );

    expect(result).toEqual([fts[0], embeddings[0]]);
    expect(llm.chat).not.toHaveBeenCalled();
  });

  it("aborts and falls back when the model exceeds the timeout", async () => {
    vi.useFakeTimers();
    const { fts, embeddings } = baselineChunks();
    let receivedSignal: AbortSignal | undefined;
    const llm = makeLlm("4");
    llm.chat = vi.fn((_messages: ChatMessage[], signal: AbortSignal) => {
      receivedSignal = signal;
      return new Promise<ChatMessage>(() => {});
    }) as unknown as LlmSelectionClient["chat"];

    const pending = selectChunksWithLlm(
      "find the parser",
      fts,
      embeddings,
      1,
      1,
      llm,
    );

    await vi.advanceTimersByTimeAsync(15_000);
    const result = await pending;

    expect(result).toEqual([fts[0], embeddings[0]]);
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("does not call the model when the task itself exceeds the prompt budget", async () => {
    const { fts, embeddings } = baselineChunks();
    const llm = makeLlm("4", 512);

    const result = await selectChunksWithLlm(
      "inspect ".repeat(300),
      fts,
      embeddings,
      1,
      1,
      llm,
    );

    expect(result).toEqual([fts[0], embeddings[0]]);
    expect(llm.chat).not.toHaveBeenCalled();
  });

  it("keeps the submitted prompt within the model token budget", async () => {
    const { fts, embeddings } = baselineChunks();
    const chatMock = vi.fn(
      async (_messages: ChatMessage[], _signal: AbortSignal) => ({
        role: "assistant" as const,
        content: "4, 3",
      }),
    );
    const llm: LlmSelectionClient = {
      contextLength: 4096,
      countTokens: vi.fn((value: string) => Math.ceil(value.length / 4)),
      chat: chatMock as unknown as LlmSelectionClient["chat"],
    };
    const largeChunks = [...fts, ...embeddings].map((chunk) =>
      makeChunk(
        chunk.filepath,
        Array.from(
          { length: 20 },
          (_, i) =>
            "const longIdentifier" + i + " = 'relevant implementation detail';",
        ).join("\n"),
      ),
    );

    await selectChunksWithLlm(
      "find the parser",
      largeChunks.slice(0, 2),
      largeChunks.slice(2),
      1,
      1,
      llm,
    );

    expect(chatMock).toHaveBeenCalled();
    const submitted = chatMock.mock.calls[0][0][0].content as string;
    expect(llm.countTokens(submitted)).toBeLessThanOrEqual(819);
  });

  it("skips selection when the candidate pool cannot improve the legacy result", async () => {
    const fts = [makeChunk("only.ts")];
    const llm = makeLlm("0");

    const result = await selectChunksWithLlm(
      "inspect this file",
      fts,
      [],
      1,
      0,
      llm,
    );

    expect(result).toEqual(fts);
    expect(llm.chat).not.toHaveBeenCalled();
  });
});
