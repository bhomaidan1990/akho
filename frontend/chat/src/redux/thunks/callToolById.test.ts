import { ToolCallState } from "@continuedev/shared";
import { serializeTool } from "@continuedev/shared/tools";
import {
  callMcpToolTool,
  lsTool,
  readFileTool,
  readImageTool,
  singleFindAndReplaceTool,
} from "@continuedev/shared/tools/definitions";
import { describe, expect, it, vi } from "vitest";

import { createMockStore, getEmptyRootState } from "../../util/test/mockStore";
import { ChatHistoryItemWithMessageId } from "../slices/sessionSlice";
import { RootState } from "../store";
import { cancelStream } from "./cancelStream";
import { cancelToolCallThunk } from "./cancelToolCall";
import { handleApplyStateUpdate } from "./handleApplyStateUpdate";
import { runToolCallsInOrder } from "./toolCallScheduling";
import {
  budgetClientToolOutput,
  budgetModelViewText,
  callToolById,
  canonicalToolCallKey,
  countUnchangedRepeats,
  duplicateRepeatOutput,
  findUnchangedRepeat,
  isParallelSafeReadonlyCall,
  isProvenReadonlyCall,
  REPEATED_CALL_LIMIT,
} from "./callToolById";

const call = (
  id: string,
  name: string,
  args: object,
  status: ToolCallState["status"] = "done",
): ToolCallState => ({
  toolCallId: id,
  toolCall: {
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  },
  status,
  parsedArgs: args,
});

const user = (text: string): ChatHistoryItemWithMessageId => ({
  message: { id: text, role: "user", content: text },
  contextItems: [],
});

const assistant = (
  ...calls: ToolCallState[]
): ChatHistoryItemWithMessageId => ({
  message: { id: calls[0].toolCallId, role: "assistant", content: "" },
  contextItems: [],
  toolCallStates: calls,
});

const readonly = (state: ToolCallState) =>
  state.toolCall.function.name === "ls" ||
  state.toolCall.function.name === "read_file";

const withOutput = (state: ToolCallState, content: string): ToolCallState => ({
  ...state,
  output: [{ name: "Result", description: "Earlier", content }],
});

const mcpTool = (toolName: string, isReadonly: boolean) =>
  serializeTool({
    type: "function",
    displayTitle: toolName,
    readonly: isReadonly,
    group: "inventory",
    uri: `mcp://inventory/${toolName}`,
    function: {
      name: toolName,
      description: toolName,
      parameters: { type: "object", properties: {} },
    },
  } as any);

