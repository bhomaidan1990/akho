import assert from "node:assert/strict";
import { test } from "node:test";
import { collectModelOverrides, overrideRowValues } from "./modelOverrides.ts";

test("model overrides round-trip through form row values", () => {
  const overrides = {
    "mistral-5-nano:latest": { contextLength: 131072, maxTokens: 32768 },
  };
  const rows = overrideRowValues(
    ["mistral-5-nano:latest", "llama:latest"],
    overrides,
  );
  assert.deepEqual(rows["mistral-5-nano:latest"], {
    contextLength: "131072",
    maxTokens: "32768",
  });
  assert.deepEqual(rows["llama:latest"], { contextLength: "", maxTokens: "" });
  assert.deepEqual(collectModelOverrides(rows), overrides);
});

test("blank and out-of-bound override values are dropped", () => {
  assert.equal(
    collectModelOverrides({
      a: { contextLength: "", maxTokens: "" },
      b: { contextLength: "-5", maxTokens: "999999" },
      c: { contextLength: "abc", maxTokens: "12.5" },
    }),
    undefined,
  );
});

test("switching providers does not leak override rows", async () => {
  const { mergeOverrideRowValues } = await import("./modelOverrides.ts");
  // Provider A typed limits in this form session.
  const preserved = {
    "shared:latest": { contextLength: "131072", maxTokens: "32768" },
  };
  // Editing provider B (same model name, no stored overrides):
  // stored state wins outright, A's values must not appear.
  assert.deepEqual(
    mergeOverrideRowValues(["shared:latest"], {}, preserved)["shared:latest"],
    { contextLength: "", maxTokens: "" },
  );
  // Creating a new provider after reset: nothing preserved.
  assert.deepEqual(
    mergeOverrideRowValues(["shared:latest"], undefined, {})["shared:latest"],
    { contextLength: "", maxTokens: "" },
  );
  // Model input change mid-edit preserves typed values.
  assert.deepEqual(
    mergeOverrideRowValues(["shared:latest"], undefined, preserved)[
      "shared:latest"
    ],
    preserved["shared:latest"],
  );
});

test("AUTODETECT providers get override rows and keep stored limits", async () => {
  const { modelsForOverrideRows, mergeOverrideRowValues } =
    await import("./modelOverrides.ts");
  // No listed models, no stored overrides: one AUTODETECT row.
  assert.deepEqual(modelsForOverrideRows([], undefined), ["AUTODETECT"]);
  // Stored AUTODETECT limits are populated and round-trip on save.
  const autodetect = {
    AUTODETECT: { contextLength: 131072, maxTokens: 16384 },
  };
  const rows = modelsForOverrideRows([], autodetect);
  assert.deepEqual(rows, ["AUTODETECT"]);
  assert.deepEqual(
    collectModelOverrides(mergeOverrideRowValues(rows, autodetect, {})),
    autodetect,
  );
  // Stored limits keyed by a discovered model name are shown too,
  // even though the Models field is empty.
  const discovered = {
    "mistral-5-nano:latest": { contextLength: 131072, maxTokens: 32768 },
  };
  assert.deepEqual(modelsForOverrideRows([], discovered), [
    "mistral-5-nano:latest",
  ]);
  assert.deepEqual(
    collectModelOverrides(
      mergeOverrideRowValues(
        modelsForOverrideRows([], discovered),
        discovered,
        {},
      ),
    ),
    discovered,
  );
  // Listed models plus a stored override for an unlisted model:
  // both rows render so saving cannot silently delete the override.
  assert.deepEqual(modelsForOverrideRows(["a:latest"], discovered), [
    "a:latest",
    "mistral-5-nano:latest",
  ]);
});

test("context override above one million is kept, no arbitrary cap", () => {
  assert.deepEqual(
    collectModelOverrides({
      big: { contextLength: "2097152", maxTokens: "" },
    }),
    { big: { contextLength: 2097152 } },
  );
});
