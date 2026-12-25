import type { ContinueUIConfig, ModelDescription } from "@continuedev/shared";

type Waiter = { isOnScreen: () => boolean; start: () => void };

const queues = new Map<string, { running: number; waiting: Waiter[] }>();

export const getLocalRequestLimit = (ui?: ContinueUIConfig) =>
  ui?.localRequestLimit ?? 1;

export const getCloudRequestLimit = (ui?: ContinueUIConfig) =>
  ui?.cloudRequestLimit ?? 3;

export function modelQueue(
  { underlyingProviderName, apiBase = "" }: ModelDescription,
  ui?: ContinueUIConfig,
) {
  return underlyingProviderName === "ollama"
    ? {
        key: `ollama:${apiBase.replace("//127.0.0.1", "//localhost").replace(/\/+$/, "")}`,
        limit: getLocalRequestLimit(ui),
        name: "local model" as const,
      }
    : {
        key: "cloud",
        limit: getCloudRequestLimit(ui),
        name: "cloud model" as const,
      };
}

export function takeTurn({
  key,
  limit,
  signal,
  isOnScreen,
  onWait,
}: {
  key: string;
  limit: number;
  signal: AbortSignal;
  isOnScreen: () => boolean;
  onWait: () => void;
}): (() => void) | Promise<(() => void) | undefined> {
  const queue = queues.get(key) ?? { running: 0, waiting: [] };
  queues.set(key, queue);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    signal.removeEventListener("abort", release);
    const next = Math.max(
      queue.waiting.findIndex((waiter) => waiter.isOnScreen()),
      0,
    );
    const [waiter] = queue.waiting.splice(next, 1);
    if (waiter) waiter.start();
    else queue.running--;
  };
  const start = () => {
    signal.addEventListener("abort", release, { once: true });
    return release;
  };

  if (queue.running < limit) {
    queue.running++;
    return start();
  }
  onWait();
  return new Promise((resolve) => {
    const cancel = () => {
      queue.waiting.splice(queue.waiting.indexOf(waiter), 1);
      resolve(undefined);
    };
    const waiter: Waiter = {
      isOnScreen,
      start: () => {
        signal.removeEventListener("abort", cancel);
        resolve(start());
      },
    };
    queue.waiting.push(waiter);
    signal.addEventListener("abort", cancel, { once: true });
  });
}
