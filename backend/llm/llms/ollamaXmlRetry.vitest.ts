import { describe, expect, it, vi } from "vitest";
import Ollama, { isOllamaToolNotFoundError } from "./Ollama";

// Ollama parses some models' tool calls server side as XML. When the
// model emits a truncated or malformed XML tool call, the server ends
// the turn with an error chunk such as
// "XML syntax error on line 24: unexpected EOF" instead of a reply.
// Nothing was executed, so the turn must be retried once with a repair
// note instead of killing the whole chat stream.
const XML_ERROR = "XML syntax error on line 24: unexpected EOF";

function makeOllama(responses: string[][]) {
  const instance: any = Object.create(Ollama.prototype);
  instance.model = "lfm3-vl:latest";
  instance.completionOptions = {};
  instance.ensureModelInfo = async () => {};
  instance._getModel = () => instance.model;
  instance._getModelFileParams = () => ({});
  instance.getEndpoint = (p: string) => `http://localhost:11434/${p}`;
  let call = 0;
  instance.fetch = vi.fn(async () => {
    const chunks = responses[Math.min(call++, responses.length - 1)];
    return {
      status: 200,
      json: async () => JSON.parse(chunks.join("")),
      body: (async function* () {
        for (const c of chunks) {
          yield new TextEncoder().encode(c);
        }
      })(),
    };
  });
  return instance;
}

async function collect(gen: AsyncGenerator<any>) {
  const out = [];
  for await (const m of gen) {
    out.push(m);
  }
  return out;
}

const history = [
  { role: "user", content: "run ls" },
  {
    role: "assistant",
    content: "",
    toolCalls: [
      {
        type: "function",
        id: "tc_1",
        function: {
          name: "terminal_session",
          arguments: JSON.stringify({ action: "run" }),
        },
      },
    ],
  },
  {
    role: "tool",
    content:
      'terminal_session action "run" requires a command. Nothing was executed.',
    toolCallId: "tc_1",
  },
] as any[];

const errorChunk = JSON.stringify({ error: XML_ERROR }) + "\n";
const okChunk =
  JSON.stringify({
    message: {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          function: {
            name: "terminal_session",
            arguments: { action: "run", command: "ls" },
          },
        },
      ],
    },
    done: true,
    done_reason: "stop",
  }) + "\n";

