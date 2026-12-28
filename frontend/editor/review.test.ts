import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import * as prettier from "prettier";
import {
  changeAt,
  closeAllReviewTabs as closeAllReviewTabState,
  closeReviewTab as closeReviewTabState,
  hideReview,
  openReviewTab,
  reconcileReview,
  rejectChange,
  removeReview,
  saveTab,
  selectReview,
  sessionReviews,
  type Tab,
  visibleReview,
} from "./review.ts";

const first = {
  filepath: "a.ts",
  streamId: "first",
  txId: "one",
  status: "done",
};
const second = { ...first, streamId: "second", txId: "two" };

test("New chat hides the previous diff and only its owner can reopen a replay", () => {
  const edit = { ...first, sessionId: "original" };
  const empty = { sessionId: "original", txIds: [] };
  const original = { ...empty, txIds: [edit.txId] };
  const other = { sessionId: "other", txIds: [] };
  const visible = visibleReview([edit], empty, original, undefined);
  assert.equal(visible, undefined);
  assert.equal(selectReview(sessionReviews([edit], original), edit.txId), edit);
  assert.equal(visibleReview([edit], original, other, visible), undefined);
  assert.deepEqual(sessionReviews([edit], other), []);
  const replay = { ...edit, restored: true };
  assert.deepEqual(
    sessionReviews([replay], { ...original, sessionId: "other" }),
    [],
  );
  assert.equal(visibleReview([replay], empty, original, undefined), undefined);
  assert.equal(
    selectReview(sessionReviews([replay], original), edit.txId),
    replay,
  );
});

test(
  "a newly pending transaction is not selected until the user opens it",
  () => {
    const edit = { ...first, sessionId: "original" };
    const scope = { sessionId: "original", txIds: [edit.txId] };
    assert.equal(visibleReview([edit], scope, scope, undefined), undefined);
    assert.equal(selectReview(sessionReviews([edit], scope), edit.txId), edit);
  },
);

test("settling one transaction preserves the other", () => {
  const queue = [first, second];
  const visible = selectReview(queue, first.txId);
  assert.deepEqual(
    removeReview(queue, { ...first, status: "closed" }, visible),
    { visible: undefined },
  );
  assert.deepEqual(queue, [second]);
});

test(
  "closing, hiding, and closing all review tabs preserve pending transactions",
  () => {
    const queue = [first, second];
    const firstTab = openReviewTab({ txIds: [] }, first.txId);
    const bothTabs = openReviewTab(firstTab, second.txId);
    assert.deepEqual(bothTabs, {
      txIds: [first.txId, second.txId],
      activeTxId: second.txId,
    });

    const oneClosed = closeReviewTabState(bothTabs, first.txId);
    assert.deepEqual(oneClosed, {
      txIds: [second.txId],
      activeTxId: second.txId,
    });
    const hidden = hideReview(oneClosed);
    assert.deepEqual(hidden, {
      txIds: [second.txId],
      activeTxId: undefined,
    });
    const reopened = openReviewTab(hidden, first.txId);
    assert.deepEqual(reopened, {
      txIds: [second.txId, first.txId],
      activeTxId: first.txId,
    });
    assert.deepEqual(closeAllReviewTabState(), {
      txIds: [],
      activeTxId: undefined,
    });
    assert.deepEqual(queue, [first, second]);
  },
);

const change = (
  originalStartLineNumber: number,
  originalEndLineNumber: number,
  modifiedStartLineNumber: number,
  modifiedEndLineNumber: number,
) => ({
  originalStartLineNumber,
  originalEndLineNumber,
  modifiedStartLineNumber,
  modifiedEndLineNumber,
  charChanges: undefined,
});

for (const [name, original, current, rejected, expected] of [
  ["replaced", "a\nb\nc\n", "A\nb\nC\n", change(3, 3, 3, 3), "A\nb\nc\n"],
  ["added", "a\nb\n", "a\nnew\nb\n", change(1, 0, 2, 2), "a\nb\n"],
  ["added first", "a\n", "new\na\n", change(0, 0, 1, 1), "a\n"],
  ["deleted", "a\nb\nc\n", "a\nC\n", change(2, 2, 1, 0), "a\nb\nC\n"],
  ["deleted first", "a\nb\n", "b\n", change(1, 1, 0, 0), "a\nb\n"],
  ["added at the end", "a\nb", "a\nb\nc\n", change(2, 0, 3, 4), "a\nb"],
  ["dropped final newline", "a\nb\n", "a\nb", change(3, 3, 2, 0), "a\nb\n"],
  ["CRLF", "a\r\nb\r\n", "A\r\nb", change(3, 3, 2, 0), "A\r\nb\r\n"],
  ["new file", "", "a\nb\n", change(1, 1, 1, 3), ""],
] as const) {
  test(`rejecting a change restores only its original lines: ${name}`, () => {
    assert.equal(rejectChange(original, current, rejected), expected);
  });
}

