import { afterEach, describe, expect, it, vi } from "vitest";

import { shouldInterceptMetaKeys } from "./keyHandlers";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("shouldInterceptMetaKeys", () => {
  it("never intercepts copy, paste, cut, undo in desktop Electron", () => {
    vi.stubGlobal("isDesktopShell", true);
    expect(shouldInterceptMetaKeys()).toBe(false);
  });

  it("keeps the clipboard workaround outside desktop", () => {
    expect(shouldInterceptMetaKeys()).toBe(true);
  });
});
