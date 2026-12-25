import { describe, expect, test, vi } from "vitest";
import { grepSearchImpl } from "./grepSearch";

function extras() {
  return {
    ide: { getSearchResults: vi.fn(async () => "") },
    config: {},
    sessionId: "s",
  } as any;
}

describe("grep_search alias keys", () => {
  test.each(["pattern", "search", "text", "q"])(
    "accepts %s as query",
    async (alias) => {
      const e = extras();
      await grepSearchImpl({ [alias]: "delegate_write" }, e);
      expect(e.ide.getSearchResults).toHaveBeenCalledWith(
        "delegate_write",
        100,
      );
    },
  );
  test("empty query gives example and runs no search", async () => {
    const e = extras();
    await expect(grepSearchImpl({}, e)).rejects.toThrow(
      /\{"query":"delegate_write"\}/,
    );
    expect(e.ide.getSearchResults).not.toHaveBeenCalled();
  });
});
