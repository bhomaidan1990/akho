import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const updatePlanTool: Tool = {
  type: "function",
  displayTitle: "Update Plan Progress",
  wouldLikeTo: "update implementation plan progress",
  isCurrently: "updating implementation plan progress",
  hasAlready: "updated implementation plan progress",
  readonly: true,
  group: BUILT_IN_GROUP_NAME,
  defaultToolPolicy: "allowedWithoutPermission",
  function: {
    name: BuiltInToolNames.UpdatePlan,
    description:
      "Update task progress in the current conversation plan. Use this during implementation to mark tasks in progress, completed, or blocked. If a task has a check, marking it completed makes the app run that check, and only a passing check completes the task. Complete such tasks one at a time, after your other tool calls have finished.",
    parameters: {
      type: "object",
      properties: {
        task_updates: {
          type: "array",
          items: {
            type: "object",
            required: ["task_id", "status"],
            properties: {
              task_id: { type: "string" },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "completed", "blocked"],
              },
              result: {
                type: "string",
                description:
                  "Concise result, changed interfaces, tests, and risks for later tasks.",
              },
            },
          },
        },
        plan_status: {
          type: "string",
          enum: ["in_progress", "completed"],
          description: "Optional overall plan status.",
        },
      },
    },
  },
  systemMessageDescription: {
    prefix:
      "Keep the approved plan in sync with your work by calling update_plan as tasks start, complete, or become blocked.",
    exampleArgs: [
      ["task_updates", '[{"task_id":"task-id","status":"completed"}]'],
    ],
  },
  toolCallIcon: "ClipboardDocumentCheckIcon",
};
