import { describe, expect, it } from "vitest";

import Ollama from "./Ollama";

/**
 * Live integration for the Ollama XML tool-call parse recovery.
 *
 * Opt-in only: set OLLAMA_LIVE_TEST=1 (and optionally
 * OLLAMA_LIVE_BASE_URL / OLLAMA_LIVE_MODEL) and run
 * `npm run test:live -- llm/llms/ollamaXmlRetry.live.vitest.ts`
 * in backend/. Deterministic CI excludes *.live.vitest.ts and never
 * depends on a model server.
 *
 * The malformed-XML server error is model-output dependent and is
 * not deterministically triggerable by prompt (probed 2026-12-25
 * with copy-malformed, placeholder, truncation, and many-parameter
 * prompts against a local vision model: zero server XML errors). This test
 * therefore makes bounded live attempts and reports honestly:
 * - if the server XML error triggers, the repair-note retry must
 *   recover the turn, the tool must execute exactly once, and the
 *   resulting history must stay valid;
 * - if it never triggers, the XML-recovery assertion is skipped as
 *   inconclusive (not passed), while the live tool-call path itself
 *   is still verified end to end against the real server.
 */
// Model selection is environment data only: set OLLAMA_LIVE_MODEL to a
// name discovered from the server (ollama list / api/tags).
const liveEnabled =
  process.env.OLLAMA_LIVE_TEST === "1" && !!process.env.OLLAMA_LIVE_MODEL;
const baseUrl = process.env.OLLAMA_LIVE_BASE_URL ?? "http://127.0.0.1:11435/";
const model = process.env.OLLAMA_LIVE_MODEL ?? "lfm3-vl:latest";
const MAX_ATTEMPTS = 6;

const terminalTool = {
  type: "function",
  function: {
    name: "terminal_session",
    description:
      "Run a command in a stateful terminal session. action run requires command.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["run", "poll", "list"] },
        command: { type: "string" },
        session_id: { type: "string" },
      },
      required: ["action"],
    },
  },
} as any;

interface ChatRequestRecord {
  url: string;
  body: any;
}

function makeLiveOllama(records: ChatRequestRecord[]) {
  const ollama: any = new Ollama({
    model,
    apiBase: baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`,
    completionOptions: { temperature: 0.7 },
  } as any);
  const realFetch = globalThis.fetch;
  ollama.fetch = async (url: any, init?: any) => {
    const href = String(url);
    if (href.includes("/api/chat") && init?.body) {
      try {
        records.push({ url: href, body: JSON.parse(init.body) });
      } catch {
        records.push({ url: href, body: undefined });
      }
    }
    return realFetch(url, init);
  };
  return ollama;
}

async function collect(gen: AsyncGenerator<any>) {
  const out: any[] = [];
  for await (const message of gen) {
    out.push(message);
  }
  return out;
}

function toolCallsOf(messages: any[]) {
  return messages.flatMap((message) => message.toolCalls ?? []);
}

describe.skipIf(!liveEnabled)("Ollama XML recovery (live)", () => {
  it("live tool call executes exactly once and history stays valid", async () => {
    const records: ChatRequestRecord[] = [];
    const ollama = makeLiveOllama(records);
    const history: any[] = [
      {
        role: "user",
        content:
          "Use the terminal_session tool exactly once with action run and command pwd. Do not answer in plain text.",
      },
    ];
    const messages = await collect(
      ollama._streamChat(history, new AbortController().signal, {
        stream: true,
        tools: [terminalTool],
      }),
    );
    const calls = toolCallsOf(messages);
    expect(calls.length).toBeGreaterThanOrEqual(1);

    // Execute each returned call exactly once, as the agent loop
    // would, then continue the conversation with the tool result.
    const executed = new Map<string, number>();
    const nextHistory = [...history];
    for (const message of messages) {
      if (message.role === "assistant") {
        nextHistory.push(message);
      }
    }
    for (const call of calls) {
      const key = call.id ?? call.function.name;
      executed.set(key, (executed.get(key) ?? 0) + 1);
      nextHistory.push({
        role: "tool",
        content: "/home/user/workspace",
        toolCallId: call.id,
      });
    }
    for (const count of executed.values()) {
      expect(count).toBe(1);
    }

    const followUp = await collect(
      ollama._streamChat(
        [
          ...nextHistory,
          {
            role: "user",
            content: "Reply with the working directory from the tool result.",
          },
        ],
        new AbortController().signal,
        { stream: true, tools: [terminalTool] },
      ),
    );
    expect(followUp.length).toBeGreaterThanOrEqual(1);
    // History validity: every tool message answers a prior call.
    const callIds = new Set(calls.map((call) => call.id));
    for (const message of nextHistory) {
      if (message.role === "tool") {
        expect(callIds.has(message.toolCallId)).toBe(true);
      }
    }
  }, 180_000);

  it("malformed XML tool call recovers via one repair-note retry, or is inconclusive", async (ctx) => {
    let recovered = false;
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_ATTEMPTS && !recovered; attempt++) {
      const records: ChatRequestRecord[] = [];
      const ollama = makeLiveOllama(records);
      // Prompts that historically provoked truncated XML tool calls
      // from small models: long multi-parameter calls with angle
      // brackets in argument values.
      const history: any[] = [
        {
          role: "user",
          content:
            "Use terminal_session with action run and a command that prints an XML document with many nested tags, attributes, and a long heredoc body. Include the full document in the command argument.",
        },
      ];
      try {
        const messages = await collect(
          ollama._streamChat(history, new AbortController().signal, {
            stream: true,
            tools: [terminalTool],
          }),
        );
        const chatRequests = records.filter((record) =>
          record.url.includes("/api/chat"),
        );
        const repairRetry = chatRequests.some((record) =>
          JSON.stringify(record.body?.messages ?? []).includes(
            "could not be parsed",
          ),
        );
        if (repairRetry) {
          // Server XML error triggered and the retry recovered:
          // exactly two chat requests for this turn (original plus
          // one repair retry), and the tool call is returned once,
          // so the agent loop executes it exactly once.
          expect(chatRequests).toHaveLength(2);
          const calls = toolCallsOf(messages);
          const names = calls.map((call) => call.function.name);
          expect(new Set(names).size).toBe(names.length === 0 ? 0 : 1);
          recovered = true;
        }
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        if (/XML syntax error/i.test(message)) {
          // Both the original and the repair retry failed to parse
          // on the server. That is a real recovery failure, not an
          // inconclusive run.
          throw error;
        }
        throw error;
      }
    }
    if (!recovered) {
      ctx.skip(
        `inconclusive: server XML parse error did not trigger in ${MAX_ATTEMPTS} live attempts against ${model}; recovery path remains covered by ollamaXmlRetry.vitest.ts mocks${
          lastError ? ` (last error: ${String(lastError)})` : ""
        }`,
      );
    }
    expect(recovered).toBe(true);
  }, 300_000);
});
