import { describe, expect, it } from "vitest";
import {
  buildParseCorrection,
  droppedToolCallFingerprint,
  nextParseFeedbackDecision,
  type DroppedToolCallEvent,
} from "../tools/systemMessageTools/droppedToolCall";
import { interceptSystemToolCalls } from "../tools/systemMessageTools/interceptSystemToolCalls";
import { parseMistralToolCalls } from "../tools/systemMessageTools/mistralToolCalls";
import { SystemMessageToolCodeblocksFramework } from "../tools/systemMessageTools/toolCodeblocks";

const advertised = ["ls", "call_mcp_tool", "search_mcp_tools"];
const parse = (content: string) =>
  parseMistralToolCalls(content, { advertisedToolNames: advertised });

describe("bare BEGIN_ARG repair and dropped calls", () => {
  it("repairs a complete bare block at the message tail in native mode", () => {
    const result = parse(
      "Checking first.\nTOOL_NAME: ls\nBEGIN_ARG: dirPath\n.\nEND_ARG",
    );
    expect(result.text).toBe("Checking first.\n");
    expect(result.toolCalls).toEqual([
      { name: "ls", arguments: '{"dirPath":"."}' },
    ]);
    expect(result.dropped).toEqual([]);
  });

  it("repairs fenced bare blocks, plain and tool fences", () => {
    for (const fence of ["```", "```tool"]) {
      const result = parse(
        `${fence}\nTOOL_NAME: ls\nBEGIN_ARG: dirPath\n.\nEND_ARG\nBEGIN_ARG: limit\n5\nEND_ARG\n\`\`\``,
      );
      expect(result.toolCalls).toEqual([
        { name: "ls", arguments: '{"dirPath":".","limit":5}' },
      ]);
      expect(result.dropped).toEqual([]);
    }
  });

  it("does not repair a prose-quoted block followed by more prose", () => {
    const content =
      "The format looks like this:\nTOOL_NAME: ls\nBEGIN_ARG: dirPath\n.\nEND_ARG\nThat is only an example.";
    const result = parse(content);
    expect(result.text).toBe(content);
    expect(result.toolCalls).toEqual([]);
    expect(result.dropped).toEqual([]);
  });

  it("does not repair an indented or quoted block", () => {
    const content =
      "Example:\n> TOOL_NAME: ls\n> BEGIN_ARG: dirPath\n> .\n> END_ARG";
    const result = parse(content);
    expect(result.text).toBe(content);
    expect(result.toolCalls).toEqual([]);
    expect(result.dropped).toEqual([]);
  });

  it("drops a missing END_ARG block with field names only", () => {
    const result = parse(
      'TOOL_NAME: call_mcp_tool\nBEGIN_ARG: server_id\nsecret-server\nEND_ARG\nBEGIN_ARG: arguments\n{"query":"secret-value"}',
    );
    expect(result.toolCalls).toEqual([]);
    expect(result.text).not.toContain("secret-value");
    expect(result.dropped).toEqual([
      expect.objectContaining({
        reason: "missing-end-arg",
        format: "bare-begin-arg",
        toolName: "call_mcp_tool",
        fieldNames: ["server_id", "arguments"],
        mcpIntent: true,
      }),
    ]);
    expect(JSON.stringify(result.dropped)).not.toContain("secret-value");
  });

  it("drops unknown tools as unknown, with MCP intent only for MCP names or server_id", () => {
    const plain = parse(
      "TOOL_NAME: invented_tool\nBEGIN_ARG: query\nx\nEND_ARG",
    );
    expect(plain.dropped[0]).toMatchObject({
      reason: "invalid-tool-name",
      toolName: "unknown",
      mcpIntent: false,
    });
    const mcp = parse(
      "TOOL_NAME: invented_tool\nBEGIN_ARG: server_id\nsrv\nEND_ARG",
    );
    expect(mcp.dropped[0].mcpIntent).toBe(true);
  });

  it("does not repair invalid JSON argument values", () => {
    const result = parse(
      'TOOL_NAME: ls\nBEGIN_ARG: options\n{"dirPath": }\nEND_ARG',
    );
    expect(result.toolCalls).toEqual([]);
    expect(result.dropped[0]).toMatchObject({
      reason: "invalid-json",
      toolName: "ls",
      fieldNames: ["options"],
    });
  });

  it("does not repair a string BEGIN_ARG in Mistral JSON form", () => {
    const result = parse(
      '[TOOL_CALLS]tool[ARGS]{"TOOL_NAME":"ls","BEGIN_ARG":"dirPath=."}',
    );
    expect(result.toolCalls).toEqual([]);
    expect(result.dropped[0]).toMatchObject({
      reason: "invalid-json",
      format: "mistral-marker",
      toolName: "ls",
    });
  });

  it("reports a truncated marker call as dropped with MCP intent from server_id", () => {
    const result = parse(
      '[TOOL_CALLS]tool[ARGS]{"server_id":"srv","tool_name":"search_docs","arguments":{"query":"x"}',
    );
    expect(result.toolCalls).toEqual([]);
    expect(result.dropped[0]).toMatchObject({
      reason: "truncated-call",
      format: "mistral-marker",
      mcpIntent: true,
    });
    expect(result.text).not.toContain("server_id");
  });

  it("reports a line-start BEGIN_ARG block without TOOL_NAME as dropped", () => {
    const result = parse("BEGIN_ARG: dirPath\n.\nEND_ARG");
    expect(result.toolCalls).toEqual([]);
    expect(result.dropped[0]).toMatchObject({
      reason: "unrecognized-begin-arg",
      toolName: "unknown",
      fieldNames: ["dirPath"],
      mcpIntent: false,
    });
  });

  it("repairs a bare block split across stream chunks in both modes", async () => {
    const chunks = [
      "Checking.\nTOOL_",
      "NAME: ls\nBEGIN_",
      "ARG: dirPath\n.",
      "\nEND_ARG",
    ];
    const collect = async (generator: AsyncGenerator<any, any>) => {
      const calls: any[] = [];
      let text = "";
      for await (const group of generator) {
        for (const message of group) {
          if (typeof message.content === "string") text += message.content;
          if (Array.isArray(message.content)) {
            for (const part of message.content) {
              if (part.type === "text") text += part.text;
            }
          }
          for (const delta of message.toolCalls ?? []) calls.push(delta);
        }
      }
      return { text, calls };
    };
    const source = async function* () {
      for (const content of chunks) {
        yield [{ role: "assistant", content }];
      }
      return undefined;
    };
    const { stripMistralToolCallMarkers } =
      await import("../tools/systemMessageTools/mistralToolCalls");
    const droppedNative: DroppedToolCallEvent[] = [];
    const native = await collect(
      stripMistralToolCallMarkers(source() as any, undefined, {
        advertisedToolNames: advertised,
        onDroppedToolCall: (event) => droppedNative.push(event),
      }),
    );
    expect(native.calls[0].function).toEqual({
      name: "ls",
      arguments: '{"dirPath":"."}',
    });
    expect(droppedNative).toEqual([]);

    const droppedSystem: DroppedToolCallEvent[] = [];
    const system = await collect(
      interceptSystemToolCalls(
        source() as any,
        new AbortController(),
        new SystemMessageToolCodeblocksFramework(),
        {
          advertisedToolNames: advertised,
          onDroppedToolCall: (event) => droppedSystem.push(event),
        },
      ),
    );
    expect(system.calls[0].function).toEqual({
      name: "ls",
      arguments: '{"dirPath":"."}',
    });
    expect(droppedSystem).toEqual([]);
  });

  it("catches codeblock parse throws into a dropped event in system mode", async () => {
    const dropped: DroppedToolCallEvent[] = [];
    const source = async function* () {
      yield [
        {
          role: "assistant",
          content:
            '```tool\nTOOL_NAME: ls\nBEGIN_ARG: bad"name\nvalue\nEND_ARG\n```',
        },
      ];
      return undefined;
    };
    const calls: any[] = [];
    for await (const group of interceptSystemToolCalls(
      source() as any,
      new AbortController(),
      new SystemMessageToolCodeblocksFramework(),
      {
        advertisedToolNames: advertised,
        onDroppedToolCall: (event) => dropped.push(event),
      },
    )) {
      for (const message of group as any[]) {
        calls.push(...(message.toolCalls ?? []));
      }
    }
    expect(calls).toEqual([]);
    expect(dropped[0]).toMatchObject({
      reason: "invalid-arg-name",
      format: "codeblock",
      toolName: "ls",
    });
  });
});