describe("countUnchangedRepeats", () => {
  it("counts identical read-only calls in the current turn only", () => {
    const next = call("next", "ls", { dirPath: "." }, "generated");
    const history = [
      user("first task"),
      assistant(call("old", "ls", { dirPath: "." })),
      user("second task"),
      assistant(call("a", "ls", { dirPath: "." })),
      assistant(call("b", "ls", { dirPath: "src" })),
      assistant(call("c", "ls", { dirPath: "." })),
      assistant(next),
    ];
    expect(countUnchangedRepeats(history, next, readonly)).toBe(2);
  });

  it("starts over after a call that can change files", () => {
    const next = call("next", "ls", { dirPath: "." }, "generated");
    const history = [
      user("task"),
      assistant(call("a", "ls", { dirPath: "." })),
      assistant(call("b", "single_find_and_replace", { filepath: "a.ts" })),
      assistant(next),
    ];
    expect(countUnchangedRepeats(history, next, readonly)).toBe(0);
  });

  it("ignores calls that did not complete", () => {
    const next = call("next", "ls", { dirPath: "." }, "generated");
    const history = [
      user("task"),
      assistant(call("a", "ls", { dirPath: "." }, "errored")),
      assistant(next),
    ];
    expect(countUnchangedRepeats(history, next, readonly)).toBe(0);
  });

  it("uses canonical argument identity regardless of key order", () => {
    const earlier = call("a", "ls", {
      dirPath: ".",
      options: { depth: 2, hidden: true },
      tags: ["x", "y"],
    });
    const next = call(
      "next",
      "ls",
      {
        tags: ["x", "y"],
        options: { hidden: true, depth: 2 },
        dirPath: ".",
        ignored: undefined,
      },
      "generated",
    );
    expect(canonicalToolCallKey(earlier)).toBe(canonicalToolCallKey(next));
    const reorderedArray = call(
      "other",
      "ls",
      { dirPath: ".", options: { depth: 2, hidden: true }, tags: ["y", "x"] },
      "generated",
    );
    expect(canonicalToolCallKey(reorderedArray)).not.toBe(
      canonicalToolCallKey(next),
    );
    const history = [user("task"), assistant(earlier), assistant(next)];
    expect(countUnchangedRepeats(history, next, readonly)).toBe(1);
  });

  it("treats stringified call_mcp_tool arguments as the same call", () => {
    const earlier = call("a", "call_mcp_tool", {
      server_id: "inventory",
      tool_name: "get_item",
      arguments: { id: 1, verbose: true },
    });
    const next = call(
      "next",
      "call_mcp_tool",
      {
        tool_name: "get_item",
        arguments: '{"verbose":true,"id":1}',
        server_id: "inventory",
      },
      "generated",
    );
    expect(canonicalToolCallKey(earlier)).toBe(canonicalToolCallKey(next));
    const otherServer = call(
      "other",
      "call_mcp_tool",
      {
        server_id: "other",
        tool_name: "get_item",
        arguments: { id: 1, verbose: true },
      },
      "generated",
    );
    expect(canonicalToolCallKey(otherServer)).not.toBe(
      canonicalToolCallKey(next),
    );
  });

  it("keeps double-wrapped MCP identity at least as strict as execution", () => {
    const plain = call("a", "call_mcp_tool", {
      server_id: "inventory",
      tool_name: "get_item",
      arguments: { id: 1 },
    });
    const singleKeyDoubleWrapped = call(
      "next",
      "call_mcp_tool",
      {
        server_id: "inventory",
        tool_name: "get_item",
        arguments: { arguments: { id: 1 } },
      },
      "generated",
    );
    expect(canonicalToolCallKey(singleKeyDoubleWrapped)).toBe(
      canonicalToolCallKey(plain),
    );
    // Execution repair drops sibling keys beside a nested "arguments"
    // object, but identity must not: dropping them here would make two
    // calls the model wrote differently compare identical, which is
    // looser than today and could answer from a previous result. The
    // stricter key only costs a re-execution through the normal path.
    const withSibling = call(
      "other",
      "call_mcp_tool",
      {
        server_id: "inventory",
        tool_name: "get_item",
        arguments: { arguments: { id: 1 }, verbose: true },
      },
      "generated",
    );
    expect(canonicalToolCallKey(withSibling)).not.toBe(
      canonicalToolCallKey(plain),
    );
    const otherSibling = call(
      "other2",
      "call_mcp_tool",
      {
        server_id: "inventory",
        tool_name: "get_item",
        arguments: { arguments: { id: 1 }, verbose: false },
      },
      "generated",
    );
    expect(canonicalToolCallKey(otherSibling)).not.toBe(
      canonicalToolCallKey(withSibling),
    );
  });

  it("finds the previous result and resets after a failed side effect", () => {
    const earlier = withOutput(call("a", "ls", { dirPath: "." }), "a.ts");
    const next = call("next", "ls", { dirPath: "." }, "generated");
    const found = findUnchangedRepeat(
      [user("task"), assistant(earlier), assistant(next)],
      next,
      readonly,
    );
    expect(found.repeats).toBe(1);
    expect(found.previous?.output?.[0].content).toBe("a.ts");
    const noOutput = findUnchangedRepeat(
      [
        user("task"),
        assistant(call("b", "ls", { dirPath: "." })),
        assistant(next),
      ],
      next,
      readonly,
    );
    expect(noOutput).toEqual({ repeats: 1, previous: undefined });

    for (const status of ["errored", "calling"] as const) {
      const reset = findUnchangedRepeat(
        [
          user("task"),
          assistant(earlier),
          assistant(
            call(
              "write",
              "single_find_and_replace",
              { filepath: "a.ts" },
              status,
            ),
          ),
          assistant(next),
        ],
        next,
        readonly,
      );
      expect(reset).toEqual({ repeats: 0, previous: undefined });
    }
  });

  it("returns the previous result with a note, capped", () => {
    const previous = withOutput(
      call("a", "ls", { dirPath: "." }),
      "x".repeat(20_000),
    );
    const output = duplicateRepeatOutput("ls", 1, previous);
    expect(output[0].content).toContain("not run again");
    expect(output[0].content).toContain("previous result");
    expect(output[1].content.length).toBeLessThan(13_000);
    expect(output[1].content).toContain("truncated");
  });

  it("returns the budgeted model view, not the raw original, for a duplicate", () => {
    const previous: ToolCallState = {
      ...call("a", "ls", { dirPath: "." }),
      output: [
        {
          name: "Result",
          description: "Earlier",
          content: "x".repeat(50_000),
          modelContent:
            'BUDGETED VIEW [Result budgeted: middle omitted. Full original: call expand_tool_output with ref "abc123abc123".]',
        },
      ],
    };
    const output = duplicateRepeatOutput("ls", 1, previous);
    expect(output[1].content).toContain("BUDGETED VIEW");
    expect(output[1].content).toContain('ref "abc123abc123"');
    expect(output[1].content).not.toContain("xxxxx");
    expect(output[1].modelContent).toBe(output[1].content);
  });

  it("proves read-only only from the resolved tool, never the MCP wrapper", () => {
    const tools = [
      serializeTool(lsTool),
      serializeTool(callMcpToolTool),
      mcpTool("get_item", true),
      mcpTool("create_item", false),
    ];
    expect(isProvenReadonlyCall(call("a", "ls", {}), tools)).toBe(true);
    expect(
      isProvenReadonlyCall(
        call("b", "call_mcp_tool", {
          server_id: "inventory",
          tool_name: "get_item",
          arguments: {},
        }),
        tools,
      ),
    ).toBe(true);
    expect(
      isProvenReadonlyCall(
        call("c", "call_mcp_tool", {
          server_id: "inventory",
          tool_name: "create_item",
          arguments: {},
        }),
        tools,
      ),
    ).toBe(false);
    expect(
      isProvenReadonlyCall(
        call("d", "call_mcp_tool", {
          server_id: "inventory",
          tool_name: "unknown_tool",
          arguments: {},
        }),
        tools,
      ),
    ).toBe(false);
    expect(isProvenReadonlyCall(call("e", "create_item", {}), tools)).toBe(
      false,
    );
    expect(isProvenReadonlyCall(call("f", "get_item", {}), tools)).toBe(true);
  });
});

