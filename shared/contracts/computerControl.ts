// Computer control contracts (issue #216, design slice 1).
//
// Portable types plus runtime validation shared by backend, desktop main,
// and renderer. No input injection lives here: this module only defines
// the typed action schema, capability and lease shapes, screenshot
// geometry, and the structured error taxonomy from
// docs/architecture/mouse-keyboard-takeover.md. Enforcement (lease,
// indicator, stop, platform adapter) is owned by the desktop main
// process in later slices.

import type { Screenshot } from "../index";
import { KNOWN_SECRET_FORMATS } from "../util/errorReport.js";
import { isForbiddenInput, KEY_ALIASES } from "./computerControlKeys";

export const COMPUTER_CONTROL_TOOL_NAME = "computer_control";

export type ComputerControlActionKind =
  | "screenshot"
  | "move"
  | "click"
  | "drag"
  | "scroll"
  | "type"
  | "key"
  | "raw"
  | "sequence"
  | "wait"
  | "focus";

export type ComputerControlActionClass =
  | "observe"
  | "pointer-move"
  | "click"
  | "drag"
  | "scroll"
  | "type-text"
  | "key-chord"
  | "raw-event"
  | "focus-window"
  | "clipboard-read"
  | "clipboard-write"
  | "file-dialog"
  | "submit-confirm"
  | "destructive";

export const COMPUTER_CONTROL_ACTION_CLASSES: readonly ComputerControlActionClass[] =
  [
    "observe",
    "pointer-move",
    "click",
    "drag",
    "scroll",
    "type-text",
    "key-chord",
    "raw-event",
    "focus-window",
    "clipboard-read",
    "clipboard-write",
    "file-dialog",
    "submit-confirm",
    "destructive",
  ];

export type ComputerControlErrorCode =
  | "control-off"
  | "lease-busy"
  | "lease-expired"
  | "stopped-by-user"
  | "revoked"
  | "class-not-granted"
  | "fresh-confirmation-required"
  | "unsupported-platform"
  | "unsupported-session"
  | "permission-missing"
  | "blocked-by-os"
  | "secure-desktop"
  | "stale-geometry"
  | "target-uncertain"
  | "rate-limited"
  | "timeout-uncertain"
  | "adapter-crashed"
  | "secret-refused"
  | "invalid-action";

export const COMPUTER_CONTROL_ERROR_CODES: readonly ComputerControlErrorCode[] =
  [
    "control-off",
    "lease-busy",
    "lease-expired",
    "stopped-by-user",
    "revoked",
    "class-not-granted",
    "fresh-confirmation-required",
    "unsupported-platform",
    "unsupported-session",
    "permission-missing",
    "blocked-by-os",
    "secure-desktop",
    "stale-geometry",
    "target-uncertain",
    "rate-limited",
    "timeout-uncertain",
    "adapter-crashed",
    "secret-refused",
    "invalid-action",
  ];

/** Caller run kinds (design section 6). Unattended kinds need a policy grant. */
export type ComputerControlRunKind =
  | "interactive"
  | "scheduler"
  | "automation"
  | "headless"
  | "docker"
  | "mcp"
  | "skill"
  | "background"
  | "subagent";

export const UNATTENDED_RUN_KINDS: readonly ComputerControlRunKind[] = [
  "scheduler",
  "automation",
  "headless",
  "docker",
  "mcp",
  "skill",
  "background",
  "subagent",
];

/** Explicit user pre-authorization for unattended runs (section 6). */
export interface ComputerControlPolicyGrant {
  grantId: string;
  runKinds: ComputerControlRunKind[];
  grantedClasses: ComputerControlActionClass[];
  maxLeaseDurationMs: number;
  maxActions: number;
  debugDumpEnabled: boolean;
  /** Raw keycode allowlist; empty means any validated keycode. */
  rawKeycodeAllowlist?: number[];
  rawKeycodeDenylist?: number[];
}

export interface ComputerControlDebugDump {
  kind: "computer-control-debug-dump";
  runKind: ComputerControlRunKind;
  leaseId?: string;
  parentLeaseId?: string;
  createdAt: number;
  entries: Array<Record<string, unknown>>;
}

