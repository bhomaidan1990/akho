import { describe, expect, it } from "vitest";
import { isRenameExecutionRequest } from "./renameExecutionRequest";

const doc = (text: string) => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

describe("isRenameExecutionRequest", () => {
  it("treats bulk and single explicit renames as execution in chat", () => {
    expect(
      isRenameExecutionRequest(
        doc(
          "loop over images in this folder, for each image rename that image into max 2 words name without digits",
        ),
      ),
    ).toBe(true);
    expect(
      isRenameExecutionRequest(doc("rename photo_0005.jpeg by its content")),
    ).toBe(true);
    expect(isRenameExecutionRequest(doc("rename this file to notes.md"))).toBe(
      true,
    );
  });

  it("does not hijack planning or how-to questions", () => {
    expect(isRenameExecutionRequest(doc("how do I rename all images?"))).toBe(
      false,
    );
    expect(
      isRenameExecutionRequest(doc("make a plan to rename the files")),
    ).toBe(false);
    expect(
      isRenameExecutionRequest(doc("rename the variable in this function")),
    ).toBe(false);
  });
});
