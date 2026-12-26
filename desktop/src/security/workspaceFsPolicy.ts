/**
 * workspaceFsPolicy — the sole path allow/deny entry point for workspace
 * filesystem access in the desktop app (ADR-01, PR-1.1).
 *
 * NodeIde (engine) and the main-process `fs:list/read/write` IPC handlers
 * must authorize every path through here; neither performs its own ad-hoc
 * containment check. Core code that touches the filesystem directly (config
 * loading, session history, indexing internals) is NOT covered by this
 * policy yet — do not describe the app as fully sandboxed on its basis.
 *
 * Deny-by-default:
 * - Relative paths resolve only against the workspace root, never the
 *   process CWD, and must stay lexically inside it (`..` escapes denied).
 * - Absolute paths must canonicalize (realpath of the target, or of the
 *   nearest existing ancestor for not-yet-created write targets) to a
 *   location inside the workspace root, or — for `read`/`list` only —
 *   inside an explicitly registered read-only root (the legitimate
 *   `~/.continue` config/rules/skills root; see defaultContinueReadRoots).
 *   Symlinks/junctions pointing outside are therefore denied; symlinks
 *   whose target stays inside are allowed. A registered read-only root
 *   that does not exist yet (an optional dir such as `~/.agents/skills`)
 *   canonicalizes via its nearest existing ancestor instead of being
 *   dropped: probing it or a path under it is then an authorized
 *   read/list that fails with ENOENT in the caller, not a policy denial
 *   spamming the audit log on every config load. Writes/deletes and
 *   sensitive paths under it are still denied, and paths outside every
 *   registered root are still denied and audited whether or not they
 *   exist — there is no pre-policy existence probe.
 * - Sensitive paths (`.env*`, key material, `.git/`, cloud/SSH credential
 *   dirs, …) are denied even inside an allowed root, checked on both the
 *   requested path and the canonical path, case-insensitively.
 * - Unknown intent, empty/NUL-bearing input, non-`file:` URIs, and an
 *   unresolvable workspace root all deny.
 *
 * Residual risk — TOCTOU: check-then-open is inherently racy. A symlink
 * swapped between the realpath check here and the caller's open can
 * redirect access. Node/Electron offer no portable openat2-style
 * dirfd-relative open, so a documented residual TOCTOU window remains
 * against a local actor who can already write to the workspace
 * concurrently. Mitigations in place: canonicalization happens as late as
 * possible, sensitive paths are never followed, and callers perform the
 * actual I/O through safeFs.ts (`O_NOFOLLOW` open of this canonical path
 * — legitimate symlink-inside-workspace reads still work because the
 * link was already resolved here — plus re-authorization and dev+inode
 * verification, fd-pinned reads, and parent-verified atomic writes).
 * That narrows the window; it does not close it. This residual is
 * accepted per ADR-01 and must not be described as fully closed. See
 * docs/security-fs-coverage.md for the full coverage audit.
 */
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type FsIntent = "read" | "write" | "list" | "delete";

const FS_INTENTS: ReadonlySet<string> = new Set([
  "read",
  "write",
  "list",
  "delete",
]);

/** A path that has passed the policy. Callers must not fabricate one. */
export type AuthorizedPath = string & {
  readonly __workspaceFsPolicyBrand: "AuthorizedPath";
};

export class WorkspaceFsPolicyError extends Error {
  readonly code = "WORKSPACE_FS_POLICY_DENIED";
  readonly reason: string;
  constructor(reason: string) {
    super(`Workspace filesystem policy denied access: ${reason}`);
    this.name = "WorkspaceFsPolicyError";
    this.reason = reason;
  }
}

export interface WorkspaceFsPolicyAuditEvent {
  intent: string;
  reason: string;
  /** sha256 of the requested target; never the path or file contents. */
  pathHash: string;
}

