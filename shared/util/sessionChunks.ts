export const SESSION_CHUNK_CHARS = 1_000_000;
export const SESSION_INLINE_MAX_CHARS = 4_000_000;
export const MAX_PENDING_SESSION_TRANSFERS = 4;
export const MAX_PENDING_SESSION_CHARS = 512_000_000;
const MAX_SESSION_CHARS = MAX_PENDING_SESSION_CHARS;
const CHUNK_TTL_MS = 5 * 60_000;

export interface SessionChunk {
  index: number;
  count: number;
  data: string;
}

export function splitSessionJson(serialized: string): SessionChunk[] {
  const count = Math.max(1, Math.ceil(serialized.length / SESSION_CHUNK_CHARS));
  return Array.from({ length: count }, (_, index) => ({
    index,
    count,
    data: serialized.slice(
      index * SESSION_CHUNK_CHARS,
      (index + 1) * SESSION_CHUNK_CHARS,
    ),
  }));
}

export function sessionChunkAt(
  serialized: string,
  index: number,
): SessionChunk & { total: number } {
  const count = Math.max(1, Math.ceil(serialized.length / SESSION_CHUNK_CHARS));
  if (!Number.isInteger(index) || index < 0 || index >= count) {
    throw new Error(`Invalid session chunk index ${index}`);
  }
  return {
    index,
    count,
    data: serialized.slice(
      index * SESSION_CHUNK_CHARS,
      (index + 1) * SESSION_CHUNK_CHARS,
    ),
    total: serialized.length,
  };
}

interface SaveTransfer {
  sessionId: string;
  count: number;
  parts: Map<number, string>;
  chars: number;
  startedAt: number;
}

interface LoadTransfer {
  sessionId: string;
  serialized: string;
  startedAt: number;
}

export class SessionTransfers {
  private saves = new Map<string, SaveTransfer>();
  private loads = new Map<string, LoadTransfer>();
  private pendingChars = 0;
  private readonly maxTransfers: number;
  private readonly maxPendingChars: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(
    limits: {
      maxTransfers?: number;
      maxPendingChars?: number;
      ttlMs?: number;
      now?: () => number;
    } = {},
  ) {
    this.maxTransfers = limits.maxTransfers ?? MAX_PENDING_SESSION_TRANSFERS;
    this.maxPendingChars = limits.maxPendingChars ?? MAX_PENDING_SESSION_CHARS;
    this.ttlMs = limits.ttlMs ?? CHUNK_TTL_MS;
    this.now = limits.now ?? Date.now;
  }

  get pendingTransfers(): number {
    return this.saves.size + this.loads.size;
  }

  get pendingCharCount(): number {
    return this.pendingChars;
  }

  discard(transferId: string): void {
    this.releaseSave(transferId);
    this.releaseLoad(transferId);
  }