/** Build a debug dump separate from audit; only when policy enables it. */
export function buildDebugDump(input: {
  enabled: boolean;
  runKind: ComputerControlRunKind;
  leaseId?: string;
  parentLeaseId?: string;
  entries: Array<Record<string, unknown>>;
  now?: number;
}): ComputerControlDebugDump | undefined {
  if (!input.enabled) return undefined;
  const entries = input.entries.map((entry) => {
    const copy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(entry)) {
      copy[key] =
        typeof value === "string" && looksLikeSecret(value)
          ? "[redacted-secret]"
          : value;
    }
    return copy;
  });
  return {
    kind: "computer-control-debug-dump",
    runKind: input.runKind,
    leaseId: input.leaseId,
    parentLeaseId: input.parentLeaseId,
    createdAt: input.now ?? Date.now(),
    entries,
  };
}

export interface ComputerControlCapability {
  platform: "linux" | "windows" | "macos" | "other";
  displayServer: "x11" | "wayland" | "windows" | "macos" | "unknown";
  screenshotRoute: string;
  inputRoute: string;
  availableClasses: ComputerControlActionClass[];
  /** OS permission state, for example macOS Accessibility. */
  permissionState: "granted" | "missing" | "not-applicable" | "unknown";
  unsupportedReasons: string[];
}

export type ComputerControlLeaseState =
  "off" | "enabling" | "active" | "stopping";

export interface ComputerControlLease {
  leaseId: string;
  sessionId: string;
  workspaceId: string;
  engineGeneration: number;
  grantedClasses: ComputerControlActionClass[];
  /** Epoch milliseconds. Short by design: 10 minutes maximum. */
  expiresAt: number;
  /** Epoch milliseconds of the last executed action, for idle expiry. */
  lastActionAt: number;
  layoutFingerprint: string;
  runKind: ComputerControlRunKind;
  policyGrantId?: string;
  parentLeaseId?: string;
  debugDumpEnabled: boolean;
  maxActions?: number;
  actionsUsed: number;
}

export const MAX_LEASE_DURATION_MS = 10 * 60 * 1000;
export const MAX_LEASE_IDLE_MS = 2 * 60 * 1000;
export const MAX_TYPE_TEXT_LENGTH = 500;
export const MAX_SCROLL_STEPS = 50;
export const MAX_WAIT_MS = 5000;
export const MAX_CLICK_COUNT = 3;
export const MAX_ACTIONS_PER_MINUTE = 30;
export const ACTION_DEADLINE_MS = 5000;
export const MAX_RAW_STEPS = MAX_ACTIONS_PER_MINUTE;
export const MAX_RAW_KEYCODES = MAX_ACTIONS_PER_MINUTE;
export const MAX_SEQUENCE_TYPE_LENGTH = MAX_TYPE_TEXT_LENGTH;
export const MAX_SEQUENCE_WAIT_MS = MAX_WAIT_MS;
export const MAX_SEQUENCE_KEY_STEPS = 10;

export interface ScreenshotGeometry {
  displayId: string;
  screenshotWidth: number;
  screenshotHeight: number;
  logicalWidth: number;
  logicalHeight: number;
  /** Global logical origin of the display, negative left of primary. */
  logicalX?: number;
  logicalY?: number;
  scaleFactor: number;
  layoutFingerprint: string;
}

/** One display in a layout, for fingerprinting (design slice 3). */
export interface DisplayLayoutEntry {
  displayId: string;
  logicalX: number;
  logicalY: number;
  logicalWidth: number;
  logicalHeight: number;
  scaleFactor: number;
  rotation?: number;
}

/**
 * Deterministic fingerprint of the whole display layout. Any display
 * added, removed, moved, resized, rescaled, or rotated changes it, so
 * coordinates from an older screenshot are rejected as stale instead
 * of landing somewhere unintended. FNV-1a 64-bit over a canonical
 * sorted string; the desktop main copy in screenCapture.ts must stay
 * byte-identical, both sides pin the same test vector.
 */
