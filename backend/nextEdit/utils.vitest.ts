import { describe, expect, test, vi } from "vitest";
import { DiffLine } from "..";
import {
  nextEditTemplateId,
  isNextEditTest,
  isWhitespaceOnlyDeletion,
} from "./utils";

describe("isNextEditTest", () => {
  test("returns true when NEXT_EDIT_TEST_ENABLED is 'true'", () => {
    vi.stubEnv("NEXT_EDIT_TEST_ENABLED", "true");
    expect(isNextEditTest()).toBe(true);
  });

  test("returns false when NEXT_EDIT_TEST_ENABLED is 'false'", () => {
    vi.stubEnv("NEXT_EDIT_TEST_ENABLED", "false");
    expect(isNextEditTest()).toBe(false);
  });

  test("returns false when NEXT_EDIT_TEST_ENABLED is undefined", () => {
    vi.stubEnv("NEXT_EDIT_TEST_ENABLED", undefined);
    expect(isNextEditTest()).toBe(false);
  });
});

describe("isWhitespaceOnlyDeletion", () => {
  test("returns true for whitespace-only deletions", () => {
    const diffLines: DiffLine[] = [
      { type: "old", line: "   " },
      { type: "old", line: "\t" },
    ];
    expect(isWhitespaceOnlyDeletion(diffLines)).toBe(true);
  });

  test("returns false for non-whitespace deletions", () => {
    const diffLines: DiffLine[] = [
      { type: "old", line: "code" },
      { type: "old", line: " " },
    ];
    expect(isWhitespaceOnlyDeletion(diffLines)).toBe(false);
  });

  test("returns false for mixed content", () => {
    const diffLines: DiffLine[] = [
      { type: "old", line: "   " },
      { type: "old", line: "code" },
    ];
    expect(isWhitespaceOnlyDeletion(diffLines)).toBe(false);
  });

  test("returns false for mixed type", () => {
    const diffLines: DiffLine[] = [
      { type: "old", line: "   " },
      { type: "new", line: "" },
    ];
    expect(isWhitespaceOnlyDeletion(diffLines)).toBe(false);
  });

  test("returns true for empty array", () => {
    const diffLines: DiffLine[] = [];
    expect(isWhitespaceOnlyDeletion(diffLines)).toBe(true);
  });
});

describe("nextEditTemplateId", () => {
  test("template id comes from capability metadata only", () => {
    expect(
      nextEditTemplateId({ nextEdit: true, nextEditTemplate: "instinct" }),
    ).toBe("instinct");
    expect(
      nextEditTemplateId({ nextEdit: true, nextEditTemplate: "mercury-coder" }),
    ).toBe("mercury-coder");
  });
  test("unknown or disabled fails closed regardless of any name", () => {
    expect(nextEditTemplateId(undefined)).toBeUndefined();
    expect(nextEditTemplateId({})).toBeUndefined();
    expect(
      nextEditTemplateId({ nextEdit: false, nextEditTemplate: "instinct" }),
    ).toBeUndefined();
  });
});