describe("parse feedback budget", () => {
  const event = (
    overrides: Partial<DroppedToolCallEvent> = {},
  ): DroppedToolCallEvent => ({
    reason: "missing-end-arg",
    format: "bare-begin-arg",
    toolName: "ls",
    fieldNames: ["dirPath"],
    mcpIntent: false,
    ...overrides,
  });

  it("caps feedback at two per request and stops on a repeated fingerprint", () => {
    const first = event();
    expect(
      nextParseFeedbackDecision({ count: 0, fingerprints: [] }, first),
    ).toBe("feedback");
    expect(
      nextParseFeedbackDecision(
        { count: 1, fingerprints: [droppedToolCallFingerprint(first)] },
        first,
      ),
    ).toBe("stop-repeat");
    expect(
      nextParseFeedbackDecision(
        { count: 2, fingerprints: ["a", "b"] },
        event({ reason: "invalid-json" }),
      ),
    ).toBe("stop-cap");
  });

  it("correction names the reason and exact format for the current mode, no values", () => {
    const native = buildParseCorrection(event(), "native");
    expect(native).toContain("missing END_ARG");
    expect(native).toContain("native structured tool call");
    expect(native).toContain("ls");
    const system = buildParseCorrection(event(), "system");
    expect(system).toContain("```tool");
    expect(system).toContain("BEGIN_ARG:");
    expect(system).toContain("END_ARG");
  });
});