describe("Ollama XML tool-call parse error", () => {
  it("retries once with a repair note and returns the second reply", async () => {
    const ollama = makeOllama([[errorChunk], [okChunk]]);
    const msgs = await collect(
      ollama._streamChat(history, new AbortController().signal, {
        stream: true,
      }),
    );
    expect(ollama.fetch).toHaveBeenCalledTimes(2);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].toolCalls[0].function.name).toBe("terminal_session");
    expect(JSON.parse(msgs[0].toolCalls[0].function.arguments)).toEqual({
      action: "run",
      command: "ls",
    });
    // The retry carries a repair note so a low-temperature model does
    // not simply repeat the same malformed output.
    const retryBody = JSON.parse(ollama.fetch.mock.calls[1][1].body);
    const last = retryBody.messages[retryBody.messages.length - 1];
    expect(last.role).toBe("user");
    expect(last.content).toContain("could not be parsed");
    expect(last.content).not.toContain("<");
  });

  it("retries in non-streaming mode too", async () => {
    const ollama = makeOllama([[errorChunk], [okChunk]]);
    const msgs = await collect(
      ollama._streamChat(history, new AbortController().signal, {
        stream: false,
      }),
    );
    expect(ollama.fetch).toHaveBeenCalledTimes(2);
    expect(msgs[0].toolCalls).toHaveLength(1);
  });

  it("surfaces the error when the retry also fails to parse", async () => {
    const ollama = makeOllama([[errorChunk], [errorChunk]]);
    await expect(
      collect(
        ollama._streamChat(history, new AbortController().signal, {
          stream: true,
        }),
      ),
    ).rejects.toThrow(XML_ERROR);
    expect(ollama.fetch).toHaveBeenCalledTimes(2);
  });

  it("does not retry other server errors", async () => {
    const ollama = makeOllama([
      [JSON.stringify({ error: "model not found" }) + "\n"],
      [okChunk],
    ]);
    await expect(
      collect(
        ollama._streamChat(history, new AbortController().signal, {
          stream: true,
        }),
      ),
    ).rejects.toThrow(/^model not found$/);
    expect(ollama.fetch).toHaveBeenCalledTimes(1);
  });

  it("retries with client-parsed tools when Ollama rejects a native tool name", async () => {
    const toolError =
      JSON.stringify({ error: "tool 'run_terminal_command' not found" }) + "\n";
    const xmlChunk =
      JSON.stringify({
        message: {
          role: "assistant",
          content:
            "<tool_call><function=run_terminal_command><parameter=command>ls</parameter></function></tool_call>",
        },
        done: true,
        done_reason: "stop",
      }) + "\n";
    const ollama = makeOllama([[toolError], [xmlChunk]]);
    const msgs = await collect(
      ollama._streamChat(history, new AbortController().signal, {
        stream: true,
        tools: [
          {
            type: "function",
            function: { name: "run_terminal_command", parameters: {} },
          },
        ],
      }),
    );
    expect(ollama.fetch).toHaveBeenCalledTimes(2);
    expect(
      JSON.parse(ollama.fetch.mock.calls[1][1].body).tools,
    ).toBeUndefined();
    expect(msgs[0].toolCalls[0].function.name).toBe("run_terminal_command");
    expect(JSON.parse(msgs[0].toolCalls[0].function.arguments)).toEqual({
      command: "ls",
    });
  });

  it("chains XML repair into client-parsed retry on a wrapped tool error", async () => {
    const toolError =
      JSON.stringify({
        error: 'HTTP 400: {"error":"tool \'terminal_session\' not found"}',
      }) + "\n";
    const ollama = makeOllama([[errorChunk], [toolError], [okChunk]]);
    const msgs = await collect(
      ollama._streamChat(history, new AbortController().signal, {
        stream: true,
        tools: [
          {
            type: "function",
            function: { name: "terminal_session", parameters: {} },
          },
        ],
      }),
    );
    expect(ollama.fetch).toHaveBeenCalledTimes(3);
    expect(msgs[0].toolCalls[0].function.name).toBe("terminal_session");
  });

  it("matches tool-not-found errors with status prefixes", () => {
    expect(isOllamaToolNotFoundError("tool 'x' not found")).toBe(true);
    expect(
      isOllamaToolNotFoundError('HTTP 400 {"error":"tool \'x\' not found"}'),
    ).toBe(true);
    expect(isOllamaToolNotFoundError("model 'x' not found")).toBe(false);
  });

  it("does not retry after assistant content was already yielded", async () => {
    const contentChunk =
      JSON.stringify({
        message: { role: "assistant", content: "partial answer" },
        done: false,
      }) + "\n";
    const ollama = makeOllama([[contentChunk, errorChunk], [okChunk]]);
    const seen: any[] = [];
    await expect(
      (async () => {
        for await (const m of ollama._streamChat(
          history,
          new AbortController().signal,
          { stream: true },
        )) {
          seen.push(m);
        }
      })(),
    ).rejects.toThrow(XML_ERROR);
    expect(seen).toEqual([{ role: "assistant", content: "partial answer" }]);
    expect(ollama.fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps valid XML text tool calls parsing without a retry", async () => {
    const xmlChunk =
      JSON.stringify({
        message: {
          role: "assistant",
          content:
            "<tool_call><function=terminal_session><parameter=action>run</parameter><parameter=command>ls</parameter></function></tool_call>",
        },
        done: true,
        done_reason: "stop",
      }) + "\n";
    const ollama = makeOllama([[xmlChunk]]);
    const msgs = await collect(
      ollama._streamChat(history, new AbortController().signal, {
        stream: true,
      }),
    );
    expect(ollama.fetch).toHaveBeenCalledTimes(1);
    expect(msgs[0].toolCalls[0].function.name).toBe("terminal_session");
  });
});