function storeWith(
  history: ChatHistoryItemWithMessageId[],
  extraTools: any[] = [],
) {
  const empty = getEmptyRootState();
  const state: RootState = {
    ...empty,
    config: {
      ...empty.config,
      config: {
        ...empty.config.config,
        tools: [
          serializeTool(lsTool),
          serializeTool(readImageTool),
          serializeTool(singleFindAndReplaceTool),
          ...extraTools,
        ],
        selectedModelByRole: {
          ...empty.config.config.selectedModelByRole,
          chat: {
            title: "LFM3",
            model: "lfm3",
            provider: "ollama",
            underlyingProviderName: "ollama",
          },
        },
      },
    },
    session: { ...empty.session, history },
  };
  const store = createMockStore(state);
  const request = vi.spyOn(store.mockIdeMessenger, "request");
  return { store, request };
}

const delegateResearch = serializeTool({
  type: "function",
  displayTitle: "Delegate Research",
  readonly: true,
  group: "BuiltIn",
  function: {
    name: "delegate_research",
    description: "Research workers",
    parameters: { type: "object", properties: {} },
  },
} as any);

describe("callToolById repeated calls", () => {
  it("forwards application-only settlement options separately from tool arguments", async () => {
    const generated = {
      ...call(
        "plan-research",
        "delegate_research",
        { tasks: [{ title: "Trace", prompt: "Find evidence" }] },
        "generated",
      ),
      internalOptions: { waitForCompletion: true },
    };
    const { store, request } = storeWith(
      [user("run the approved research plan"), assistant(generated)],
      [delegateResearch],
    );
    request.mockResolvedValue({
      status: "success",
      content: { contextItems: [] },
    } as any);

    await store.dispatch(
      callToolById({
        toolCallId: "plan-research",
        isAutoApproved: true,
        deferStreamResponse: true,
      }) as any,
    );

    const rpc = request.mock.calls.find(([type]) => type === "tools/call");
    expect(rpc?.[1]).toMatchObject({
      internalOptions: { waitForCompletion: true },
    });
    const data = rpc?.[1] as any;
    expect(JSON.parse(data.toolCall.function.arguments)).not.toHaveProperty(
      "waitForCompletion",
    );
    expect(data.toolCall).not.toHaveProperty("internalOptions");
  });

  it("does not synthesize internal settlement options for model-generated calls", async () => {
    const generated = call(
      "model-research",
      "delegate_research",
      {
        waitForCompletion: true,
        tasks: [{ title: "Trace", prompt: "Find evidence" }],
      },
      "generated",
    );
    const { store, request } = storeWith(
      [user("research this"), assistant(generated)],
      [delegateResearch],
    );
    request.mockResolvedValue({
      status: "success",
      content: { contextItems: [] },
    } as any);

    await store.dispatch(
      callToolById({
        toolCallId: "model-research",
        isAutoApproved: true,
        deferStreamResponse: true,
      }) as any,
    );

    const rpc = request.mock.calls.find(([type]) => type === "tools/call");
    expect(rpc?.[1]).not.toHaveProperty("internalOptions");
  });

  it("stops the task instead of running an unchanged call again", async () => {
    const next = call("next", "ls", { dirPath: "." }, "generated");
    const { store, request } = storeWith([
      user("pick a design and build it"),
      ...Array.from({ length: REPEATED_CALL_LIMIT }, (_, index) =>
        assistant(call(`ls-${index}`, "ls", { dirPath: "." })),
      ),
      assistant(next),
    ]);

    await store.dispatch(
      callToolById({ toolCallId: "next", isAutoApproved: true }) as any,
    );

    expect(request).not.toHaveBeenCalledWith("tools/call", expect.anything());
    const state = store.getState() as RootState;
    const result = state.session.history.at(-1)!.toolCallStates![0];
    expect(result.status).toBe("errored");
    expect(result.output?.[0].content).toBe(
      `Stopped: ls was called with the same arguments ${REPEATED_CALL_LIMIT + 1} times in this task without anything changing, so the task was halted to avoid a loop.`,
    );
    expect(state.session.isStreaming).toBe(false);
  });

  it("runs a repeated read_image call, which can show a different page", async () => {
    const args = { filepath: "doc.pdf", page: 3 };
    const next = call("next", "read_image", args, "generated");
    const { store, request } = storeWith([
      user("look at page 3"),
      ...Array.from({ length: REPEATED_CALL_LIMIT }, (_, index) =>
        assistant(call(`image-${index}`, "read_image", args)),
      ),
      assistant(next),
    ]);
    request.mockResolvedValue({
      status: "error",
      error: "not run in this test",
    } as any);

    await store.dispatch(
      callToolById({ toolCallId: "next", isAutoApproved: true }) as any,
    );

    expect(request).toHaveBeenCalledWith(
      "tools/call",
      expect.objectContaining({
        toolCall: expect.objectContaining({ id: "next" }),
      }),
    );
  });

  it("returns the previous read-only result instead of re-executing", async () => {
    const earlier = withOutput(
      call("a", "ls", { dirPath: ".", recursive: false }),
      "a.ts\nb.ts",
    );
    const next = call(
      "next",
      "ls",
      { recursive: false, dirPath: "." },
      "generated",
    );
    const { store, request } = storeWith([
      user("list files"),
      assistant(earlier),
      assistant(next),
    ]);

    await store.dispatch(
      callToolById({ toolCallId: "next", isAutoApproved: true }) as any,
    );

    expect(request).not.toHaveBeenCalledWith("tools/call", expect.anything());
    const state = store.getState() as RootState;
    const result = state.session.history
      .flatMap((item) => item.toolCallStates ?? [])
      .find((item) => item.toolCallId === "next");
    expect(result?.output?.[0].content).toContain("not run again");
    expect(result?.output?.[1].content).toBe("a.ts\nb.ts");
  });

  it("executes a repeated side-effecting MCP call through the normal path", async () => {
    const args = {
      server_id: "inventory",
      tool_name: "create_item",
      arguments: { name: "widget" },
    };
    const earlier = withOutput(call("a", "call_mcp_tool", args), "created");
    const next = call("next", "call_mcp_tool", args, "generated");
    const { store, request } = storeWith(
      [user("create it again"), assistant(earlier), assistant(next)],
      [serializeTool(callMcpToolTool), mcpTool("create_item", false)],
    );
    request.mockResolvedValue({
      status: "error",
      error: "not run in this test",
    } as any);

    await store.dispatch(
      callToolById({ toolCallId: "next", isAutoApproved: true }) as any,
    );

    expect(request).toHaveBeenCalledWith(
      "tools/call",
      expect.objectContaining({
        toolCall: expect.objectContaining({ id: "next" }),
      }),
    );
  });
});