export function layoutFingerprintFor(
  displays: readonly DisplayLayoutEntry[],
): string {
  const canonical = [...displays]
    .sort((a, b) => a.displayId.localeCompare(b.displayId))
    .map(
      (d) =>
        `${d.displayId}:${d.logicalX},${d.logicalY},${d.logicalWidth}x${d.logicalHeight}@${d.scaleFactor}r${d.rotation ?? 0}`,
    )
    .join("|");
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < canonical.length; i++) {
    hash ^= BigInt(canonical.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

export type ComputerControlTargetSensitivity =
  "ordinary" | "submit" | "destructive" | "unknown";

export type ComputerControlRawStep =
  | { step: "keycode"; keycode: number; state?: "press" | "release" | "tap" }
  | { step: "key"; keys: string[] }
  | { step: "type"; text: string }
  | {
      step: "move";
      displayId: string;
      geometryFingerprint: string;
      x: number;
      y: number;
    }
  | {
      step: "click";
      displayId: string;
      geometryFingerprint: string;
      targetSensitivity: ComputerControlTargetSensitivity;
      x: number;
      y: number;
      button?: "left" | "right" | "middle";
    }
  | {
      step: "scroll";
      displayId: string;
      geometryFingerprint: string;
      x: number;
      y: number;
      scrollY: number;
    }
  | { step: "wait"; ms: number };

/** Typed key/type/wait steps: one confirmation, classes derived from steps, no raw-event grant needed. */
export type ComputerControlSequenceStep =
  | { step: "key"; keys: string[] }
  | { step: "type"; text: string }
  | { step: "wait"; ms: number };

export interface ComputerControlAction {
  action: ComputerControlActionKind;
  displayId?: string;
  x?: number;
  y?: number;
  button?: "left" | "right" | "middle";
  clickCount?: 1 | 2 | 3;
  toX?: number;
  toY?: number;
  scrollX?: number;
  scrollY?: number;
  text?: string;
  keys?: string[];
  keycodes?: number[];
  sequence?: Array<ComputerControlRawStep | ComputerControlSequenceStep>;
  waitMs?: number;
  /** Layout fingerprint of the screenshot coordinates were grounded in. */
  geometryFingerprint?: string;
  /**
   * "normalized-1000": x/y (and toX/toY) are 0-1000 coordinates on the
   * primary display, as text computer-use models emit. The desktop
   * executor resolves them against the last screenshot geometry and
   * refuses when no screenshot has been taken in the lease yet.
   * Absent means screenshot pixels with displayId and fingerprint.
   */
  coordinateSpace?: "normalized-1000";
  /** Required for click; executor still fail-closes unattended clicks. */
  targetSensitivity?: ComputerControlTargetSensitivity;
  /** Internal purpose marker, for example visit-url browser verification. */
  purpose?: "visit-url";
  reason?: string;
}

export type ParseComputerControlActionResult =
  | { ok: true; value: ComputerControlAction }
  | { ok: false; error: ComputerControlErrorCode; message: string };

const ACTION_KINDS: readonly string[] = [
  "screenshot",
  "move",
  "click",
  "drag",
  "scroll",
  "type",
  "key",
  "raw",
  "sequence",
  "wait",
  "focus",
];

const ALLOWED_KEYS = new Set<string>([
  "ctrl",
  "control",
  "alt",
  "shift",
  "meta",
  "cmd",
  "command",
  "super",
  "enter",
  "return",
  "tab",
  "escape",
  "esc",
  "space",
  "backspace",
  "delete",
  "insert",
  "home",
  "end",
  "pageup",
  "pagedown",
  "up",
  "down",
  "left",
  "right",
  "f1",
  "f2",
  "f3",
  "f4",
  "f5",
  "f6",
  "f7",
  "f8",
  "f9",
  "f10",
  "f11",
  "f12",
  "capslock",
  "numlock",
  "scrolllock",
  "printscreen",
  "pause",
  "menu",
  "minus",
  "equal",
  "bracketleft",
  "bracketright",
  "semicolon",
  "apostrophe",
  "comma",
  "period",
  "slash",
  "backslash",
  "grave",
]);

export function validateComputerControlKeys(
  input: unknown,
): { ok: true; keys: string[] } | { ok: false; message: string } {
  if (!Array.isArray(input) || input.length === 0 || input.length > 6) {
    return { ok: false, message: "Key action needs 1 to 6 named keys." };
  }
  const keys: string[] = [];
  for (const key of input) {
    if (typeof key !== "string") {
      return {
        ok: false,
        message: "Raw keycodes are not allowed, use named keys.",
      };
    }
    const normalized = key.trim().toLowerCase();
    const mapped = KEY_ALIASES[normalized] ?? normalized;
    if (!/^[a-z0-9]$/.test(mapped) && !ALLOWED_KEYS.has(mapped)) {
      return { ok: false, message: `Key name is not allowlisted: ${key}` };
    }
    keys.push(mapped);
  }
  if (new Set(keys).size !== keys.length) {
    return { ok: false, message: "Duplicate keys in chord." };
  }
  if (isForbiddenInput({ action: "key", keys })) {
    return {
      ok: false,
      message:
        "That key chord is refused: it locks, switches user, or kills apps.",
    };
  }
  return { ok: true, keys };
}
function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function fail(
  error: ComputerControlErrorCode,
  message: string,
): ParseComputerControlActionResult {
  return { ok: false, error, message };
}

/** True when typed text matches a known secret format. Never log the text. */
export function looksLikeSecret(text: string): boolean {
  return KNOWN_SECRET_FORMATS.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  });
}

