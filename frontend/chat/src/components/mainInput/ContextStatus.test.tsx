import { render, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { describe, expect, it } from "vitest";
import { createMockStore, getEmptyRootState } from "../../util/test/mockStore";
import ContextStatus from "./ContextStatus";

function setup(
  provider: string,
  breakdown: Partial<{
    totalTokens: number;
    demandTokens: number;
    outputReserve: number;
    contextLength: number;
    contextLengthSource: "loaded";
    trainedContextLength: number;
  }>,
) {
  const empty = getEmptyRootState();
  const { mockIdeMessenger: _messenger, ...store } = createMockStore({
    config: {
      ...empty.config,
      config: {
        ...empty.config.config,
        selectedModelByRole: {
          ...empty.config.config.selectedModelByRole,
          chat: { model: "lfm3-vl:latest", provider, title: "lfm3" } as any,
        },
      },
    },
    session: {
      ...empty.session,
      contextPercentage: 0.25,
      contextBreakdown: {
        totalTokens: 0,
        availableTokens: 0,
        contextPercentage: 0.25,
        prunedTokens: 0,
        summarizedToolOutputs: 0,
        categories: {} as any,
        ...breakdown,
      },
    },
  });
  render(
    <Provider store={store}>
      <ContextStatus showLabel />
    </Provider>,
  );
}

describe("ContextStatus capacity label", () => {
  it("shows required tokens against the Ollama window", () => {
    setup("ollama", {
      totalTokens: 6112,
      demandTokens: 6112,
      outputReserve: 1750,
      contextLength: 32768,
      contextLengthSource: "loaded",
      trainedContextLength: 262144,
    });
    const label = screen.getByTestId("context-capacity");
    expect(label).toHaveTextContent("7.9K / 32.8K loaded ctx");
    expect(label.getAttribute("title")).toBe(
      "Current session only: required ctx 7,862 / Ollama loaded ctx 32,768 (trained max 262,144)",
    );
    expect(label.className).not.toContain("text-error");
  });

  it("counts pruned history as required and flags a window that is too small", () => {
    setup("openai", {
      totalTokens: 6000,
      demandTokens: 9000,
      outputReserve: 2048,
      contextLength: 8192,
    });
    const label = screen.getByTestId("context-capacity");
    expect(label.getAttribute("title")).toBe(
      "Current session only: required ctx 11,048 / model ctx 8,192",
    );
    expect(label.className).toContain("text-error");
  });

  it("falls back to the percentage when the window is unknown", () => {
    setup("ollama", { totalTokens: 500 });
    expect(screen.queryByTestId("context-capacity")).toBeNull();
    expect(screen.getByText("25% context")).toBeInTheDocument();
  });
});