it("saves a side-effecting call as started before it runs", async () => {
  const next = call(
    "next",
    "run_terminal_command",
    { command: "deploy" },
    "generated",
  );
  const { store, request } = storeWith([user("deploy it"), assistant(next)]);

  await store.dispatch(callToolById({ toolCallId: "next" }) as any);

  const types = request.mock.calls.map(([type]) => type);
  const saved = request.mock.calls[types.indexOf("history/save")][1];
  expect(types.indexOf("history/save")).toBeLessThan(
    types.indexOf("tools/call"),
  );
  expect(saved).toMatchObject({
    running: true,
    history: [{}, { toolCallStates: [{ status: "calling" }] }],
  });
});

it("halts the run with a visible summary when the MCP failure loop budget is exhausted (issue 437)", async () => {
  const next = call(
    "next",
    "call_mcp_tool",
    {
      server_id: "draw",
      tool_name: "invented",
      arguments: {},
    },
    "generated",
  );
  const { store, request } = storeWith([user("draw it"), assistant(next)]);
  const summary =
    'Stopped MCP failure loop on server "draw": failure sequence TOOL_NOT_FOUND (invented). Recovery steps: run search_mcp_tools.';
  request.mockImplementation(async (type: string) => {
    if (type === "tools/call") {
      return {
        status: "success",
        content: {
          contextItems: [],
          errorMessage: summary,
          mcpError: {
            code: "TOOL_NOT_FOUND",
            serverId: "draw",
            toolName: "invented",
            retrySafe: false,
            sideEffectUnknown: false,
            loopStop: {
              consecutiveFailures: 5,
              failureSequence: ["TOOL_NOT_FOUND (invented)"],
              recoverySteps: ["Run search_mcp_tools."],
              summary,
            },
          },
        },
      } as any;
    }
    return { status: "success", content: undefined } as any;
  });

  await store.dispatch(
    callToolById({ toolCallId: "next", isAutoApproved: true }) as any,
  );

  const state = store.getState() as RootState;
  const result = state.session.history
    .flatMap((item) => item.toolCallStates ?? [])
    .find((call) => call.toolCallId === "next")!;
  expect(result.status).toBe("errored");
  expect(result.output?.[0].name).toBe("MCP failure loop stopped");
  expect(result.output?.[0].content).toContain("Stopped MCP failure loop");
  expect(result.output?.[0].content).not.toContain("try something else");
  expect(state.session.isStreaming).toBe(false);
  // No next model turn was requested after the stop.
  const types = request.mock.calls.map(([type]) => type);
  expect(types).not.toContain("llm/compileChat");
});

