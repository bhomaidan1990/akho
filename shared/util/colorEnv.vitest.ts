import { describe, expect, it } from "vitest";
import { colorsEnabled } from "./colorEnv";

describe("colorsEnabled", () => {
  it("honors NO_COLOR over FORCE_COLOR and TTY", () => {
    expect(colorsEnabled({ NO_COLOR: "1", FORCE_COLOR: "3" }, true)).toBe(
      false,
    );
  });

  it("honors FORCE_COLOR levels without a TTY", () => {
    expect(colorsEnabled({ FORCE_COLOR: "2" }, false)).toBe(true);
    expect(colorsEnabled({ FORCE_COLOR: "0" }, true)).toBe(false);
  });

  it("falls back to TTY detection", () => {
    expect(colorsEnabled({}, true)).toBe(true);
    expect(colorsEnabled({}, false)).toBe(false);
  });
});
