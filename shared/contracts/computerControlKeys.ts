import type {
  ComputerControlAction,
  ComputerControlActionClass,
  ComputerControlRawStep,
} from "./computerControl";

export const KEY_ALIASES: Record<string, string> = {
  control: "ctrl",
  return: "enter",
  esc: "escape",
  cmd: "super",
  command: "super",
  meta: "super",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
  pgup: "pageup",
  pgdn: "pagedown",
  del: "delete",
  ins: "insert",
  caps_lock: "capslock",
  print_screen: "printscreen",
  prtsc: "printscreen",
  ctrl: "ctrl",
  alt: "alt",
  shift: "shift",
  super: "super",
  enter: "enter",
  tab: "tab",
  escape: "escape",
  space: "space",
  spacebar: "space",
  backspace: "backspace",
  delete: "delete",
  insert: "insert",
  home: "home",
  end: "end",
  pageup: "pageup",
  pagedown: "pagedown",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  capslock: "capslock",
  numlock: "numlock",
  scrolllock: "scrolllock",
  printscreen: "printscreen",
  pause: "pause",
  menu: "menu",
  minus: "minus",
  equal: "equal",
  bracketleft: "bracketleft",
  bracketright: "bracketright",
  semicolon: "semicolon",
  apostrophe: "apostrophe",
  comma: "comma",
  period: "period",
  slash: "slash",
  backslash: "backslash",
  grave: "grave",
  win: "super",
  windows: "super",
  option: "alt",
};

const FORBIDDEN_CHORDS: readonly (readonly string[])[] = [
  ["super", "l"],
  ["super", "ctrl", "q"],
  ["super", "alt", "escape"],
  ["alt", "f4"],
  ["ctrl", "alt", "l"],
  ["ctrl", "alt", "delete"],
  ["ctrl", "alt", "escape"],
  ["ctrl", "alt", "backspace"],
  ...Array.from({ length: 12 }, (_, index) => ["ctrl", "alt", `f${index + 1}`]),
];

const RAW_KEY_NAMES: Record<number, string> = {
  9: "escape",
  22: "backspace",
  24: "q",
  36: "enter",
  37: "ctrl",
  46: "l",
  64: "alt",
  95: "f11",
  96: "f12",
  104: "enter",
  105: "ctrl",
  108: "alt",
  119: "delete",
  133: "super",
  134: "super",
  ...Object.fromEntries(
    Array.from({ length: 10 }, (_, index) => [67 + index, `f${index + 1}`]),
  ),
};
const RAW_MODIFIERS = ["ctrl", "alt", "super"];
const RAW_DANGEROUS = ["escape", "q", "l", "f4", "delete"];

function stepsOf<Kind extends ComputerControlRawStep["step"]>(
  action: ComputerControlAction,
  kind: Kind,
) {
  return (action.sequence ?? []).filter(
    (step): step is Extract<ComputerControlRawStep, { step: Kind }> =>
      step.step === kind,
  );
}

function rawKeyNames(action: ComputerControlAction): string[] {
  return [
    ...(action.keycodes ?? []),
    ...stepsOf(action, "keycode").map((step) => step.keycode),
  ].flatMap((keycode) => RAW_KEY_NAMES[keycode] ?? []);
}

function chordsOf(action: ComputerControlAction): string[][] {
  return [
    action.keys ?? [],
    ...stepsOf(action, "key").map((step) => step.keys),
  ].map((keys) =>
    keys.map((key) => KEY_ALIASES[key.toLowerCase()] ?? key.toLowerCase()),
  );
}

function textsOf(action: ComputerControlAction): string[] {
  return [
    action.text ?? "",
    ...stepsOf(action, "type").map((step) => step.text),
  ];
}

export function isForbiddenInput(action: ComputerControlAction): boolean {
  const raw = rawKeyNames(action);
  if (
    raw.some((key) => RAW_MODIFIERS.includes(key)) &&
    raw.some((key) => RAW_DANGEROUS.includes(key))
  ) {
    return true;
  }
  return [
    ...chordsOf(action),
    ...textsOf(action).map((text) => [...text.toLowerCase()]),
  ].some((keys) => {
    const held = new Set([...raw, ...keys]);
    return FORBIDDEN_CHORDS.some((chord) =>
      chord.every((key) => held.has(key)),
    );
  });
}

export function pressesEnter(action: ComputerControlAction): boolean {
  return (
    rawKeyNames(action).includes("enter") ||
    chordsOf(action).some((keys) => keys.includes("enter")) ||
    textsOf(action).some((text) => /[\r\n]/.test(text))
  );
}

export function actionClassFor(
  action: ComputerControlAction,
): ComputerControlActionClass {
  switch (action.action) {
    case "screenshot":
      return "observe";
    case "move":
      return "pointer-move";
    case "click":
      return action.targetSensitivity === "destructive"
        ? "destructive"
        : action.targetSensitivity === "submit" ||
            action.targetSensitivity === "unknown"
          ? "submit-confirm"
          : "click";
    case "drag":
      return "drag";
    case "scroll":
      return "scroll";
    case "type":
      return "type-text";
    case "key":
      return "key-chord";
    case "raw":
      return "raw-event";
    case "sequence":
      return (action.sequence ?? []).some((x) => x.step === "type")
        ? "type-text"
        : (action.sequence ?? []).some((x) => x.step === "key")
          ? "key-chord"
          : "observe";
    case "wait":
      return "observe";
    case "focus":
      return "focus-window";
  }
}