describe("isParallelSafeReadonlyCall", () => {
  const namedTool = (name: string, isReadonly: boolean) =>
    serializeTool({
      type: "function",
      displayTitle: name,
      readonly: isReadonly,
      group: "Built-In",
      function: {
        name,
        description: name,
        parameters: { type: "object", properties: {} },
      },
    } as any);
  const tools = [
    serializeTool(lsTool),
    serializeTool(callMcpToolTool),
    mcpTool("get_item", true),
    mcpTool("create_item", false),
    namedTool("edit_existing_file", false),
    namedTool("update_plan", true),
    namedTool("create_plan", true),
    namedTool("load_tools", true),
    namedTool("search_mcp_tools", true),
    namedTool("delegate_research", true),
    namedTool("browser_scroll", true),
    namedTool("browser_read_page", true),
  ];

  it("allows proven read-only built-in and MCP target calls", () => {
    expect(isParallelSafeReadonlyCall(call("a", "ls", {}), tools)).toBe(true);
    expect(
      isParallelSafeReadonlyCall(
        call("b", "call_mcp_tool", {
          server_id: "inventory",
          tool_name: "get_item",
          arguments: {},
        }),
        tools,
      ),
    ).toBe(true);
  });

  it("keeps side-effecting, unknown, and wrapper-trap calls as barriers", () => {
    expect(
      isParallelSafeReadonlyCall(call("a", "edit_existing_file", {}), tools),
    ).toBe(false);
    expect(
      isParallelSafeReadonlyCall(
        call("b", "call_mcp_tool", {
          server_id: "inventory",
          tool_name: "create_item",
          arguments: {},
        }),
        tools,
      ),
    ).toBe(false);
    expect(
      isParallelSafeReadonlyCall(call("c", "no_such_tool", {}), tools),
    ).toBe(false);
  });

  it("keeps stateful readonly-flagged and browser calls as barriers", () => {
    for (const name of [
      "update_plan",
      "create_plan",
      "load_tools",
      "search_mcp_tools",
      "delegate_research",
      "browser_scroll",
      "browser_read_page",
    ]) {
      expect(isParallelSafeReadonlyCall(call(name, name, {}), tools)).toBe(
        false,
      );
    }
  });
});

