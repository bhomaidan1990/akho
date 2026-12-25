/**
 * Ordering for one batch of tool calls generated together.
 *
 * Consecutive proven read-only calls may run in parallel. Every other
 * call (side-effecting, unknown, or stateful despite a read-only hint)
 * is a sequential barrier: it starts only after every earlier call has
 * settled, and no later call starts until it has settled. Results are
 * settled in call order, never completion order, so traces and tool
 * messages read the way the model issued the calls.
 *
 * Identical parallel-safe calls are split into separate groups. The
 * repeat then starts after the first call completed, so the duplicate
 * guard can return the previous result instead of re-executing.
 */
export const MAX_PARALLEL_READONLY_CALLS = 4;

export interface ToolCallSchedulingOptions<T> {
  isParallelSafe: (call: T) => boolean;
  canonicalKey?: (call: T) => string;
  maxParallel?: number;
}

export function groupToolCallsForExecution<T>(
  calls: readonly T[],
  options: ToolCallSchedulingOptions<T>,
): T[][] {
  const maxParallel = Math.max(
    1,
    options.maxParallel ?? MAX_PARALLEL_READONLY_CALLS,
  );
  const groups: T[][] = [];
  let current: T[] = [];
  let currentKeys = new Set<string>();

  const flush = () => {
    if (current.length > 0) {
      groups.push(current);
      current = [];
      currentKeys = new Set<string>();
    }
  };

  for (const call of calls) {
    if (!options.isParallelSafe(call)) {
      flush();
      groups.push([call]);
      continue;
    }
    const key = options.canonicalKey?.(call);
    if (
      current.length >= maxParallel ||
      (key !== undefined && currentKeys.has(key))
    ) {
      flush();
    }
    current.push(call);
    if (key !== undefined) {
      currentKeys.add(key);
    }
  }
  flush();
  return groups;
}

/**
 * Runs groups sequentially and calls inside a group concurrently.
 * The settle callback runs after each group, sequentially in call order, for
 * every fulfilled call. If any call or settle fails, the remaining
 * fulfilled calls in that group are still settled in order, later
 * groups never start, and the first error in call order is thrown.
 * Returns results in call order.
 */
export async function runToolCallsInOrder<T, R>(
  calls: readonly T[],
  options: ToolCallSchedulingOptions<T>,
  execute: (call: T) => Promise<R>,
  settle?: (call: T, result: R) => Promise<void>,
): Promise<R[]> {
  const results: R[] = [];
  for (const group of groupToolCallsForExecution(calls, options)) {
    const outcomes = await Promise.allSettled(
      group.map((call) => execute(call)),
    );
    let firstError: unknown;
    let hasError = false;
    for (let index = 0; index < group.length; index++) {
      const outcome = outcomes[index];
      if (outcome.status === "rejected") {
        if (!hasError) {
          firstError = outcome.reason;
          hasError = true;
        }
        continue;
      }
      results.push(outcome.value);
      if (settle) {
        try {
          await settle(group[index], outcome.value);
        } catch (error) {
          if (!hasError) {
            firstError = error;
            hasError = true;
          }
        }
      }
    }
    if (hasError) {
      throw firstError;
    }
  }
  return results;
}
