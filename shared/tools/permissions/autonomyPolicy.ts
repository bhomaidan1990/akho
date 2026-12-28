// Autonomy policy (Phase 3 slice 3D): ties permission modes to the durable
// audit log. Pure module (no fs) so GUI and core share the exact rules.
//
// Fail-closed contract:
// - Every permission decision (auto-approved, ask, denied) is audit-logged
//   to the durable store, not just auto-approvals.
// - An auto-approval (allowedWithoutPermission) is only effective after
//   its audit entry has been durably appended. If the audit store is
//   unavailable/corrupt, non-Autonomous decisions degrade to ask-first.
//   Autonomous hard-denies instead of prompting: the user already granted
//   the session, so an approval dialog would contradict the mode.
// - A denial never depends on the audit store: audit failure must not turn
//   a deny into an ask or an allow. Ask-first likewise stays ask-first.
// - Autonomous additionally still requires explicit per-session opt-in
//   (enforced in decidePermission) and never bypasses a disabled base
//   policy or a remembered deny.

import type { ToolPolicy } from "../terminalSecurity";
import type { PermissionAuditOutcome, PermissionMode } from "./permissionModes";
import { outcomeForPolicy, sanitizePermissionMode } from "./permissionModes";

export interface AutonomySettings {
  mode: PermissionMode;
  /** True only after explicit opt-in for the current session. */
  autonomousOptedIn: boolean;
}

/**
 * Settings for a caller that supplied none. Fail closed: Manual, no
 * opt-in. (The GUI's own fresh-install default remains Smart in uiSlice;
 * this guards callers that forget to pass settings,
 * programmatic callers.)
 */
export const FAIL_CLOSED_AUTONOMY_SETTINGS: AutonomySettings = {
  mode: "manual",
  autonomousOptedIn: false,
};

export function resolveAutonomySettings(
  settings: Partial<AutonomySettings> | undefined | null,
): AutonomySettings {
  if (!settings) {
    return { ...FAIL_CLOSED_AUTONOMY_SETTINGS };
  }
  return {
    // Present-but-invalid mode -> Manual (see sanitizePermissionMode);
    // a missing mode in an otherwise-present settings object is also
    // treated as Manual here, since the caller meant to specify policy.
    mode:
      settings.mode === undefined
        ? "manual"
        : sanitizePermissionMode(settings.mode),
    autonomousOptedIn: settings.autonomousOptedIn === true,
  };
}

/** All outcomes are audited; auto-approval is gated on audit success. */
export function auditRequiredBeforeExecution(policy: ToolPolicy): boolean {
  return policy === "allowedWithoutPermission";
}

export interface AuditGateResult {
  policy: ToolPolicy;
  outcome: PermissionAuditOutcome;
  /** True when an auto-approval was downgraded because auditing failed. */
  downgraded: boolean;
}

/**
 * Apply the audit gate to a decided policy. `auditOk` must mean the entry
 * was durably appended (fsync'd) by core, not merely queued in the GUI.
 */
export function applyAuditGate(
  policy: ToolPolicy,
  auditOk: boolean,
): AuditGateResult {
  if (auditRequiredBeforeExecution(policy) && !auditOk) {
    return {
      policy: "allowedWithPermission",
      outcome: "ask",
      downgraded: true,
    };
  }
  return { policy, outcome: outcomeForPolicy(policy), downgraded: false };
}
