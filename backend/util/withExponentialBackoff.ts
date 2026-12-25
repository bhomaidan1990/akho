export interface APIError extends Error {
  response?: Response;
}

export const RETRY_AFTER_HEADER = "Retry-After";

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
        throw error; // Re-throw other errors
      }
    }
  }
  const detail = rateLimitError ? `: ${rateLimitError.message}` : "";
  throw new Error(`Failed to make API call after ${maxTries} retries${detail}`);
};

export { withExponentialBackoff };
