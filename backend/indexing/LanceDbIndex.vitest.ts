import { connect } from "@lancedb/lancedb";
import { expect, test, vi } from "vitest";

import type { ILLM, IndexTag } from "../index";
import { getLanceDbPath } from "../util/paths";
import { LanceDbIndex } from "./LanceDbIndex";
import { SqliteDb } from "./refreshIndex";
import { IndexResultType, type RefreshIndexResults } from "./types";

vi.mock("../llm/countTokens", () => ({ countTokensAsync: async () => 1 }));

async function setup(embeddingId: string) {
  const model = {
    embeddingId,
    maxEmbeddingChunkSize: 512,
    embed: async (texts: string[]) => texts.map(() => [1, 2]),
  } as ILLM;
  const index = await LanceDbIndex.create(model, async (path) => path);
  if (!index) throw new Error("LanceDB unavailable");
  const files = ["a", "b", "c"].map((cacheKey) => ({
    path: `file:///workspace/${cacheKey}.txt`,
    cacheKey,
  }));
  const tag = {
    directory: "file:///workspace",
    branch: "main",
    artifactId: index.artifactId,
  };
  const branch = { ...tag, branch: "feature" };
  const markComplete = vi.fn();
  const update = async (
    target: IndexTag,
    changes: Partial<RefreshIndexResults>,
  ) => {
    const batch = {
      compute: [],
      addTag: [],
      del: [],
      removeTag: [],
      ...changes,
    };
    for await (const _ of index.update(
      target,
      batch,
      markComplete,
      undefined,
    )) {
    }
  };
  return { index, files, tag, branch, update, markComplete };
}

test("cached files share one fragment per batch and compact without losing rows", async () => {
  const { index, files, tag, branch, update } = await setup("fragment-test");
  await update(tag, { compute: files });
  await update(branch, { addTag: files.slice(0, 2) });
  const db = await connect(getLanceDbPath());
  const table = await db.openTable(index.tableNameForTag(branch));
  expect((await table.stats()).fragmentStats.numFragments).toBe(1);
  await update(branch, { addTag: files.slice(2) });
  await table.checkoutLatest();
  expect((await table.stats()).fragmentStats.numFragments).toBe(2);
  await index.optimize(branch);
  await table.checkoutLatest();
  expect((await table.stats()).fragmentStats.numFragments).toBe(1);
  const rows = await table.query().toArray();
  expect(rows.map((row) => row.path).sort()).toEqual(
    files.map((file) => file.path),
  );
  table.close();
  db.close();
});

test("each branch keeps its own rows until the file is deleted", async () => {
  const { index, files, tag, branch, update, markComplete } =
    await setup("lifecycle-test");
  const [file] = files;
  const db = await connect(getLanceDbPath());
  const sqlite = await SqliteDb.get();
  const counts = async () => {
    const rows = async (target: IndexTag) => {
      const name = index.tableNameForTag(target);
      if (!(await db.tableNames()).includes(name)) return 0;
      const table = await db.openTable(name);
      const count = await table.countRows();
      table.close();
      return count;
    };
    const cached = await sqlite.all(
      "SELECT uuid FROM lance_db_cache WHERE artifact_id = ?",
      [index.artifactId],
    );
    return [await rows(tag), await rows(branch), cached.length];
  };

  await update(tag, { compute: [file] });
  expect(await counts()).toEqual([1, 0, 1]);
  expect(markComplete).toHaveBeenCalledWith([file], IndexResultType.Compute);

  await update(branch, { addTag: [file] });
  expect(await counts()).toEqual([1, 1, 1]);
  expect(markComplete).toHaveBeenCalledWith([file], IndexResultType.AddTag);

  await update(branch, { removeTag: [file] });
  expect(await counts()).toEqual([1, 0, 1]);
  expect(markComplete).toHaveBeenCalledWith([file], IndexResultType.RemoveTag);

  await update(tag, { del: [file] });
  expect(await counts()).toEqual([0, 0, 0]);
  expect(markComplete).toHaveBeenCalledWith([file], IndexResultType.Delete);
  db.close();
});
