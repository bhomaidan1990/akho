import assert from "node:assert/strict";
import { test } from "node:test";

import { mergeEnableFeatures } from "../src/main/chromiumFeatures.ts";

test("preserves existing features and adds PipeWire capturer", () => {
  assert.equal(
    mergeEnableFeatures("Foo,Bar", "WebRTCPipeWireCapturer"),
    "Foo,Bar,WebRTCPipeWireCapturer",
  );
  assert.equal(
    mergeEnableFeatures("", "WebRTCPipeWireCapturer"),
    "WebRTCPipeWireCapturer",
  );
});

test("adds feature exactly once and is idempotent", () => {
  const once = mergeEnableFeatures(
    "WebRTCPipeWireCapturer,Foo",
    "WebRTCPipeWireCapturer",
  );
  assert.equal(once, "WebRTCPipeWireCapturer,Foo");
  assert.equal(mergeEnableFeatures(once, "WebRTCPipeWireCapturer"), once);
});