export interface WorkspaceFsPolicyOptions {
  /** Workspace root: plain path or `file:` URI. Read/write/list/delete. */
  workspaceRoot: string;
  /**
   * Extra roots allowed for `read`/`list` only (plain paths or `file:`
   * URIs). Writes/deletes there are denied. Sensitive paths inside them
   * are still denied (e.g. `~/.continue/.env`). A root that does not
   * exist yet is kept (canonicalized via its nearest existing ancestor)
   * so optional dirs can be probed without a denial per probe; the
   * caller's I/O then reports the absence (ENOENT).
   */
  readOnlyRoots?: string[];
  /**
   * Extra path segments denied anywhere under an allowed root, beyond the
   * built-in sensitive list. The workbench IPC passes `["node_modules"]`
   * to preserve its previous explorer behavior; NodeIde does not, so
   * indexing/tool reads of dependencies keep working (writes/deletes
   * under `node_modules` are denied for every caller).
   */
  denySegments?: string[];
  /** Platform whose lexical path rules apply. Defaults to the host. */
  platform?: NodeJS.Platform;
  /** Denial audit sink. Defaults to a redacted `console.warn`. */
  onDeny?: (event: WorkspaceFsPolicyAuditEvent) => void;
}

export interface WorkspaceFsPolicy {
  authorize(target: string, intent: FsIntent): AuthorizedPath;
  /**
   * Lexically resolved spelling of a target (relative paths against
   * the workspace root), without canonicalizing symlinks. Not an
   * authorization: callers must authorize first. Rename uses it to
   * detect that the named source itself is a symlink, which the
   * canonical authorized path would hide.
   */
  lexicalPath(target: string): string;
  /** True for names listings must hide (`.git`, `node_modules`, sensitive). */
  isHiddenEntryName(name: string): boolean;
}

/**
 * The legitimate global Continue root (`$CONTINUE_GLOBAL_DIR` or
 * `~/.continue`): config, rules, skills and session data live
 * there and NodeIde reads them. Registered read-only; the sensitive
 * denylist still blocks `.env`, `trustedMcpServers.json`, etc. inside it.
 */
export function defaultContinueReadRoots(): string[] {
  return [process.env.CONTINUE_GLOBAL_DIR ?? path.join(homedir(), ".continue")];
}

const PRIVATE_GLOBAL_ENTRIES: ReadonlySet<string> = new Set([
  "app-config.yaml",
  "config.yaml",
  "config.json",
  "config.ts",
  "out",
  ".configs",
  "sessions",
  "index",
  "audit",
  "dev_data",
  "logs",
]);

export function isContinueGlobalRoot(canonicalPath: string): boolean {
  return defaultContinueReadRoots().some(
    (root) => canonicalize(path.resolve(toPlainPath(root))) === canonicalPath,
  );
}

// ---------------------------------------------------------------------------
// Sensitive-path denylist (lexical, platform-aware; also used by tests for
// the documented Windows corpus on POSIX hosts).
// ---------------------------------------------------------------------------

const SENSITIVE_SEGMENTS: ReadonlySet<string> = new Set([
  ".git",
  ".aws",
  ".ssh",
  ".gnupg",
  ".gpg",
  ".kube",
  ".azure",
  ".gcp",
  ".docker",
  "secrets",
  ".secrets",
]);

const SENSITIVE_BASENAMES: ReadonlySet<string> = new Set([
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".envrc",
  "credentials",
  "trustedmcpservers.json",
  // Durable permission audit log (Phase 3D): denied so the model cannot
  // read/rewrite its own audit trail. Carried over from the reverted
  // PR-1.6 tier-1 list into this (PR-1.1) denylist.
  "permission-audit.jsonl",
]);

const SENSITIVE_BASENAME_PATTERNS: readonly RegExp[] = [
  /^\.env($|\.)/, // .env, .env.local, … (examples exempted below)
  /\.env$/, // prod.env
  /^id_(rsa|ed25519|ecdsa|dsa)/,
  /\.(pem|key|p12|pfx|jks|keystore|truststore|kdbx)$/,
  /\.tfstate($|\.)/,
  /\.(secret|secrets|token)$/,
];

