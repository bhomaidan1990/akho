/**
 * Explicit allowlist-root guard for core code that touches the filesystem
 * directly under the global Continue dir (`~/.continue` /
 * `$CONTINUE_GLOBAL_DIR`) instead of going through the desktop
 * workspaceFsPolicy (which core cannot import: the policy lives in
 * desktop and is workspace-scoped).
 *
 * This is containment for paths core constructs itself (session files,
 * config, history, index, audit log, …). It is NOT a sandbox: most core
 * direct-fs sites still resolve by name with no fd pinning, several take
 * workspace/config-derived paths that are not routed through here at all
 * (see docs/security-fs-coverage.md for the audited list), and a symlink
 * swapped after the check can still redirect a later open. Do not
 * describe core as fully sandboxed on the basis of this guard.
 */
import * as fs from "fs";
import * as path from "path";

/**
 * Session ids become filenames (`sessions/<id>.json`) for read, write and
 * delete in history.ts. Anything that could escape that folder — path
 * separators, `..`, NUL, empty — is rejected before a path is built, so a
 * hostile or corrupted id (e.g. from a sessions.json entry) cannot turn
 * session load/delete into an arbitrary-file read/unlink.
 */
export function assertSafeSessionId(sessionId: string): void {
  if (
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    sessionId.includes("\0") ||
    sessionId.includes("/") ||
    sessionId.includes("\\") ||
    sessionId === "." ||
    sessionId === ".."
  ) {
    throw new Error(`Unsafe session id: ${JSON.stringify(sessionId)}`);
  }
}

/**
 * Resolve `segments` under `root` and throw unless the result stays
 * inside `root`, judged on the canonical path of the nearest existing
 * ancestor (so a symlinked component pointing outside is caught for
 * not-yet-created targets too). Returns the lexical resolved path.
 */
export function resolveWithinRoot(root: string, ...segments: string[]): string {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, ...segments);
  const rel = path.relative(resolvedRoot, resolved);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`Path escapes its allowlist root: ${resolved}`);
  }
  // Canonical check: walk to the nearest existing ancestor, realpath it,
  // and require the re-appended remainder to stay under the real root.
  let canonicalRoot: string;
  try {
    canonicalRoot = fs.realpathSync(resolvedRoot);
  } catch {
    return resolved; // root does not exist yet; lexical check already passed
  }
  const remainder: string[] = [];
  let current = resolved;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    remainder.unshift(path.basename(current));
    current = parent;
  }
  const canonical = path.join(fs.realpathSync(current), ...remainder);
  const canonicalRel = path.relative(canonicalRoot, canonical);
  if (
    canonicalRel === ".." ||
    canonicalRel.startsWith(".." + path.sep) ||
    path.isAbsolute(canonicalRel)
  ) {
    throw new Error(`Path escapes its allowlist root: ${resolved}`);
  }
  return resolved;
}
