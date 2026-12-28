export type PlanSwitchPreference = "ask" | "never" | "always";

/**
 * After-send Plan assessment preference. "ask" shows the card under
 * the sent prompt, timeout continues in Agent. "always" auto-routes
 * to Plan when policy recommends it. "never" skips assessment.
 */
export function resolvePlanSwitchPreference(
  ui:
    | { suggestPlan?: boolean; planSwitchPreference?: PlanSwitchPreference }
    | undefined,
): PlanSwitchPreference {
  if (ui?.planSwitchPreference) return ui.planSwitchPreference;
  return "ask";
}