const ENV_EXAMPLE = /^\.env\.(example|sample|template|dist)$/;

function normalizeSegment(segment: string, platform: NodeJS.Platform): string {
  let normalized = segment.toLowerCase();
  if (platform === "win32") {
    // Windows strips trailing dots/spaces and treats `name:stream` as an
    // alternate data stream of `name`; compare against the effective name.
    normalized = normalized.replace(/[. ]+$/, "");
    const ads = normalized.indexOf(":");
    if (ads > 0) {
      normalized = normalized.slice(0, ads);
    }
  }
  return normalized;
}

function splitSegments(target: string, platform: NodeJS.Platform): string[] {
  const separators = platform === "win32" ? /[\\/]+/ : /\/+/;
  return target.split(separators).filter((part) => part !== "" && part !== ".");
}

/**
 * Lexical sensitive-path check over every segment of `target` (callers pass
 * the path relative to the matched root, so a workspace that merely lives
 * under e.g. `~/.ssh` is judged by what is inside it). Returns a reason
 * string, or null when the path is not sensitive.
 */
export function sensitivePathReason(
  target: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const segments = splitSegments(target, platform).map((segment) =>
    normalizeSegment(segment, platform),
  );
  for (const segment of segments) {
    if (SENSITIVE_SEGMENTS.has(segment)) {
      return "sensitive path segment";
    }
  }
  const basename = segments[segments.length - 1];
  if (basename !== undefined && !ENV_EXAMPLE.test(basename)) {
    if (SENSITIVE_BASENAMES.has(basename)) {
      return "sensitive file";
    }
    if (SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(basename))) {
      return "sensitive file";
    }
  }
  return null;
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/;

/**
 * Lexical well-formedness that must hold regardless of containment:
 * NUL bytes, and on Windows drive-relative paths (`C:foo`), alternate
 * data streams (`file.txt:hidden`), trailing dot/space segments (which
 * Windows silently strips, defeating naive name checks), and reserved
 * device names. Returns a reason string, or null when well-formed.
 */
export function malformedPathReason(
  target: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (target.includes("\0")) {
    return "NUL byte in path";
  }
  if (platform !== "win32") {
    return null;
  }
  if (/^[a-zA-Z]:(?![\\/])/.test(target)) {
    return "drive-relative path";
  }
  for (const segment of splitSegments(target, platform)) {
    if (/^[a-zA-Z]:$/.test(segment)) {
      continue; // the drive segment itself
    }
    if (segment.includes(":")) {
      return "alternate data stream";
    }
    if (/[. ]$/.test(segment) && segment !== "..") {
      return "trailing dot/space segment";
    }
    if (WINDOWS_RESERVED.test(segment.toLowerCase())) {
      return "reserved device name";
    }
  }
  return null;
}

/**
 * Pure lexical containment (no filesystem access): resolves `target`
 * against `root` when relative and reports why it escapes, or null when
 * lexically contained. This is the check applied to relative paths, and
 * the documented Windows corpus is exercised against it on POSIX hosts;
 * absolute paths are ultimately judged by canonical (realpath)
 * containment in `authorize`, which also allows alternate spellings of a
 * symlinked root.
 */
export function lexicalContainmentReason(
  root: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const malformed = malformedPathReason(target, platform);
  if (malformed) {
    return malformed;
  }
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const resolvedRoot = pathApi.resolve(root);
  const resolvedTarget = pathApi.resolve(resolvedRoot, target);
  const rel = pathApi.relative(resolvedRoot, resolvedTarget);
  if (
    rel === ".." ||
    rel.startsWith(".." + pathApi.sep) ||
    pathApi.isAbsolute(rel)
  ) {
    return "path escapes the workspace root";
  }
  return null;
}

// ---------------------------------------------------------------------------
// The policy itself.
// ---------------------------------------------------------------------------

