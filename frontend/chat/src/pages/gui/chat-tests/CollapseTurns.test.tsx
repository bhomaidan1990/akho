import { act, fireEvent, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import {
  newSession,
  setActive,
  setInactive,
} from "../../../redux/slices/sessionSlice";
import { renderWithProviders } from "../../../util/test/render";
import { Chat } from "../Chat";

const item = (id: string, role: "user" | "assistant", content: string) => ({
  message: { id, role, content },
  contextItems: [],
});

test("collapses every reply and keeps a running turn open", async () => {
  vi.stubGlobal("isDesktopShell", true);
  const { store } = await renderWithProviders(<Chat />);
  await act(async () => {
    store.dispatch(
      newSession({
        sessionId: "s",
        title: "t",
        workspaceDirectory: "",
        history: [
          item("u1", "user", "first"),
          item("a1", "assistant", "old answer."),
          item("u2", "user", "second"),
          item("a2", "assistant", "new answer."),
        ],
      }),
    );
  });
  const isHidden = (text: string) =>
    !!screen.getByText(text).closest("[hidden]");

  fireEvent.click(screen.getByRole("button", { name: "Collapse all turns" }));
  expect(isHidden("old answer.")).toBe(true);
  expect(isHidden("new answer.")).toBe(true);
  for (const bubble of screen.getAllByTestId("user-bubble")) {
    expect(bubble.closest("[hidden]")).toBeNull();
  }

  act(() => {
    store.dispatch(setActive());
  });
  expect(isHidden("new answer.")).toBe(false);
  act(() => {
    store.dispatch(setInactive());
  });

  fireEvent.click(screen.getByRole("button", { name: "Expand all turns" }));
  expect(isHidden("old answer.")).toBe(false);
  vi.unstubAllGlobals();
});

test("folds attachments in the pinned prompt until asked", async () => {
  vi.stubGlobal("isDesktopShell", true);
  const { store } = await renderWithProviders(<Chat />);
  await act(async () => {
    store.dispatch(
      newSession({
        sessionId: "s",
        title: "t",
        workspaceDirectory: "",
        history: [
          {
            ...item("u1", "user", "look"),
            editorState: {
              type: "doc",
              content: [
                { type: "image", attrs: { src: "data:image/png;base64,AA" } },
              ],
            },
          },
        ],
      }),
    );
  });
  const bubble = screen.getByTestId("user-bubble");
  expect(bubble).toHaveAttribute("data-folded", "true");
  fireEvent.click(screen.getByRole("button", { name: /1 attachment/ }));
  expect(bubble).toHaveAttribute("data-folded", "false");
  vi.unstubAllGlobals();
});
