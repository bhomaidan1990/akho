export interface APIError extends Error {
  response?: Response;
}

export const RETRY_AFTER_HEADER = "Retry-After";

export function isOllamaLlamaServerStartTimeout(error: unknown): boolean {
  if (error && typeof error === "object") {
    if (
      (error as { ollamaLlamaServerStart?: boolean }).ollamaLlamaServerStart ===
      true
    ) {
      return true;
    }
  }
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /timed out waiting for llama-server/i.test(msg);
}

export const OLLAMA_RUNTIME_WAIT_MS = 5 * 60_000;

async function sleepMs(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("Aborted");
  }
  if (!signal) {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason ?? new Error("Aborted"));
    };
    signal.addEventListener("abort", onAbort);
  });
}

export async function waitForOllamaLlamaServer<T>(
  apiCall: () => Promise<T>,
  options: {
    deadlineMs?: number;
    signal?: AbortSignal | null;
    onWaiting?: (info: { attempt: number; delaySec: number }) => void;
    sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  } = {},
): Promise<T> {
  const deadline = Date.now() + (options.deadlineMs ?? OLLAMA_RUNTIME_WAIT_MS);
  const sleep = options.sleep ?? sleepMs;
  let attempt = 0;
  while (true) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error("Aborted");
    }
    try {
      return await apiCall();
    } catch (error) {
      const remainingMs = deadline - Date.now();
      if (!isOllamaLlamaServerStartTimeout(error) || remainingMs <= 0) {
        throw error;
      }
      const delaySec = Math.min(5 + attempt, 15);
      options.onWaiting?.({ attempt, delaySec });
      attempt += 1;
      if (delaySec * 1000 >= remainingMs) {
        await sleep(remainingMs, options.signal);
        throw error;
      }
      await sleep(delaySec * 1000, options.signal);
    }
  }
}

const withExponentialBackoff = async <T>(
  apiCall: () => Promise<T>,
  maxTries = 5,
  initialDelaySeconds = 1,
  maxRetryAfterSeconds = 60,
) => {
  let rateLimitError: APIError | undefined;
  for (let attempt = 0; attempt < maxTries; attempt++) {
    try {
      const result = await apiCall();
      return result;
    } catch (error: any) {
      const lowerMessage = (error.message ?? "").toLowerCase();
      if (
        (error as APIError).response?.status === 429 ||
        /"code"\s*:\s*429/.test(error.message ?? "") ||
        lowerMessage.includes("overloaded") ||
        lowerMessage.includes("malformed json")
      ) {
        const retryAfter = parseInt(
          (error as APIError).response?.headers?.get(RETRY_AFTER_HEADER) ?? "",
          10,
        );
        const delay = Number.isNaN(retryAfter)
          ? initialDelaySeconds * 2 ** attempt
          : retryAfter;
        if (retryAfter > maxRetryAfterSeconds) {
          throw error;
        }
        if ((error as APIError).response?.status === 429) {
          rateLimitError = error;
        }
        console.log(
          `Hit rate limit. Retrying in ${delay} seconds (attempt ${
            attempt + 1
          })`,
        );
        await new Promise((resolve) => setTimeout(resolve, delay * 1000));
      } else {
        throw error;
      }
    }
  }
  const detail = rateLimitError ? `: ${rateLimitError.message}` : "";
  throw new Error(`Failed to make API call after ${maxTries} retries${detail}`);
};

export { withExponentialBackoff };
