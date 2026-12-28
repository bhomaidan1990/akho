import type { Tool } from "../..";

import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const computerControlTool: Tool = {
  type: "function",
  displayTitle: "Computer Control",
  wouldLikeTo: "control your mouse and keyboard:",
  isCurrently: "controlling your mouse and keyboard",
  hasAlready: "controlled your mouse and keyboard",
  readonly: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.ComputerControl,
    description:
      "Control the user mouse and keyboard on their desktop, one action per call, only while the user has enabled computer control for this session. " +
      "Always start with action screenshot, which needs no other arguments, to get the displayId and geometry, then use screenshot pixel coordinates x and y on that displayId for move, click, drag, and scroll. " +
      "Every result attaches a post-action screenshot: verify the visible effect in it before the next action, and take a fresh screenshot whenever the layout may have changed. Never guess coordinates from memory or from an older screenshot. " +
      "Actions: screenshot, move, click (button, clickCount), drag (toX, toY), scroll (scrollX, scrollY steps), type (text, max 500 characters), key (named keys such as ctrl, enter, tab, f5, or single letters and digits), raw (keycodes or a sequence of raw steps, only when named keys cannot express the input), sequence (typed key/type/wait steps in one confirmed action), wait (waitMs, then screenshot), focus (displayId, x, y). " +
      "Typed text and keys go to the window you last clicked or focused, so click or focus the target field first. Windows that belong to Continue cannot be controlled. " +
      "Never type passwords, tokens, or other secrets: the user types secrets themselves. Never use this tool to bypass a permission prompt, a locked screen, or a secure dialog, and never use the terminal or another tool to work around a refusal from this tool. " +
      "If the result is an error such as control-off, lease-expired, class-not-granted, or fresh-confirmation-required, stop and tell the user what is needed instead of retrying the same action. " +
      "Submit, send, delete, and other hard to undo clicks may need fresh user confirmation. Give a short reason for each action. Requires a vision-capable chat model, because screenshots are sent to the selected model, which may be a cloud provider.",
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [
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
          ],
          description: "The single action to perform in this call.",
        },
        displayId: {
          type: "string",
          description:
            "Display identifier from the last screenshot. Required for move, click, drag, scroll, and focus.",
        },
        x: {
          type: "number",
          description:
            "Horizontal coordinate in screenshot pixels on displayId. Required for move, click, drag, scroll, and focus.",
        },
        y: {
          type: "number",
          description:
            "Vertical coordinate in screenshot pixels on displayId. Required for move, click, drag, scroll, and focus.",
        },
        geometryFingerprint: {
          type: "string",
          description:
            "layoutFingerprint from the screenshot coordinates were grounded in. Required for move, click, drag, scroll, and focus; stale values are rejected.",
        },
        targetSensitivity: {
          type: "string",
          enum: ["ordinary", "submit", "destructive", "unknown"],
          description:
            "Required for click. Use submit for submit, send, purchase, or confirm controls, destructive for delete or other hard to undo controls, unknown when sensitivity cannot be classified.",
        },
        button: {
          type: "string",
          enum: ["left", "right", "middle"],
          description: "Mouse button for click. Defaults to left.",
        },
        clickCount: {
          type: "number",
          enum: [1, 2, 3],
          description: "1 single, 2 double, 3 triple click.",
        },
        toX: {
          type: "number",
          description:
            "Drag target horizontal coordinate in screenshot pixels.",
        },
        toY: {
          type: "number",
          description: "Drag target vertical coordinate in screenshot pixels.",
        },
        scrollX: {
          type: "number",
          description:
            "Horizontal scroll steps, integer between -50 and 50. Scroll needs scrollX or scrollY.",
        },
        scrollY: {
          type: "number",
          description:
            "Vertical scroll steps, integer between -50 and 50. Scroll needs scrollX or scrollY.",
        },
        text: {
          type: "string",
          description:
            "Text to type for the type action, at most 500 characters. Never secrets.",
        },
        keys: {
          type: "array",
          items: { type: "string" },
          description:
            'Named keys for the key action, for example ["ctrl", "s"] or ["enter"]. Modifiers, navigation keys, function keys, and single letters or digits only.',
        },
        keycodes: {
          type: "array",
          items: { type: "number" },
          description:
            "Raw keycodes 0 to 65535 for the raw action, at most 30. Keys never stay held after the action. Use key with named keys unless raw codes are truly needed. Give keycodes or sequence, not both.",
        },
        sequence: {
          type: "array",
          description:
            "Step sequence for sequence or raw actions, at most 30 steps, 500 typed characters, 5000 ms wait, and 10 key steps in total. Typed key/type/wait steps need no raw-event grant. Each step is an object with a step field.",
          items: {
            type: "object",
            required: ["step"],
            properties: {
              step: {
                type: "string",
                enum: [
                  "keycode",
                  "key",
                  "type",
                  "move",
                  "click",
                  "scroll",
                  "wait",
                ],
                description: "Kind of raw step.",
              },
              keycode: {
                type: "number",
                description: "Keycode 0 to 65535 for a keycode step.",
              },
              state: {
                type: "string",
                enum: ["press", "release", "tap"],
                description: "Key state for a keycode step.",
              },
              keys: {
                type: "array",
                items: { type: "string" },
                description: "Named keys for a key step.",
              },
              text: {
                type: "string",
                description: "Text for a type step. Never secrets.",
              },
              displayId: {
                type: "string",
                description:
                  "Display identifier for move, click, and scroll steps.",
              },
              x: {
                type: "number",
                description: "Screenshot pixel x for pointer steps.",
              },
              y: {
                type: "number",
                description: "Screenshot pixel y for pointer steps.",
              },
              geometryFingerprint: {
                type: "string",
                description: "Screenshot layout fingerprint for pointer steps.",
              },
              targetSensitivity: {
                type: "string",
                enum: ["ordinary", "submit", "destructive"],
                description: "Required for click steps.",
              },
              button: {
                type: "string",
                enum: ["left", "right", "middle"],
                description: "Mouse button for a click step.",
              },
              scrollY: {
                type: "number",
                description: "Vertical scroll steps for a scroll step.",
              },
              ms: {
                type: "number",
                description:
                  "Wait duration in milliseconds, 0 to 5000, for a wait step.",
              },
            },
          },
        },
        waitMs: {
          type: "number",
          description:
            "Wait duration in milliseconds, 0 to 5000, for the wait action. A post-action screenshot follows.",
        },
        coordinateSpace: {
          type: "string",
          enum: ["normalized-1000"],
          description:
            "Normalized 0 to 1000 coordinates on the primary display. When set, x and y are normalized and displayId and geometryFingerprint must be omitted. Absent means screenshot pixels with displayId and geometryFingerprint.",
        },
        purpose: {
          type: "string",
          enum: ["visit-url"],
          description: "Internal purpose marker for a visit-url sequence.",
        },
        reason: {
          type: "string",
          description: "Short reason for this action, shown in the audit log.",
        },
      },
    },
  },
  // Never auto-approved: decidePermission carves computer control out of
  // remembered allow, Smart, and Autonomous, and the desktop lease plus
  // action-class policy still decide after the user approves the call.
  defaultToolPolicy: "allowedWithPermission",
  systemMessageDescription: {
    prefix: `To control the user mouse and keyboard, use the ${BuiltInToolNames.ComputerControl} tool, one action per call, only while the user has enabled computer control. Start with a screenshot action, use its displayId and screenshot pixel coordinates, and verify each post-action screenshot before continuing. Never type secrets, and stop on a control-off or class-not-granted error instead of retrying.`,
  },
  toolCallIcon: "CameraIcon",
};
