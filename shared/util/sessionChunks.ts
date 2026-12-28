export const SESSION_CHUNK_CHARS = 1_000_000;
export const SESSION_INLINE_MAX_CHARS = 4_000_000;
const MAX_SESSION_CHARS = 512_000_000;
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
  const chunks = splitSessionJson(serialized);
  if (!Number.isInteger(index) || index < 0 || index >= chunks.length) {
    throw new Error(`Invalid session chunk index ${index}`);
  }
  return { ...chunks[index], total: serialized.length };
}

export class SessionChunkAssembler {
  private pending = new Map<
    string,
    { count: number; parts: Map<number, string>; startedAt: number }
  >();

  add(sessionId: string, chunk: SessionChunk): string | undefined {
    if (
      typeof sessionId !== "string" ||
      !sessionId ||
      !Number.isInteger(chunk?.index) ||
      !Number.isInteger(chunk?.count) ||
      chunk.count < 1 ||
      chunk.index < 0 ||
      chunk.index >= chunk.count ||
      typeof chunk.data !== "string" ||
      chunk.data.length > SESSION_CHUNK_CHARS
    ) {
      throw new Error("Invalid session chunk");
    }
    const now = Date.now();
    for (const [id, entry] of this.pending) {
      if (now - entry.startedAt > CHUNK_TTL_MS) this.pending.delete(id);
    }
    let entry = this.pending.get(sessionId);
    if (!entry || entry.count !== chunk.count || chunk.index === 0) {
      entry = { count: chunk.count, parts: new Map(), startedAt: now };
      this.pending.set(sessionId, entry);
    }
    entry.parts.set(chunk.index, chunk.data);
    const total = [...entry.parts.values()].reduce(
      (sum, part) => sum + part.length,
      0,
    );
    if (total > MAX_SESSION_CHARS) {
      this.pending.delete(sessionId);
      throw new Error("Session is too large to save");
    }
    if (entry.parts.size < entry.count) return undefined;
    this.pending.delete(sessionId);
    return Array.from({ length: entry.count }, (_, i) =>
      entry!.parts.get(i),
    ).join("");
  }
}
