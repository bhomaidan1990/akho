import { afterEach, describe, expect, it, vi } from "vitest";
import {
  contentRevision,
  DIFF_STATS_WORKER_TIMEOUT_MS,
  DiffStatsWorkerClient,
} from "./diffStatsWorker";
import { computeDiffSummary, DIFF_INPUT_BUDGET } from "./diffStats";

interface RequestMessage {
  requestId: number;
  transactionId: string;
  revision: string;
  original: string;
  modified: string;
}

interface ResponseMessage {
  requestId: number;
  transactionId: string;
  revision: string;
  result: { added: number; removed: number } | null;
}

class FakeDiffWorker {
  onmessage: ((event: MessageEvent<ResponseMessage>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  readonly messages: RequestMessage[] = [];
  terminated = false;

  postMessage(message: RequestMessage) {
    this.messages.push(message);
  }

  respond(index: number, result: ResponseMessage["result"]) {
    const request = this.messages[index];
    this.onmessage?.({
      data: {
        requestId: request.requestId,
        transactionId: request.transactionId,
        revision: request.revision,
        result,
      },
    } as MessageEvent<ResponseMessage>);
  }

  terminate() {
    this.terminated = true;
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("diff worker client", () => {
  it("uses a transaction and content revision for cache identity", async () => {
    const worker = new FakeDiffWorker();
    const client = new DiffStatsWorkerClient(() => worker);

    const first = client.request("tx-1", "before", "after");
    expect(worker.messages).toHaveLength(1);
    worker.respond(0, { added: 1, removed: 1 });
    await expect(first).resolves.toEqual({ added: 1, removed: 1 });

    await expect(client.request("tx-1", "before", "after")).resolves.toEqual({
      added: 1,
      removed: 1,
    });
    expect(worker.messages).toHaveLength(1);

    const changed = client.request("tx-1", "before", "new content");
    expect(worker.messages).toHaveLength(2);
    worker.respond(1, { added: 2, removed: 1 });
    await expect(changed).resolves.toEqual({ added: 2, removed: 1 });
    client.dispose();
  });

  it("coalesces duplicate in-flight requests", async () => {
    const worker = new FakeDiffWorker();
    const client = new DiffStatsWorkerClient(() => worker);

    const first = client.request("tx-1", "before", "after");
    const second = client.request("tx-1", "before", "after");
    expect(worker.messages).toHaveLength(1);

    worker.respond(0, { added: 1, removed: 0 });
    await expect(Promise.all([first, second])).resolves.toEqual([
      { added: 1, removed: 0 },
      { added: 1, removed: 0 },
    ]);
    client.dispose();
  });

  it("does not let an older response replace a newer transaction revision", async () => {
    const worker = new FakeDiffWorker();
    const client = new DiffStatsWorkerClient(() => worker);

    const older = client.request("tx-1", "before", "older");
    const newer = client.request("tx-1", "before", "newer");
    expect(worker.messages).toHaveLength(2);

    worker.respond(1, { added: 2, removed: 0 });
    await expect(newer).resolves.toEqual({ added: 2, removed: 0 });
    worker.respond(0, { added: 0, removed: 2 });
    await expect(older).resolves.toEqual({ added: 0, removed: 2 });

    await expect(client.request("tx-1", "before", "newer")).resolves.toEqual({
      added: 2,
      removed: 0,
    });
    expect(worker.messages).toHaveLength(2);
    client.dispose();
  });

  it("returns counts-only fallback without starting a worker for over-budget files", async () => {
    const createWorker = vi.fn(() => new FakeDiffWorker());
    const client = new DiffStatsWorkerClient(createWorker);
    const large = "x".repeat(DIFF_INPUT_BUDGET.maxCharacters + 1);

    await expect(client.request("tx-large", "", large)).resolves.toBeNull();
    expect(createWorker).not.toHaveBeenCalled();
  });

  it("terminates a worker that exceeds the computation budget", async () => {
    vi.useFakeTimers();
    const worker = new FakeDiffWorker();
    const client = new DiffStatsWorkerClient(
      () => worker,
      DIFF_STATS_WORKER_TIMEOUT_MS,
    );

    const result = client.request("tx-slow", "before", "after");
    await vi.advanceTimersByTimeAsync(DIFF_STATS_WORKER_TIMEOUT_MS);
    await expect(result).resolves.toBeNull();
    expect(worker.terminated).toBe(true);
    client.dispose();
  });

  it("uses a different revision when either side changes", () => {
    expect(contentRevision("before", "after")).not.toBe(
      contentRevision("before", "changed"),
    );
    expect(contentRevision("before", "after")).not.toBe(
      contentRevision("changed", "after"),
    );
  });
});

describe("diff summary algorithm", () => {
  it("returns only added and removed counts", () => {
    expect(computeDiffSummary("a\nb\nc", "a\nB\nc\nd")).toEqual({
      added: 2,
      removed: 1,
    });
  });
});