/**
 * Validate an untrusted tool call into a typed action. Fail closed on
 * anything off-spec: unknown actions, missing coordinates,
 * unbounded scroll or text, dangerous chords, secret-looking text.
 */
export function parseComputerControlAction(
  input: unknown,
): ParseComputerControlActionResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return fail("invalid-action", "Action must be an object.");
  }
  const raw = input as Record<string, unknown>;
  if (raw.action === "invalid") {
    const detail =
      typeof raw.validationError === "string" && raw.validationError.trim()
        ? raw.validationError.trim().slice(0, 300)
        : "Invalid computer_use action.";
    return fail("invalid-action", detail);
  }
  if (typeof raw.action !== "string" || !ACTION_KINDS.includes(raw.action)) {
    return fail("invalid-action", "Unknown computer control action.");
  }
  const action = raw.action as ComputerControlActionKind;
  const value: ComputerControlAction = { action };

  if (raw.reason !== undefined) {
    if (typeof raw.reason !== "string" || raw.reason.length > 200) {
      return fail("invalid-action", "Reason must be short text.");
    }
    value.reason = raw.reason;
  }

  const needsPoint =
    action === "move" ||
    action === "click" ||
    action === "drag" ||
    action === "scroll" ||
    action === "focus";
  const normalized = raw.coordinateSpace === "normalized-1000";
  if (raw.coordinateSpace !== undefined && !normalized) {
    return fail("invalid-action", "Unknown coordinateSpace.");
  }
  if (normalized) value.coordinateSpace = "normalized-1000";
  if (raw.purpose !== undefined) {
    if (raw.purpose !== "visit-url" || action !== "sequence") {
      return fail(
        "invalid-action",
        "purpose visit-url is only valid on a sequence action.",
      );
    }
    value.purpose = "visit-url";
  }
  if (
    !needsPoint &&
    (raw.x !== undefined ||
      raw.y !== undefined ||
      raw.toX !== undefined ||
      raw.toY !== undefined ||
      raw.coordinateSpace !== undefined)
  ) {
    return fail(
      "invalid-action",
      "Coordinate fields are only valid on move, click, drag, scroll, and focus actions.",
    );
  }
  if (normalized && action === "focus") {
    return fail(
      "invalid-action",
      "Normalized focus is not supported. Use screenshot pixel coordinates with displayId and geometryFingerprint for focus.",
    );
  }
  if (
    normalized &&
    (raw.displayId !== undefined || raw.geometryFingerprint !== undefined)
  ) {
    return fail(
      "invalid-action",
      "Normalized coordinates resolve on the primary display and must not carry displayId or geometryFingerprint.",
    );
  }
  if (
    (needsPoint && !normalized) ||
    (action === "screenshot" && raw.displayId !== undefined)
  ) {
    if (typeof raw.displayId !== "string" || !raw.displayId.trim()) {
      return fail(
        "invalid-action",
        "displayId from the last screenshot is required.",
      );
    }
    value.displayId = raw.displayId;
  }
  if (needsPoint) {
    if (!isFiniteNonNegative(raw.x) || !isFiniteNonNegative(raw.y)) {
      return fail(
        "invalid-action",
        "Screenshot pixel coordinates x and y are required.",
      );
    }
    if (normalized && (raw.x > 1000 || raw.y > 1000)) {
      return fail(
        "invalid-action",
        "Normalized coordinates must be within 0 to 1000.",
      );
    }
    if (!normalized) {
      if (
        typeof raw.geometryFingerprint !== "string" ||
        !raw.geometryFingerprint.trim()
      ) {
        return fail(
          "stale-geometry",
          "geometryFingerprint from the screenshot is required for coordinate actions.",
        );
      }
      value.geometryFingerprint = raw.geometryFingerprint;
    }
    value.x = raw.x;
    value.y = raw.y;
  }

  switch (action) {
    case "click": {
      if (
        raw.button !== undefined &&
        raw.button !== "left" &&
        raw.button !== "right" &&
        raw.button !== "middle"
      ) {
        return fail("invalid-action", "Unknown mouse button.");
      }
      if (
        raw.clickCount !== undefined &&
        raw.clickCount !== 1 &&
        raw.clickCount !== 2 &&
        raw.clickCount !== 3
      ) {
        return fail(
          "invalid-action",
          `clickCount must be 1 to ${MAX_CLICK_COUNT}.`,
        );
      }
      if (
        raw.targetSensitivity !== "ordinary" &&
        raw.targetSensitivity !== "submit" &&
        raw.targetSensitivity !== "destructive" &&
        raw.targetSensitivity !== "unknown"
      ) {
        return fail(
          "invalid-action",
          "Click needs targetSensitivity ordinary, submit, destructive, or unknown.",
        );
      }
      value.targetSensitivity = raw.targetSensitivity;
      value.button = (raw.button as ComputerControlAction["button"]) ?? "left";
      value.clickCount =
        (raw.clickCount as ComputerControlAction["clickCount"]) ?? 1;
      break;
    }
    case "drag": {
      if (!isFiniteNonNegative(raw.toX) || !isFiniteNonNegative(raw.toY)) {
        return fail("invalid-action", "Drag target toX and toY are required.");
      }
      if (normalized && (raw.toX > 1000 || raw.toY > 1000)) {
        return fail(
          "invalid-action",
          "Normalized coordinates must be within 0 to 1000.",
        );
      }
      value.toX = raw.toX;
      value.toY = raw.toY;
      break;
    }
    case "scroll": {
      for (const key of ["scrollX", "scrollY"] as const) {
        const steps = raw[key];
        if (steps !== undefined) {
          if (
            typeof steps !== "number" ||
            !Number.isInteger(steps) ||
            Math.abs(steps) > MAX_SCROLL_STEPS
          ) {
            return fail(
              "invalid-action",
              `Scroll steps must be integers within ${MAX_SCROLL_STEPS}.`,
            );
          }
          value[key] = steps;
        }
      }
      if (!value.scrollX && !value.scrollY) {
        return fail("invalid-action", "Scroll needs scrollX or scrollY steps.");
      }
      break;
    }
    case "type": {
      if (typeof raw.text !== "string" || raw.text.length === 0) {
        return fail("invalid-action", "Type action needs text.");
      }
      if (raw.text.length > MAX_TYPE_TEXT_LENGTH) {
        return fail(
          "invalid-action",
          `Typed text is capped at ${MAX_TYPE_TEXT_LENGTH} characters.`,
        );
      }
      if (looksLikeSecret(raw.text)) {
        return fail(
          "secret-refused",
          "Typed text matches a secret format. The user types secrets themselves.",
        );
      }
      value.text = raw.text;
      break;
    }
    case "key": {
      const validated = validateComputerControlKeys(raw.keys);
      if (!validated.ok)
        return fail(
          validated.message.includes("refused")
            ? "blocked-by-os"
            : "invalid-action",
          validated.message,
        );
      value.keys = validated.keys;
      break;
    }
    case "raw": {
      const hasKeycodes = raw.keycodes !== undefined;
      const hasSequence = raw.sequence !== undefined;
      if (hasKeycodes === hasSequence) {
        return fail(
          "invalid-action",
          "Raw action needs keycodes or sequence, not both.",
        );
      }
      if (hasKeycodes) {
        if (
          !Array.isArray(raw.keycodes) ||
          raw.keycodes.length === 0 ||
          raw.keycodes.length > MAX_RAW_KEYCODES ||
          !raw.keycodes.every(
            (k) =>
              Number.isInteger(k) &&
              (k as number) >= 0 &&
              (k as number) <= 65535,
          )
        ) {
          return fail(
            "invalid-action",
            "Raw keycodes must be integers 0..65535, capped.",
          );
        }
        value.keycodes = [...(raw.keycodes as number[])];
      } else {
        if (
          !Array.isArray(raw.sequence) ||
          raw.sequence.length === 0 ||
          raw.sequence.length > MAX_RAW_STEPS
        ) {
          return fail(
            "invalid-action",
            `Raw sequence is capped at ${MAX_RAW_STEPS} steps.`,
          );
        }
        const steps: ComputerControlRawStep[] = [];
        for (const item of raw.sequence) {
          if (!item || typeof item !== "object" || Array.isArray(item))
            return fail("invalid-action", "Raw step must be an object.");
          const s = item as Record<string, unknown>;
          if (
            s.step === "keycode" &&
            Number.isInteger(s.keycode) &&
            (s.keycode as number) >= 0 &&
            (s.keycode as number) <= 65535
          )
            steps.push({
              step: "keycode",
              keycode: s.keycode as number,
              ...(s.state === "press" ||
              s.state === "release" ||
              s.state === "tap"
                ? { state: s.state }
                : {}),
            });
          else if (s.step === "key") {
            const validated = validateComputerControlKeys(s.keys);
            if (!validated.ok)
              return fail(
                validated.message.includes("refused")
                  ? "blocked-by-os"
                  : "invalid-action",
                validated.message,
              );
            steps.push({ step: "key", keys: validated.keys });
          } else if (
            s.step === "type" &&
            typeof s.text === "string" &&
            s.text.length > 0 &&
            s.text.length <= MAX_TYPE_TEXT_LENGTH
          ) {
            if (looksLikeSecret(s.text))
              return fail(
                "secret-refused",
                "Typed text matches a secret format.",
              );
            steps.push({ step: "type", text: s.text });
          } else if (
            s.step === "move" &&
            typeof s.displayId === "string" &&
            typeof s.geometryFingerprint === "string" &&
            s.geometryFingerprint.trim() &&
            isFiniteNonNegative(s.x) &&
            isFiniteNonNegative(s.y)
          )
            steps.push({
              step: "move",
              displayId: s.displayId,
              geometryFingerprint: s.geometryFingerprint,
              x: s.x,
              y: s.y,
            });
          else if (
            s.step === "click" &&
            typeof s.displayId === "string" &&
            typeof s.geometryFingerprint === "string" &&
            s.geometryFingerprint.trim() &&
            (s.targetSensitivity === "ordinary" ||
              s.targetSensitivity === "submit" ||
              s.targetSensitivity === "destructive" ||
              s.targetSensitivity === "unknown") &&
            isFiniteNonNegative(s.x) &&
            isFiniteNonNegative(s.y)
          )
            steps.push({
              step: "click",
              displayId: s.displayId,
              geometryFingerprint: s.geometryFingerprint,
              targetSensitivity: s.targetSensitivity,
              x: s.x,
              y: s.y,
              ...(s.button === "left" ||
              s.button === "right" ||
              s.button === "middle"
                ? { button: s.button }
                : {}),
            });
          else if (
            s.step === "scroll" &&
            typeof s.displayId === "string" &&
            typeof s.geometryFingerprint === "string" &&
            s.geometryFingerprint.trim() &&
            isFiniteNonNegative(s.x) &&
            isFiniteNonNegative(s.y) &&
            Number.isInteger(s.scrollY) &&
            Math.abs(s.scrollY as number) <= MAX_SCROLL_STEPS
          )
            steps.push({
              step: "scroll",
              displayId: s.displayId,
              geometryFingerprint: s.geometryFingerprint,
              x: s.x,
              y: s.y,
              scrollY: s.scrollY as number,
            });
          else if (
            s.step === "wait" &&
            Number.isInteger(s.ms) &&
            (s.ms as number) >= 0 &&
            (s.ms as number) <= MAX_WAIT_MS
          )
            steps.push({ step: "wait", ms: s.ms as number });
          else
            return fail(
              "invalid-action",
              "Unknown or invalid raw step. Shell strings are not allowed.",
            );
        }
        value.sequence = steps;
      }
      if (isForbiddenInput(value)) {
        return fail("blocked-by-os", "That raw key combination is refused.");
      }
      break;
    }
    case "wait": {
      if (
        !Number.isInteger(raw.waitMs) ||
        (raw.waitMs as number) < 0 ||
        (raw.waitMs as number) > MAX_WAIT_MS
      ) {
        return fail(
          "invalid-action",
          `Wait needs waitMs integer 0 to ${MAX_WAIT_MS}.`,
        );
      }
      value.waitMs = raw.waitMs as number;
      break;
    }
    case "sequence": {
      if (
        !Array.isArray(raw.sequence) ||
        raw.sequence.length === 0 ||
        raw.sequence.length > MAX_RAW_STEPS
      ) {
        return fail(
          "invalid-action",
          `Sequence is capped at ${MAX_RAW_STEPS} steps.`,
        );
      }
      const steps: ComputerControlSequenceStep[] = [];
      for (const item of raw.sequence) {
        if (!item || typeof item !== "object" || Array.isArray(item))
          return fail("invalid-action", "Sequence step must be an object.");
        const st = item as Record<string, unknown>;
        if (st.step === "key") {
          const validated = validateComputerControlKeys(st.keys);
          if (!validated.ok)
            return fail(
              validated.message.includes("refused")
                ? "blocked-by-os"
                : "invalid-action",
              validated.message,
            );
          steps.push({ step: "key", keys: validated.keys });
        } else if (
          st.step === "type" &&
          typeof st.text === "string" &&
          st.text.length > 0 &&
          st.text.length <= MAX_TYPE_TEXT_LENGTH
        ) {
          if (looksLikeSecret(st.text))
            return fail(
              "secret-refused",
              "Typed text matches a secret format.",
            );
          steps.push({ step: "type", text: st.text });
        } else if (
          st.step === "wait" &&
          Number.isInteger(st.ms) &&
          (st.ms as number) >= 0 &&
          (st.ms as number) <= MAX_WAIT_MS
        )
          steps.push({ step: "wait", ms: st.ms as number });
        else
          return fail(
            "invalid-action",
            "Sequence steps must be key, type, or wait. Use raw for keycodes or coordinates.",
          );
      }
      value.sequence = steps;
      if (isForbiddenInput(value)) {
        return fail("blocked-by-os", "That key combination is refused.");
      }
      break;
    }
    default:
      break;
  }

  if (value.sequence?.length) {
    const typeLength = value.sequence.reduce(
      (n, st) => n + (st.step === "type" ? st.text.length : 0),
      0,
    );
    const waitLength = value.sequence.reduce(
      (n, st) => n + (st.step === "wait" ? st.ms : 0),
      0,
    );
    const keySteps = value.sequence.filter((st) => st.step === "key").length;
    if (typeLength > MAX_SEQUENCE_TYPE_LENGTH)
      return fail(
        "invalid-action",
        `Sequence typed text is capped at ${MAX_SEQUENCE_TYPE_LENGTH} characters in total.`,
      );
    if (waitLength > MAX_SEQUENCE_WAIT_MS)
      return fail(
        "invalid-action",
        `Sequence wait is capped at ${MAX_SEQUENCE_WAIT_MS} ms in total.`,
      );
    if (keySteps > MAX_SEQUENCE_KEY_STEPS)
      return fail(
        "invalid-action",
        `Sequence key steps are capped at ${MAX_SEQUENCE_KEY_STEPS}.`,
      );
  }
  return { ok: true, value };
}

