import { getAdjustedTokenCountFromModel } from "./getAdjustedTokenCount";

describe("getAdjustedTokenCountFromModel", () => {
  it("returns base tokens for every model name", () => {
    expect(getAdjustedTokenCountFromModel(100, "gpt-4")).toBe(100);
    expect(getAdjustedTokenCountFromModel(100, "claude-3-opus")).toBe(100);
    expect(getAdjustedTokenCountFromModel(100, "gemini-pro")).toBe(100);
    expect(getAdjustedTokenCountFromModel(100, "mixtral")).toBe(100);
    expect(getAdjustedTokenCountFromModel(0, "claude")).toBe(0);
    expect(getAdjustedTokenCountFromModel(100, "")).toBe(100);
  });
});
