import * as prettier from "prettier";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { updateApplyState } from "../../redux/slices/sessionSlice";
import { renderWithProviders } from "../../util/test/render";
import { ChangesPanel } from "./ChangesPanel";

const original = Array.from(
  { length: 30 },
  (_, index) => `const v${index} = 0;`,
);
const edited = original.map((line, index) =>
  index === 2 || index === 25 ? line.replace("0", "1") : line,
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
  act(() => {
    view.store.dispatch(updateApplyState(edit));
  });
  return view;
}

describe("ChangesPanel navigator", () => {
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

  it(
    "keeps same-file transactions independently selectable and settleable",
    async () => {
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

      expect(post).toHaveBeenCalledWith(
        "rejectDiff",
        expect.objectContaining({ txId: "tx-1" }),
      );
      expect(post).not.toHaveBeenCalledWith(
        "rejectDiff",
        expect.objectContaining({ txId: "tx-2" }),
      );
    },
  );

  it(
    "keeps applying files visible and opens them without a review transaction",
    async () => {
      const { store, ideMessenger } = await setup();
      const post = vi.spyOn(ideMessenger, "post");
      act(() => {
        store.dispatch(
          updateApplyState({
            streamId: "streaming",
            filepath: "file:///w/b.ts",
            status: "streaming",
          }),
        );
      });

      expect(screen.getByRole("tab", { name: /b.ts/ })).toBeVisible();
      fireEvent.click(screen.getByRole("tab", { name: /b.ts/ }));
      fireEvent.click(
        screen.getByRole("button", { name: "Open b.ts in editor" }),
      );
      expect(post).toHaveBeenCalledWith("showFile", {
        filepath: "file:///w/b.ts",
        txId: undefined,
      });
      expect(
        screen.getByRole("button", { name: "Open review tx-1 in editor" }),
      ).toBeVisible();
    },
  );

  it(
    "uses Changes as a navigator, not a second full diff",
    async () => {
      await setup();

      expect(screen.getByTestId("changes-panel")).toBeVisible();
      expect(screen.getByText("a.ts")).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Open review tx-1 in editor" }),
      ).toBeVisible();
      expect(
        screen.queryByRole("group", { name: "Change 1 of 2" }),
      ).toBeNull();
    },
  );
});