describe("edit barrier in one batch", () => {
  it("does not start a read after an edit until apply settles", async () => {
    const edit = call(
      "edit",
      "single_find_and_replace",
      {
        filepath: "a.ts",
        old_string: "File contents",
        new_string: "New contents",
      },
      "generated",
    );
    const read = call("read", "read_file", { filepath: "a.ts" }, "generated");
    const { store, request } = storeWith(
      [user("edit then read"), assistant(edit, read)],
      [serializeTool(readFileTool)],
    );
    let fileContent = "old";
    request.mockImplementation(async (type: string, data: any) => {
      if (type === "tools/call") {
        return {
          status: "success",
          content: {
            contextItems: [
              { name: "a.ts", description: "a.ts", content: fileContent },
            ],
          },
        } as any;
      }
      if (type === "applyToFile") {
        return { status: "success", content: undefined } as any;
      }
      if (type === "readFile") {
        return { status: "success", content: "File contents" } as any;
      }
      if (type === "getWorkspaceDirs") {
        return {
          status: "success",
          content: ["file:///Users/user/workspace1"],
        } as any;
      }
      if (type === "fileExists") {
        return { status: "success", content: true } as any;
      }
      return { status: "success", content: undefined } as any;
    });

    const tools = (store.getState() as RootState).config.config.tools;
    const batch = runToolCallsInOrder(
      [edit, read],
      {
        isParallelSafe: (c) => isParallelSafeReadonlyCall(c, tools),
        canonicalKey: (c) => canonicalToolCallKey(c),
      },
      async (c) =>
        store.dispatch(
          callToolById({
            toolCallId: c.toolCallId,
            isAutoApproved: true,
            deferStreamResponse: true,
            waitForApplySettle: c.toolCallId === "edit",
          }) as any,
        ),
      async () => {},
    );

    // Let the edit reach pending apply/review. The read is a follower of
    // a sequential barrier, so it must not execute yet: the file on
    // disk still holds the pre-edit content.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const toolCallsBeforeSettle = request.mock.calls.filter(
      ([type]) => type === "tools/call",
    );
    expect(toolCallsBeforeSettle).toHaveLength(0);

    // Desktop settle writes the file, then emits closed.
    fileContent = "new";
    const applyState = (
      store.getState() as RootState
    ).session.codeBlockApplyStates.states.find(
      (state) => state.toolCallId === "edit",
    );
    expect(applyState).toBeDefined();
    await store.dispatch(
      handleApplyStateUpdate({
        status: "closed",
        streamId: applyState!.streamId,
        filepath: applyState!.filepath,
        toolCallId: "edit",
        txOutcome: "applied",
      } as any) as any,
    );

    await batch;
    const toolCalls = request.mock.calls.filter(
      ([type]) => type === "tools/call",
    );
    expect(toolCalls).toHaveLength(1);
    const state = store.getState() as RootState;
    const readResult = state.session.history
      .flatMap((item) => item.toolCallStates ?? [])
      .find((c) => c.toolCallId === "read");
    expect(readResult?.output?.[0].content).toBe("new");
  });
});