interface RegisteredRoot {
  /** Lexically resolved root as registered. */
  lexical: string;
  /**
   * Realpath of the root. For a read-only root that does not exist yet
   * (or is a dangling symlink), the canonicalized would-be location
   * (nearest existing ancestor + remainder). Null only when even that
   * cannot be resolved (e.g. a missing Windows drive), or for a missing
   * workspace root, which denies everything.
   */
  canonical: string | null;
  readOnly: boolean;
}

function toPlainPath(target: string): string {
  if (typeof target !== "string" || target.length === 0) {
    throw new WorkspaceFsPolicyError("empty or non-string path");
  }
  if (/^file:/i.test(target)) {
    try {
      return fileURLToPath(target);
    } catch {
      throw new WorkspaceFsPolicyError("unparseable file: URI");
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(target)) {
    throw new WorkspaceFsPolicyError("non-file URI");
  }
  return target;
}

function canonicalize(absolutePath: string): string {
  // Realpath the nearest existing ancestor and re-append the remainder, so
  // not-yet-created write targets under a symlinked directory are judged
  // by where they would actually land.
  const remainder: string[] = [];
  let current = absolutePath;
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    remainder.unshift(path.basename(current));
    current = parent;
  }
  const canonicalAncestor = realpathSync(current);
  return remainder.length === 0
    ? canonicalAncestor
    : path.join(canonicalAncestor, ...remainder);
}

function relativeInside(root: string, target: string): string | null {
  const rel = path.relative(root, target);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    return null;
  }
  return rel;
}

