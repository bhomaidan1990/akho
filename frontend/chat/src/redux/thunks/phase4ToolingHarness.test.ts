import { ToolCallState } from "@continuedev/shared";
import { serializeTool } from "@continuedev/shared/tools";
import {
  callMcpToolTool,
  lsTool,
  readFileTool,
} from "@continuedev/shared/tools/definitions";
import { describe, expect, it, vi } from "vitest";

import { createMockStore, getEmptyRootState } from "../../util/test/mockStore";
import { ChatHistoryItemWithMessageId } from "../slices/sessionSlice";
import { RootState } from "../store";
import {
  callToolById,
  canonicalToolCallKey,
  isParallelSafeReadonlyCall,
  isProvenReadonlyCall,
} from "./callToolById";
import { cancelStream } from "./cancelStream";
import { runToolCallsInOrder } from "./toolCallScheduling";

/**
 * Phase 4 tooling live-validation harness, deterministic layer.
 * Scenarios a, b, c, f from docs/quality/PHASE4_TOOLING_LIVE_CHECKLIST.md.
 * The manual GUI procedure in that document is the live layer; these
 * tests prove the same contracts with mock MCP and core responses.
 */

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
          serializeTool(readFileTool),
          serializeTool(callMcpToolTool),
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

describe("phase4 harness", () => {
  it("a: identical proven read-only call returns previous budgeted result, no second execution", async () => {
    const verbose = `HEAD\n${"line\n".repeat(4000)}TAIL`;
    const earlier: ToolCallState = {
      ...call("a", "ls", { dirPath: "." }),
      output: [{ name: "Result", description: "", content: verbose }],
    };
    const next = call("next", "ls", { dirPath: "." }, "generated");
    const { store, request } = storeWith([
      user("list twice"),
      assistant(earlier),
      assistant(next),
    ]);

    await store.dispatch(
      callToolById({ toolCallId: "next", isAutoApproved: true }) as any,
    );

    expect(
      request.mock.calls.filter(([type]) => type === "tools/call"),
    ).toHaveLength(0);
    const state = store.getState() as RootState;
    const result = state.session.history
      .flatMap((item) => item.toolCallStates ?? [])
      .find((c) => c.toolCallId === "next");
    const returned = result!.output!.map((item) => item.content).join("\n");
    expect(returned).toContain("not run again");
    expect(returned).toContain("HEAD");
    expect(returned.length).toBeLessThanOrEqual(12_500);
  });

  it("b: repeated side-effecting MCP call executes through normal path, never silent replay", async () => {
    const args = {
      server_id: "inventory",
      tool_name: "create_item",
      arguments: { name: "widget" },
    };
    const earlier: ToolCallState = {
      ...call("a", "call_mcp_tool", args),
      output: [{ name: "Result", description: "", content: "created" }],
    };
    const next = call("next", "call_mcp_tool", args, "generated");
    const tools = [mcpTool("create_item", false)];
    expect(isProvenReadonlyCall(next, tools as any)).toBe(false);
    const { store, request } = storeWith(
      [user("create again"), assistant(earlier), assistant(next)],
      tools,
    );
    request.mockResolvedValue({
      status: "error",
      error: "approval path reached",
    } as any);

    await store.dispatch(
      callToolById({ toolCallId: "next", isAutoApproved: true }) as any,
    );

    expect(
      request.mock.calls.filter(([type]) => type === "tools/call"),
    ).toHaveLength(1);
  });

  it("c: mixed batch parallelizes reads cap 4, side effect is barrier, settles in call order", async () => {
    const tools = [serializeTool(lsTool), serializeTool(readFileTool)];
    const batch = [
      call("r1", "ls", { dirPath: "a" }, "generated"),
      call("r2", "read_file", { filepath: "a.ts" }, "generated"),
      call("r3", "ls", { dirPath: "b" }, "generated"),
      call("w", "single_find_and_replace", { filepath: "a.ts" }, "generated"),
      call("r4", "ls", { dirPath: "c" }, "generated"),
    ];
    const started: string[] = [];
    const settled: string[] = [];
    const gates = new Map<string, () => void>();
    const running = runToolCallsInOrder(
      batch,
      {
        isParallelSafe: (c) => isParallelSafeReadonlyCall(c, tools as any),
        canonicalKey: (c) => canonicalToolCallKey(c),
      },
      async (c) => {
        started.push(c.toolCallId);
        await new Promise<void>((resolve) => {
          gates.set(c.toolCallId, resolve);
        });
        return c.toolCallId;
      },
      async (c) => {
        settled.push(c.toolCallId);
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toEqual(["r1", "r2", "r3"]);
    gates.get("r2")!();
    gates.get("r1")!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toEqual(["r1", "r2", "r3"]);
    gates.get("r3")!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toEqual(["r1", "r2", "r3", "w"]);
    gates.get("w")!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toEqual(["r1", "r2", "r3", "w", "r4"]);
    gates.get("r4")!();
    await running;
    expect(settled).toEqual(["r1", "r2", "r3", "w", "r4"]);
  });

  it("f: Stop sends tools/abort for the exact in-flight core call", async () => {
    const running = call(
      "core-1",
      "run_terminal_command",
      { command: "sleep 10" },
      "calling",
    );
    const { store, request } = storeWith([user("run"), assistant(running)]);
    request.mockResolvedValue({
      status: "success",
      content: { aborted: true },
    } as any);

    await store.dispatch(cancelStream() as any);

    expect(request).toHaveBeenCalledWith("tools/abort", {
      toolCallId: "core-1",
    });
  });
});
