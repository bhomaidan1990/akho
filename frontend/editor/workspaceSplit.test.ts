import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const css = readFileSync(new URL("./workbench.css", import.meta.url), "utf8");
const rule = (selector: string) =>
  css.split(`${selector} {`)[1]?.split("}")[0] ?? "";

test("single editor group fills the center instead of shrinking to content", () => {
  assert.match(rule("#editor-groups > *"), /flex:\s*1 1 auto;/);
  assert.match(rule("#editor-groups > *"), /min-width:\s*0;/);
  assert.match(rule(".split-pane"), /width:\s*100%;/);
  assert.match(rule(".split-pane"), /height:\s*100%;/);
});
