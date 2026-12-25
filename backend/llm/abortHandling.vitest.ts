import { describe, expect, it, vi } from "vitest";

// BaseLLM transitively imports the native sqlite addon (dev-data
// logging); this test never touches it, so stub it out to keep the
// test runnable without a native build.
vi.mock("@vscode/sqlite3", () => ({
  Database: class {},
  default: { Database: class {} },
}));

import type { ChatMessage, CompletionOptions } from "../index.js";
import MockLLM from "./llms/Mock.js";

/**
 * Regression: BaseLLM used to treat `isAbortError(e) || signal.aborted`
 * as graceful cancellation, so any real error raised after the abort
 * signal fired (auth, parse, provider 500) was returned as a successful
 * partial completion. Only abort-shaped errors may end gracefully.
 */
class ThrowingLLM extends MockLLM {
  constructor(private readonly errorToThrow: unknown) {
    super({ model: "mock", title: "Mock" });
  }

  protected async *_streamChat(
    _messages: ChatMessage[],
    signal: AbortSignal,
    _options: CompletionOptions,
  ): AsyncGenerator<ChatMessage> {
    yield { role: "assistant", content: "partial" };
    // Simulate the user cancelling, then the provider failing for an
    // unrelated reason before the abort propagates.
    if (!signal.aborted) {
      throw new Error("test setup: signal should be aborted by caller");
    }
    throw this.errorToThrow;
  }
}

async function collect(llm: ThrowingLLM, signal: AbortSignal) {
  const chunks: ChatMessage[] = [];
  for await (const chunk of llm.streamChat(
    [{ role: "user", content: "hi" }],
    signal,
  )) {
    chunks.push(chunk);
  }
  return chunks;
}

describe("BaseLLM abort handling", () => {
  it("surfaces a real provider error raised after abort", async () => {
    const controller = new AbortController();
    const llm = new ThrowingLLM(new Error("provider 500"));
    const promise = (async () => {
      const chunks: ChatMessage[] = [];
      for await (const chunk of llm.streamChat(
        [{ role: "user", content: "hi" }],
        controller.signal,
      )) {
        chunks.push(chunk);
        controller.abort();
      }
      return chunks;
    })();
    await expect(promise).rejects.toThrow("provider 500");
  });

  it("ends gracefully on an abort-shaped error after abort", async () => {
    const controller = new AbortController();
    const llm = new ThrowingLLM(
      new DOMException("The operation was aborted", "AbortError"),
    );
    const chunks: ChatMessage[] = [];
    for await (const chunk of llm.streamChat(
      [{ role: "user", content: "hi" }],
      controller.signal,
    )) {
      chunks.push(chunk);
      controller.abort();
    }
    expect(chunks).toEqual([{ role: "assistant", content: "partial" }]);
  });

  it("ends gracefully on a nested-cause abort", async () => {
    const controller = new AbortController();
    controller.abort();
    const llm = new ThrowingLLM(
      Object.assign(new TypeError("fetch failed"), {
        cause: new DOMException("The operation was aborted", "AbortError"),
      }),
    );
    await expect(collect(llm, controller.signal)).resolves.toEqual([
      { role: "assistant", content: "partial" },
    ]);
  });
});
