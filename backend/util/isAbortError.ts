/**
 * Unified abort error detection.
 * Covers all known abort patterns in the Continue codebase:
 * - String literal "cancel" (streaming cancellation)
 * - Error with name "AbortError" (node-fetch, DOM)
 * - Error with code "ABORT_ERR" (Node.js AbortSignal)
 * - DOMException with name "AbortError" (browser/Node.js 18+)
 * - Plain objects with name "AbortError" (serialized errors)
 * - Wrappers whose `cause` chain contains any of the above (undici/fetch
 *   surfaces aborts as `TypeError: fetch failed` with the DOMException
 *   AbortError nested in `cause`; stream readers do the same)
 */
export function isAbortError(error: unknown): boolean {
  // Walk the cause chain, bounded and cycle-safe: a self-referential
  // cause must not hang the caller on the cancellation path.
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 10; depth++) {
    if (current === null || current === undefined) return false;
    if (seen.has(current)) return false;
    seen.add(current);

    // String-based "cancel" (used in Continue streaming path)
    if (current === "cancel") return true;

    // Standard Error objects
    if (current instanceof Error) {
      if (current.name === "AbortError") return true;
      if ("code" in current && (current as any).code === "ABORT_ERR") {
        return true;
      }
    }

    // DOMException (browser/Node.js 18+)
    // In some runtimes DOMException does not extend Error, so check separately.
    if (
      typeof DOMException !== "undefined" &&
      current instanceof DOMException &&
      current.name === "AbortError"
    ) {
      return true;
    }

    // Plain objects with name property (e.g. serialized errors across boundaries)
    if (typeof current === "object" && "name" in current) {
      const name = (current as any).name;
      if (typeof name === "string" && name === "AbortError") return true;
    }

    current = typeof current === "object" ? (current as any).cause : undefined;
  }
  return false;
}
