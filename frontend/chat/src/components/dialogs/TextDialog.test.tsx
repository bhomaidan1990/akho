import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import TextDialog from "./index";

describe("TextDialog", () => {
  it("closes on Escape from anywhere and labels the X button", () => {
    const onClose = vi.fn();
    render(
      <TextDialog
        showDialog
        onEnter={() => {}}
        onClose={onClose}
        message={<div>Context X-Ray</div>}
      />,
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Close dialog" }),
    ).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not listen for Escape while hidden", () => {
    const onClose = vi.fn();
    render(
      <TextDialog
        showDialog={false}
        onEnter={() => {}}
        onClose={onClose}
        message={<div>Context X-Ray</div>}
      />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });
});

it("keeps Tab inside, takes its name from the heading and returns focus", () => {
  const view = (open: boolean) => (
    <>
      <button>opener</button>
      <TextDialog
        showDialog={open}
        onEnter={() => {}}
        onClose={() => {}}
        message={
          <div>
            <h2>Add model</h2>
            <button>Save</button>
          </div>
        }
      />
    </>
  );
  const { rerender } = render(view(false));
  screen.getByText("opener").focus();
  rerender(view(true));

  expect(screen.getByRole("dialog", { name: "Add model" })).toHaveFocus();
  screen.getByText("Save").focus();
  fireEvent.keyDown(screen.getByText("Save"), { key: "Tab" });
  expect(screen.getByLabelText("Close dialog")).toHaveFocus();
  fireEvent.keyDown(screen.getByLabelText("Close dialog"), {
    key: "Tab",
    shiftKey: true,
  });
  expect(screen.getByText("Save")).toHaveFocus();

  rerender(view(false));
  expect(screen.getByText("opener")).toHaveFocus();
});