export { actionClassFor } from "./computerControlKeys.js";

/**
 * Map a point in screenshot pixel space to logical display coordinates.
 * Returns undefined for points outside the screenshot, so callers reject
 * instead of clicking somewhere unintended.
 */
export function mapScreenshotPoint(
  geometry: ScreenshotGeometry,
  x: number,
  y: number,
): { x: number; y: number } | undefined {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 ||
    y < 0 ||
    x > geometry.screenshotWidth ||
    y > geometry.screenshotHeight ||
    geometry.screenshotWidth <= 0 ||
    geometry.screenshotHeight <= 0
  ) {
    return undefined;
  }
  return {
    x:
      (geometry.logicalX ?? 0) +
      Math.round((x / geometry.screenshotWidth) * geometry.logicalWidth),
    y:
      (geometry.logicalY ?? 0) +
      Math.round((y / geometry.screenshotHeight) * geometry.logicalHeight),
  };
}

/**
 * A screenshot is stale when the display layout, size, or scale changed
 * since it was taken. Stale coordinates must be rejected, never guessed.
 */
export function isStaleGeometry(
  captured: ScreenshotGeometry,
  current: ScreenshotGeometry,
): boolean {
  return (
    captured.displayId !== current.displayId ||
    captured.layoutFingerprint !== current.layoutFingerprint ||
    captured.screenshotWidth !== current.screenshotWidth ||
    captured.screenshotHeight !== current.screenshotHeight ||
    captured.logicalWidth !== current.logicalWidth ||
    captured.logicalHeight !== current.logicalHeight ||
    (captured.logicalX ?? 0) !== (current.logicalX ?? 0) ||
    (captured.logicalY ?? 0) !== (current.logicalY ?? 0) ||
    captured.scaleFactor !== current.scaleFactor
  );
}

