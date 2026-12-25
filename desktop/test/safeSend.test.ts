import assert from "node:assert/strict";
import { test } from "node:test";
import { safeSend } from "../src/main/safeSend.ts";
test("normal send delivered", () => {
  const got: unknown[] = [];
  assert.equal(
    safeSend(
      { isDestroyed: () => false, send: (c, a) => got.push(c, a) },
      "x",
      1,
    ),
    true,
  );
  assert.deepEqual(got, ["x", 1]);
});
test("destroyed webContents dropped", () => {
  assert.equal(
    safeSend(
      {
        isDestroyed: () => true,
        send: () => {
          throw new Error("no");
        },
      },
      "x",
    ),
    false,
  );
});
test("disposed frame throw dropped, genuine failure logged not thrown", () => {
  assert.equal(
    safeSend(
      {
        isDestroyed: () => false,
        send: () => {
          throw new Error(
            "Render frame was disposed before WebFrameMain could be accessed",
          );
        },
      },
      "to-gui",
    ),
    false,
  );
  assert.equal(
    safeSend(
      {
        isDestroyed: () => false,
        send: () => {
          throw new Error("boom");
        },
      },
      "to-gui",
    ),
    false,
  );
});
