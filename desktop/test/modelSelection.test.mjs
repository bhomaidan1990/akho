import assert from "node:assert/strict";
import { test } from "node:test";

import { selectChatModel, selectEmbedModel } from "./modelSelection.mjs";

const installed = [
  "muse-glimmer:latest",
  "lfm3-vl:latest",
  "nomic-embed-text:latest",
];

test("never auto-picks muse-glimmer; prefers lfm3-vl", () => {
  assert.deepEqual(selectChatModel({ models: installed }), {
    model: "lfm3-vl:latest",
    source: "preferred",
  });
});

test("mock default when only muse-glimmer is installed", () => {
  assert.deepEqual(
    selectChatModel({ models: ["muse-glimmer:latest"] }),
    { model: undefined, source: "mock" },
  );
  assert.deepEqual(selectChatModel({ models: [] }), {
    model: undefined,
    source: "mock",
  });
});

test("pin is honoured exactly and bare pins resolve to the tag", () => {
  assert.deepEqual(
    selectChatModel({ pin: "lfm3-vl", models: installed }),
    { model: "lfm3-vl:latest", source: "pin" },
  );
  // An explicit pin may name any model, even muse-glimmer: that is the
  // operator's choice, not an auto-pick.
  assert.deepEqual(
    selectChatModel({ pin: "muse-glimmer:latest", models: installed }),
    { model: "muse-glimmer:latest", source: "pin" },
  );
});

test("missing pin is surfaced, never silently replaced", () => {
  const selection = selectChatModel({ pin: "nope", models: installed });
  assert.equal(selection.model, undefined);
  assert.equal(selection.source, "pin-missing");
  assert.match(selection.reason, /TEST_CHAT_MODEL=nope/);
  assert.match(selection.reason, /refusing to auto-pick/);
});

test("embed selection: pin, preferred embed model, none", () => {
  assert.deepEqual(selectEmbedModel({ models: installed }), {
    model: "nomic-embed-text:latest",
    source: "preferred",
  });
  assert.deepEqual(
    selectEmbedModel({ pin: "nomic-embed-text", models: installed }),
    { model: "nomic-embed-text:latest", source: "pin" },
  );
  assert.deepEqual(selectEmbedModel({ models: ["lfm3-vl:latest"] }), {
    model: undefined,
    source: "none",
  });
  const missing = selectEmbedModel({ pin: "nope", models: installed });
  assert.equal(missing.source, "pin-missing");
  assert.match(missing.reason, /TEST_EMBED_MODEL=nope/);
});
