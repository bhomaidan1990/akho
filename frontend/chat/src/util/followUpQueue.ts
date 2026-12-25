export interface QueuedFollowUp<T, M = unknown> {
  id: string;
  editorState: T;
  modifiers: M;
  steer?: boolean;
}

export function moveQueued<T, M>(
  queue: QueuedFollowUp<T, M>[],
  id: string,
  delta: -1 | 1,
): QueuedFollowUp<T, M>[] {
  const i = queue.findIndex((x) => x.id === id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= queue.length) return queue;
  const next = [...queue];
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}

export function steerQueued<T, M>(
  queue: QueuedFollowUp<T, M>[],
  id: string,
): QueuedFollowUp<T, M>[] {
  const item = queue.find((x) => x.id === id);
  if (!item) return queue;
  return [
    { ...item, steer: true },
    ...queue.filter((x) => x.id !== id).map((x) => ({ ...x, steer: false })),
  ];
}

export function removeQueued<T, M>(
  queue: QueuedFollowUp<T, M>[],
  id: string,
): QueuedFollowUp<T, M>[] {
  return queue.filter((x) => x.id !== id);
}

export interface StoredFollowUpQueue<T, M = unknown> {
  items: QueuedFollowUp<T, M>[];
  paused: boolean;
}

export const STOP_REQUEST_EVENT = "continue:stop-request";

export function requestStop(): void {
  window.dispatchEvent(new Event(STOP_REQUEST_EVENT));
}

/** Parse both the current stored shape and the legacy bare-array shape. */
export function parseStoredQueue<T, M>(
  raw: string | null,
): StoredFollowUpQueue<T, M> {
  try {
    const parsed = JSON.parse(raw ?? "[]");
    if (Array.isArray(parsed)) return { items: parsed, paused: false };
    if (parsed && Array.isArray(parsed.items)) {
      return { items: parsed.items, paused: parsed.paused === true };
    }
  } catch {}
  return { items: [], paused: false };
}

export function shouldAutoSendQueue(
  isStreaming: boolean,
  paused: boolean,
  queueLength: number,
): boolean {
  return !isStreaming && !paused && queueLength > 0;
}
