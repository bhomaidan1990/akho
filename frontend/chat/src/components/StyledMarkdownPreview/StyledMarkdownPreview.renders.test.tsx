import { act } from "@testing-library/react";
import { Profiler } from "react";
import { expect, it, vi } from "vitest";
import StyledMarkdownPreview from ".";
import { newSession, streamUpdate } from "../../redux/slices/sessionSlice";
import { renderWithProviders } from "../../util/test/render";

it("does not re-render when a later message streams", async () => {
  const onRender = vi.fn();
  const { store } = await renderWithProviders(
    <Profiler id="markdown" onRender={onRender}>
      <StyledMarkdownPreview source="old answer" itemIndex={0} />
    </Profiler>,
  );
  await act(async () => {
    store.dispatch(
      newSession({
        sessionId: "s",
        title: "t",
        workspaceDirectory: "",
        history: [
          {
            message: { role: "assistant", content: "old answer" },
            contextItems: [],
          },
          {
            message: { role: "assistant", content: "new" },
            contextItems: [],
          },
        ],
      }),
    );
  });
  onRender.mockClear();

  await act(async () => {
    store.dispatch(streamUpdate([{ role: "assistant", content: " more" }]));
  });

  expect(onRender).not.toHaveBeenCalled();
});
