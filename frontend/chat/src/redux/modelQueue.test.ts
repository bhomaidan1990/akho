import { ChatMessage, ModelDescription, Session } from "@continuedev/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../context/MockIdeMessenger";
import { createMockStore, getEmptyRootState } from "../util/test/mockStore";
import { modelQueue } from "./modelQueue";
import { newSession } from "./slices/sessionSlice";
import { updateConfig } from "./slices/configSlice";
import { RootState } from "./store";
import { cancelStream } from "./thunks/cancelStream";
import { streamResponseThunk } from "./thunks/streamResponse";

const model = (title: string, provider: string, apiBase?: string) =>
  ({
    title,
    model: title,
    provider,
    underlyingProviderName: provider,
    apiBase,
  }) as ModelDescription;
const local = model("Local", "ollama", "http://localhost:11434/");
const otherLocal = model("Other local", "ollama", "http://127.0.0.1:11434");
const remote = model("Remote", "ollama", "http://gpu-box:11434");
const cloud = model("Cloud", "gemini");

const chat = (sessionId: string): Session => ({
  sessionId,
  title: sessionId,
  workspaceDirectory: "",
  history: [],
  mode: "chat",
});

type Request = { chat: string; reply: (error?: Error) => void };
let requests: Request[] = [];

afterEach(async () => {
  while (requests.length) {
    const open = requests;
    requests = [];
    open.forEach(({ reply }) => reply());
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
});

function setup(ui: RootState["config"]["config"]["ui"] = {}) {
  requests = [];
  const state = getEmptyRootState();
  state.session.id = "a";
  state.session.title = "a";
  state.session.mode = "chat";
  state.config.config.ui = ui;
  state.config.config.modelsByRole.chat = [local, otherLocal, remote, cloud];
  const messenger = new MockIdeMessenger();
  const compiled: string[] = [];
  const textOf = (messages: ChatMessage[]) =>
    JSON.stringify(messages.at(-1)?.content).match(/from (\w)/)![1];
  messenger.responseHandlers["llm/compileChat"] = async ({ messages }) => {
    compiled.push(textOf(messages));
    return {
      compiledChatMessages: messages,
      didPrune: false,
      contextPercentage: 0,
    };
  };
  messenger.llmStreamChat = async function* ({ messages }) {
    const error = await new Promise<Error | undefined>((reply) =>
      requests.push({ chat: textOf(messages), reply }),
    );
    if (error) throw error;
    yield [{ role: "assistant", content: "Answer" }];
    return undefined;
  };
  const store = createMockStore(state, messenger);
  const get = () => store.getState() as RootState;
  const dispatch = store.dispatch as any;
  return {
    compiled,
    dispatch,
    session: (id: string) =>
      get().session.id === id ? get().session : get().backgroundSessions[id],
    send: (id: string, chatModel: ModelDescription) => {
      if (get().session.id !== id) dispatch(newSession(chat(id)));
      const { config } = get().config;
      dispatch(
        updateConfig({
          ...config,
          selectedModelByRole: {
            ...config.selectedModelByRole,
            chat: chatModel,
          },
        }),
      );
      void dispatch(
        streamResponseThunk({
          editorState: {
            type: "doc",
            content: [
              {
                type: "paragraph",
                content: [{ type: "text", text: `from ${id}` }],
              },
            ],
          },
          modifiers: { useCodebase: false, noContext: true },
        }),
      );
    },
  };
}

const running = () => requests.map(({ chat }) => chat);
const expectRunning = (...chats: string[]) =>
  vi.waitFor(() => expect(running()).toEqual(chats));

describe("model request queue", () => {
  it("runs one request per Ollama server, the chat on screen first", async () => {
    const test = setup();
    test.send("a", local);
    await expectRunning("a");
    test.send("b", otherLocal);
    await vi.waitFor(() =>
      expect(test.session("b").queuedFor).toBe("local model"),
    );
    test.send("c", local);
    await vi.waitFor(() =>
      expect(test.session("c").queuedFor).toBe("local model"),
    );
    expect(test.compiled).toEqual(["a"]);

    requests[0].reply();
    await expectRunning("a", "c");
    expect(test.session("c").queuedFor).toBeUndefined();
    expect(test.session("b").queuedFor).toBe("local model");
    requests[1].reply();
    await expectRunning("a", "c", "b");
  });

  it("does not hold back other servers and cloud models", async () => {
    const test = setup({ cloudRequestLimit: 1 });
    test.send("a", local);
    await expectRunning("a");
    test.send("b", remote);
    await expectRunning("a", "b");
    test.send("c", cloud);
    await expectRunning("a", "b", "c");
    test.send("d", cloud);
    await vi.waitFor(() =>
      expect(test.session("d").queuedFor).toBe("cloud model"),
    );
    expect(running()).toEqual(["a", "b", "c"]);
  });

  it("follows the configured local limit", async () => {
    const test = setup({ localRequestLimit: 2 });
    test.send("a", local);
    await expectRunning("a");
    test.send("b", local);
    await expectRunning("a", "b");
  });

  it("cancels a waiting run without using its turn", async () => {
    const test = setup();
    test.send("a", local);
    await expectRunning("a");
    test.send("b", local);
    await vi.waitFor(() => expect(test.session("b").queuedFor).toBeDefined());
    await test.dispatch(cancelStream());
    expect(test.session("b")).toMatchObject({ isStreaming: false });
    expect(test.session("b").queuedFor).toBeUndefined();
    expect(test.session("a").isStreaming).toBe(true);

    test.send("c", local);
    await vi.waitFor(() => expect(test.session("c").queuedFor).toBeDefined());
    requests[0].reply();
    await expectRunning("a", "c");
  });

  it.each(["stopped", "failed"])(
    "gives the turn to the next run when a run is %s",
    async (how) => {
      const test = setup();
      test.send("a", local);
      await expectRunning("a");
      if (how === "stopped") {
        await test.dispatch(cancelStream());
      } else {
        requests[0].reply(new Error("model failed to load"));
      }
      test.send("b", local);
      await expectRunning("a", "b");
    },
  );

  it("treats loopback names of the same server as one", () => {
    expect(modelQueue(local).key).toBe(modelQueue(otherLocal).key);
    expect(modelQueue(remote).key).not.toBe(modelQueue(local).key);
  });
});