export type ResolveScreenshotPointResult =
  | { ok: true; displayId: string; point: { x: number; y: number } }
  | { ok: false; error: ComputerControlErrorCode; message: string };

/**
 * Bind a screenshot-pixel point to current display geometry. The
 * captured geometry must still match a live display exactly, layout
 * fingerprint included; a removed display, a moved or rescaled
 * layout, or a point outside the screenshot is rejected with
 * stale-geometry or invalid-action, never guessed (design section 8).
 */
export function resolveScreenshotPoint(
  captured: ScreenshotGeometry,
  current: readonly ScreenshotGeometry[],
  x: number,
  y: number,
): ResolveScreenshotPointResult {
  const live = current.find((g) => g.displayId === captured.displayId);
  if (!live || isStaleGeometry(captured, live)) {
    return {
      ok: false,
      error: "stale-geometry",
      message:
        "Display layout changed since that screenshot. " +
        "Take a new screenshot before acting.",
    };
  }
  const point = mapScreenshotPoint(captured, x, y);
  if (!point) {
    return {
      ok: false,
      error: "invalid-action",
      message: "Point is outside the screenshot.",
    };
  }
  return { ok: true, displayId: captured.displayId, point };
}

/** Public lease state shown in chat banner and indicator. No lease id. */
export interface ComputerControlPublicState {
  state: ComputerControlLeaseState;
  capability: ComputerControlCapability;
  stopShortcut: string;
  lease?: {
    sessionId: string;
    workspaceId: string;
    grantedClasses: ComputerControlActionClass[];
    runKind: ComputerControlRunKind;
    debugDumpEnabled: boolean;
    expiresAt: number;
    remainingMs: number;
  };
  lastError?: { error: ComputerControlErrorCode; message: string };
}

