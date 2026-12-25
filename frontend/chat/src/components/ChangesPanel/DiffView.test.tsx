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

  it("rejects one change, keeps the other and can undo it", async () => {
    const { review } = await setup();
    fireEvent.click(
      screen.getByRole("button", { name: "Reject change 1 of 2" }),
    );
    await waitFor(() =>
      expect(review).toHaveBeenLastCalledWith({
        txId: "tx-1",
        content: edited.with(2, original[2]).join("\n"),
      }),
    );
    expect(
      await screen.findByRole("group", { name: "Change 1 of 1" }),
    ).toHaveTextContent("const v25 = 1;");

    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await screen.findByRole("group", { name: "Change 2 of 2" });
    expect(review).toHaveBeenLastCalledWith({
      txId: "tx-1",
      content: edit.fileContent,
    });
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("keeps the change when the engine cannot store the review", async () => {
    const { ideMessenger } = await setup();
    vi.spyOn(ideMessenger, "request").mockResolvedValue({
      status: "error",
      error: "Engine is stopped",
      done: true,
    });
    const button = screen.getByRole("button", { name: "Reject change 1 of 2" });
    fireEvent.click(button);
    expect(button).toBeDisabled();
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("folds unchanged code and marks only the changed words", async () => {
    await setup();
    expect(screen.queryByText("v12", { exact: false })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "16 unchanged lines" }));
    expect(screen.getByText("v12", { exact: false })).toBeVisible();
    expect(
      [...document.querySelectorAll("[data-changed]")].map(
        (node) => node.textContent,
      ),
    ).toEqual(["0", "1", "0", "1"]);
  });

  it("offers no change buttons once the edit is settled", async () => {
    const { store } = await setup();
    act(() => {
      store.dispatch(
        updateApplyState({ ...edit, status: "closed", txOutcome: "applied" }),
      );
    });
    expect(screen.getByRole("group", { name: "Change 1 of 2" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Reject/ })).toBeNull();
  });
});
