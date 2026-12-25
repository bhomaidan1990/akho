import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useAutoScroll } from "./useAutoScroll";

const history = [
  { message: { id: "a1", role: "assistant", content: "" }, contextItems: [] },
] as any;

it("follows until the user scrolls up, then offers to jump back", () => {
  let grow = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        grow = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  const elem = document.createElement("div");
  let height = 500;
  Object.defineProperties(elem, {
    scrollHeight: { get: () => height },
    clientHeight: { value: 100 },
  });
  const ref = { current: elem };
  const { result } = renderHook(() => useAutoScroll(ref, history));
  const scroll = (top: number) =>
    act(() => {
      elem.scrollTop = top;
      elem.dispatchEvent(new Event("scroll"));
    });

  scroll(400);
  height = 600;
  scroll(400);
  act(() => grow());
  expect(elem.scrollTop).toBe(600);
  expect(result.current.showJumpToBottom).toBe(false);

  scroll(200);
  act(() => grow());
  expect(elem.scrollTop).toBe(200);
  expect(result.current.showJumpToBottom).toBe(true);

  act(() => result.current.jumpToBottom());
  expect(elem.scrollTop).toBe(600);
  expect(result.current.showJumpToBottom).toBe(false);
  vi.unstubAllGlobals();
});