  addChunk(
    sessionId: string,
    transferId: string,
    chunk: SessionChunk,
  ): { sessionId: string; serialized: string } | undefined {
    if (
      typeof sessionId !== "string" ||
      !sessionId ||
      typeof transferId !== "string" ||
      !transferId ||
      !Number.isInteger(chunk?.index) ||
      !Number.isInteger(chunk?.count) ||
      chunk.count < 1 ||
      chunk.count > Math.ceil(MAX_SESSION_CHARS / SESSION_CHUNK_CHARS) ||
      chunk.index < 0 ||
      chunk.index >= chunk.count ||
      typeof chunk.data !== "string" ||
      chunk.data.length > SESSION_CHUNK_CHARS ||
      chunk.data.length === 0 ||
      (chunk.index < chunk.count - 1 &&
        chunk.data.length !== SESSION_CHUNK_CHARS)
    ) {
      throw new Error("Invalid session chunk");
    }
    this.pruneExpired();
    let entry = this.saves.get(transferId);
    if (entry && entry.sessionId !== sessionId) {
      throw new Error("Session chunk transfer belongs to another session");
    }
    if (entry && entry.count !== chunk.count) {
      this.releaseSave(transferId);
      throw new Error("Invalid session chunk");
    }
    const existing = entry?.parts.get(chunk.index);
    if (existing !== undefined) {
      if (existing === chunk.data) return undefined;
      this.releaseSave(transferId);
      throw new Error("Invalid session chunk");
    }
    if (!entry) {
      this.checkCapacity(chunk.data.length);
      entry = {
        sessionId,
        count: chunk.count,
        parts: new Map(),
        chars: 0,
        startedAt: this.now(),
      };
      this.saves.set(transferId, entry);
    } else if (this.pendingChars + chunk.data.length > this.maxPendingChars) {
      this.releaseSave(transferId);
      throw new Error(
        "Session transfer memory limit reached; try saving again shortly",
      );
    }
    entry.parts.set(chunk.index, chunk.data);
    entry.chars += chunk.data.length;
    this.pendingChars += chunk.data.length;
    if (entry.chars > MAX_SESSION_CHARS) {
      this.releaseSave(transferId);
      throw new Error("Session is too large to save");
    }
    if (entry.parts.size < entry.count) return undefined;
    const serialized = Array.from({ length: entry.count }, (_, i) =>
      entry!.parts.get(i),
    ).join("");
    this.releaseSave(transferId);
    return { sessionId, serialized };
  }

  loadChunk(
    transferId: string,
    sessionId: string,
    index: number,
    loadSerialized: () => string,
  ): SessionChunk & { total: number } {
    if (
      typeof transferId !== "string" ||
      !transferId ||
      typeof sessionId !== "string" ||
      !sessionId ||
      !Number.isInteger(index) ||
      index < 0
    ) {
      throw new Error("Invalid session chunk");
    }
    this.pruneExpired();
    let entry = this.loads.get(transferId);
    if (entry && entry.sessionId !== sessionId) {
      throw new Error("Session chunk transfer belongs to another session");
    }
    if (!entry) {
      if (index !== 0) {
        throw new Error("Session load transfer expired; reopen the chat");
      }
      if (this.pendingTransfers >= this.maxTransfers) {
        throw new Error(
          "Too many session transfers in progress; try again shortly",
        );
      }
      const serialized = loadSerialized();
      if (typeof serialized !== "string" || !serialized) {
        throw new Error("Session not found");
      }
      if (serialized.length > MAX_SESSION_CHARS) {
        throw new Error("Session is too large to load");
      }
      if (this.pendingChars + serialized.length > this.maxPendingChars) {
        throw new Error(
          "Session transfer memory limit reached; try loading again shortly",
        );
      }
      entry = { sessionId, serialized, startedAt: this.now() };
      this.loads.set(transferId, entry);
      this.pendingChars += serialized.length;
    }
    const part = sessionChunkAt(entry.serialized, index);
    if (index === part.count - 1) {
      this.releaseLoad(transferId);
    }
    return part;
  }

  private checkCapacity(chars: number): void {
    if (this.pendingTransfers >= this.maxTransfers) {
      throw new Error(
        "Too many session transfers in progress; try again shortly",
      );
    }
    if (this.pendingChars + chars > this.maxPendingChars) {
      throw new Error(
        "Session transfer memory limit reached; try saving again shortly",
      );
    }
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const [id, entry] of this.saves) {
      if (now - entry.startedAt > this.ttlMs) this.releaseSave(id);
    }
    for (const [id, entry] of this.loads) {
      if (now - entry.startedAt > this.ttlMs) this.releaseLoad(id);
    }
  }

  private releaseSave(transferId: string): void {
    const entry = this.saves.get(transferId);
    if (!entry) return;
    this.pendingChars -= entry.chars;
    this.saves.delete(transferId);
  }

  private releaseLoad(transferId: string): void {
    const entry = this.loads.get(transferId);
    if (!entry) return;
    this.pendingChars -= entry.serialized.length;
    this.loads.delete(transferId);
  }
}