describe("client tool output budgeting", () => {
  it("caps total model view, preserves original, marker is honest", () => {
    const original = `HEAD\n${"middle\n".repeat(4000)}TAIL`;
    const output = budgetClientToolOutput(
      [{ name: "Plan check", description: "", content: original }],
      true,
    )!;
    expect(output[0].content).toBe(original);
    expect(output[0].modelContent!.length).toBeLessThanOrEqual(12_000);
    expect(output[0].modelContent).toContain("HEAD");
    expect(output[0].modelContent).toContain("TAIL");
    expect(output[0].modelContent).toContain("middle omitted");
    expect(output[0].modelContent).toContain("No expand ref exists");
  });

  it("explicit opt-out and short output stay untouched", () => {
    const verbose = [
      { name: "Plan check", description: "", content: "x".repeat(50_000) },
    ];
    expect(budgetClientToolOutput(verbose, false)).toBe(verbose);
    const short = [{ name: "Edit", description: "", content: "ok" }];
    expect(budgetClientToolOutput(short, true)).toBe(short);
    expect(
      budgetModelViewText("x".repeat(20_000), 8_000, 8_000).length,
    ).toBeLessThanOrEqual(8_000);
  });
});

describe("client tool abort", () => {
  it("Stop while a client edit is calling prevents apply from starting", async () => {
    const edit = call(
      "edit",
      "single_find_and_replace",
      {
        filepath: "a.ts",
        old_string: "File contents",
        new_string: "New contents",
      },
      "generated",
    );
    const { store, request } = storeWith([user("edit"), assistant(edit)]);
    let releaseRead!: (value: any) => void;
    const readGate = new Promise<any>((resolve) => {
      releaseRead = resolve;
    });
    request.mockImplementation(async (type: string) => {
      if (type === "readFile") return readGate;
      if (type === "getWorkspaceDirs") {
        return {
          status: "success",
          content: ["file:///Users/user/workspace1"],
        } as any;
      }
      if (type === "fileExists") {
        return { status: "success", content: true } as any;
      }
      return { status: "success", content: undefined } as any;
    });

    const running = store.dispatch(
      callToolById({ toolCallId: "edit", isAutoApproved: true }) as any,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await store.dispatch(cancelStream() as any);
    releaseRead({ status: "success", content: "File contents" });
    await running;

    expect(
      request.mock.calls.filter(([type]) => type === "applyToFile"),
    ).toHaveLength(0);
    const state = store.getState() as RootState;
    const result = state.session.history
      .flatMap((item) => item.toolCallStates ?? [])
      .find((c) => c.toolCallId === "edit");
    expect(result?.status).not.toBe("done");
  });

  it("skip while create_plan is calling prevents late plan mutation", async () => {
    const create = call(
      "create",
      "create_plan",
      {
        title: "Plan",
        objective: "Objective",
        summary: "Summary",
        tasks: [{ title: "Task", description: "Do it" }],
      },
      "generated",
    );
    const { store, request } = storeWith([user("plan"), assistant(create)]);
    let releaseSnapshot!: (value: any) => void;
    const snapshotGate = new Promise<any>((resolve) => {
      releaseSnapshot = resolve;
    });
    request.mockImplementation(async (type: string) => {
      if (type === "plan/snapshot") return snapshotGate;
      return { status: "success", content: undefined } as any;
    });

    const running = store.dispatch(
      callToolById({ toolCallId: "create", isAutoApproved: true }) as any,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await store.dispatch(cancelToolCallThunk({ toolCallId: "create" }) as any);
    releaseSnapshot({
      status: "success",
      content: { snapshot: "a".repeat(40), diff: "", state: "same" },
    });
    await running;

    const state = store.getState() as RootState;
    expect(state.session.plan?.title).not.toBe("Plan");
    const result = state.session.history
      .flatMap((item) => item.toolCallStates ?? [])
      .find((c) => c.toolCallId === "create");
    expect(result?.status).toBe("canceled");
  });
});