export type ComputerControlEnableResult =
  | { ok: true; state: ComputerControlPublicState }
  | {
      ok: false;
      error: ComputerControlErrorCode;
      message: string;
      state: ComputerControlPublicState;
    };

/**
 * One computer control execution request from backend to desktop main.
 * The action is already validated by parseComputerControlAction in the
 * backend; desktop main re-validates and enforces lease, action-class
 * policy, geometry, and rate limits before any input is injected.
 * runKind defaults to interactive in the backend chat path; unattended
 * runners must pass their kind so main can require a policy grant.
 */
export interface ComputerControlExecuteRequest {
  action: ComputerControlAction;
  sessionId?: string;
  runKind?: ComputerControlRunKind;
}

/**
 * Structured result of one computer control action. Lease and policy
 * refusals are results with ok false and a typed error code, never
 * thrown errors, so the model can stop or ask instead of retrying
 * blindly. screenshots carries the post-action verification screenshot
 * (or the requested screenshot for the screenshot action) with display
 * geometry; the backend attaches them as image items.
 */
export interface ComputerControlExecuteResult {
  ok: boolean;
  error?: ComputerControlErrorCode;
  message: string;
  actionClass?: ComputerControlActionClass;
  displayId?: string;
  /** Resolved logical point the action targeted, when applicable. */
  point?: { x: number; y: number };
  /** Platform adapter that executed or refused the action. */
  adapter?: string;
  /** Present only when a policy grant enabled the debug dump. */
  debugDump?: ComputerControlDebugDump;
  screenshots?: Screenshot[];
  /** Post-injection audit failed; action ran once and was not replayed. */
  auditWarning?: string;
}
