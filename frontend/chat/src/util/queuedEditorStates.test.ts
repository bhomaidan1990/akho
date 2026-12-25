import { describe, expect, it } from "vitest";
import { mergeQueuedEditorStates } from "./queuedEditorStates";

const doc = (text: string) => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

describe("mergeQueuedEditorStates", () => {
  it("concatenates queued submissions in order", () => {
    const merged = mergeQueuedEditorStates([doc("first"), doc("second")]);
    expect(merged?.type).toBe("doc");
    expect(
      merged?.content?.map((block: any) => block.content?.[0]?.text),
    ).toEqual(["first", "second"]);
  });

  it("returns a single submission unchanged and ignores empties", () => {
    expect(mergeQueuedEditorStates([doc("only")])).toEqual(doc("only"));
    expect(mergeQueuedEditorStates([])).toBeUndefined();
    expect(
      mergeQueuedEditorStates([{ type: "doc", content: [] }]),
    ).toBeUndefined();
  });
});
