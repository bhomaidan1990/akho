import { screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { renderWithProviders } from "../../util/test/render";
import StepContainer from "./StepContainer";

vi.mock("../StyledMarkdownPreview", () => ({
  default: ({ source }: { source: string }) => <div>{source}</div>,
}));
vi.mock("../mainInput/belowMainInput/ThinkingBlockPeek", () => ({
  default: ({ content }: { content: string }) => <div>{content}</div>,
}));

it("never renders a leaked tool marker in text or reasoning", async () => {
  await renderWithProviders(
    <StepContainer
      index={0}
      isLast={false}
      item={{
        message: {
          role: "assistant",
          content: "Done.[TOOL_CALLS]tool] banana",
        },
        contextItems: [],
        reasoning: {
          text: "Thinking.[TOOL_CALLS]tool]",
          active: false,
          startAt: 1,
        },
      }}
    />,
  );
  expect(screen.getByText("Done. banana")).toBeInTheDocument();
  expect(screen.getByText("Thinking.")).toBeInTheDocument();
  expect(document.body.textContent).not.toContain("[TOOL_CALLS]");
  expect(document.body.textContent).not.toContain("tool]");
});
