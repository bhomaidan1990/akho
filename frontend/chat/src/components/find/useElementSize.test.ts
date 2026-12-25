import { renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useElementSize } from "./useElementSize";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("leaves no timer behind when it unmounts", () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const ref = { current: document.createElement("div") };
  const { unmount } = renderHook(() => useElementSize(ref));
  expect(vi.getTimerCount()).toBe(1);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});