test("the change at or after the cursor is the current one", () => {
  const changes = [change(1, 1, 0, 0), change(4, 5, 3, 4), change(9, 9, 8, 0)];
  assert.deepEqual(
    [1, 2, 4, 5, 8, 20].map((line) => changeAt(changes, line)),
    [0, 1, 1, 2, 2, 2],
  );
});

test("same-path reviews select only the requested transaction", () => {
  const queue = [first, second];
  assert.equal(selectReview(queue, "two"), second);
  assert.equal(selectReview(queue, "stale"), undefined);
  assert.deepEqual(queue, [first, second]);
});

test("settling the visible diff closes it without selecting another session's proposal", () => {
  const next = {
    ...second,
    filepath: "b.ts",
    txId: "three",
    streamId: "third",
  };
  const queue = [first, second, next];
  const visible = selectReview(queue, "two");
  assert.deepEqual(
    removeReview(queue, { ...second, status: "closed" }, visible),
    { visible: undefined },
  );
  assert.deepEqual(queue, [first, next]);
  const reopened = selectReview(queue, "three");
  assert.equal(reopened, next);
  assert.deepEqual(removeReview(queue, first, reopened), { visible: next });
});

function setup() {
  const versions = ["base"];
  const writes: string[] = [];
  const model = {
    getValue: () => versions.at(-1)!,
    getAlternativeVersionId: () => versions.length,
    getFullModelRange: () => "all",
    pushStackElement() {},
    pushEditOperations(_: unknown, edits: { text: string; range: string }[]) {
      assert.equal(edits[0].range, "all");
      versions.push(edits[0].text);
    },
    undo: () => versions.pop(),
  };
  const tab: Tab = {
    path: first.filepath,
    model: model as unknown as Tab["model"],
    savedVersion: 1,
  };
  const desktop = {
    async write(_: string, text: string) {
      writes.push(text);
    },
  };
  return { tab, model, versions, desktop, writes };
}

const accepted = {
  ...first,
  status: "closed",
  txOutcome: "applied",
  fileContent: "accepted",
};
const conflict = {
  ...accepted,
  txOutcome: "conflict",
  originalFileContent: "external",
};

test("a clean tab follows the verified disk content and can undo and save", async () => {
  const { tab, model, desktop, writes } = setup();
  reconcileReview(tab, accepted);
  assert.equal(model.getValue(), "accepted");
  assert.equal(tab.savedVersion, model.getAlternativeVersionId());
  model.undo();
  assert.notEqual(tab.savedVersion, model.getAlternativeVersionId());
  await saveTab(tab, desktop, assert.fail);
  assert.deepEqual(writes, ["base"]);
  reconcileReview(tab, conflict);
  assert.equal(model.getValue(), "external");
  assert.equal(tab.savedVersion, model.getAlternativeVersionId());
});

test("dirty tabs preserve edits and require confirmation after an accept or conflict", async () => {
  for (const state of [accepted, conflict]) {
    const { tab, model, versions, desktop, writes } = setup();
    versions.push("local");
    reconcileReview(tab, state);
    assert.equal(model.getValue(), "local");
    assert.equal(tab.savedVersion, null);
    await saveTab(tab, desktop, () => false);
    assert.deepEqual(writes, []);
    assert.equal(tab.savedVersion, null);
    await saveTab(tab, desktop, () => true);
    assert.deepEqual(writes, ["local"]);
    assert.equal(tab.savedVersion, model.getAlternativeVersionId());
  }
});

test("saving an image, pdf, binary or protected plan tab never writes", async () => {
  for (const kind of [
    { imageDataUrl: "data:image/png;base64,AA==" },
    { pdfData: new Uint8Array([37, 80, 68, 70]) },
    { binary: true },
    { planPreview: true },
  ]) {
    const { tab, desktop, writes } = setup();
    Object.assign(tab, kind);
    await saveTab(tab, desktop, assert.fail);
    tab.savedVersion = null;
    await saveTab(tab, desktop, () => true);
    assert.deepEqual(writes, []);
  }
});

test("temporary Prettier diagnostic", async () => {
  const root = new URL("../../", import.meta.url);
  const files = [
    "frontend/chat/src/components/ChangesPanel/ChangesPanel.navigator.test.tsx",
    "frontend/editor/review.test.ts",
    "frontend/editor/workbench.ts",
  ];

  for (const relativePath of files) {
    const filepath = new URL(relativePath, root);
    const source = await readFile(filepath, "utf8");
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
