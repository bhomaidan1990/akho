import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

/**
 * Phase C async worker control (issue #442). Only advertised when
 * experimental.enableSubagentsPhaseC is on.
 *
 * Permission model: inspect and list are read-only and allowed
 * without permission. Cancel and retry mutate execution state
 * (retry starts new workers, which for write runs can modify a
 * worktree), so they require permission through the normal tool
 * approval path, the same gate as launching work. This tool is
 * therefore not declared read-only.
 */
export const delegateStatusTool: Tool = {
  type: "function",
  displayTitle: "Delegate Status",
  wouldLikeTo: "inspect or control delegated workers",
  isCurrently: "inspecting delegated workers",
  hasAlready: "inspected delegated workers",
  readonly: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.DelegateStatus,
    description:
      "Inspect, cancel, or retry an asynchronous delegated worker run by its runRef or runId from delegate_research. Action inspect returns the typed snapshot when settled, cancel stops one worker by workerId without touching siblings, retry starts a new attempt from a terminal failed attempt only. Omit runRef to list known runs. Cancel and retry require user permission.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["inspect", "cancel", "retry", "list"],
          description: "Defaults to inspect, or list when no runRef.",
        },
        runRef: { type: "string", description: "Run reference or runId." },
        workerId: { type: "string", description: "Worker id for cancel." },
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  evaluateToolCallPolicy: (basePolicy, parsedArgs) => {
    if (basePolicy === "disabled") {
      return "disabled";
    }
    const action = parsedArgs?.action;
    if (action === "inspect" || action === "list" || action === undefined) {
      return "allowedWithoutPermission";
    }
    // Cancel, retry, and any unknown action are mutations and go
    // through permission approval; retry cannot bypass the
    // approval that launching the original work required.
    return "allowedWithPermission";
  },
  toolCallIcon: "MagnifyingGlassIcon",
};
