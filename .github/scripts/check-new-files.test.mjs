import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { checkNewFiles } from "./check-new-files.mjs";

const script = join(import.meta.dirname, "check-new-files.mjs");
const fixtures = [];

function body(rows) {
  return [
    "Closes #1",
    "",
    "## New files",
    "",
    "| File | Consumer | Why an existing file is not enough |",
    "| --- | --- | --- |",
    ...rows,
    "",
    "## Diff discipline",
    "",
    "- Skill used: ponytail ~/workspace/custom-skills/ponytail/SKILL.md",
    "- Completion criterion: checker tests pass",
    "- Diff budget: 2 files, 100 added lines",
    "- Lean review: 0 lines removable",
    "- Documentation requested by Belal: no",
    "- Budget exceeded reason: None",
    "",
  ].join("\n");
}

const listed = (file) =>
  `| \`${file}\` | imported by backend/index.ts | no existing module ` +
  "owns this behavior |";

afterEach(() => {
  for (const root of fixtures.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("new files checker", () => {
  it("fails a docs/ addition even when listed", () => {
    const result = checkNewFiles({
      body: body([listed("docs/ffmpeg-skill.md")]),
      addedFiles: ["docs/ffmpeg-skill.md"],
    });
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /docs\/ folders are banned/);
  });

  it("fails a nested docs/ addition", () => {
    const result = checkNewFiles({
      body: body([listed("backend/docs/notes.md")]),
      addedFiles: ["backend/docs/notes.md"],
    });
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /docs\/ folders are banned/);
  });

  it("fails an unlisted new file", () => {
    const result = checkNewFiles({
      body: body([]),
      addedFiles: ["backend/newHelper.ts"],
    });
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /not listed/);
    assert.match(result.errors[0], /backend\/newHelper\.ts/);
  });

  it("fails when the New files section is missing entirely", () => {
    const result = checkNewFiles({
      body: "## Summary\n\nNo table here.\n",
      addedFiles: ["scripts/verify-thing.sh"],
    });
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /not listed/);
  });

  it("passes a listed file with consumer and reason", () => {
    const result = checkNewFiles({
      body: body([listed("backend/newHelper.ts")]),
      addedFiles: ["backend/newHelper.ts"],
    });
    assert.deepEqual(result, { ok: true, errors: [] });
  });

  it("fails a listed file with placeholder consumer", () => {
    const result = checkNewFiles({
      body: body(["| `backend/newHelper.ts` | TBD | TBD |"]),
      addedFiles: ["backend/newHelper.ts"],
    });
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /real consumer/);
  });

  it("exempts colocated tests, snapshots, and lockfiles from listing", () => {
    const result = checkNewFiles({
      body: body([]),
      addedFiles: [
        ".github/scripts/check-new-files.test.mjs",
        "backend/newHelper.vitest.ts",
        "frontend/chat/src/__snapshots__/panel.snap",
        "desktop/package-lock.json",
      ],
    });
    assert.deepEqual(result, { ok: true, errors: [] });
  });

  it("still bans a test file under docs/", () => {
    const result = checkNewFiles({
      body: body([]),
      addedFiles: ["docs/example.test.mjs"],
    });
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /docs\/ folders are banned/);
  });

  it("fails unlisted markdown outside allowed locations, passes listed", () => {
    const unlisted = checkNewFiles({
      body: body([]),
      addedFiles: ["notes/migration-plan.md"],
    });
    assert.equal(unlisted.ok, false);
    assert.match(unlisted.errors[0], /markdown outside the allowed/);

    const listedResult = checkNewFiles({
      body: body([listed("desktop/skills/ffmpeg/SKILL.md")]),
      addedFiles: ["desktop/skills/ffmpeg/SKILL.md"],
    });
    assert.deepEqual(listedResult, { ok: true, errors: [] });
  });

  it("passes no added files and fails a stale listing", () => {
    assert.deepEqual(checkNewFiles({ body: body([]), addedFiles: [] }), {
      ok: true,
      errors: [],
    });
    const stale = checkNewFiles({
      body: body([listed("backend/gone.ts")]),
      addedFiles: [],
    });
    assert.equal(stale.ok, false);
    assert.match(stale.errors[0], /stale row/);
  });

  it("CLI is red on a synthetic docs/ addition, green when listed", () => {
    const root = mkdtempSync(join(tmpdir(), "akho-new-files-"));
    fixtures.push(root);
    const eventPath = join(root, "event.json");
    const addedPath = join(root, "added.txt");
    const diffPath = join(root, "pr.diff");
    writeFileSync(diffPath, "");
    const cliArgs = [
      script,
      "--event",
      eventPath,
      "--added-files",
      addedPath,
      "--diff",
      diffPath,
    ];

    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: { body: body([listed("docs/summary.md")]) },
      }),
    );
    writeFileSync(addedPath, "docs/summary.md\n");
    const red = spawnSync(process.execPath, cliArgs, { encoding: "utf8" });
    assert.equal(red.status, 1, red.stdout + red.stderr);
    assert.match(red.stderr, /docs\/summary\.md/);

    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: { body: body([listed("backend/newHelper.ts")]) },
      }),
    );
    writeFileSync(addedPath, "backend/newHelper.ts\n");
    const green = spawnSync(process.execPath, cliArgs, { encoding: "utf8" });
    assert.equal(green.status, 0, green.stdout + green.stderr);
    assert.match(green.stdout, /New files check passed/);
  });
});

