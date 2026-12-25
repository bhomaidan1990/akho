import assert from "node:assert/strict";
import test from "node:test";
import { LogThrottle } from "../src/main/logThrottle.ts";

test("first logs, repeats suppressed, count reported after window", () => {
  const t = new LogThrottle(30_000);
  assert.equal(t.check("a", 0), 0);
  assert.equal(t.check("a", 1000), -1);
  assert.equal(t.check("a", 2000), -1);
  assert.equal(t.check("b", 2000), 0);
  assert.equal(t.check("a", 31_000), 2);
  assert.equal(t.check("a", 32_000), -1);
});