describe("computer_use terminate/question final semantics", () => {
  const chunk = (content: string, done = true) =>
    JSON.stringify({
      message: { role: "assistant", content },
      done,
      done_reason: "stop",
    }) + "\n";
  it("non-streaming terminate is final text, no XML leak, no tool call", async () => {
    const ollama = makeOllama([
      [
        chunk(
          '<tool_call>{"name":"computer_use","arguments":{"action":"terminate","answer":"Cheapest 164 EUR"}}</tool_call>',
        ),
      ],
    ]);
    const msgs = await collect(
      ollama._streamChat(history, new AbortController().signal, {
        stream: false,
      }),
    );
    expect(msgs[0].content).toBe("Cheapest 164 EUR");
    expect(msgs[0].toolCalls).toBeUndefined();
  });
  it("streaming question split across marker chunks asks user, no leak", async () => {
    const ollama = makeOllama([
      [
        chunk("Let me check. <tool_", false),
        chunk(
          'call>{"name":"computer_use","arguments":{"action":"ask_user_question","question":"Which April dates?"}}</tool_call>',
        ),
      ],
    ]);
    const msgs = await collect(
      ollama._streamChat(history, new AbortController().signal, {
        stream: true,
      }),
    );
    const text = msgs.map((m: any) => m.content).join(" ");
    expect(text).toContain("Which April dates?");
    expect(text).not.toContain("computer_use");
    expect(msgs.every((m: any) => !m.toolCalls?.length)).toBe(true);
  });
  it("streaming computer_use split at marker boundary executes as tool call", async () => {
    const ollama = makeOllama([
      [
        chunk("<comp", false),
        chunk("uter_use>BEGIN_ARG: action\nscreenshot\nEND_ARG</computer_use>"),
      ],
    ]);
    const msgs = await collect(
      ollama._streamChat(history, new AbortController().signal, {
        stream: true,
      }),
    );
    expect(msgs.at(-1).toolCalls[0].function.name).toBe("computer_control");
    expect(JSON.parse(msgs.at(-1).toolCalls[0].function.arguments).action).toBe(
      "screenshot",
    );
  });
});

describe("native computer_use routing issue 110", () => {
  it("translates native tool_calls computer_use to computer_control", async () => {
    const chunk =
      JSON.stringify({
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              function: {
                name: "computer_use",
                arguments: { action: "screenshot" },
              },
            },
          ],
        },
        done: true,
        done_reason: "stop",
      }) + "\n";
    const ollama = makeOllama([[chunk]]);
    const msgs = await collect(
      ollama._streamChat(history, new AbortController().signal, {
        stream: true,
      }),
    );
    expect(msgs[0].toolCalls[0].function.name).toBe("computer_control");
    expect(JSON.parse(msgs[0].toolCalls[0].function.arguments).action).toBe(
      "screenshot",
    );
  });
  it("bare JSON split across chunks and complete plus partial retain remainder", async () => {
    const chunk = (content: string, done = false) =>
      JSON.stringify({
        message: { role: "assistant", content },
        done,
        done_reason: "stop",
      }) + "\n";
    const ollama = makeOllama([
      [
        chunk('{"name":"computer_use","arguments":{"action":"scr'),
        chunk('eenshot"}}', true),
      ],
    ]);
    const msgs = await collect(
      ollama._streamChat(history, new AbortController().signal, {
        stream: true,
      }),
    );
    expect(msgs.at(-1).toolCalls[0].function.name).toBe("computer_control");
    const ollama2 = makeOllama([
      [
        chunk(
          '<computer_use>{"action":"screenshot"}</computer_use><computer_use>{"action":"scr',
        ),
        chunk('eenshot"}</computer_use>', true),
      ],
    ]);
    const msgs2 = await collect(
      ollama2._streamChat(history, new AbortController().signal, {
        stream: true,
      }),
    );
    const calls = msgs2.flatMap((m: any) => m.toolCalls ?? []);
    expect(calls).toHaveLength(2);
    expect(
      calls.every((c: any) => c.function.name === "computer_control"),
    ).toBe(true);
  });
});
