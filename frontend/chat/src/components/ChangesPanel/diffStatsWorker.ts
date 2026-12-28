import {
  isWithinDiffBudget,
  type DiffSummary,
} from "./diffStats";

interface DiffRequest {
  requestId: number;
  transactionId: string;
  revision: string;
  original: string;
  modified: string;
}

interface DiffResponse {
  requestId: number;
  transactionId: string;
  revision: string;
  result: DiffSummary | null;
}

interface DiffWorkerLike {
  onmessage: ((event: MessageEvent<DiffResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: DiffRequest): void;
  terminate(): void;
}

type WorkerFactory = () => DiffWorkerLike;

interface PendingRequest {
  transactionId: string;
  revision: string;
  resolve: (result: DiffSummary | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MAX_CACHE_ENTRIES = 128;
const MAX_LATEST_REVISION_ENTRIES = 128;
const DEFAULT_TIMEOUT_MS = 1_500;

function hashContent(content: string, seed: number): string {
  let hash = seed;
  for (let index = 0; index < content.length; index++) {
    hash = Math.imul(hash ^ content.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export function contentRevision(original: string, modified: string): string {
  return [
    original.length,
    hashContent(original, 0x811c9dc5),
    modified.length,
    hashContent(modified, 0x9e3779b9),
  ].join(":");
}

/**
 * Owns one reusable module worker and a small transaction-scoped LRU cache.
 * Slow or over-budget inputs degrade to counts-only metadata in the navigator.
 */
export class DiffStatsWorkerClient {
  private worker: DiffWorkerLike | undefined;
  private nextRequestId = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly inFlight = new Map<string, Promise<DiffSummary | null>>();
  private readonly cache = new Map<
    string,
    { revision: string; result: DiffSummary }
  >();
  private readonly latestRevision = new Map<string, string>();

  constructor(
    private readonly createWorker: WorkerFactory = () =>
      new Worker(
        new URL("./diffStats.worker.ts", import.meta.url),
        { type: "module" },
      ),
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {}

  request(
    transactionId: string,
    original: string | undefined,
    modified: string | undefined,
  ): Promise<DiffSummary | null> {
    if (original === undefined || modified === undefined) {
      return Promise.resolve(null);
    }
    if (!isWithinDiffBudget(original, modified)) {
      return Promise.resolve(null);
    }

    const revision = contentRevision(original, modified);
    this.latestRevision.delete(transactionId);
    this.latestRevision.set(transactionId, revision);
    while (this.latestRevision.size > MAX_LATEST_REVISION_ENTRIES) {
      const oldest = this.latestRevision.keys().next().value;
      if (oldest === undefined) break;
      this.latestRevision.delete(oldest);
    }

    const cached = this.cache.get(transactionId);
    if (cached?.revision === revision) {
      this.cache.delete(transactionId);
      this.cache.set(transactionId, cached);
      return Promise.resolve(cached.result);
    }

    const key = `${transactionId}\u0000${revision}`;
    const inFlight = this.inFlight.get(key);
    if (inFlight) return inFlight;

    try {
      this.ensureWorker();
    } catch {
      return Promise.resolve(null);
    }

    const requestId = ++this.nextRequestId;
    const promise = new Promise<DiffSummary | null>((resolve) => {
      const timer = setTimeout(() => this.failWorker(), this.timeoutMs);
      this.pending.set(requestId, {
        transactionId,
        revision,
        resolve,
        timer,
      });
      try {
        this.worker!.postMessage({
          requestId,
          transactionId,
          revision,
          original,
          modified,
        });
      } catch {
        this.failWorker();
      }
    });
    this.inFlight.set(key, promise);
    void promise.then(() => this.inFlight.delete(key));
    return promise;
  }

  dispose() {
    this.failWorker();
    this.cache.clear();
    this.latestRevision.clear();
  }

  private ensureWorker() {
    if (this.worker) return;
    const worker = this.createWorker();
    worker.onmessage = (event) => this.handleMessage(event.data);
    worker.onerror = () => this.failWorker();
    this.worker = worker;
  }

  private handleMessage(response: DiffResponse) {
    const pending = this.pending.get(response.requestId);
    if (!pending) return;
    if (
      pending.transactionId !== response.transactionId ||
      pending.revision !== response.revision
    ) {
      return;
    }

    clearTimeout(pending.timer);
    this.pending.delete(response.requestId);
    const result = response.result ?? null;
    if (
      result &&
      this.latestRevision.get(pending.transactionId) === pending.revision
    ) {
      this.cache.delete(pending.transactionId);
      this.cache.set(pending.transactionId, {
        revision: pending.revision,
        result,
      });
      while (this.cache.size > MAX_CACHE_ENTRIES) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
    }
    pending.resolve(result);
  }

  private failWorker() {
    this.worker?.terminate();
    this.worker = undefined;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.resolve(null);
    }
    this.pending.clear();
    this.inFlight.clear();
  }
}

export const diffStatsWorker = new DiffStatsWorkerClient();

export const DIFF_STATS_WORKER_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
