import { describe, expect, it } from "vitest";
import {
  moveQueued,
  parseStoredQueue,
  removeQueued,
  shouldAutoSendQueue,
  steerQueued,
} from "./followUpQueue";

const q = [
  { id: "a", editorState: 1, modifiers: {} },
  { id: "b", editorState: 2, modifiers: {} },
  { id: "c", editorState: 3, modifiers: {} },
];

describe("followUpQueue", () => {
  it("reorders within bounds", () => {
    expect(moveQueued(q, "b", -1).map((x) => x.id)).toEqual(["b", "a", "c"]);
    expect(moveQueued(q, "a", -1)).toBe(q);
  });
  it("steer moves to front and marks only that item", () => {
    const next = steerQueued(q, "c");
    expect(next.map((x) => x.id)).toEqual(["c", "a", "b"]);
    expect(next[0].steer).toBe(true);
    expect(next[1].steer).toBe(false);
  });
  it("removes for cancel and edit", () => {
    expect(removeQueued(q, "b").map((x) => x.id)).toEqual(["a", "c"]);
  });
  it("restores paused queue and legacy arrays per session", () => {
    expect(
      parseStoredQueue(JSON.stringify({ items: q, paused: true })),
    ).toEqual({ items: q, paused: true });
    expect(parseStoredQueue(JSON.stringify(q))).toEqual({
      items: q,
      paused: false,
    });
    expect(parseStoredQueue("not json")).toEqual({ items: [], paused: false });
  });
  it("stop with keep queue does not auto-send until resumed", () => {
    expect(shouldAutoSendQueue(false, true, 2)).toBe(false);
    expect(shouldAutoSendQueue(false, false, 2)).toBe(true);
    expect(shouldAutoSendQueue(true, false, 2)).toBe(false);
    expect(shouldAutoSendQueue(false, false, 0)).toBe(false);
  });
});
