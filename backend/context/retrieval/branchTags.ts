import type { BranchAndDir } from "../../";

/**
 * Branch-tag resolution for retrieval.
 *
 * Previously retrieval raced `Promise.all(dirs.map(getBranch))` against a
 * single 500ms timeout resolving to `["NONE"]`: with more than one
 * workspace dir, `branches[i]` was `undefined` for i > 0 on timeout and
 * retrieval silently missed everything indexed under the real branch;
 * single-dir timeout yielded "NONE" != indexed branch, i.e. empty
 * codebase context with no signal. The timer was also never cleared.
 *
 * Now each dir gets its own timeout, falling back to that dir's
 * last-known branch (cached from any successful lookup, indexing or
 * retrieval), and only to "NONE" when the branch was never known --
 * matching the tag the indexer writes when getBranch fails.
 */

/** Normalize a raw branch value into the tag used on both sides. */
export function normalizeBranchTag(branch: string | undefined | null): string {
  const trimmed = branch?.trim();
  return trimmed ? trimmed : "NONE";
}

/** Last successfully resolved branch per directory. */
const lastKnownBranchByDir = new Map<string, string>();

export function rememberBranchTag(directory: string, branch: string): void {
  lastKnownBranchByDir.set(directory, normalizeBranchTag(branch));
}

export function lastKnownBranchTag(directory: string): string | undefined {
  return lastKnownBranchByDir.get(directory);
}

/** Test hook: forget all cached branches. */
export function clearBranchTagCache(): void {
  lastKnownBranchByDir.clear();
}

async function resolveBranchForDir(
  directory: string,
  getBranch: (dir: string) => Promise<string>,
  timeoutMs: number,
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const branch = await Promise.race([
      getBranch(directory),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
    if (branch !== undefined) {
      const tag = normalizeBranchTag(branch);
      lastKnownBranchByDir.set(directory, tag);
      return tag;
    }
  } catch {
    // fall through to last-known / NONE
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
  return lastKnownBranchByDir.get(directory) ?? "NONE";
}

export async function resolveBranchTags(
  workspaceDirs: string[],
  getBranch: (dir: string) => Promise<string>,
  timeoutMs: number = 500,
): Promise<BranchAndDir[]> {
  return Promise.all(
    workspaceDirs.map(async (directory) => ({
      directory,
      branch: await resolveBranchForDir(directory, getBranch, timeoutMs),
    })),
  );
}
