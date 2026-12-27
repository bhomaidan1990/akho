import { act, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { setActive, setComposerDraft } from "../redux/slices/sessionSlice";
import { STOP_REQUEST_EVENT } from "../util/followUpQueue";
import { renderWithProviders } from "../util/test/render";
import { AgentActivityBar } from "./AgentActivityBar";
import InputToolbar from "./mainInput/InputToolbar";

const draft = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [{ type: "text", text: "also update the tests" }],
    },
  ],
};

async function renderToolbar(queuedCount = 0) {
  const onEnter = vi.fn();
  const rendered = await renderWithProviders(
    <InputToolbar
      isMainInput
      activeKey={null}
      onEnter={onEnter}
      queuedCount={queuedCount}
    />,
  );
  return { ...rendered, onEnter };
}

describe("composer submit, queue and stop", () => {
  it("idle with empty draft keeps a disabled Send button present", async () => {
    await renderToolbar();
    const submit = screen.getByTestId("submit-input-button");
    expect(submit.textContent).toContain("Send");
    expect(submit.getAttribute("data-mode")).toBe("send");
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId("stop-input-button")).toBeNull();
  });

  it("idle with draft enables Send and submits on click", async () => {
    const { store, onEnter } = await renderToolbar();
    act(() => {
      store.dispatch(setComposerDraft(draft));
    });
    const submit = screen.getByTestId("submit-input-button");
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(submit);
    expect(onEnter).toHaveBeenCalledTimes(1);
  });

  it("running with empty draft shows disabled Queue, no Stop in composer", async () => {
    const { store } = await renderToolbar();
    act(() => {
      store.dispatch(setActive());
    });
    const submit = screen.getByTestId("submit-input-button");
    expect(submit.textContent).toContain("Queue");
    expect(submit.getAttribute("data-mode")).toBe("queue");
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId("stop-input-button")).toBeNull();
    expect(screen.queryByTestId("queue-count-badge")).toBeNull();
  });

  it("running with draft queues and shows centered count badge", async () => {
    const { store, onEnter } = await renderToolbar(2);
    act(() => {
      store.dispatch(setActive());
      store.dispatch(setComposerDraft(draft));
    });
    const submit = screen.getByTestId("submit-input-button");
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    const badge = screen.getByTestId("queue-count-badge");
    expect(badge.textContent).toBe("2");
    // Digit centering: flex both axes with line-height 1.
    expect(badge.className).toContain("items-center");
    expect(badge.className).toContain("justify-center");
    expect(badge.className).toContain("leading-none");
    fireEvent.click(submit);
    expect(onEnter).toHaveBeenCalledTimes(1);
  });

  it("Stop lives in the activity strip above the composer", async () => {
    const onStop = vi.fn();
    window.addEventListener(STOP_REQUEST_EVENT, onStop);
    try {
      const { store } = await renderWithProviders(
        <AgentActivityBar waitingForModel={false} />,
      );
      // Idle: reserved row, no Stop, composer does not shift.
      expect(screen.queryByTestId("stop-input-button")).toBeNull();
      act(() => {
        store.dispatch(setActive());
      });
      const stop = await screen.findByTestId("stop-input-button");
      expect(stop.textContent).toContain("Stop");
      expect(screen.getByTestId("agent-activity-bar")).toBeTruthy();
      fireEvent.click(stop);
      expect(onStop).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(STOP_REQUEST_EVENT, onStop);
    }
  });
});
