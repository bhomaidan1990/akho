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

it("temporary formatter probe", async () => {
  const root = new URL("../../../../../", import.meta.url);
  const nodeFs = (await new Function("return import('node:fs/promises')")()) as {
    readFile: (path: URL, encoding: string) => Promise<string>;
  };
  const files = [
    "frontend/chat/src/components/ChangesPanel/ChangesPanel.navigator.test.tsx",
    "frontend/editor/review.test.ts",
    "frontend/editor/workbench.ts",
  ];

  for (const relativePath of files) {
    const filepath = new URL(relativePath, root);
    const source = await nodeFs.readFile(filepath, "utf8");
    const options = await prettier.resolveConfig(filepath.pathname);
    const formatted = await prettier.format(source, {
      ...options,
      filepath: filepath.pathname,
    });
    if (source === formatted) continue;

    const before = source.split("\n");
    const after = formatted.split("\n");
    const hunks: string[] = [];
    let left = 0;
    let right = 0;
    while (left < before.length || right < after.length) {
      if (before[left] === after[right]) {
        left++;
        right++;
        continue;
      }

      let best: { left: number; right: number; score: number } | undefined;
      for (let a = 0; a <= 12 && left + a < before.length; a++) {
        for (let b = 0; b <= 12 && right + b < after.length; b++) {
          if (before[left + a] !== after[right + b]) continue;
          const score = a + b;
          if (!best || score < best.score) best = { left: a, right: b, score };
        }
      }
      const leftCount = best?.left ?? Math.min(8, before.length - left);
      const rightCount = best?.right ?? Math.min(8, after.length - right);
      hunks.push(
        [
          "BEFORE:",
          ...before.slice(left, left + leftCount).map((line) => `-${line}`),
          "AFTER:",
          ...after.slice(right, right + rightCount).map((line) => `+${line}`),
        ].join("\n"),
      );
      left += leftCount;
      right += rightCount;
      if (!best) break;
    }
    console.info("[PRETTIER_DEBUG]", relativePath, hunks.join("\n---\n"));
  }
});
