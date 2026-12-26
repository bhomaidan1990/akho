import { expect, it, vi } from "vitest";

vi.mock("@vscode/sqlite3", () => ({
  Database: class {},
  default: { Database: class {} },
}));
vi.mock("@lancedb/lancedb", () => ({ connect: vi.fn() }));

import { LLMError } from "../llm";
import { CodebaseIndexer } from "./CodebaseIndexer";

const unansweredMessenger = () => ({
  request: vi.fn(() => new Promise(() => {})),
  send: vi.fn(),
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
