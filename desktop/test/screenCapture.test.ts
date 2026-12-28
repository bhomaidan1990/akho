import assert from "node:assert/strict";
import test from "node:test";

import {
  captureScreens,
  SCREENSHOT_CANCELLED_MESSAGE,
} from "../src/main/screenCapture.ts";

const displays = [
  {
    id: 1,
    size: { width: 1920, height: 1080 },
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    scaleFactor: 1.25,
    rotation: 0,
  },
  {
    id: 2,
    size: { width: 1920, height: 1080 },
    bounds: { x: -1920, y: 120, width: 1920, height: 1080 },
    scaleFactor: 1,
    rotation: 0,
  },
];

function source(empty = false) {
  return {
    name: "Screen 1",
    display_id: "1",
    thumbnail: {
      isEmpty: () => empty,
      getSize: () => ({ width: 1568, height: 882 }),
      toJPEG: () => Buffer.from("jpeg"),
    },
  };
}

test("capture returns usable screens", async () => {
  const shots = await captureScreens({
    getSources: async () => [source()],
    displays,
    primaryDisplayId: "1",
    maxSide: 1568,
    platform: "linux",
  });
  assert.equal(shots.length, 1);
  assert.equal(shots[0].label, "Screen 1 (primary)");
  assert.equal(shots[0].isPrimary, true);
  assert.match(shots[0].dataUrl, /^data:image\/jpeg;base64,/);
  assert.equal(shots[0].displayId, "1");
  assert.equal(shots[0].scaleFactor, 1.25);
  assert.equal(shots[0].logicalWidth, 1920);
  assert.equal(shots[0].logicalHeight, 1080);
  assert.equal(shots[0].logicalX, 0);
  assert.equal(shots[0].logicalY, 0);
  // Pinned vector: shared layoutFingerprintFor must match byte for byte.
  assert.equal(shots[0].layoutFingerprint, "063b0882fd0e79af");
});

test("layout fingerprint changes when a display moves or rescales", async () => {
  const capture = (list: typeof displays) =>
    captureScreens({
      getSources: async () => [source()],
      displays: list,
      primaryDisplayId: "1",
      maxSide: 1568,
      platform: "linux",
    });
  const base = (await capture(displays))[0].layoutFingerprint;
  const moved = displays.map((d) =>
    d.id === 2 ? { ...d, bounds: { ...d.bounds, x: 1920 } } : d,
  );
  assert.notEqual((await capture(moved))[0].layoutFingerprint, base);
  const rescaled = displays.map((d) =>
    d.id === 1 ? { ...d, scaleFactor: 1.5 } : d,
  );
  assert.notEqual((await capture(rescaled))[0].layoutFingerprint, base);
  const removed = displays.filter((d) => d.id === 1);
  assert.notEqual((await capture(removed))[0].layoutFingerprint, base);
});

test("unmatched portal source keeps display id, omits scale", async () => {
  const shots = await captureScreens({
    getSources: async () => [{ ...source(), display_id: "portal-9" }],
    displays,
    primaryDisplayId: "1",
    maxSide: 1568,
    platform: "linux",
  });
  assert.equal(shots[0].displayId, "portal-9");
  assert.equal(shots[0].scaleFactor, undefined);
  assert.equal(shots[0].logicalWidth, undefined);
  assert.match(shots[0].layoutFingerprint, /^[0-9a-f]{16}$/);
});

test("empty sources on Linux mean the portal picker was cancelled", async () => {
  await assert.rejects(
    captureScreens({
      getSources: async () => [],
      displays,
      primaryDisplayId: "1",
      maxSide: 1568,
      platform: "linux",
    }),
    (error: Error) => error.message === SCREENSHOT_CANCELLED_MESSAGE,
  );
});

test("empty thumbnails on Linux mean no screen was shared", async () => {
  await assert.rejects(
    captureScreens({
      getSources: async () => [source(true)],
      displays,
      primaryDisplayId: "1",
      maxSide: 1568,
      platform: "linux",
    }),
    /Screenshot cancelled: no screen was shared/,
  );
});

test("portal cancellation rejection maps to the clear message", async () => {
  await assert.rejects(
    captureScreens({
      getSources: async () => {
        throw new Error("Request cancelled by user");
      },
      displays,
      primaryDisplayId: "1",
      maxSide: 1568,
      platform: "linux",
    }),
    (error: Error) => error.message === SCREENSHOT_CANCELLED_MESSAGE,
  );
});

test("real capture failures keep their context", async () => {
  await assert.rejects(
    captureScreens({
      getSources: async () => {
        throw new Error("PipeWire node disappeared");
      },
      displays,
      primaryDisplayId: "1",
      maxSide: 1568,
      platform: "linux",
    }),
    /Screen capture failed: PipeWire node disappeared/,
  );
});
