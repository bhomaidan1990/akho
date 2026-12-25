import { rmSync } from "node:fs";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { openedFilesLruCache } from "../../autocomplete/util/openedFilesLruCache";
import type { ContextProviderExtras, ILLM } from "../..";
import { loadConfigContextProviders } from "../../config/loadContextProviders";
import { isSupportedLanceDbCpuTargetForLinux } from "../../config/util";
import type { IContinueServerClient } from "../../continueServer/interface";
import { ChunkCodebaseIndex } from "../../indexing/chunk/ChunkCodebaseIndex";
import { FullTextSearchCodebaseIndex } from "../../indexing/FullTextSearchCodebaseIndex";
import { LanceDbIndex } from "../../indexing/LanceDbIndex";
import { SqliteDb } from "../../indexing/refreshIndex";
import type { CodebaseIndex, RefreshIndexResults } from "../../indexing/types";
import { LLMReranker } from "../../llm/llms/llm";
import MockLLM from "../../llm/llms/Mock";
import FileSystemIde from "../../util/filesystem";

// paths.ts captures the global directory at import time.
const home = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "retrieval-"));
  vi.stubEnv("CONTINUE_GLOBAL_DIR", dir);
  vi.stubEnv("IS_BINARY", "true"); // use the in-process tokenizer
  return dir;
});

const tag = { directory: "file:///project", branch: "main" };
const folder = `${tag.directory}/src_lib`;
const inside = `${folder}/parser.txt`;
const outside = `${folder}_old/legacy.txt`;
const contents = new Map([
  [inside, "zirconium current parser"],
  [outside, "zirconium zirconium zirconium legacy parser"],
  ...Array.from({ length: 8 }, (_, i): [string, string] => [
    `${tag.directory}/other${i}.txt`,
    `unrelated document ${i}`,
  ]),
]);
const readFile = async (uri: string) => contents.get(uri)!;
const files = Array.from(contents.keys(), (path, i) => ({
  path,
  cacheKey: `digest${i}`,
}));
const chunks = new ChunkCodebaseIndex(
  readFile,
  { connected: false } as IContinueServerClient,
  384,
);
const fts = new FullTextSearchCodebaseIndex();

async function update(
  index: CodebaseIndex,
  changes: Partial<RefreshIndexResults>,
) {
  for await (const _ of index.update(
    { ...tag, artifactId: index.artifactId },
    { compute: [], addTag: [], removeTag: [], del: [], ...changes },
    async () => {},
    undefined,
  )) {
    // Consume the entire indexing operation.
  }
}

beforeAll(async () => {
  await update(chunks, { compute: files });
  await update(fts, { compute: files });
});

