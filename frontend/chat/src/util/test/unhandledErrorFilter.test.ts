import { describe, expect, it } from "vitest";

import { isKnownProseMirrorLayoutError } from "./unhandledErrorFilter";

describe("known ProseMirror unhandled error filter", () => {
  it("filters only the exact jsdom layout TypeError from ProseMirror", () => {
    const error = new TypeError("target.getClientRects is not a function");
    Object.defineProperty(error, "stack", {
      value:
        "TypeError: target.getClientRects is not a function\n    at prosemirror-view",
    });

    expect(isKnownProseMirrorLayoutError(error)).toBe(true);
  });

  it("recognizes the same layout error across JavaScript realms", () => {
    const crossRealmError = {
      name: "TypeError",
      message: "target.getClientRects is not a function",
      stack:
        "TypeError: target.getClientRects is not a function\\n    at prosemirror-view",
    };

    expect(isKnownProseMirrorLayoutError(crossRealmError)).toBe(true);
  });

  it("does not filter a different TypeError message", () => {
    const error = new TypeError(
      "target.getBoundingClientRect is not a function",
    );
    Object.defineProperty(error, "stack", {
      value:
        "TypeError: target.getBoundingClientRect is not a function\n    at prosemirror-view",
    });

    expect(isKnownProseMirrorLayoutError(error)).toBe(false);
  });

  it("does not filter the same TypeError outside a ProseMirror stack", () => {
    const error = new TypeError("target.getClientRects is not a function");
    Object.defineProperty(error, "stack", {
      value:
        "TypeError: target.getClientRects is not a function\n    at unrelated-code",
    });

    expect(isKnownProseMirrorLayoutError(error)).toBe(false);
  });

  it("does not filter non-TypeError failures", () => {
    const error = new Error("target.getClientRects is not a function");
    Object.defineProperty(error, "stack", {
      value:
        "Error: target.getClientRects is not a function\n    at prosemirror-view",
    });

    expect(isKnownProseMirrorLayoutError(error)).toBe(false);
  });
});
