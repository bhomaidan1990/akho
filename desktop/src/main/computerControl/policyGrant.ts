// Computer control policy grant persistence (issue #216, design
// sections 5 and 6).
//
// Policy grants are persisted user settings only. They are the explicit
// pre-authorization that lets an unattended run kind (scheduler,
// automation, headless, docker, MCP, Skill, background, subagent) obtain
// a computer control lease without interactive confirmation.
//
// Trust boundary: only desktop main may call the load/save functions
// here, with the user settings file path it owns, and only a user action
// in the settings UI may call save. No workspace file, MCP server,
// Skill, or rule can create or widen a grant: there is no source field
// to claim, unknown or widening fields reject the whole grant, and
// alternate settings keys are ignored. Callers must never pass a
// workspace-controlled path or payload to save.
//
// Fail closed everywhere: malformed settings load as no grants, invalid
// grants are dropped on parse and rejected on save, pilot-denied
// classes (clipboard, file dialog) can never be granted, credential or
// payment entry has no grantable class at all, and submit/destructive
// are allowed only when named explicitly in grantedClasses.

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

import type {
  ComputerControlActionClass,
  ComputerControlPolicyGrant,
  ComputerControlRunKind,
} from "@continuedev/shared/contracts/computerControl";

export type {
  ComputerControlActionClass,
  ComputerControlPolicyGrant,
  ComputerControlRunKind,
};

/** Canonical user settings key holding the grants array. */
export const COMPUTER_CONTROL_POLICY_GRANTS_SETTINGS_KEY =
  "computerControlPolicyGrants";

/** Default is no grants: unattended control stays off until user opt-in. */
export const DEFAULT_COMPUTER_CONTROL_POLICY_GRANTS: readonly ComputerControlPolicyGrant[] =
  Object.freeze([]);

/** Mirrors MAX_LEASE_DURATION_MS in shared/contracts/computerControl.ts. */
export const MAX_POLICY_GRANT_LEASE_DURATION_MS = 10 * 60 * 1000;

/**
 * Action cap ceiling. The design rate limit is 30 actions per minute
 * and a lease lasts at most 10 minutes, so no grant needs more.
 */
export const MAX_POLICY_GRANT_ACTIONS = 300;

export const MAX_POLICY_GRANTS = 32;
export const MAX_POLICY_GRANT_RAW_KEYCODES = 512;
export const MAX_POLICY_GRANT_RAW_KEYCODE = 0xffff;

const MAX_SETTINGS_FILE_BYTES = 8 * 1024 * 1024;
const MAX_GRANT_ID_LENGTH = 128;
const GRANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Unattended run kinds a policy grant may cover (design section 6). */
export const POLICY_GRANT_RUN_KINDS: readonly ComputerControlRunKind[] = [
  "scheduler",
  "automation",
  "headless",
  "docker",
  "mcp",
  "skill",
  "background",
  "subagent",
];

/** Pilot-denied for every run kind, including pre-grants (section 7). */
export const PILOT_DENIED_POLICY_CLASSES: readonly ComputerControlActionClass[] =
  ["clipboard-read", "clipboard-write", "file-dialog"];

/**
 * Classes a policy grant may name. Credential, payment, and
 * one-time-code entry are absent by design: they are never grantable,
 * so any such class name in settings is unknown and rejects the grant.
 * Submit and destructive appear here because an explicit class-specific
 * pre-grant is their only unattended route; they are never implied.
 */
export const POLICY_GRANTABLE_CLASSES: readonly ComputerControlActionClass[] = [
  "observe",
  "pointer-move",
  "click",
  "drag",
  "scroll",
  "type-text",
  "key-chord",
  "raw-event",
  "focus-window",
  "submit-confirm",
  "destructive",
];

const GRANT_KEYS: ReadonlySet<string> = new Set([
  "grantId",
  "runKinds",
  "grantedClasses",
  "maxLeaseDurationMs",
  "maxActions",
  "debugDumpEnabled",
  "rawKeycodeAllowlist",
  "rawKeycodeDenylist",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function dedupe<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function parseRunKinds(value: unknown): ComputerControlRunKind[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) {
    return undefined;
  }
  const kinds: ComputerControlRunKind[] = [];
  for (const entry of value) {
    // Interactive is rejected: it needs fresh confirmation, not a grant.
    if (
      typeof entry !== "string" ||
      !(POLICY_GRANT_RUN_KINDS as readonly string[]).includes(entry)
    ) {
      return undefined;
    }
    kinds.push(entry as ComputerControlRunKind);
  }
  return dedupe(kinds);
}

function parseGrantedClasses(
  value: unknown,
): ComputerControlActionClass[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) {
    return undefined;
  }
  const classes: ComputerControlActionClass[] = [];
  for (const entry of value) {
    // Unknown names (including "all", "*", credential or payment entry)
    // and pilot-denied classes reject the whole grant, never partially.
    if (
      typeof entry !== "string" ||
      !(POLICY_GRANTABLE_CLASSES as readonly string[]).includes(entry)
    ) {
      return undefined;
    }
    classes.push(entry as ComputerControlActionClass);
  }
  return dedupe(classes);
}

