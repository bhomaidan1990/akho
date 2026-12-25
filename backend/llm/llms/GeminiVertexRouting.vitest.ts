import { describe, expect, test, vi } from "vitest";
import Gemini from "./Gemini";
import VertexAI from "./VertexAI";

vi.mock("../openai-adapters/fetch");

const signal = new AbortController().signal;

describe.each([Gemini, VertexAI])("$providerName routing", (cls) => {
  const create = () => {
    const llm = new (cls as any)({ model: "gemini-2.5-pro", apiKey: "key" });
    llm._streamChat = vi.fn(async function* () {
      yield { role: "assistant", content: "native" };
    });
    return llm;
  };

  test("complete and streamComplete use the native chat code", async () => {
    const llm = create();

    expect(await llm.complete("hi", signal)).toBe("native");
    for await (const chunk of llm.streamComplete("hi", signal)) {
      expect(chunk).toBe("native");
    }
    expect(llm._streamChat).toHaveBeenCalledTimes(2);
  });

  test("streamChat, embed and streamFim use the adapter", async () => {
    const llm = create();
    llm.openaiAdapter = {
      chatCompletionStream: vi.fn(async function* () {
        yield { choices: [{ delta: { content: "adapter" } }] };
      }),
      embed: vi.fn(async () => ({ data: [{ embedding: [1] }] })),
      fimStream: vi.fn(async function* () {
        yield { choices: [{ delta: { content: "fim" } }] };
      }),
    };

    const chat = [];
    for await (const message of llm.streamChat(
      [{ role: "user", content: "hi" }],
      signal,
    )) {
      chat.push(message.content);
    }
    const fim = [];
    for await (const chunk of llm.streamFim("a", "b", signal)) {
      fim.push(chunk);
    }

    expect(chat).toEqual(["adapter"]);
    expect(await llm.embed(["x"])).toEqual([[1]]);
    expect(fim).toEqual(["fim"]);
    expect(llm._streamChat).not.toHaveBeenCalled();
  });
});
