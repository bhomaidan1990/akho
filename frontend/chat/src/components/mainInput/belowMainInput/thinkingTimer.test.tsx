import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderWithProviders } from "../../../util/test/render";
import ThinkingBlockPeek from "./ThinkingBlockPeek";

vi.mock("../../StyledMarkdownPreview", () => ({ default: () => null }));

afterEach(() => {
  vi.useRealTimers();
});

it("counts up while thinking and can copy the text so far", async () => {
  const { container } = await renderWithProviders(
    <ThinkingBlockPeek
      content="step one"
      index={0}
      prevItem={null}
      inProgress
    />,
  );
  expect(container.textContent).toContain("Thinking");

  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  fireEvent.click(screen.getByTestId("thinking-block-peek"));
  expect(screen.getByTestId("thinking-copy")).toBeInTheDocument();
});

it("shows the seconds spent so far", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  await renderWithProviders(
    <ThinkingBlockPeek content="x" index={0} prevItem={null} inProgress />,
  );

  act(() => {
    vi.advanceTimersByTime(3000);
  });

  expect(screen.getByTestId("thinking-block-peek").textContent).toContain("3s");
});
