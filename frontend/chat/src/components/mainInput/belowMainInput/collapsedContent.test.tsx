import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import ToggleDiv from "../../ToggleDiv";
import ThinkingBlockPeek from "./ThinkingBlockPeek";

vi.mock("../../StyledMarkdownPreview", () => ({
  default: () => <a href="#x">hidden link</a>,
}));

it("hides collapsed thinking from focus and assistive technology", () => {
  render(<ThinkingBlockPeek content="secret" index={0} prevItem={null} />);
  expect(screen.getByText("hidden link")).not.toBeVisible();

  fireEvent.click(screen.getByTestId("thinking-block-peek"));
  expect(screen.getByText("hidden link")).toBeVisible();
});

it("toggles with a real button and hides collapsed content", () => {
  render(
    <ToggleDiv title="Context">
      <a href="#x">item</a>
    </ToggleDiv>,
  );
  const header = screen.getByRole("button", { name: "Context" });
  expect(header).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByText("item")).not.toBeVisible();

  fireEvent.click(header);
  expect(header).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("item")).toBeVisible();
});
