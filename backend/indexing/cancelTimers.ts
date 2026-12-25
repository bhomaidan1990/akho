/**
 * Abort-aware timer helpers for indexing.
 *
 * The pause/wait loops in CodebaseIndexer previously slept on bare
 * setTimeout with no cancellation check, so pause+cancel (or cancel while
 * waiting for the DB lock) hung forever holding the index lock.
 */

/** Sleep that resolves early (with `false`) when `signal` aborts. */
export function sleepAbortable(
  ms: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Wait while `isPaused()` holds, polling every `pollMs`.
 * Returns true when unpaused, false when aborted while paused.
 */
export async function waitWhilePaused(
  isPaused: () => boolean,
  signal?: AbortSignal,
  pollMs: number = 100,
): Promise<boolean> {
  while (isPaused()) {
    if (!(await sleepAbortable(pollMs, signal))) {
      return false;
    }
  }
  return !signal?.aborted;
}