function parseRawKeycodes(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (value.length > MAX_POLICY_GRANT_RAW_KEYCODES) return undefined;
  const keycodes: number[] = [];
  for (const entry of value) {
    if (
      typeof entry !== "number" ||
      !Number.isInteger(entry) ||
      entry < 0 ||
      entry > MAX_POLICY_GRANT_RAW_KEYCODE
    ) {
      return undefined;
    }
    keycodes.push(entry);
  }
  return dedupe(keycodes).sort((a, b) => a - b);
}

function parseBoundedCap(value: unknown, max: number): number | undefined {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > max
  ) {
    return undefined;
  }
  return value;
}

/**
 * Validate one untrusted grant. Returns a canonical copy (deduped
 * lists, debugDumpEnabled defaulted to false) or undefined when the
 * grant is malformed or tries to widen scope. Any key outside the
 * grant schema, for example allowAll, source, workspacePath, or
 * allowCredentials, rejects the grant instead of being ignored, so a
 * widening payload can never ride along silently.
 */
export function validateComputerControlPolicyGrant(
  input: unknown,
): ComputerControlPolicyGrant | undefined {
  if (!isPlainRecord(input)) return undefined;
  for (const key of Object.keys(input)) {
    if (!GRANT_KEYS.has(key)) return undefined;
  }
  const grantId = input.grantId;
  if (
    typeof grantId !== "string" ||
    grantId.length === 0 ||
    grantId.length > MAX_GRANT_ID_LENGTH ||
    !GRANT_ID_PATTERN.test(grantId)
  ) {
    return undefined;
  }
  const runKinds = parseRunKinds(input.runKinds);
  if (!runKinds) return undefined;
  const grantedClasses = parseGrantedClasses(input.grantedClasses);
  if (!grantedClasses) return undefined;
  const maxLeaseDurationMs = parseBoundedCap(
    input.maxLeaseDurationMs,
    MAX_POLICY_GRANT_LEASE_DURATION_MS,
  );
  if (maxLeaseDurationMs === undefined) return undefined;
  const maxActions = parseBoundedCap(
    input.maxActions,
    MAX_POLICY_GRANT_ACTIONS,
  );
  if (maxActions === undefined) return undefined;
  if (
    input.debugDumpEnabled !== undefined &&
    typeof input.debugDumpEnabled !== "boolean"
  ) {
    return undefined;
  }
  const rawKeycodeAllowlist =
    input.rawKeycodeAllowlist === undefined
      ? undefined
      : parseRawKeycodes(input.rawKeycodeAllowlist);
  if (input.rawKeycodeAllowlist !== undefined && !rawKeycodeAllowlist) {
    return undefined;
  }
  const rawKeycodeDenylist =
    input.rawKeycodeDenylist === undefined
      ? undefined
      : parseRawKeycodes(input.rawKeycodeDenylist);
  if (input.rawKeycodeDenylist !== undefined && !rawKeycodeDenylist) {
    return undefined;
  }
  const hasRawLists =
    rawKeycodeAllowlist !== undefined || rawKeycodeDenylist !== undefined;
  // Raw keycode lists are dormant widening without the raw-event class.
  if (hasRawLists && !grantedClasses.includes("raw-event")) {
    return undefined;
  }
  if (
    rawKeycodeAllowlist &&
    rawKeycodeDenylist &&
    rawKeycodeAllowlist.some((code) => rawKeycodeDenylist.includes(code))
  ) {
    return undefined;
  }
  return {
    grantId,
    runKinds,
    grantedClasses,
    maxLeaseDurationMs,
    maxActions,
    debugDumpEnabled: input.debugDumpEnabled ?? false,
    ...(rawKeycodeAllowlist !== undefined ? { rawKeycodeAllowlist } : {}),
    ...(rawKeycodeDenylist !== undefined ? { rawKeycodeDenylist } : {}),
  };
}

/** Alias matching the parse naming used for other untrusted payloads. */
export const parseComputerControlPolicyGrant =
  validateComputerControlPolicyGrant;

