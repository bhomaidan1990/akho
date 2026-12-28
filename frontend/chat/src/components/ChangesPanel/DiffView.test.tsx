import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { updateApplyState } from "../../redux/slices/sessionSlice";
import { renderWithProviders } from "../../util/test/render";
import { ChangesPanel } from "./ChangesPanel";

const original = Array.from({ length: 30 }, (_, i) => `const v${i} = 0;`);
const edited = original.map((line, i) =>
  i === 2 || i === 25 ? line.replace("0", "1") : line,
);
const edit = {
  streamId: "one",
  txId: "tx-1",
  filepath: "file:///w/a.ts",
  status: "done" as const,
  originalFileContent: original.join("\n"),
  fileContent: edited.join("\n"),
};

async function setup() {
  const view = await renderWithProviders(<ChangesPanel variant="aside" />);
  const review = vi.fn(async ({ content }: { content: string }) => {
    view.store.dispatch(
      updateApplyState({ streamId: "one", txId: "tx-1", fileContent: content }),
    );
  });
  view.ideMessenger.responseHandlers["editTx/review"] = review;
  act(() => {
    view.store.dispatch(updateApplyState(edit));
  });
  return { ...view, review };
}

describe("DiffView", () => {
  beforeEach(() => {
    vi.stubGlobal("isDesktopShell", true);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("opens the selected transaction in the editor", async () => {
    const { ideMessenger } = await setup();
    const post = vi.spyOn(ideMessenger, "post");

    fireEvent.click(
      screen.getByRole("button", { name: "Open review tx-1 in editor" }),
    );

    expect(post).toHaveBeenCalledWith("showFile", {
      filepath: edit.filepath,
      txId: "tx-1",
    });
  });

  it("keeps same-file transactions independently selectable and settleable", async () => {
    const { store, ideMessenger } = await setup();
    const post = vi.spyOn(ideMessenger, "post");
    act(() => {
      store.dispatch(
        updateApplyState({
          ...edit,
          streamId: "two",
          txId: "tx-2",
        }),
      );
    });

    expect(
      screen.getByRole("button", { name: "Open review tx-1 in editor" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Open review tx-2 in editor" }),
    ).toBeVisible();

    fireEvent.click(
      screen.getByTestId("changes-panel-transaction-tx-1-reject-button"),
    );

    expect(post).toHaveBeenCalledWith("rejectDiff", expect.objectContaining({ txId: "tx-1" }));
    expect(post).not.toHaveBeenCalledWith("rejectDiff", expect.objectContaining({ txId: "tx-2" }));
  });

  it("uses the Changes panel as a navigator instead of rendering a duplicate full diff", async () => {
    await setup();

    expect(screen.getByTestId("changes-panel")).toBeVisible();
    expect(screen.getByText("file.ts")).toBeVisible();
    expect(screen.getByRole("button", { name: "Open review tx-1 in editor" })).toBeVisible();
    expect(screen.queryByRole("group", { name: "Change 1 of 2" })).toBeNull();
  });

