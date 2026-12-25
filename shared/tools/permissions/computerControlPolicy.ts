// Computer control action-class policy (issue #216, new design sections 6-7).
import type {
  ComputerControlActionClass,
  ComputerControlErrorCode,
  ComputerControlPolicyGrant,
  ComputerControlRunKind,
} from "../../contracts/computerControl.js";

export const DEFAULT_GRANTED_CLASSES: readonly ComputerControlActionClass[] = [
  "observe",
  "pointer-move",
  "click",
  "scroll",
];

/** Interactive per-action classes; unattended they need scoped pre-grant. */
export const PER_ACTION_CLASSES: readonly ComputerControlActionClass[] = [
  "drag",
  "type-text",
  "key-chord",
  "raw-event",
  "focus-window",
];

/** Pilot-denied for every run kind. Submit/destructive are grantable only
 * interactively by fresh confirmation or unattended by explicit pre-grant. */
export const NEVER_GRANTABLE_CLASSES: readonly ComputerControlActionClass[] = [
  "clipboard-read",
  "clipboard-write",
  "file-dialog",
];

export type ComputerControlDecisionOutcome =
  "allow" | "ask" | "fresh-confirmation" | "deny";

export interface ComputerControlDecision {
  outcome: ComputerControlDecisionOutcome;
  actionClass: ComputerControlActionClass;
  error?: ComputerControlErrorCode;
  reason: string;
}

export interface ComputerControlPolicyInput {
  actionClass: ComputerControlActionClass;
  leaseActive: boolean;
  grantedClasses: readonly ComputerControlActionClass[];
  runKind: ComputerControlRunKind;
  freshConfirmation?: boolean;
  policyGrant?: ComputerControlPolicyGrant;
  actionsUsed?: number;
  keycodes?: readonly number[];
}

export function decideComputerControl(
  input: ComputerControlPolicyInput,
): ComputerControlDecision {
  const { actionClass } = input;
  const decide = (
    outcome: ComputerControlDecisionOutcome,
    reason: string,
    error?: ComputerControlErrorCode,
  ): ComputerControlDecision => ({ outcome, actionClass, reason, error });
  const unattended = input.runKind !== "interactive";

  if (unattended) {
    const grant = input.policyGrant;
    if (!grant || !grant.runKinds.includes(input.runKind)) {
      return decide(
        "deny",
        `Unattended ${input.runKind} control needs an explicit policy grant for that run kind.`,
        "class-not-granted",
      );
    }
    if (grant.maxActions <= 0 || (input.actionsUsed ?? 0) >= grant.maxActions) {
      return decide("deny", "Policy grant action cap reached.", "rate-limited");
    }
    if (!grant.grantedClasses.includes(actionClass)) {
      return decide(
        "deny",
        `${actionClass} is not pre-granted for ${input.runKind} runs.`,
        "class-not-granted",
      );
    }
    if (input.keycodes?.length) {
      const allow = grant.rawKeycodeAllowlist;
      const denyList = grant.rawKeycodeDenylist ?? [];
      if (
        input.keycodes.some(
          (k) => denyList.includes(k) || (allow?.length && !allow.includes(k)),
        )
      ) {
        return decide(
          "deny",
          "Raw keycode is outside the policy allowlist or on the denylist.",
          "class-not-granted",
        );
      }
    }
  }

  if (!input.leaseActive) {
    return decide(
      "deny",
      "Computer control is off. Enable interactively or via policy grant.",
      "control-off",
    );
  }
  if (NEVER_GRANTABLE_CLASSES.includes(actionClass)) {
    return decide(
      "deny",
      `${actionClass} is denied in the pilot and cannot be granted.`,
      "class-not-granted",
    );
  }
  if (actionClass === "submit-confirm" || actionClass === "destructive") {
    if (input.freshConfirmation || unattended) {
      return decide(
        "allow",
        unattended
          ? "Explicit class-specific policy pre-grant for unattended run."
          : "Fresh human confirmation received for this specific action.",
      );
    }
    return decide(
      "fresh-confirmation",
      "Submit and destructive actions need fresh confirmation or explicit pre-grant.",
      "fresh-confirmation-required",
    );
  }
  if (!input.grantedClasses.includes(actionClass)) {
    return unattended
      ? decide(
          "deny",
          `${actionClass} is not granted in this lease.`,
          "class-not-granted",
        )
      : decide(
          "ask",
          `${actionClass} is not granted in this lease.`,
          "class-not-granted",
        );
  }
  if (!unattended && PER_ACTION_CLASSES.includes(actionClass)) {
    return decide(
      "ask",
      `${actionClass} needs approval for each action interactively.`,
      "class-not-granted",
    );
  }
  return decide(
    "allow",
    unattended
      ? "Covered by policy pre-grant and lease grant."
      : "Covered by the lease grant for this class.",
  );
}