describe("diff discipline checker", () => {
  const patch = (lines) =>
    [
      "diff --git a/backend/a.ts b/backend/a.ts",
      "+++ b/backend/a.ts",
      ...lines,
    ].join("\n");
  const run = (fields = {}, diff = "") => {
    let text = body([]);
    for (const [name, value] of Object.entries(fields)) {
      text = text.replace(
        new RegExp(`^- ${name}:.*$`, "m"),
        `- ${name}: ${value}`,
      );
    }
    return checkNewFiles({ body: text, addedFiles: [], diff });
  };

  it("fails missing or placeholder skill evidence fields", () => {
    const missing = body([]).replace(/^- Skill used:.*$/m, "");
    assert.match(
      checkNewFiles({ body: missing, addedFiles: [] }).errors.join("\n"),
      /Skill used/,
    );
    const cases = [
      [{ "Completion criterion": "<checkable>" }, /Completion criterion/],
      [{ "Lean review": "3 lines removable" }, /Lean review: 3/],
      [{ "Diff budget": "TBD" }, /Diff budget/],
    ];
    for (const [fields, pattern] of cases) {
      assert.equal(run(fields).ok, false);
      assert.match(run(fields).errors.join("\n"), pattern);
    }
  });

  it("fails over budget without a reason, passes with one", () => {
    const diff = patch(
      Array.from({ length: 151 }, (_, i) => `+const x${i} = ${i};`),
    );
    assert.match(run({}, diff).errors.join("\n"), /151 added lines exceeds/);
    const green = run({ "Budget exceeded reason": "generated fixture" }, diff);
    assert.deepEqual(green, { ok: true, errors: [] });
  });

  it("fails added JSDoc without documentation yes, passes with it", () => {
    const diff = patch(["+/**", "+ * Doc.", "+ */", "+export const a = 1;"]);
    assert.match(
      run({}, diff).errors.join("\n"),
      /backend\/a\.ts: added JSDoc/,
    );
    const green = run({ "Documentation requested by Belal": "yes" }, diff);
    assert.deepEqual(green, { ok: true, errors: [] });
  });

  it("fails added block comments and 3 line comment runs", () => {
    const block = run({}, patch(["+/* note */", "+export const a = 1;"]));
    assert.match(block.errors.join("\n"), /added block comment/);
    const lines = ["+// one", "+// two", "+// three", "+export const a = 1;"];
    assert.match(run({}, patch(lines)).errors.join("\n"), /run of 3 or more/);
  });

  it("passes a compliant body and diff with a single why comment", () => {
    const diff = patch([
      "+// why: keep the value in the form the platform gives",
      '+export const marker = "/** not a docstring";',
    ]);
    assert.deepEqual(run({}, diff), { ok: true, errors: [] });
  });

  it("enforces the three issue link forms, bare mention fails", () => {
    const variant = (line) =>
      checkNewFiles({
        body: body([]).replace("Closes #1", line),
        addedFiles: [],
      });
    for (const line of ["See #1", "Refs #1", "No issue: <reason>"]) {
      assert.equal(variant(line).ok, false, line);
      assert.match(variant(line).errors.join("\n"), /Issue link/);
    }
    assert.deepEqual(run(), { ok: true, errors: [] });
    const refs = variant(
      "Refs #1\nIssue stays open because: parent tracks rest",
    );
    assert.deepEqual(refs, { ok: true, errors: [] });
    assert.deepEqual(variant("No issue: typo fix"), { ok: true, errors: [] });
  });

  it("exempts only the devel to main release promotion", () => {
    const release = checkNewFiles({
      body: "",
      addedFiles: ["backend/historical.ts"],
      diff: patch(["+/**", "+ * Historical.", "+ */"]),
      baseRef: "main",
      headRef: "devel",
      sameRepository: true,
    });
    assert.deepEqual(release, { ok: true, errors: [] });

    const fork = checkNewFiles({
      body: "",
      addedFiles: ["backend/historical.ts"],
      diff: patch(["+/**", "+ * Historical.", "+ */"]),
      baseRef: "main",
      headRef: "devel",
      sameRepository: false,
    });
    assert.equal(fork.ok, false);

    const feature = checkNewFiles({
      body: "",
      addedFiles: ["backend/historical.ts"],
      diff: patch(["+/**", "+ * Historical.", "+ */"]),
      baseRef: "main",
      headRef: "feat/example",
    });
    assert.equal(feature.ok, false);
  });

  it("exempts bot authors from discipline and issue link fields", () => {
    const bot = { body: "", addedFiles: [], author: "dependabot[bot]" };
    assert.deepEqual(checkNewFiles(bot), { ok: true, errors: [] });
  });
});
