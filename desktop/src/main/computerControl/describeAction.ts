import type {
  ComputerControlAction,
  ComputerControlRawStep,
} from "@continuedev/shared/contracts/computerControl";

const MAX_DETAIL_LINES = 40;
const MAX_DETAIL_LENGTH = 4000;

function visible(text: string): string {
  return text
    .replace(/\r\n|[\r\n]/g, " [Enter] ")
    .replace(/\t/g, " [Tab] ")
    .replace(
      /[^\x20-\x7e\p{L}\p{M}\p{N}\p{P}\p{S}]/gu,
      (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`,
    );
}

function describePointer(
  step: Pick<
    ComputerControlAction,
    "button" | "clickCount" | "targetSensitivity" | "scrollX" | "scrollY"
  > & { x?: number; y?: number },
  kind: string,
): string {
  const at = `at ${step.x}, ${step.y}`;
  if (kind === "click") {
    const count =
      step.clickCount === 3
        ? "Triple-click"
        : step.clickCount === 2
          ? "Double-click"
          : "Click";
    const risk =
      step.targetSensitivity === "submit"
        ? " (the agent says this submits or sends something)"
        : step.targetSensitivity === "destructive"
          ? " (the agent says this deletes or cannot be undone)"
          : step.targetSensitivity === "unknown"
            ? " (target sensitivity unknown: this may submit, send, delete, or be hard to undo)"
            : "";
    return `${count} the ${step.button ?? "left"} button ${at}${risk}`;
  }
  if (kind === "scroll") {
    return `Scroll ${step.scrollX ?? 0} across and ${step.scrollY ?? 0} down ${at}`;
  }
  return `${kind === "focus" ? "Focus the window" : "Move the pointer"} ${at}`;
}

function describeStep(step: ComputerControlRawStep): string {
  switch (step.step) {
    case "keycode":
      return `Raw keycode ${step.keycode} (${step.state ?? "tap"})`;
    case "key":
      return `Press ${step.keys.join("+")}`;
    case "type":
      return `Type: ${visible(step.text)}`;
    case "wait":
      return `Wait ${step.ms} ms`;
    default:
      return describePointer(step, step.step);
  }
}

export function describeAction(
  action: ComputerControlAction,
  targetTitle: string | undefined,
): string | undefined {
  const lines = [];
  switch (action.action) {
    case "type":
      lines.push(`Type: ${visible(action.text ?? "")}`);
      break;
    case "key":
      lines.push(`Press ${(action.keys ?? []).join("+")}`);
      break;
    case "drag":
      lines.push(
        `Drag with the ${action.button ?? "left"} button from ${action.x}, ${action.y} to ${action.toX}, ${action.toY}`,
      );
      break;
    case "wait":
      lines.push(`Wait ${action.waitMs ?? 0} ms, then take a screenshot`);
      break;
    case "sequence":
    case "raw":
      lines.push(
        ...(action.keycodes ?? []).map((keycode) =>
          describeStep({ step: "keycode", keycode }),
        ),
        ...(action.sequence ?? []).map(describeStep),
      );
      if (lines.length > 1) {
        lines.splice(
          0,
          lines.length,
          ...lines.map((line, index) => `${index + 1}. ${line}`),
        );
      }
      break;
    default:
      lines.push(describePointer(action, action.action));
  }
  lines.push(
    "",
    `Window: ${targetTitle ? visible(targetTitle).slice(0, 200) : "unknown"}`,
    `Agent's reason: ${action.reason ? visible(action.reason) : "none given"}`,
  );
  const details = lines.join("\n");
  return lines.length > MAX_DETAIL_LINES || details.length > MAX_DETAIL_LENGTH
    ? undefined
    : details;
}
