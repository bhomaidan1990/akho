import assert from "node:assert/strict";
import { test } from "node:test";
import { workerFileForLabel } from "./monacoWorkers.ts";

test("routes supported Monaco languages to their dedicated workers", () => {
  for (const label of ["json"]) {
    assert.equal(workerFileForLabel(label), "json.worker.js");
  }
  for (const label of ["css", "scss", "less"]) {
    assert.equal(workerFileForLabel(label), "css.worker.js");
  }
  for (const label of ["html", "handlebars", "razor"]) {
    assert.equal(workerFileForLabel(label), "html.worker.js");
  }
  for (const label of ["typescript", "javascript"]) {
    assert.equal(workerFileForLabel(label), "ts.worker.js");
  }
});

test("uses the generic editor worker for unrecognized labels", () => {
  assert.equal(workerFileForLabel("editorWorker"), "editor.worker.js");
  assert.equal(workerFileForLabel(""), "editor.worker.js");
});

test("LSP pilot supports TypeScript and JavaScript only", async () => {
  const { isLspLanguage } = await import("./monacoWorkers.ts");
  assert.equal(isLspLanguage("typescript"), true);
  assert.equal(isLspLanguage("javascript"), true);
  assert.equal(isLspLanguage("python"), false);
});
