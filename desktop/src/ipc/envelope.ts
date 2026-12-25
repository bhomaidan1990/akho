/**
 * IPC envelope hardening (ADR-04 / PR-1.5).
 *
 * Single validation point for main<->engine and renderer->main messages.
 * Envelope fields are additive on the wire (`schemaVersion`,
 * `engineGeneration`, `workspaceId`) so the existing GUI, which does not
 * stamp them, keeps working: main stamps on send and enforces on receive
 * from the engine. A message that *does* carry a stale generation or an
 * unsupported schemaVersion is rejected (fail closed), never reinterpreted.
 */
import { z } from "zod";

export const IPC_SCHEMA_VERSION = 1;
export const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

export const envelopeSchema = z.object({
  messageType: z.string().min(1).max(200),
  messageId: z.string().min(1).max(200),
  data: z.unknown().optional(),
  schemaVersion: z.number().int().positive().optional(),
  engineGeneration: z.number().int().nonnegative().optional(),
  workspaceId: z.string().min(1).max(200).optional(),
});

export type IpcEnvelope = z.infer<typeof envelopeSchema> & { data: any };

export type EnvelopeRejection =
  | "oversized"
  | "malformed"
  | "unsupported-version"
  | "stale-generation"
  | "wrong-workspace";

export interface EnvelopeContext {
  /** Current engine generation; messages stamped with another are stale. */
  engineGeneration?: number;
  /** Expected workspace id, when the channel is workspace-scoped. */
  workspaceId?: string;
  maxBytes?: number;
}

export type EnvelopeResult =
  | { ok: true; message: IpcEnvelope }
  | { ok: false; reason: EnvelopeRejection; detail: string };

export class LineBuffer {
  private rest = "";
  private dropping = false;
  private maxLength: number;

  constructor(maxLength = MAX_MESSAGE_BYTES) {
    this.maxLength = maxLength;
  }

  push(text: string): string[] {
    const lines = (this.rest + text).split("\r\n");
    this.rest = lines.pop()!;
    if (this.dropping && lines.length) {
      lines.shift();
      this.dropping = false;
    }
    if (this.rest.length > this.maxLength) {
      if (!this.dropping) console.error("Dropping an oversized IPC line");
      this.dropping = true;
      this.rest = this.rest.endsWith("\r") ? "\r" : "";
    }
    return lines.filter(Boolean);
  }
}

/** Validate a raw line/object. Never logs payload contents. */
export function validateEnvelope(
  raw: unknown,
  ctx: EnvelopeContext = {},
): EnvelopeResult {
  const maxBytes = ctx.maxBytes ?? MAX_MESSAGE_BYTES;
  if (typeof raw === "string" && Buffer.byteLength(raw) > maxBytes) {
    return { ok: false, reason: "oversized", detail: `>${maxBytes} bytes` };
  }
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return { ok: false, reason: "malformed", detail: "invalid JSON" };
    }
  }
  const parsed = envelopeSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      reason: "malformed",
      detail: parsed.error.issues
        .map((i) => `${i.path.join(".")}: ${i.code}`)
        .join("; "),
    };
  }
  const msg = parsed.data as IpcEnvelope;
  if (
    msg.schemaVersion !== undefined &&
    msg.schemaVersion !== IPC_SCHEMA_VERSION
  ) {
    return {
      ok: false,
      reason: "unsupported-version",
      detail: `schemaVersion ${msg.schemaVersion}`,
    };
  }
  if (
    ctx.engineGeneration !== undefined &&
    msg.engineGeneration !== undefined &&
    msg.engineGeneration !== ctx.engineGeneration
  ) {
    return {
      ok: false,
      reason: "stale-generation",
      detail: `generation ${msg.engineGeneration} != ${ctx.engineGeneration}`,
    };
  }
  if (
    ctx.workspaceId !== undefined &&
    msg.workspaceId !== undefined &&
    msg.workspaceId !== ctx.workspaceId
  ) {
    return { ok: false, reason: "wrong-workspace", detail: "workspaceId" };
  }
  return { ok: true, message: msg };
}

export function stampEnvelope<T extends object>(
  msg: T,
  ctx: EnvelopeContext,
): T & {
  schemaVersion: number;
  engineGeneration?: number;
  workspaceId?: string;
} {
  return {
    ...msg,
    schemaVersion: IPC_SCHEMA_VERSION,
    ...(ctx.engineGeneration !== undefined
      ? { engineGeneration: ctx.engineGeneration }
      : {}),
    ...(ctx.workspaceId !== undefined ? { workspaceId: ctx.workspaceId } : {}),
  };
}

/** Fail-closed handshake: both sides must agree on schemaVersion. */
export function checkHandshake(peer: unknown): EnvelopeResult {
  const schema = z.object({
    schemaVersion: z.literal(IPC_SCHEMA_VERSION),
    engineGeneration: z.number().int().nonnegative(),
  });
  const parsed = schema.safeParse(peer);
  if (!parsed.success) {
    return { ok: false, reason: "unsupported-version", detail: "handshake" };
  }
  return {
    ok: true,
    message: {
      messageType: "ipc/handshake",
      messageId: "handshake",
      data: parsed.data,
      ...parsed.data,
    },
  };
}

export class IpcRequestError extends Error {
  code: "timeout" | "engine-exit" | "stale-generation";
  constructor(
    code: "timeout" | "engine-exit" | "stale-generation",
    message: string,
  ) {
    super(message);
    this.name = "IpcRequestError";
    this.code = code;
  }
}

/**
 * Pending request/response correlation with timeout and bulk rejection
 * on engine exit / generation change. Late (stale) responses are dropped.
 */
export class PendingRequests<T = any> {
  private pending = new Map<
    string,
    {
      resolve: (v: T) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      generation?: number;
    }
  >();

  private timeoutMs: number;
  constructor(timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    this.timeoutMs = timeoutMs;
  }

  get size() {
    return this.pending.size;
  }

  register(messageId: string, generation?: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(messageId);
        reject(
          new IpcRequestError("timeout", `IPC request timed out: ${messageId}`),
        );
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(messageId, { resolve, reject, timer, generation });
    });
  }

  /** Returns false when the response is unknown/stale and was dropped. */
  settle(messageId: string, value: T, generation?: number): boolean {
    const entry = this.pending.get(messageId);
    if (!entry) {
      return false;
    }
    if (
      entry.generation !== undefined &&
      generation !== undefined &&
      entry.generation !== generation
    ) {
      return false; // stale response: drop, keep pending until timeout/exit
    }
    clearTimeout(entry.timer);
    this.pending.delete(messageId);
    entry.resolve(value);
    return true;
  }

  rejectAll(code: "engine-exit" | "stale-generation", message: string) {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new IpcRequestError(code, message));
      this.pending.delete(id);
    }
  }
}
