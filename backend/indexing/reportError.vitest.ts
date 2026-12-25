import { expect, it, vi } from "vitest";

vi.mock("@vscode/sqlite3", () => ({
  Database: class {},
  default: { Database: class {} },
}));
vi.mock("@lancedb/lancedb", () => ({ connect: vi.fn() }));

import { LLMError } from "../llm";
import { CodebaseIndexer } from "./CodebaseIndexer";
import DocsService from "./docs/DocsService";

const unansweredMessenger = () => ({
  request: vi.fn(() => new Promise(() => {})),
  send: vi.fn(),
});

it("docs embedding failure reports failed at once, not after an IPC timeout", async () => {
  const messenger = unansweredMessenger();
  const statuses: { status: string }[] = [];
  const service = Object.assign(Object.create(DocsService.prototype), {
    messenger,
    docsIndexingQueue: new Set<string>(),
    getEmbeddingsProvider: async () => ({
      provider: {
        embeddingId: "embed",
        embed: async () => {
          throw new LLMError("embedder down", {} as never);
        },
      },
    }),
    hasMetadata: async () => false,
    handleStatusUpdate: (update: { status: string }) => statuses.push(update),
  });

  await service.indexAndAdd(
    { startUrl: "https://docs.example.test", title: "Docs" },
    true,
  );

  expect(statuses.map((update) => update.status)).toEqual(["failed"]);
  expect(messenger.request).not.toHaveBeenCalled();
});

it("codebase indexing errors leave no request waiting for a responder", async () => {
  const messenger = unansweredMessenger();
  const indexer = Object.assign(Object.create(CodebaseIndexer.prototype), {
    messenger,
    updateProgress: vi.fn(),
    sendIndexingErrorTelemetry: vi.fn(async () => {}),
  });

  await indexer.handleIndexingError(new LLMError("embedder down", {} as never));

  expect(indexer.updateProgress).toHaveBeenCalledWith(
    expect.objectContaining({ status: "failed", desc: "embedder down" }),
  );
  expect(messenger.request).not.toHaveBeenCalled();
});
