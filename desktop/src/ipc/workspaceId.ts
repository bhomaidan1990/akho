/**
 * Stable workspace identity (Phase 2 PR-2.1, ADR-03).
 *
 * `workspace_id` scopes every durable edit transaction, so it must
 * survive app restarts: a fresh random UUID per launch would orphan
 * every `proposed` transaction in the userData SQLite DB and make
 * restore-after-restart impossible. The id is therefore derived
 * deterministically (UUID-shaped SHA-256) from the canonical workspace
 * path. Same folder -> same id across launches, engines, and symlink
 * spellings; different folders -> different ids. It is an identifier,
 * not a secret: knowing it grants nothing, settlement still requires
 * the tx_id and runs inside that workspace's own engine.
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

/** Canonical dedupe key: realpath when it exists, else resolved path. */
export function canonicalWorkspacePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Deterministic UUID (version-5 layout) for a workspace path. */
export function workspaceIdForPath(path: string): string {
  const canonical = canonicalWorkspacePath(path);
  const hash = createHash("sha256")
    .update("continue-workspace\0")
    .update(canonical)
    .digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = bytes.toString("hex");
  return (
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
    `${hex.slice(16, 20)}-${hex.slice(20)}`
  );
}
