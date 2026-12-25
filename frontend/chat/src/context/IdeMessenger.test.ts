import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IdeMessenger } from "./IdeMessenger";

const postMessage = vi.fn();
let listeners: Set<unknown>;

function reply(messageId: string, data: unknown) {
  window.dispatchEvent(
    new MessageEvent("message", { data: { messageId, data } }),
  );
}

function answerImmediately(data: unknown) {
  postMessage.mockImplementationOnce((msg) => reply(msg.messageId, data));
}

async function collect(stream: AsyncGenerator<unknown[], unknown>) {
  const chunks: unknown[] = [];
  for await (const next of stream) chunks.push(...next);
  return chunks;
}

const posted = () => postMessage.mock.calls.map(([msg]) => msg.messageType);

beforeEach(() => {
  listeners = new Set();
  const add = window.addEventListener.bind(window);
  const remove = window.removeEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation(
    (type: string, handler: any) => {
      if (type === "message") listeners.add(handler);
      add(type, handler);
    },
  );
  vi.spyOn(window, "removeEventListener").mockImplementation(
    (type: string, handler: any) => {
      if (type === "message") listeners.delete(handler);
      remove(type, handler);
    },
  );
  vi.stubGlobal("vscode", { postMessage });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  postMessage.mockReset();
});

describe("IdeMessenger.request", () => {
  it("resolves a reply that arrives while posting", async () => {
    answerImmediately({ done: true, status: "success", content: "ok" });
    const result = await new IdeMessenger().request("getIdeInfo", undefined);
    expect(result).toMatchObject({ status: "success", content: "ok" });
    expect(listeners.size).toBe(0);
  });

  it("settles and stops listening when aborted before a reply", async () => {
    const controller = new AbortController();
    const result = new IdeMessenger().request(
      "getIdeInfo",
      undefined,
      controller.signal,
    );
    controller.abort();
    expect(await result).toMatchObject({ status: "error" });
    expect(posted()).toEqual(["getIdeInfo", "abort"]);
    expect(listeners.size).toBe(0);
  });

  it("does not post when the signal is already aborted", async () => {
    const result = await new IdeMessenger().request(
      "getIdeInfo",
      undefined,
      AbortSignal.abort(),
    );
    expect(result.status).toBe("error");
    expect(postMessage).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });
});

describe("IdeMessenger.streamRequest", () => {
  const stream = (signal?: AbortSignal) =>
    new IdeMessenger().streamRequest("llm/streamChat", {} as any, signal);

  it("keeps a reply that arrives while posting", async () => {
    postMessage.mockImplementationOnce(({ messageId }) => {
      reply(messageId, { done: false, content: "a" });
      reply(messageId, { done: true, content: undefined });
    });
    expect(await collect(stream())).toEqual(["a"]);
    expect(listeners.size).toBe(0);
  });

  it("throws on an error reply and stops listening", async () => {
    answerImmediately({ done: true, status: "error", error: "boom" });
    await expect(collect(stream())).rejects.toThrow("boom");
    expect(listeners.size).toBe(0);
  });

  it("ends when aborted, even if nothing ever answers", async () => {
    const controller = new AbortController();
    const chunks = collect(stream(controller.signal));
    controller.abort();
    expect(await chunks).toEqual([]);
    expect(posted()).toEqual(["llm/streamChat", "abort"]);
    expect(listeners.size).toBe(0);
  });

  it("stops listening when the consumer leaves early", async () => {
    postMessage.mockImplementationOnce(({ messageId }) =>
      reply(messageId, { done: false, content: "a" }),
    );
    for await (const _ of stream()) break;
    expect(listeners.size).toBe(0);
  });
});

describe("IdeMessenger message source", () => {
  it("ignores replies from another window or origin", async () => {
    const controller = new AbortController();
    postMessage.mockImplementationOnce(({ messageId }) => {
      const data = {
        messageId,
        data: { done: true, status: "success", content: "spoofed" },
      };
      window.dispatchEvent(
        new MessageEvent("message", { data, origin: "https://evil.example" }),
      );
      controller.abort();
    });

    const result = await new IdeMessenger().request(
      "getIdeInfo",
      undefined,
      controller.signal,
    );

    expect(result).toMatchObject({ status: "error" });
  });
});
