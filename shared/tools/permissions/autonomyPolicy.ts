// Autonomy policy: permission modes tied to durable audit log.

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
    // Present-but-invalid mode -> Manual (see sanitizePermissionMode); a missing mode in an otherwise-present settin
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