function acceptGrants(
  entries: readonly unknown[],
): ComputerControlPolicyGrant[] {
  if (entries.length > MAX_POLICY_GRANTS) return [];
  const accepted: ComputerControlPolicyGrant[] = [];
  const seenIds = new Set<string>();
  const coveredRunKinds = new Set<ComputerControlRunKind>();
  for (const entry of entries) {
    const grant = validateComputerControlPolicyGrant(entry);
    if (!grant) continue;
    // Ambiguous sets fail closed: a later grant reusing an id or
    // covering an already covered run kind is rejected whole, so the
    // effective grant for a run kind is never a merge or a race.
    if (seenIds.has(grant.grantId)) continue;
    if (grant.runKinds.some((kind) => coveredRunKinds.has(kind))) continue;
    seenIds.add(grant.grantId);
    for (const kind of grant.runKinds) coveredRunKinds.add(kind);
    accepted.push(grant);
  }
  return accepted;
}

/**
 * Parse grants from unknown user settings JSON. Accepts the settings
 * object (reading only the canonical key; other settings keys and
 * alternate grant locations are ignored) or a bare grants array from a
 * dedicated file. Anything else, including a missing key, is no
 * grants. Invalid entries are dropped, never repaired or widened.
 */
export function parseComputerControlPolicyGrants(
  settings: unknown,
): ComputerControlPolicyGrant[] {
  if (Array.isArray(settings)) return acceptGrants(settings);
  if (!isPlainRecord(settings)) return [];
  const raw = settings[COMPUTER_CONTROL_POLICY_GRANTS_SETTINGS_KEY];
  if (!Array.isArray(raw)) return [];
  return acceptGrants(raw);
}

function cloneGrant(
  grant: ComputerControlPolicyGrant,
): ComputerControlPolicyGrant {
  return {
    ...grant,
    runKinds: [...grant.runKinds],
    grantedClasses: [...grant.grantedClasses],
    ...(grant.rawKeycodeAllowlist !== undefined
      ? { rawKeycodeAllowlist: [...grant.rawKeycodeAllowlist] }
      : {}),
    ...(grant.rawKeycodeDenylist !== undefined
      ? { rawKeycodeDenylist: [...grant.rawKeycodeDenylist] }
      : {}),
  };
}

/**
 * Find the grant covering a run kind. Entries are revalidated here so
 * a caller passing untrusted data cast to the grant type still fails
 * closed. Interactive never matches, and more than one matching grant
 * is ambiguous, so it matches none. The result is a copy: mutating it
 * cannot widen the stored grant.
 */
export function findComputerControlPolicyGrant(
  grants: readonly unknown[],
  runKind: ComputerControlRunKind,
): ComputerControlPolicyGrant | undefined {
  if (!(POLICY_GRANT_RUN_KINDS as readonly string[]).includes(runKind)) {
    return undefined;
  }
  if (grants.length > MAX_POLICY_GRANTS) return undefined;
  const matches: ComputerControlPolicyGrant[] = [];
  for (const entry of grants) {
    const grant = validateComputerControlPolicyGrant(entry);
    if (grant && grant.runKinds.includes(runKind)) matches.push(grant);
  }
  if (matches.length !== 1) return undefined;
  return cloneGrant(matches[0]);
}

export interface PolicyGrantActionCheck {
  runKind: ComputerControlRunKind;
  actionClass: ComputerControlActionClass;
  actionsUsed?: number;
  keycodes?: readonly number[];
}

/**
 * Whether a grant covers one action. The grant is revalidated, the
 * class must be named explicitly (submit and destructive included),
 * pilot-denied and credential classes never pass, the action cap must
 * not be reached, and raw keycodes must satisfy the allowlist (empty
 * or absent means any validated keycode) and denylist.
 */
