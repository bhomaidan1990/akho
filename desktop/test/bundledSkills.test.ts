import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { installBundledSkills } from "../src/main/bundledSkills.ts";

const shippedSkills = join(import.meta.dirname, "..", "skills");

test("installs every shipped skill into an empty skills folder", () => {
  const target = join(mkdtempSync(join(tmpdir(), "bundled-skills-")), "skills");
  installBundledSkills(shippedSkills, target);
  assert.deepEqual(readdirSync(target).sort(), [
    "blender",
    "chrome-devtools",
    "hit-miss-pick",
    "lfm3",
    "multi-step-plan",
    "penpot",
    "random-pick",
  ]);
  for (const name of readdirSync(shippedSkills)) {
    assert.match(
      readFileSync(join(target, name, "SKILL.md"), "utf8"),
      new RegExp(`^---\\nname: ${name}\\n`),
    );
  }
});

test("never overwrites a skill the user already has", () => {
  const target = mkdtempSync(join(tmpdir(), "bundled-skills-"));
  mkdirSync(join(target, "lfm3"));
  writeFileSync(join(target, "lfm3", "SKILL.md"), "user edit");
  installBundledSkills(shippedSkills, target);
  assert.equal(
    readFileSync(join(target, "lfm3", "SKILL.md"), "utf8"),
    "user edit",
  );
  assert.deepEqual(readdirSync(target).sort(), [
    "blender",
    "chrome-devtools",
    "hit-miss-pick",
    "lfm3",
    "multi-step-plan",
    "penpot",
    "random-pick",
  ]);
});
