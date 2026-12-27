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
    "## Summary",
    "",
    "Example.",
    "",
    "## New files",
    "",
    "| File | Consumer | Why an existing file is not enough |",
    "| --- | --- | --- |",
    ...rows,
    "",
    "## Verification",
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

    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: { body: body([listed("docs/summary.md")]) },
      }),
    );
    writeFileSync(addedPath, "docs/summary.md\n");
    const red = spawnSync(
      process.execPath,
      [script, "--event", eventPath, "--added-files", addedPath],
      { encoding: "utf8" },
    );
    assert.equal(red.status, 1, red.stdout + red.stderr);
    assert.match(red.stderr, /docs\/summary\.md/);

    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: { body: body([listed("backend/newHelper.ts")]) },
      }),
    );
    writeFileSync(addedPath, "backend/newHelper.ts\n");
    const green = spawnSync(
      process.execPath,
      [script, "--event", eventPath, "--added-files", addedPath],
      { encoding: "utf8" },
    );
    assert.equal(green.status, 0, green.stdout + green.stderr);
    assert.match(green.stdout, /New files check passed/);
  });
});