export function policyGrantAllowsAction(
  grantInput: unknown,
  check: PolicyGrantActionCheck,
): boolean {
  const grant = validateComputerControlPolicyGrant(grantInput);
  if (!grant) return false;
  if (!grant.runKinds.includes(check.runKind)) return false;
  if (
    !(POLICY_GRANTABLE_CLASSES as readonly string[]).includes(check.actionClass)
  ) {
    return false;
  }
  if (!grant.grantedClasses.includes(check.actionClass)) return false;
  const actionsUsed = check.actionsUsed ?? 0;
  if (
    !Number.isInteger(actionsUsed) ||
    actionsUsed < 0 ||
    actionsUsed >= grant.maxActions
  ) {
    return false;
  }
  if (check.keycodes !== undefined) {
    if (check.keycodes.length > MAX_POLICY_GRANT_RAW_KEYCODES) return false;
    if (!grant.grantedClasses.includes("raw-event")) return false;
    const allow = grant.rawKeycodeAllowlist;
    const deny = grant.rawKeycodeDenylist ?? [];
    for (const code of check.keycodes) {
      if (
        !Number.isInteger(code) ||
        code < 0 ||
        code > MAX_POLICY_GRANT_RAW_KEYCODE ||
        deny.includes(code) ||
        (allow !== undefined && allow.length > 0 && !allow.includes(code))
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Effective lease duration under a grant: the requested duration (or
 * the grant maximum) clamped to the grant and design ceilings.
 * Undefined when the grant is invalid or the request is not positive.
 */
export function policyGrantLeaseDurationMs(
  grantInput: unknown,
  requestedMs?: number,
): number | undefined {
  const grant = validateComputerControlPolicyGrant(grantInput);
  if (!grant) return undefined;
  if (
    requestedMs !== undefined &&
    (!Number.isFinite(requestedMs) || requestedMs < 1)
  ) {
    return undefined;
  }
  return Math.min(
    Math.floor(requestedMs ?? grant.maxLeaseDurationMs),
    grant.maxLeaseDurationMs,
    MAX_POLICY_GRANT_LEASE_DURATION_MS,
  );
}

/**
 * Load grants from the user settings file at the injected path.
 * Missing, oversized, unreadable, or malformed files load as no
 * grants and are left untouched: loading never repairs or rewrites
 * user settings.
 */
export function loadComputerControlPolicyGrants(
  filePath: string,
): ComputerControlPolicyGrant[] {
  try {
    if (!existsSync(filePath)) return [];
    if (statSync(filePath).size > MAX_SETTINGS_FILE_BYTES) return [];
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return parseComputerControlPolicyGrants(parsed);
  } catch {
    return [];
  }
}

function validateGrantSet(
  grants: readonly unknown[],
): ComputerControlPolicyGrant[] {
  if (grants.length > MAX_POLICY_GRANTS) {
    throw new TypeError(
      `At most ${MAX_POLICY_GRANTS} computer control policy grants.`,
    );
  }
  const validated: ComputerControlPolicyGrant[] = [];
  const seenIds = new Set<string>();
  const coveredRunKinds = new Set<ComputerControlRunKind>();
  for (const entry of grants) {
    const grant = validateComputerControlPolicyGrant(entry);
    if (!grant) {
      throw new TypeError("Invalid computer control policy grant.");
    }
    if (seenIds.has(grant.grantId)) {
      throw new TypeError(
        `Duplicate computer control policy grant id: ${grant.grantId}`,
      );
    }
    if (grant.runKinds.some((kind) => coveredRunKinds.has(kind))) {
      throw new TypeError(
        "Computer control policy grants must not cover the same run kind twice.",
      );
    }
    seenIds.add(grant.grantId);
    for (const kind of grant.runKinds) coveredRunKinds.add(kind);
    validated.push(grant);
  }
  return validated;
}

/**
 * Persist grants into the user settings file at the injected path,
 * preserving every other settings field. A dedicated bare-array file
 * keeps its array shape. Saving is all or nothing: any invalid grant,
 * duplicate id, overlapping run kind, or malformed existing file
 * throws and leaves the file untouched, so a save can never partially
 * widen or silently drop scope. The write is atomic (unique tmp file
 * in the same directory, fsync, rename) with mode 0600. An empty set
 * is written explicitly so revocation persists. Returns the canonical
 * grants written.
 */
export function saveComputerControlPolicyGrants(
  filePath: string,
  grants: readonly unknown[],
): ComputerControlPolicyGrant[] {
  const validated = validateGrantSet(grants);
  let next: unknown;
  if (existsSync(filePath)) {
    if (statSync(filePath).size > MAX_SETTINGS_FILE_BYTES) {
      throw new TypeError("User settings file is too large to update.");
    }
    let existing: unknown;
    try {
      existing = JSON.parse(readFileSync(filePath, "utf8"));
    } catch {
      throw new TypeError(
        "User settings file is malformed; refusing to overwrite it.",
      );
    }
    if (Array.isArray(existing)) {
      next = validated;
    } else if (isPlainRecord(existing)) {
      next = {
        ...existing,
        [COMPUTER_CONTROL_POLICY_GRANTS_SETTINGS_KEY]: validated,
      };
    } else {
      throw new TypeError(
        "User settings file is not a settings object; refusing to overwrite it.",
      );
    }
  } else {
    next = {
      [COMPUTER_CONTROL_POLICY_GRANTS_SETTINGS_KEY]: validated,
    };
  }
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(next, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, filePath);
    chmodSync(filePath, 0o600);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  return validated.map(cloneGrant);
}
