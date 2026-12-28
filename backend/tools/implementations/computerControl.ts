import type { ContextItem, Screenshot } from "../..";
import {
  actionClassFor,
  parseComputerControlAction,
  type ComputerControlAction,
  type ComputerControlExecuteResult,
} from "@continuedev/shared/contracts/computerControl";

import { ToolImpl } from ".";
import { canSeeImages, visionLimitationResult } from "./readImage";

function screenshotItem(
  screenshot: Screenshot,
  total: number,
  action: ComputerControlAction,
): ContextItem {
  const geometry =
    screenshot.displayId && screenshot.layoutFingerprint
      ? ` Geometry: displayId ${screenshot.displayId}, ` +
        `scaleFactor ${screenshot.scaleFactor ?? "unknown"}, ` +
        `logical ${screenshot.logicalWidth ?? "?"}x${screenshot.logicalHeight ?? "?"} ` +
        `at ${screenshot.logicalX ?? 0},${screenshot.logicalY ?? 0}, ` +
        `layoutFingerprint ${screenshot.layoutFingerprint}. ` +
        `Native coordinates are screenshot pixels on this display: pass ` +
        `displayId and geometryFingerprint exactly as shown. Text ` +
        `computer_use normalized coordinates are 0 to 1000 on the ` +
        `primary display only, with no displayId or fingerprint. ` +
        `Pass targetSensitivity for every click, unknown when unsure.`
      : "";
  const kind =
    action.action === "screenshot"
      ? "Screenshot"
      : "Post-action verification screenshot";
  return {
    name: `Screenshot: ${screenshot.label}`,
    description: `${screenshot.width}x${screenshot.height}`,
    content:
      `${kind} of ${screenshot.label}, one of ${total} screens ` +
      `(${screenshot.width}x${screenshot.height}), is attached as an image.` +
      `${geometry} Verify the visible state in this image before the next ` +
      `computer control action. Never write image links.`,
    imageUrl: screenshot.dataUrl,
  };
}

function resultItems(
  action: ComputerControlAction,
  result: ComputerControlExecuteResult,
): ContextItem[] {
  const screenshots = result.screenshots ?? [];
  const actionClass = result.actionClass ?? actionClassFor(action);
  const lines: string[] = [];
  if (result.ok) {
    lines.push(
      `Computer control action executed: ${action.action} (${actionClass}).`,
    );
  } else {
    lines.push(
      `Computer control action was not executed: ${action.action} (${actionClass}).`,
    );
    if (result.error) {
      lines.push(`Error: ${result.error}.`);
    }
  }
  if (result.message) {
    lines.push(result.message);
  }
  if (result.displayId) {
    lines.push(`Display: ${result.displayId}.`);
  }
  if (result.point) {
    lines.push(`Resolved logical point: ${result.point.x},${result.point.y}.`);
  }
  if (result.auditWarning) lines.push(`Audit warning: ${result.auditWarning}`);
  if (result.adapter) {
    lines.push(`Adapter: ${result.adapter}.`);
  }
  if (!result.ok && result.error === "stale-geometry") {
    lines.push(
      "Recover yourself: take a screenshot action now, recompute " +
        "coordinates from that fresh screenshot, and retry the corrected " +
        "action. Do not tell the user and wait for stale geometry, and do " +
        "not reuse coordinates from an older screenshot.",
    );
  } else if (!result.ok && result.error === "invalid-action") {
    lines.push(
      "Fix the action arguments as described and retry with a corrected " +
        "valid action. No desktop input was executed for this invalid action.",
    );
  } else if (!result.ok) {
    lines.push(
      "Do not retry the same action blindly and do not work around this " +
        "refusal with the terminal or another tool. Tell the user what is " +
        "needed, for example enabling computer control, granting the " +
        "action class, or confirming the action, then wait.",
    );
  } else if (screenshots.length === 0) {
    lines.push(
      "No verification screenshot was returned. Take a screenshot action " +
        "and check the visible state before any further action.",
    );
  } else {
    lines.push(
      "The attached screenshot shows the screen after this action. " +
        "Verify the effect in it before the next action.",
    );
  }
  if (result.debugDump) {
    lines.push(
      `Debug dump attached by policy: ${result.debugDump.entries.length} ` +
        `entries, run kind ${result.debugDump.runKind}.`,
    );
    lines.push(JSON.stringify(result.debugDump));
  }
  return [
    {
      name: "Computer Control",
      description: result.ok
        ? `${action.action} executed`
        : `${action.action} refused${result.error ? `: ${result.error}` : ""}`,
      content: lines.join(" "),
    },
    ...screenshots.map((screenshot) =>
      screenshotItem(screenshot, screenshots.length, action),
    ),
  ];
}

function refusalItems(
  action: ComputerControlAction | undefined,
  error: ComputerControlExecuteResult["error"],
  message: string,
): ContextItem[] {
  if (!action) {
    return [
      {
        name: "Computer Control",
        description: `Invalid action${error ? `: ${error}` : ""}`,
        content:
          `Computer control action was not executed. ` +
          `${error ? `Error: ${error}. ` : ""}${message} ` +
          "Fix the action arguments and only retry with a valid action. " +
          "Start with a screenshot action if displayId or coordinates " +
          "are unknown.",
      },
    ];
  }
  return resultItems(action, { ok: false, error, message });
}

/**
 * Backend side of computer_control (issue #216). Validates the model
 * action, requires a vision-capable model (every action is verified
 * with a post-action screenshot, so blind control is refused), then
 * forwards to the IDE, which reaches desktop main. Lease and policy
 * refusals come back as structured results and are returned as
 * content, never thrown, so the model stops instead of retrying.
 */
export const computerControlImpl: ToolImpl = async (args, extras) => {
  const parsed = parseComputerControlAction(args);
  if (!parsed.ok) {
    return refusalItems(undefined, parsed.error, parsed.message);
  }
  const action = parsed.value;

  if (!canSeeImages(extras.config)) {
    return visionLimitationResult(
      extras.config,
      "No computer control action was executed: controlling the mouse " +
        "and keyboard requires seeing the post-action screenshot. " +
        "Pick a vision-capable chat model and try again.",
    );
  }

  if (!extras.ide.computerControl) {
    return refusalItems(
      action,
      "unsupported-platform",
      "Computer control is not available in this app. It needs the " +
        "desktop app with computer control enabled by the user.",
    );
  }

  let result: ComputerControlExecuteResult;
  try {
    result = await extras.ide.computerControl({
      action,
      sessionId: extras.sessionId,
      // Interactive chat path. Unattended runners must pass their own
      // run kind when they get a forwarding path, so desktop main can
      // require an explicit policy grant for them.
      runKind: "interactive",
    });
  } catch (error) {
    return refusalItems(
      action,
      "adapter-crashed",
      "The computer control request failed before a result came back " +
        `(${error instanceof Error ? error.message : "unknown error"}). ` +
        "The action may or may not have run: take a screenshot action " +
        "to check the visible state before doing anything else.",
    );
  }

  if (!result || typeof result.ok !== "boolean") {
    return refusalItems(
      action,
      "adapter-crashed",
      "The computer control request returned no usable result. The " +
        "action may or may not have run: take a screenshot action to " +
        "check the visible state before doing anything else.",
    );
  }

  return resultItems(action, result);
};
