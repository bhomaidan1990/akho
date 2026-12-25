import { waitFor } from "@testing-library/dom";
import { act } from "@testing-library/react";
import { ChatMessage } from "@continuedev/shared";
import { serializeTool } from "@continuedev/shared/tools";
import {
  createNewFileTool,
  readFileTool,
} from "@continuedev/shared/tools/definitions";
import { renderWithProviders } from "../../../util/test/render";
import { sendInputWithMockedResponse } from "../../../util/test/utils";
import { Chat } from "../Chat";
import { updateConfig } from "../../../redux/slices/configSlice";
import { setPermissionMode } from "../../../redux/slices/uiSlice";

describe("Parallel Tool Calls - Streaming", () => {
  test("should handle streaming deltas for multiple tool calls", async () => {
    const { ideMessenger, store } = await renderWithProviders(<Chat />);

    // These tests assert on pending (unapproved) tool calls. The default
    // permission mode is now "smart", which auto-approves read tools and
    // would execute them (and re-stream the mock response in a loop), so
    // pin manual mode where every tool asks first.
    store.dispatch(setPermissionMode("manual"));

    // Mock required responses
    ideMessenger.responses["tools/evaluatePolicy"] = {
      policy: "allowedWithPermission",
    };
    ideMessenger.responses["context/getSymbolsForFiles"] = {};

    // Setup mock model with direct Redux dispatch
    const currentConfig = store.getState().config.config;
    store.dispatch(
      updateConfig({
        ...currentConfig,
        // Tool calls for tools absent from config are denied as unknown
        // and the mock response re-streams in a loop; register the real
        // built-in definitions the mock response calls.
        tools: [serializeTool(readFileTool), serializeTool(createNewFileTool)],
        selectedModelByRole: {
          ...currentConfig.selectedModelByRole,
          chat: {
            model: "mock",
            provider: "mock",
            title: "Mock LLM",
            underlyingProviderName: "mock",
          },
        },
        modelsByRole: {
          ...currentConfig.modelsByRole,
          chat: [
            ...(currentConfig.modelsByRole.chat || []),
            {
              model: "mock",
              provider: "mock",
              title: "Mock LLM",
              underlyingProviderName: "mock",
            },
          ],
        },
      }),
    );

    // Simulate streaming behavior with deltas
    const STREAMING_RESPONSE: ChatMessage[] = [
      {
        role: "assistant",
        content: "I'll call both tools in parallel.",
      },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tool-call-1",
            type: "function",
            function: {
              name: "read_file",
              arguments: "",
            },
          },
        ],
      },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tool-call-1",
            type: "function",
            function: {
              name: "read_file",
              arguments: '{"filepath": "test.js"}',
            },
          },
        ],
      },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tool-call-2",
            type: "function",
            function: {
              name: "create_new_file",
              arguments: '{"filepath": "output.js", "contents": "test"}',
            },
          },
        ],
      },
    ];

    await sendInputWithMockedResponse(
      ideMessenger,
      "Use both tools with streaming",
      STREAMING_RESPONSE,
    );

    // Wait until streaming produced both tool calls instead of
    // sleeping a fixed 500ms (flake source on loaded machines).
    await waitFor(() => {
      const assistant = store
        .getState()
        .session.history.filter((item) => item.message.role === "assistant");
      expect(assistant).toHaveLength(1);
      expect(assistant[0].toolCallStates).toHaveLength(2);
    });

    const state = store.getState();
    const history = state.session.history;

    // Should have only one assistant message after streaming
    const assistantMessages = history.filter(
      (item) => item.message.role === "assistant",
    );
    expect(assistantMessages).toHaveLength(1);

    const assistantMessage = assistantMessages[0];

    // Should preserve original content
    expect(assistantMessage.message.content).toContain(
      "I'll call both tools in parallel",
    );

    // Should have both tool calls after streaming completes
    expect(assistantMessage.toolCallStates).toHaveLength(2);

    // Verify tool calls are properly constructed
    const toolCallIds = assistantMessage.toolCallStates!.map(
      (tc) => tc.toolCallId,
    );
    expect(toolCallIds).toContain("tool-call-1");
    expect(toolCallIds).toContain("tool-call-2");
    // 15s, matching EditToolScenarios: a full Chat render plus the
    // lazy TipTap editor mount alone exceeds the 5s default on a
    // loaded machine; the assertions themselves are condition-based
    // (waitFor above), so this bounds setup, not correctness.
  }, 15_000);
});