afterAll(async () => {
  await SqliteDb.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const search = { text: "zirconium", tags: [tag], n: 2, bm25Threshold: 0 };

it("preserves BM25 order and chunk indices when reading matching text", async () => {
  const results = await fts.retrieve(search);
  expect(results.map((r) => r.filepath)).toEqual([outside, inside]);
  expect(results.map((r) => r.index)).toEqual([0, 0]);
  expect(
    await fts.retrieve({ ...search, tags: [{ ...tag, branch: "dev" }] }),
  ).toEqual([]);
});

it("applies folder and exact path filters before limiting FTS results", async () => {
  const results = await fts.retrieve({ ...search, n: 1, directory: folder });
  expect(results.map((r) => r.filepath)).toEqual([inside]);
  expect(
    await fts.retrieve({
      ...search,
      directory: `${folder}/`,
      filterPaths: [outside],
    }),
  ).toEqual([]);
});

function extras(rerank: ILLM | null): ContextProviderExtras {
  const ide = new FileSystemIde(tag.directory);
  vi.spyOn(ide, "getBranch").mockResolvedValue(tag.branch);
  vi.spyOn(ide, "getOpenFiles").mockResolvedValue([]);
  return {
    ide,
    llm: new MockLLM({ model: "local" }),
    fullInput: search.text,
    config: {
      selectedModelByRole: { embed: null, rerank },
    } as ContextProviderExtras["config"],
    reranker: rerank,
    embeddingsProvider: null,
    fetch: vi.fn(),
    isInAgentMode: false,
    selectedCode: [],
  };
}

it("selects the reranked file through the configured codebase provider", async () => {
  const reranker = new LLMReranker({ model: "local" });
  const complete = vi
    .spyOn(reranker, "complete")
    .mockImplementation(async (prompt) =>
      prompt.includes("current parser") ? "Yes" : "No",
    );
  const { providers } = loadConfigContextProviders(
    [{ provider: "codebase", params: { nRetrieve: 2, nFinal: 1 } }],
    false,
  );
  const result = await providers[0].getContextItems("", extras(reranker));
  expect(complete).toHaveBeenCalledTimes(2);
  expect(result.map((item) => item.uri?.value).filter(Boolean)).toEqual([
    inside,
  ]);
});

it("keeps folder results when reranking is requested without a model", async () => {
  const { providers } = loadConfigContextProviders(
    [{ provider: "folder", params: { useReranking: true, nFinal: 4 } }],
    false,
  );
  const result = await providers[0].getContextItems(folder, extras(null));
  expect(result.map((item) => item.uri?.value).filter(Boolean)).toEqual([
    inside,
  ]);
});

it("can retrieve one lexical result with reranking disabled", async () => {
  const reranker = new MockLLM({ model: "local" });
  const rerank = vi.spyOn(reranker, "rerank");
  const { providers } = loadConfigContextProviders(
    [{ provider: "codebase", params: { useReranking: false, nFinal: 1 } }],
    false,
  );
  const result = await providers[0].getContextItems("", extras(reranker));
  expect(rerank).not.toHaveBeenCalled();
  expect(result.map((item) => item.uri?.value).filter(Boolean)).toEqual([
    outside,
  ]);
});

it("adds the most recently opened file, not the oldest", async () => {
  const older = `${tag.directory}/other0.txt`;
  const newest = `${tag.directory}/other1.txt`;
  openedFilesLruCache.set(older, older);
  openedFilesLruCache.set(newest, newest);
  const options = extras(null);
  vi.spyOn(options.ide, "readFile").mockImplementation(readFile);
  const { providers } = loadConfigContextProviders(
    [{ provider: "codebase", params: { useReranking: false, nFinal: 4 } }],
    false,
  );
  try {
    const result = await providers[0].getContextItems("", options);
    const uris = result.map((item) => item.uri?.value);
    expect(uris).toContain(newest);
    expect(uris).not.toContain(older);
  } finally {
    openedFilesLruCache.clear();
  }
});

it("deletes every chunk and tag for one file, leaving its neighbors intact", async () => {
  const item = { path: `${folder}/long.txt`, cacheKey: "long" };
  const copy = { ...item, path: `${folder}/copy.txt` };
  contents.set(item.path, "line of plain text\n".repeat(120));
  contents.set(copy.path, contents.get(item.path)!);
  await update(chunks, { compute: [copy, item] });
  const db = await SqliteDb.get();
  const rows = await db.all("SELECT id FROM chunks WHERE path = ?", item.path);
  expect(rows.length).toBeGreaterThan(1);
  await update(chunks, { del: [item] });
  expect(
    await db.all("SELECT id FROM chunks WHERE path = ?", copy.path),
  ).toHaveLength(rows.length);
  expect(
    await db.all("SELECT id FROM chunks WHERE path = ?", item.path),
  ).toEqual([]);
  expect(
    await db.all(
      "SELECT * FROM chunk_tags WHERE chunkId NOT IN (SELECT id FROM chunks)",
    ),
  ).toEqual([]);
  expect(await fts.retrieve(search)).toHaveLength(2);
});

it.skipIf(!isSupportedLanceDbCpuTargetForLinux())(
  "retains nearest-first order and scopes vector search before top-k",
  async () => {
    const model = new MockLLM({ model: "local" });
    vi.spyOn(model, "embed").mockImplementation(async (texts) =>
      texts.map((text) => (text.includes("current") ? [1, 0] : [0, 1])),
    );
    const vectors = await LanceDbIndex.create(model, readFile);
    expect.assert(vectors);
    const compute = files.slice(0, 2);
    await update(vectors, { compute });
    const query = (n: number, directory?: string) =>
      vectors.retrieve(search.text, n, [tag], directory);
    expect((await query(2)).map((r) => r.filepath)).toEqual([outside, inside]);
    const reversed = await vectors.retrieve("current", 2, [tag], undefined);
    expect(reversed.map((r) => r.filepath)).toEqual([inside, outside]);
    expect((await query(1, folder)).map((r) => r.filepath)).toEqual([inside]);
    const alias = { ...compute[1], path: `${folder}/copy.txt` };
    await update(vectors, { addTag: [alias] });
    expect((await query(1, `${folder}/`)).map((r) => r.filepath)).toEqual([
      alias.path,
    ]);
    await update(vectors, { removeTag: [alias] });
    expect((await query(1, folder)).map((r) => r.filepath)).toEqual([inside]);
    await update(vectors, { del: compute });
    expect(await query(2)).toEqual([]);
  },
);