export function createWorkspaceFsPolicy(
  options: WorkspaceFsPolicyOptions,
): WorkspaceFsPolicy {
  const platform = options.platform ?? process.platform;
  const extraDenySegments = new Set(
    (options.denySegments ?? []).map((segment) =>
      normalizeSegment(segment, platform),
    ),
  );
  // Default sink dedupes identical denials: a walker/indexer probing
  // the same denied path per file otherwise floods the log with the
  // same line. A custom onDeny (durable audit) still sees every event.
  const loggedDenials = new Set<string>();
  const onDeny =
    options.onDeny ??
    ((event: WorkspaceFsPolicyAuditEvent) => {
      const key = `${event.intent}|${event.reason}|${event.pathHash}`;
      if (loggedDenials.has(key)) {
        return;
      }
      if (loggedDenials.size >= 512) {
        loggedDenials.clear();
      }
      loggedDenials.add(key);
      console.warn(
        `[workspaceFsPolicy] denied intent=${event.intent} ` +
          `reason=${JSON.stringify(event.reason)} pathHash=${event.pathHash}`,
      );
    });

  function registerRoot(root: string, readOnly: boolean): RegisteredRoot {
    const lexical = path.resolve(toPlainPath(root));
    let canonical: string | null = null;
    try {
      canonical = realpathSync(lexical);
    } catch {
      // A missing read-only root is an optional dir (e.g.
      // ~/.agents/skills): keep it registered at its would-be canonical
      // location so probes under it authorize as read/list and then fail
      // ENOENT in the caller, instead of being dropped here and denied
      // (and audit-logged) as "outside every registered root" on every
      // config load. This grants nothing that exists: any path that
      // does exist under it makes the root itself exist, so it is then
      // judged by its realpath as before; a dangling-symlink root
      // canonicalizes to the link's own location, so its (missing)
      // target is never followed. The workspace root gets no such
      // fallback — a missing workspace still denies everything.
      if (readOnly) {
        try {
          canonical = canonicalize(lexical);
        } catch {
          canonical = null;
        }
      }
    }
    return { lexical, canonical, readOnly };
  }

  function deny(intent: string, target: string, reason: string): never {
    onDeny({
      intent,
      reason,
      pathHash: createHash("sha256").update(String(target)).digest("hex"),
    });
    throw new WorkspaceFsPolicyError(reason);
  }

  function authorize(target: string, intent: FsIntent): AuthorizedPath {
    if (!FS_INTENTS.has(intent)) {
      deny(String(intent), target, `unknown intent: ${String(intent)}`);
    }
    let plain: string;
    try {
      plain = toPlainPath(target);
    } catch (error) {
      deny(
        intent,
        target,
        error instanceof WorkspaceFsPolicyError
          ? error.reason
          : "unparseable path",
      );
    }
    const malformed = malformedPathReason(plain!, platform);
    if (malformed) {
      deny(intent, target, malformed);
    }

    // Roots are re-canonicalized per call: a workspace root swapped for a
    // symlink after construction must not silently widen the allowance.
    const workspace = registerRoot(options.workspaceRoot, false);
    if (workspace.canonical === null) {
      deny(intent, target, "workspace root does not exist");
    }
    const roots: RegisteredRoot[] = [
      workspace,
      ...(options.readOnlyRoots ?? []).map((root) => registerRoot(root, true)),
    ].filter((root) => root.canonical !== null);

    const isRelative = !path.isAbsolute(plain!);
    if (isRelative) {
      // Relative paths resolve only against the workspace root and must
      // stay lexically inside it — no `..` excursions, even ones that
      // would land back inside through a symlink.
      const escape = lexicalContainmentReason(
        workspace.lexical,
        plain!,
        platform,
      );
      if (escape) {
        deny(intent, target, escape);
      }
    }
    const requested = isRelative
      ? path.resolve(workspace.lexical, plain!)
      : path.resolve(plain!);

    let canonical: string;
    try {
      canonical = canonicalize(requested);
    } catch {
      deny(intent, target, "path cannot be canonicalized");
    }

    // Longest matching root wins (e.g. a workspace inside ~/.continue).
    let matched: { root: RegisteredRoot; rel: string } | null = null;
    for (const root of roots) {
      const rel = relativeInside(root.canonical!, canonical!);
      if (
        rel !== null &&
        (matched === null ||
          root.canonical!.length > matched.root.canonical!.length)
      ) {
        matched = { root, rel };
      }
    }
    if (matched === null) {
      deny(intent, target, "path is outside every registered root");
    }
    const { root, rel } = matched!;

    if (root.readOnly && intent !== "read" && intent !== "list") {
      deny(intent, target, "read-only root");
    }
    if (rel === "" && intent === "delete") {
      deny(intent, target, "refusing to delete a registered root");
    }

    if (
      root.readOnly &&
      PRIVATE_GLOBAL_ENTRIES.has(
        normalizeSegment(splitSegments(rel, platform)[0] ?? "", platform),
      ) &&
      isContinueGlobalRoot(root.canonical!)
    ) {
      deny(intent, target, "private Continue config or session data");
    }

    // Sensitive check on the canonical relative path (catches symlinks
    // landing on `.env` etc.) and on the requested spelling relative to
    // the matched root's lexical form (catches a symlink *named* `.env`
    // pointing at an innocent file).
    const requestedRel = relativeInside(root.lexical, requested);
    for (const candidate of [rel, requestedRel]) {
      if (candidate === null || candidate === "") {
        continue;
      }
      const sensitive = sensitivePathReason(candidate, platform);
      if (sensitive) {
        deny(intent, target, sensitive);
      }
      const segments = splitSegments(candidate, platform).map((segment) =>
        normalizeSegment(segment, platform),
      );
      if (
        segments.some((segment) => extraDenySegments.has(segment)) ||
        ((intent === "write" || intent === "delete") &&
          segments.includes("node_modules"))
      ) {
        deny(intent, target, "path segment denied for this caller/intent");
      }
    }

    return canonical! as AuthorizedPath;
  }

  function isHiddenEntryName(name: string): boolean {
    const normalized = normalizeSegment(name, platform);
    return (
      normalized === ".git" ||
      normalized === "node_modules" ||
      extraDenySegments.has(normalized) ||
      sensitivePathReason(name, platform) !== null
    );
  }

  function lexicalPath(target: string): string {
    const plain = toPlainPath(target);
    const workspace = registerRoot(options.workspaceRoot, false);
    return path.isAbsolute(plain)
      ? path.resolve(plain)
      : path.resolve(workspace.lexical, plain);
  }

  return { authorize, isHiddenEntryName, lexicalPath };
}
