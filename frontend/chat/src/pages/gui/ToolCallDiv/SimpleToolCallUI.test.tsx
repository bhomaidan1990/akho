import { fireEvent, render, screen } from "@testing-library/react";
import { ToolCallState } from "@continuedev/shared";
import { Provider } from "react-redux";
import { describe, expect, it } from "vitest";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { createMockStore } from "../../../util/test/mockStore";
import { ToolCallDiv } from ".";

const toolCallState: ToolCallState = {
  toolCallId: "call-1",
  toolCall: {
    id: "call-1",
    type: "function",
    function: { name: "take_screenshot", arguments: "{}" },
  },
  status: "done",
  parsedArgs: {},
  output: [
    {
      name: "Screenshot",
      description: "1568x882",
      content: "Screenshot attached.",
      imageUrl: "data:image/jpeg;base64,AAA",
    },
  ],
};

describe("SimpleToolCallUI", () => {
  it("keeps both screens in capture order across two calls and remount", () => {
    const { mockIdeMessenger, ...store } = createMockStore();
    const captures = ["first", "second"].map((id) => ({
      ...toolCallState,
      toolCallId: id,
      toolCall: { ...toolCallState.toolCall, id },
      output: ["primary", "secondary"].map((screen) => ({
        name: `Screenshot: ${screen}`,
        description: "1568x882",
        content: "Screenshot attached.",
        imageUrl: `data:image/svg+xml;base64,${btoa(
          `<svg xmlns="http://www.w3.org/2000/svg"><text y="20">${id}-${screen}</text></svg>`,
        )}`,
      })),
    }));
    const transcript = (
      <Provider store={store}>
        <IdeMessengerContext.Provider value={mockIdeMessenger}>
          {captures.map((call, index) => (
            <ToolCallDiv
              key={call.toolCallId}
              toolCallStates={[call]}
              historyIndex={index + 1}
            />
          ))}
        </IdeMessengerContext.Provider>
      </Provider>
    );
    const checkPreviews = () => {
      const previews = screen.getAllByRole("img");
      expect(previews).toHaveLength(4);
      captures
        .flatMap((call) => call.output)
        .forEach((item, index) => {
          expect(previews[index]).toBeVisible();
          expect(previews[index]).toHaveAccessibleName(item.name);
          expect(previews[index]).toHaveAttribute("src", item.imageUrl);
        });
    };
    const { unmount } = render(transcript);
    checkPreviews();
    unmount();
    render(transcript);
    checkPreviews();
  });

  it("shows a restored screenshot before tool definitions load and toggles the preview", () => {
    const { mockIdeMessenger, ...store } = createMockStore();
    const card = (state: ToolCallState) => (
      <Provider store={store}>
        <IdeMessengerContext.Provider value={mockIdeMessenger}>
          <ToolCallDiv toolCallStates={[state]} historyIndex={1} />
        </IdeMessengerContext.Provider>
      </Provider>
    );
    const { rerender } = render(card(toolCallState));
    const preview = screen.getByAltText("Screenshot");
    expect(preview).toBeVisible();
    expect(preview).toHaveAttribute("src", "data:image/jpeg;base64,AAA");
    const toggle = screen.getByRole("button", { name: /took a screenshot/i });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(preview).not.toBeVisible();
    fireEvent.click(toggle);
    expect(preview).toBeVisible();
    rerender(card({ ...toolCallState, status: "canceled" }));
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });
});

describe("recoverable tool error", () => {
  it("renders calm summary with details collapsed, no red alarm text visible", () => {
    const { mockIdeMessenger, ...store } = createMockStore();
    const state: ToolCallState = {
      toolCallId: "call-err",
      toolCall: {
        id: "call-err",
        type: "function",
        function: { name: "read_file", arguments: "{}" },
      },
      status: "errored",
      parsedArgs: { filepath: "backend/tools/implementations/readFile.ts" },
      output: [
        {
          name: "Tool Call Error",
          description: "error",
          content:
            "read_file failed with the message: File is too large (23049 tokens vs 16384 token limit). Try another approach",
        },
      ],
    };
    render(
      <Provider store={store}>
        <IdeMessengerContext.Provider value={mockIdeMessenger}>
          <ToolCallDiv toolCallStates={[state]} historyIndex={1} />
        </IdeMessengerContext.Provider>
      </Provider>,
    );
    const details = screen.getByTestId("tool-call-error");
    expect(details.tagName).toBe("DETAILS");
    expect(details).not.toHaveAttribute("open");
    expect(
      screen.getByText(/File too large to read whole, reading in parts/),
    ).toBeInTheDocument();
  });
});
