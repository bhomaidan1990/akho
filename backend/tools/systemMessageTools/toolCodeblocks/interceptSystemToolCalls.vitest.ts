import { beforeEach, describe, expect, it } from "vitest";
import { SystemMessageToolCodeblocksFramework } from "@continuedev/shared/tools/systemMessageTools/toolCodeblocks";
import { AssistantChatMessage, ChatMessage, PromptLog } from "../../..";
import { interceptSystemToolCalls } from "@continuedev/shared/tools/systemMessageTools/interceptSystemToolCalls";

describe("interceptSystemToolCalls", () => {
  let abortController: AbortController;
  let framework = new SystemMessageToolCodeblocksFramework();

  beforeEach(() => {
    abortController = new AbortController();
  });

  const createAsyncGenerator = async function* (
    messages: ChatMessage[][],
  ): AsyncGenerator<ChatMessage[], PromptLog | undefined> {
    for (const messageGroup of messages) {
      yield messageGroup;
    }
    return undefined;
  };

  const collect = async (
    messages: ChatMessage[][],
    options?: Parameters<typeof interceptSystemToolCalls>[3],
  ) => {
    const generator = interceptSystemToolCalls(
      createAsyncGenerator(messages),
      abortController,
      framework,
      options,
    );
    let text = "";
    const calls: { name: string; arguments: string }[] = [];
    for await (const group of generator) {
      for (const message of group as AssistantChatMessage[]) {
        if (typeof message.content === "string") {
          text += message.content;
        } else if (Array.isArray(message.content)) {
          for (const part of message.content) {
            if (part.type === "text") text += part.text;
          }
        }
        for (const delta of message.toolCalls ?? []) {
          if (delta.function?.name) {
            calls.push({ name: delta.function.name, arguments: "" });
          }
          if (calls.length && delta.function?.arguments) {
            calls[calls.length - 1].arguments += delta.function.arguments;
          }
        }
      }
    }
    return { text, calls };
  };

  it("passes through non-assistant messages unchanged", async () => {
    const messages: ChatMessage[][] = [
      [{ role: "user", content: "Hello" }],
      [{ role: "system", content: "System message" }],
    ];

    const generator = interceptSystemToolCalls(
      createAsyncGenerator(messages),
      abortController,
      framework,
    );

    let result = await generator.next();
    expect(result.value).toEqual([{ role: "user", content: "Hello" }]);

    result = await generator.next();
    expect(result.value).toEqual([
      { role: "system", content: "System message" },
    ]);

    result = await generator.next();
    expect(result.done).toBe(true);
  });

  it("passes through assistant messages with existing tool calls", async () => {
    const messages: ChatMessage[][] = [
      [
        {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              type: "function",
              function: {
                name: "existing_tool",
                arguments: '{"arg1":"value1"}',
              },
              id: "existing_call_id",
            },
          ],
        },
      ],
    ];

    const generator = interceptSystemToolCalls(
      createAsyncGenerator(messages),
      abortController,
      framework,
    );

    const result = await generator.next();
    expect(result.value).toEqual(messages[0]);
  });

  it("passes through assistant messages with image URLs unchanged", async () => {
    const messages: ChatMessage[][] = [
      [
        {
          role: "assistant",
          content: [
            { type: "text", text: "Here's an image:" },
            {
              type: "imageUrl",
              imageUrl: {
                url: "https://example.com/image.png",
              },
            },
          ],
        },
      ],
    ];

    const generator = interceptSystemToolCalls(
      createAsyncGenerator(messages),
      abortController,
      framework,
    );

    const result = await generator.next();
    expect(result.value).toEqual(messages[0]);
  });

  it("processes standard tool call format", async () => {
    const messages: ChatMessage[][] = [
      [
        {
          role: "assistant",
          content: "I'll help you with that. Let me use a tool:\n",
        },
      ],
      [{ role: "assistant", content: "```tool\n" }],
      [{ role: "assistant", content: "TOOL_NAME: test_tool\n" }],
      [{ role: "assistant", content: "BEGIN_ARG: arg1\n" }],
      [{ role: "assistant", content: "value1\n" }],
      [{ role: "assistant", content: "END_ARG\n" }],
      [{ role: "assistant", content: "```" }],
    ];

    const generator = interceptSystemToolCalls(
      createAsyncGenerator(messages),
      abortController,
      framework,
    );

    // First chunk should be normal text
    let result = await generator.next();
    expect(result.value).toEqual([
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "I'll help you with that. Let me use a tool:",
          },
        ],
      },
    ]);

    result = await generator.next();
    expect(result.value).toEqual([
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "\n",
          },
        ],
      },
    ]);

    // Tool name detection
    result = await generator.next();
    expect(
      (result.value as AssistantChatMessage[])[0].toolCalls?.[0].function?.name,
    ).toBe("test_tool");

    // Begin argument
    result = await generator.next();
    expect(
      (result.value as AssistantChatMessage[])[0].toolCalls?.[0].function
        ?.arguments,
    ).toContain('{"arg1":');

    // Argument value
    result = await generator.next();
    expect(
      (result.value as AssistantChatMessage[])[0].toolCalls?.[0].function
        ?.arguments,
    ).toBe('"value1"');

    // End of tool call
    result = await generator.next();
    expect(
      (result.value as AssistantChatMessage[])[0].toolCalls?.[0].function
        ?.arguments,
    ).toBe("}");
  });

  it("processes tool_name without codeblock format", async () => {
    const messages: ChatMessage[][] = [
      [{ role: "assistant", content: "I'll help you with that.\n" }],
      [{ role: "assistant", content: "TOOL_NAME: test_tool\n" }],
      [{ role: "assistant", content: "BEGIN_ARG: arg1\n" }],
      [{ role: "assistant", content: "value1\n" }],
      [{ role: "assistant", content: "END_ARG\n" }],
    ];

    const generator = interceptSystemToolCalls(
      createAsyncGenerator(messages),
      abortController,
      framework,
    );

    // First chunk should be normal text
    let result = await generator.next();
    expect(result.value).toEqual([
      {
        role: "assistant",
        content: [{ type: "text", text: "I'll help you with that." }],
      },
    ]);

    result = await generator.next();
    expect(result.value).toEqual([
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "\n",
          },
        ],
      },
    ]);

    // The system should detect the tool_name format and convert it
    result = await generator.next();
    expect(
      (result.value as AssistantChatMessage[])[0].toolCalls?.[0].function?.name,
    ).toBe("test_tool");

    // Rest of processing should work as normal
    result = await generator.next();
    expect(
      (result.value as AssistantChatMessage[])[0].toolCalls?.[0].function
        ?.arguments,
    ).toBe('{"arg1":');

    result = await generator.next();
    expect(
      (result.value as AssistantChatMessage[])[0].toolCalls?.[0].function
        ?.arguments,
    ).toBe('"value1"');

    result = await generator.next();
    expect(
      (result.value as AssistantChatMessage[])[0].toolCalls?.[0].function
        ?.arguments,
    ).toBe("}");
  });

  it("preserves content after a tool call", async () => {
    const messages: ChatMessage[][] = [
      [{ role: "assistant", content: "```tool\n" }],
      [{ role: "assistant", content: "TOOL_NAME: test_tool\n" }],
      [{ role: "assistant", content: "BEGIN_ARG: arg1\n" }],
      [{ role: "assistant", content: "value1\n" }],
      [{ role: "assistant", content: "END_ARG\n" }],
      [{ role: "assistant", content: "```\n" }],
      [{ role: "assistant", content: "This content should be preserved" }],
    ];

    const generator = interceptSystemToolCalls(
      createAsyncGenerator(messages),
      abortController,
      framework,
    );

    let result;
    // Process through all the tool call deltas (name, arg prefix, arg value, closing brace)
    for (let i = 0; i < 4; i++) {
      result = await generator.next();
    }

    // The trailing newline from "```\n" is yielded as text after the tool call ends
    result = await generator.next();
    expect(result.value).toEqual([
      {
        role: "assistant",
        content: [{ type: "text", text: "\n" }],
      },
    ]);

    // The content after the tool call should be preserved
    result = await generator.next();
    expect(result.value).toEqual([
      {
        role: "assistant",
        content: [{ type: "text", text: "This content should be preserved" }],
      },
    ]);
  });

  it("parses a tool call that appears mid-message and preserves trailing content", async () => {
    const messages: ChatMessage[][] = [
      [
        {
          role: "assistant",
          content:
            "Before tool\n```tool\nTOOL_NAME: test_tool\nBEGIN_ARG: arg1\nvalue1\nEND_ARG\n```\nAfter tool",
        },
      ],
    ];

    const generator = interceptSystemToolCalls(
      createAsyncGenerator(messages),
      abortController,
      framework,
    );

    let result = await generator.next();
    expect(result.value).toEqual([
      {
        role: "assistant",
        content: [{ type: "text", text: "Before tool" }],
      },
    ]);

    result = await generator.next();
    expect(result.value).toEqual([
      {
        role: "assistant",
        content: [{ type: "text", text: "\n" }],
      },
    ]);

    result = await generator.next();
    expect(
      (result.value as AssistantChatMessage[])[0].toolCalls?.[0].function?.name,
    ).toBe("test_tool");

    result = await generator.next();
    expect(
      (result.value as AssistantChatMessage[])[0].toolCalls?.[0].function
        ?.arguments,
    ).toContain('{"arg1":');

    result = await generator.next();
    expect(
      (result.value as AssistantChatMessage[])[0].toolCalls?.[0].function
        ?.arguments,
    ).toBe('"value1"');

    result = await generator.next();
    expect(
      (result.value as AssistantChatMessage[])[0].toolCalls?.[0].function
        ?.arguments,
    ).toBe("}");

    // The newline between the closing ``` and "After tool" is a separate chunk
    result = await generator.next();
    expect(result.value).toEqual([
      {
        role: "assistant",
        content: [{ type: "text", text: "\n" }],
      },
    ]);

    result = await generator.next();
    expect(result.value).toEqual([
      {
        role: "assistant",
        content: [{ type: "text", text: "After tool" }],
      },
    ]);
  });

  it("stops processing when aborted", async () => {
    const messages: ChatMessage[][] = [
      [{ role: "assistant", content: "```tool\n" }],
      [{ role: "assistant", content: "TOOL_NAME: test_tool\n" }],
    ];

    const generator = interceptSystemToolCalls(
      createAsyncGenerator(messages),
      abortController,
      framework,
    );

    // Process the first part
    let result = await generator.next();

    // Abort before processing the second part
    abortController.abort();

    // The next value should be undefined
    result = await generator.next();
    expect(result.value).toBeUndefined();
  });

  it("handles JSON parsing for argument values", async () => {
    const messages: ChatMessage[][] = [
      [{ role: "assistant", content: "```tool\n" }],
      [{ role: "assistant", content: "TOOL_NAME: test_tool\n" }],
      [{ role: "assistant", content: "BEGIN_ARG: number_arg\n" }],
      [{ role: "assistant", content: "123\n" }],
      [{ role: "assistant", content: "END_ARG\n" }],
      [{ role: "assistant", content: "BEGIN_ARG: boolean_arg\n" }],
      [{ role: "assistant", content: "true\n" }],
      [{ role: "assistant", content: "END_ARG\n" }],
      [{ role: "assistant", content: "```" }],
    ];

    const generator = interceptSystemToolCalls(
      createAsyncGenerator(messages),
      abortController,
      framework,
    );

    // Skip to number arg end
    await generator.next();
    await generator.next();
    let result;
    result = await generator.next();

    expect(
      (result?.value as AssistantChatMessage[])[0].toolCalls?.[0].function
        ?.arguments,
    ).toBe("123");

    // Skip to boolean arg end
    await generator.next();
    result = await generator.next();

    expect(
      (result?.value as AssistantChatMessage[])[0].toolCalls?.[0].function
        ?.arguments,
    ).toBe("true");
  });

  it("strips a Mistral TOOL_CALLS marker before a codeblock tool call", async () => {
    const { text, calls } = await collect([
      [
        {
          role: "assistant",
          content: "I will check the scene.[TOOL_CALLS]tool\n\n\n",
        },
      ],
      [{ role: "assistant", content: "TOOL_NAME: ls\n" }],
      [{ role: "assistant", content: "BEGIN_ARG: dirPath\n" }],
      [{ role: "assistant", content: ".\n" }],
      [{ role: "assistant", content: "END_ARG\n" }],
    ]);
    expect(text).not.toContain("[TOOL_CALLS]");
    expect(text).toContain("I will check the scene.");
    expect(calls).toEqual([{ name: "ls", arguments: '{"dirPath":"."}' }]);
  });

  it("parses a full Mistral TOOL_CALLS ARGS text call", async () => {
    const { text, calls } = await collect([
      [
        {
          role: "assistant",
          content:
            'Checking first.[TOOL_CALLS]tool[ARGS]{"TOOL_NAME": "ls", "BEGIN_ARG": {"dirPath": ".", "limit": 5}}',
        },
      ],
    ]);
    expect(text).toBe("Checking first.");
    expect(calls).toEqual([
      { name: "ls", arguments: '{"dirPath":".","limit":5}' },
    ]);
  });

  it("does not let a malformed server_id fall through legacy Mistral syntax", async () => {
    const { text, calls } = await collect([
      [
        {
          role: "assistant",
          content:
            '[TOOL_CALLS]tool[ARGS]{"TOOL_NAME":"ls","server_id":null,"BEGIN_ARG":{"dirPath":"."}}',
        },
      ],
    ]);
    expect(text).toContain("malformed tool call");
    expect(calls).toEqual([]);
  });

  it("parses a native-name Mistral call split across chunks", async () => {
    const { text, calls } = await collect([
      [{ role: "assistant", content: "Checking.[TOOL_" }],
      [{ role: "assistant", content: "CALLS]ls[AR" }],
      [{ role: "assistant", content: 'GS]{"dirPath":"."}' }],
    ]);
    expect(text).toBe("Checking.");
    expect(calls).toEqual([{ name: "ls", arguments: '{"dirPath":"."}' }]);
  });

  it("parses a tool_code MCP call from any model into call_mcp_tool", async () => {
    const { text, calls } = await collect([
      [
        {
          role: "assistant",
          content:
            '```tool_code\n{"server_id":"example-mcp-server","tool_name":"search_docs","arguments":{"query":"setup"}}\n```',
        },
      ],
    ]);
    expect(text).toBe("");
    expect(calls).toEqual([
      {
        name: "call_mcp_tool",
        arguments:
          '{"server_id":"example-mcp-server","tool_name":"search_docs","arguments":{"query":"setup"}}',
      },
    ]);
  });

  it("parses a tool_code name and parameters MCP call into call_mcp_tool", async () => {
    const { text, calls } = await collect([
      [
        {
          role: "assistant",
          content:
            '```tool_code\n{"server_id":"example-mcp-server","name":"search_docs","parameters":{"query":"setup"}}\n```',
        },
      ],
    ]);
    expect(text).toBe("");
    expect(calls).toEqual([
      {
        name: "call_mcp_tool",
        arguments:
          '{"server_id":"example-mcp-server","tool_name":"search_docs","arguments":{"query":"setup"}}',
      },
    ]);
  });

  it("parses a direct tool_code name and arguments call", async () => {
    const { text, calls } = await collect([
      [
        {
          role: "assistant",
          content:
            '```tool_code\n{"name":"ls","arguments":{"dirPath":"."}}\n```',
        },
      ],
    ]);
    expect(text).toBe("");
    expect(calls).toEqual([{ name: "ls", arguments: '{"dirPath":"."}' }]);
  });

  it("rejects malformed server_id values instead of falling back to direct tools", async () => {
    const invalidServerIds: unknown[] = [
      "",
      "   ",
      " example ",
      "\u0000invalid",
      null,
      0,
      123,
      false,
      [],
      {},
    ];
    for (const serverId of invalidServerIds) {
      const { text, calls } = await collect([
        [
          {
            role: "assistant",
            content:
              "```tool_code\n" +
              JSON.stringify({
                server_id: serverId,
                tool_name: "ls",
                arguments: { dirPath: "." },
              }) +
              "\n```",
          },
        ],
      ]);
      expect(text).toContain("malformed tool call");
      expect(calls).toEqual([]);
    }
  });

  it("rejects a tool_code JSON call without its closing fence", async () => {
    const { text, calls } = await collect([
      [
        {
          role: "assistant",
          content: '```tool_code\n{"name":"ls","arguments":{"dirPath":"."}}\n',
        },
      ],
    ]);
    expect(text).toContain("malformed tool call");
    expect(calls).toEqual([]);
  });

  it("rejects a tool_code JSON call with only partial closing backticks", async () => {
    const { text, calls } = await collect([
      [
        {
          role: "assistant",
          content:
            '```tool_code\n{"name":"ls","arguments":{"dirPath":"."}}\n``',
        },
      ],
    ]);
    expect(text).toContain("malformed tool call");
    expect(calls).toEqual([]);
  });

  it("preserves stringified JSON arguments in a tool_code MCP call", async () => {
    const { text, calls } = await collect([
      [
        {
          role: "assistant",
          content:
            '```tool_code\n{"server_id":"example-mcp-server","tool_name":"search_docs","arguments":"{\\"query\\":\\"setup\\"}"}\n```',
        },
      ],
    ]);
    expect(text).toBe("");
    expect(calls).toEqual([
      {
        name: "call_mcp_tool",
        arguments:
          '{"server_id":"example-mcp-server","tool_name":"search_docs","arguments":{"query":"setup"}}',
      },
    ]);
  });

  it("does not drop unparseable string arguments in a tool_code MCP call", async () => {
    const { text, calls } = await collect([
      [
        {
          role: "assistant",
          content:
            '```tool_code\n{"server_id":"example-mcp-server","tool_name":"search_docs","arguments":"not json"}\n```',
        },
      ],
    ]);
    expect(text).toContain("malformed tool call");
    expect(calls).toEqual([]);
  });

  it("parses a direct tool_code call split across chunks", async () => {
    const { text, calls } = await collect([
      [{ role: "assistant", content: "Checking.```tool_" }],
      [
        {
          role: "assistant",
          content: 'code\n{"tool_name":"ls","arguments":{"dirPath":"."}}',
        },
      ],
      [{ role: "assistant", content: "\n```" }],
    ]);
    expect(text).toBe("Checking.");
    expect(calls).toEqual([{ name: "ls", arguments: '{"dirPath":"."}' }]);
  });

  it("preserves a tool_code fence without a JSON call", async () => {
    const content = "Example:\n```tool_code\nnot a call\n```\n";
    const { text, calls } = await collect([[{ role: "assistant", content }]]);
    expect(text).toBe(content);
    expect(calls).toEqual([]);
  });

  it("preserves normal text mentioning brackets, code, and the marker", async () => {
    const content =
      "Use [brackets] and `code` here. The [TOOL_CALLS] marker is Mistral syntax.\n";
    const { text, calls } = await collect([[{ role: "assistant", content }]]);
    expect(text).toBe(content);
    expect(calls).toEqual([]);
  });

  it("drops a truncated Mistral call at stream end without leaking it", async () => {
    const { text, calls } = await collect([
      [
        {
          role: "assistant",
          content: 'Working on it.[TOOL_CALLS]tool[ARGS]{"TOOL_NAME":"ls"',
        },
      ],
    ]);
    expect(text).not.toContain("[TOOL_CALLS]");
    expect(text).not.toContain("[ARGS]");
    expect(text).toContain("Working on it.");
    expect(text).toContain("malformed tool call");
    expect(calls).toEqual([]);
  });

  it("strips tool bracket marker after text, split across chunks", async () => {
    for (const messages of [
      [[{ role: "assistant", content: "Done.[TOOL_CALLS]tool] banana" }]],
      [
        [{ role: "assistant", content: "Done.[TOOL_" }],
        [{ role: "assistant", content: "CALLS]to" }],
        [{ role: "assistant", content: "ol] banana" }],
      ],
      [
        [{ role: "assistant", content: "Done.[TOOL_CALLS]tool" }],
        [{ role: "assistant", content: "] banana" }],
      ],
    ] as ChatMessage[][][]) {
      const { text, calls } = await collect(messages);
      expect(text).toBe("Done. banana");
      expect(calls).toEqual([]);
    }
  });

  it("parses name bracket ARGS form and keeps following text", async () => {
    const { text, calls } = await collect([
      [
        {
          role: "assistant",
          content: 'Checking.[TOOL_CALLS]ls][ARGS]{"dirPath":"."} Done.',
        },
      ],
    ]);
    expect(text).toBe("Checking. Done.");
    expect(calls).toEqual([{ name: "ls", arguments: '{"dirPath":"."}' }]);
  });

  it("marker split across a native tool card never leaks and card stays", async () => {
    const { text, calls } = await collect([
      [{ role: "assistant", content: "Checking.[TOOL_" }],
      [
        {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              type: "function",
              function: { name: "ls", arguments: '{"dirPath":"."}' },
              id: "existing_call_id",
            },
          ],
        },
      ],
      [{ role: "assistant", content: "CALLS]tool]Done." }],
    ]);
    expect(text).toBe("Checking.Done.");
    expect(calls).toEqual([{ name: "ls", arguments: '{"dirPath":"."}' }]);
  });

  it("strips whitespace marker forms split across chunks", async () => {
    for (const messages of [
      [[{ role: "assistant", content: "Done.[TOOL_CALLS] tool] banana" }]],
      [
        [{ role: "assistant", content: "Done.[TOOL_CALLS] " }],
        [{ role: "assistant", content: "tool] banana" }],
      ],
      [
        [{ role: "assistant", content: "Done.[TOOL_CALLS]\nto" }],
        [{ role: "assistant", content: "ol] banana" }],
      ],
    ] as ChatMessage[][][]) {
      const { text, calls } = await collect(messages);
      expect(text).toBe("Done. banana");
      expect(calls).toEqual([]);
    }
  });

  it("strips whitespace marker before a codeblock tool call", async () => {
    const { text, calls } = await collect([
      [{ role: "assistant", content: "Checking.[TOOL_CALLS] tool\n\n\n" }],
      [{ role: "assistant", content: "TOOL_NAME: ls\n" }],
      [{ role: "assistant", content: "BEGIN_ARG: dirPath\n" }],
      [{ role: "assistant", content: ".\n" }],
      [{ role: "assistant", content: "END_ARG\n" }],
    ]);
    expect(text).not.toContain("[TOOL_CALLS]");
    expect(text).toContain("Checking.");
    expect(calls).toEqual([{ name: "ls", arguments: '{"dirPath":"."}' }]);
  });

  it("parses object payload and advertised name plus JSON text calls", async () => {
    const objectForm = await collect([
      [
        {
          role: "assistant",
          content:
            'Checking.[TOOL_CALLS] {"name":"ls","arguments":{"dirPath":"."}} Done.',
        },
      ],
    ]);
    expect(objectForm.text).toBe("Checking. Done.");
    expect(objectForm.calls).toEqual([
      { name: "ls", arguments: '{"dirPath":"."}' },
    ]);
    const nameJson = await collect(
      [
        [
          {
            role: "assistant",
            content: 'Checking.[TOOL_CALLS] ls {"dirPath":"."} Done.',
          },
        ],
      ],
      { advertisedToolNames: ["ls"], allowTextToolCalls: true },
    );
    expect(nameJson.text).toBe("Checking. Done.");
    expect(nameJson.calls).toEqual([
      { name: "ls", arguments: '{"dirPath":"."}' },
    ]);
  });

  it("drops a truncated object payload marker without leaking it", async () => {
    const { text, calls } = await collect([
      [
        {
          role: "assistant",
          content: 'Working.[TOOL_CALLS] {"name":"ls","arguments":{',
        },
      ],
    ]);
    expect(text).not.toContain("[TOOL_CALLS]");
    expect(text).toContain("Working.");
    expect(calls).toEqual([]);
  });

  it("never leaks or executes markers from the thinking channel", async () => {
    const { text, calls } = await collect([
      [{ role: "thinking", content: "Planning.[TOOL_" }],
      [{ role: "thinking", content: "CALLS] tool] banana" }],
      [
        {
          role: "thinking",
          content: 'More.[TOOL_CALLS]ls[ARGS]{"dirPath":"."}',
        },
      ],
      [{ role: "assistant", content: "Answer." }],
    ]);
    expect(text).not.toContain("[TOOL_CALLS]");
    expect(text).not.toContain("[ARGS]");
    expect(text).toContain("Planning. banana");
    expect(text).toContain("Answer.");
    expect(calls).toEqual([]);
  });

  it("preserves a prose mention with a following word", async () => {
    const content = "The [TOOL_CALLS] tool is Mistral syntax.\n";
    const { text, calls } = await collect([[{ role: "assistant", content }]]);
    expect(text).toBe(content);
    expect(calls).toEqual([]);
  });

  it("strips the marker from a message that already has native tool calls", async () => {
    const { text, calls } = await collect([
      [
        {
          role: "assistant",
          content: "Checking.[TOOL_CALLS]tool\n\n",
          toolCalls: [
            {
              type: "function",
              function: { name: "ls", arguments: '{"dirPath":"."}' },
              id: "existing_call_id",
            },
          ],
        },
      ],
    ]);
    expect(text).toBe("Checking.");
    expect(calls).toEqual([{ name: "ls", arguments: '{"dirPath":"."}' }]);
  });
});
