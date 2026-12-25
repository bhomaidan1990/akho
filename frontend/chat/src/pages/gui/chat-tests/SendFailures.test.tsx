import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import {
  newSession,
  updateApplyState,
} from "../../../redux/slices/sessionSlice";
import { setShowDialog } from "../../../redux/slices/uiSlice";
import { addAndSelectMockLlm } from "../../../util/test/config";
import { renderWithProviders } from "../../../util/test/render";
import { getMainEditor } from "../../../util/test/utils";
import { Chat } from "../Chat";

async function typeAndSend(text: string) {
  const editor = await getMainEditor();
  await act(async () => {
    editor.commands.insertContent(text);
  });
  await act(async () => {
    screen.getByTestId("submit-input-button").click();
  });
  return editor;
}

const toasts = (post: { mock: { calls: unknown[][] } }) =>
  post.mock.calls
    .filter(([type]) => type === "showToast")
    .map(([, data]) => (data as string[])[1]);

test("can cancel a prompt that waits for a model", async () => {
  const { store, ideMessenger } = await renderWithProviders(<Chat />);

  const editor = await typeAndSend("keep me");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await act(async () => addAndSelectMockLlm(store, ideMessenger));

  expect(editor.getText()).toBe("keep me");
  expect(store.getState().session.history).toEqual([]);
});

test("drops a waiting prompt when the chat changes", async () => {
  const { store, ideMessenger } = await renderWithProviders(<Chat />);

  await typeAndSend("old chat");
  act(() => {
    store.dispatch(newSession());
  });
  await act(async () => addAndSelectMockLlm(store, ideMessenger));

  expect(store.getState().session.history).toEqual([]);
});

test("says why pending file changes block sending", async () => {
  vi.stubGlobal("isDesktopShell", true);
  const { store, ideMessenger } = await renderWithProviders(<Chat />);
  act(() => addAndSelectMockLlm(store, ideMessenger));
  const post = vi.spyOn(ideMessenger, "post");
  act(() => {
    store.dispatch(
      updateApplyState({ streamId: "a", status: "done", filepath: "/w/a.py" }),
    );
  });

  const editor = await typeAndSend("wait");

  expect(toasts(post)).toEqual([expect.stringContaining("Accept or reject")]);
  expect(editor.getText()).toBe("wait");
  vi.unstubAllGlobals();
});

test("does not queue a prompt behind an open dialog", async () => {
  const { store, ideMessenger } = await renderWithProviders(<Chat />);
  act(() => addAndSelectMockLlm(store, ideMessenger));
  const post = vi.spyOn(ideMessenger, "post");
  act(() => {
    store.dispatch(setShowDialog(true));
  });

  const editor = await typeAndSend("not yet");
  act(() => {
    store.dispatch(setShowDialog(false));
  });

  expect(toasts(post)).toEqual([expect.stringContaining("Close")]);
  expect(editor.getText()).toBe("not yet");
  expect(store.getState().session.history).toEqual([]);
});

test("reports a failed save once and keeps the chat on New", async () => {
  vi.stubGlobal("isDesktopShell", true);
  const { store, ideMessenger } = await renderWithProviders(<Chat />);
  ideMessenger.responseHandlers["history/save"] = async () => {
    throw new Error("disk full");
  };
  const post = vi.spyOn(ideMessenger, "post");

  act(() => {
    store.dispatch(
      newSession({
        sessionId: "s",
        title: "S",
        workspaceDirectory: "/w",
        history: [
          {
            message: { role: "user", content: "hi" },
            contextItems: [],
          },
        ],
      }),
    );
  });
  await waitFor(() => expect(toasts(post).join()).toContain("not saved"), {
    timeout: 4000,
  });

  await act(async () => {
    fireEvent.click(screen.getByTestId("chat-header-new"));
  });

  expect(store.getState().session.id).toBe("s");
  vi.unstubAllGlobals();
});
