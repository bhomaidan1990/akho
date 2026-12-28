// Linux X11 computer-control adapter (issue #216, design slice 4).
// Input goes through XTEST: xdotool argv (never a shell string) for
// pointer, type, and named keys, and a python3 ctypes helper calling
// XTestFakeKeyEvent for raw keycodes. Held keys and buttons are tracked
// and released on stop, expiry, error, and process exit paths via
// releaseHeldInput.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

import type {
  ComputerControlAction,
  ComputerControlCapability,
  ComputerControlRawStep,
} from "@continuedev/shared/contracts/computerControl";
import { isForbiddenInput } from "@continuedev/shared/contracts/computerControlKeys";

export interface X11RunnerResult {
  stdout: string;
}
export type X11Runner = (
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => Promise<X11RunnerResult>;

const defaultRunner: X11Runner = (file, args, env) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { env, timeout: 5000, maxBuffer: 64 * 1024 },
      (error, stdout, stderr) => {
        if (error) reject(new Error(String(stderr || error.message).trim()));
        else resolve({ stdout: String(stdout) });
      },
    );
  });

const KEYSYMS: Record<string, string> = {
  ctrl: "ctrl",
  control: "ctrl",
  alt: "alt",
  shift: "shift",
  meta: "super",
  cmd: "super",
  command: "super",
  super: "super",
  enter: "Return",
  return: "Return",
  tab: "Tab",
  escape: "Escape",
  esc: "Escape",
  space: "space",
  backspace: "BackSpace",
  delete: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "Prior",
  pagedown: "Next",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  capslock: "Caps_Lock",
  numlock: "Num_Lock",
  scrolllock: "Scroll_Lock",
  printscreen: "Print",
  pause: "Pause",
  menu: "Menu",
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
};

export function keysymFor(key: string): string {
  const lower = key.toLowerCase();
  if (KEYSYMS[lower]) return KEYSYMS[lower];
  if (/^f([1-9]|1[0-2])$/.test(lower)) return lower.toUpperCase();
  if (/^[a-z0-9]$/.test(lower)) return lower;
  throw new Error(`Unsupported key name: ${key}`);
}

const BUTTONS = { left: "1", middle: "2", right: "3" } as const;
const TYPE_CHUNK_LENGTH = 20;
const SCROLL_CHUNK_STEPS = 10;
// Mirrors MAX_WAIT_MS in shared/contracts/computerControl.ts; the
// desktop Node test runner cannot resolve the shared runtime graph.
const MAX_WAIT_MS = 5000;

/** Canonical validation for every entry path, before any input. */
export function validateX11Action(action: ComputerControlAction): void {
  for (const step of [action, ...(action.sequence ?? [])]) {
    if ("keys" in step) step.keys?.forEach(keysymFor);
  }
  if (isForbiddenInput(action)) {
    throw new Error("Forbidden key combination refused.");
  }
}

export interface InputTarget {
  id: string;
  title: string;
  windowClass?: string;
  isBrowser?: boolean;
}

const BROWSER_WINDOW_CLASS =
  /(chrom|firefox|brave|vivaldi|opera|edge|arc|epiphany|midori|falkon|qutebrowser|librewolf|waterfox|floorp|zen)/i;

export function isBrowserWindowClass(windowClass: string | undefined): boolean {
  return !!windowClass && BROWSER_WINDOW_CLASS.test(windowClass);
}

function inputError(
  code: "target-uncertain" | "stopped-by-user",
  message: string,
) {
  return Object.assign(new Error(message), { code });
}

// Raw keycode helper: XTestFakeKeyEvent(display, keycode, is_press, delay).
// Arguments arrive as argv integers, never interpolated into code.
const RAW_KEYCODE_HELPER = [
  "import ctypes,sys",
  "x11=ctypes.CDLL('libX11.so.6'); xtst=ctypes.CDLL('libXtst.so.6')",
  "x11.XOpenDisplay.restype=ctypes.c_void_p",
  "d=x11.XOpenDisplay(None)",
  "assert d, 'cannot open display'",
  "for spec in sys.argv[1:]:",
  " code,press=spec.split(':')",
  " xtst.XTestFakeKeyEvent(ctypes.c_void_p(d),int(code),int(press),0)",
  "x11.XFlush(ctypes.c_void_p(d))",
  "x11.XCloseDisplay(ctypes.c_void_p(d))",
].join("\n");

const WINDOW_HELPER = `
import ctypes as c, sys
x = c.CDLL("libX11.so.6")
W, P = c.c_ulong, c.c_void_p
x.XOpenDisplay.restype = P
d = P(x.XOpenDisplay(None))
assert d, "cannot open display"
x.XDefaultRootWindow.restype = W
x.XInternAtom.restype = W
root = x.XDefaultRootWindow(d)

def prop(window, name):
    kind, size, count, rest, data = W(), c.c_int(), W(), W(), P()
    atom = W(x.XInternAtom(d, name.encode(), 0))
    x.XGetWindowProperty(d, W(window), atom, c.c_long(0), c.c_long(1024), 0, W(0),
        c.byref(kind), c.byref(size), c.byref(count), c.byref(rest), c.byref(data))
    if not data.value or not count.value:
        return None
    if size.value == 32:
        return c.cast(data, c.POINTER(W))[0]
    return c.string_at(data, count.value).decode("utf-8", "replace")

def tree(window):
    top, parent, kids, count = W(), W(), c.POINTER(W)(), c.c_uint()
    x.XQueryTree(d, W(window), c.byref(top), c.byref(parent), c.byref(kids), c.byref(count))
    return parent.value, [kids[i] for i in range(count.value)]

def client(window):
    level = [window]
    while level:
        for item in level:
            if prop(item, "WM_STATE") is not None:
                return item
        level = [kid for item in level for kid in tree(item)[1]]
    return window

if sys.argv[1] == "pointer":
    top, child, number, mask = W(), W(), c.c_int(), c.c_uint()
    x.XQueryPointer(d, W(root), c.byref(top), c.byref(child), c.byref(number),
        c.byref(number), c.byref(number), c.byref(number), c.byref(mask))
    found = client(child.value) if child.value else 0
else:
    found = prop(root, "_NET_ACTIVE_WINDOW") or 0
    if not found:
        focus, revert = W(), c.c_int()
        x.XGetInputFocus(d, c.byref(focus), c.byref(revert))
        found = focus.value if focus.value not in (0, 1, root) else 0
        while found and tree(found)[0] != root:
            found = tree(found)[0]
if found:
    title = prop(found, "_NET_WM_NAME") or prop(found, "WM_NAME") or ""
    wm_class = (prop(found, "WM_CLASS") or "").replace("\x00", " ").split()
    print(found, prop(found, "_NET_WM_PID") or 0, wm_class[-1] if wm_class else "-", title)
`;

export interface X11AdapterOptions {
  env?: NodeJS.ProcessEnv;
  runner?: X11Runner;
  xdotoolPath?: string;
  pythonPath?: string;
  fileExists?: (path: string) => boolean;
  ownPid?: number;
}

export class X11ComputerControlAdapter {
  readonly name = "x11-xtest";
  private readonly env: NodeJS.ProcessEnv;
  private readonly runner: X11Runner;
  private readonly xdotool: string;
  private readonly python: string;
  private readonly fileExists: (path: string) => boolean;
  private readonly ownPid: number;
  private stopped = false;
  private lastTarget: InputTarget | undefined;
  private heldButtons = new Set<string>();
  private heldKeycodes = new Set<number>();

  constructor(options: X11AdapterOptions = {}) {
    this.env = options.env ?? process.env;
    this.runner = options.runner ?? defaultRunner;
    this.xdotool = options.xdotoolPath ?? "/usr/bin/xdotool";
    this.python = options.pythonPath ?? "/usr/bin/python3";
    this.fileExists = options.fileExists ?? existsSync;
    this.ownPid = options.ownPid ?? process.pid;
  }

  capability(): ComputerControlCapability {
    const reasons: string[] = [];
    if (this.env.WAYLAND_DISPLAY && !this.env.DISPLAY) {
      reasons.push(
        "Wayland session without X11 display: use the RemoteDesktop portal adapter, not X11.",
      );
    } else if (!this.env.DISPLAY) {
      reasons.push("No X11 DISPLAY is set for this session.");
    }
    if (!this.fileExists(this.xdotool)) {
      reasons.push("xdotool is not installed, XTEST input is unavailable.");
    }
    if (!this.fileExists(this.python)) {
      reasons.push(
        "python3 is not installed, target windows cannot be checked.",
      );
    }
    return {
      platform: "linux",
      displayServer: "x11",
      screenshotRoute: "desktopCapturer",
      inputRoute: "XTEST via xdotool argv and raw keycode helper",
      availableClasses: reasons.length
        ? []
        : [
            "observe",
            "pointer-move",
            "click",
            "drag",
            "scroll",
            "type-text",
            "key-chord",
            "raw-event",
            "focus-window",
            "submit-confirm",
            "destructive",
          ],
      permissionState: "not-applicable",
      unsupportedReasons: reasons,
    };
  }

  private async run(args: string[]): Promise<X11RunnerResult> {
    return await this.runner(this.xdotool, args, this.env);
  }

  private assertRunning(): void {
    if (this.stopped) {
      throw inputError(
        "stopped-by-user",
        "Computer control was stopped. Part of the input may have been sent.",
      );
    }
  }

  private async send(args: string[]): Promise<void> {
    this.assertRunning();
    await this.run(args);
    this.assertRunning();
  }

  private async pause(ms: number): Promise<void> {
    for (let left = ms; left > 0; left -= 50) {
      this.assertRunning();
      await new Promise((resolve) => setTimeout(resolve, Math.min(left, 50)));
    }
    this.assertRunning();
  }

  private async rawKeycodes(
    specs: Array<{ keycode: number; press: boolean }>,
  ): Promise<void> {
    if (!specs.length) return;
    for (const s of specs) {
      if (s.press) this.heldKeycodes.add(s.keycode);
    }
    await this.runner(
      this.python,
      [
        "-c",
        RAW_KEYCODE_HELPER,
        ...specs.map((s) => `${s.keycode}:${s.press ? 1 : 0}`),
      ],
      this.env,
    );
    for (const s of specs) {
      if (s.press) this.heldKeycodes.add(s.keycode);
      else this.heldKeycodes.delete(s.keycode);
    }
  }

  private async window(
    which: "pointer" | "active",
  ): Promise<(InputTarget & { own: boolean }) | undefined> {
    const { stdout } = await this.runner(
      this.python,
      ["-c", WINDOW_HELPER, which],
      this.env,
    );
    const match =
      /^(\d+) (\d+) (\S+) (.*)/.exec(stdout) ??
      /^(\d+) (\d+) (.*)/.exec(stdout);
    if (!match) return undefined;
    const hasClass = match.length === 5;
    const windowClass = hasClass && match[3] !== "-" ? match[3] : undefined;
    return {
      id: match[1],
      title: hasClass ? match[4] : match[3],
      windowClass,
      isBrowser: isBrowserWindowClass(windowClass),
      own: Number(match[2]) === this.ownPid,
    };
  }

  private async windowAt(point: { x: number; y: number }) {
    await this.run(["mousemove", String(point.x), String(point.y)]);
    const found = await this.window("pointer");
    if (found?.own) {
      throw inputError(
        "target-uncertain",
        "A Continue window covers that point, and Continue cannot be controlled. Ask the user to move it, then take a new screenshot.",
      );
    }
    return found;
  }

  private async activate(target: InputTarget): Promise<void> {
    await this.run(["windowactivate", "--sync", target.id])
      .catch(() => this.run(["windowfocus", "--sync", target.id]))
      .catch(() => undefined);
    this.assertRunning();
  }

  private async pointAt(
    point: { x: number; y: number },
    target?: InputTarget,
  ): Promise<void> {
    if (target && (await this.window("pointer"))?.id !== target.id) {
      await this.activate(target);
    }
    const found = await this.windowAt(point);
    this.assertRunning();
    if (target && found?.id !== target.id) {
      throw inputError(
        "target-uncertain",
        "A different window is now at that point. Take a new screenshot.",
      );
    }
  }

  private async assertFocus(target?: InputTarget): Promise<void> {
    const active = await this.window("active");
    if (active?.own || (target && active?.id !== target.id)) {
      throw inputError(
        "target-uncertain",
        "The target window lost keyboard focus. Part of the input may have been sent. Take a new screenshot.",
      );
    }
  }

  async resolveTarget(
    action: ComputerControlAction,
    point?: { x: number; y: number },
  ): Promise<InputTarget | undefined> {
    const firstStep = action.sequence?.find((step) => step.step !== "wait");
    if (action.action === "wait") return undefined;
    const keyboard =
      action.action === "type" ||
      action.action === "key" ||
      action.action === "sequence" ||
      (action.action === "raw" &&
        !["move", "click", "scroll"].includes(firstStep?.step ?? ""));
    if (keyboard) {
      const active = await this.window("active");
      const target = active && !active.own ? active : this.lastTarget;
      if (!target) {
        throw inputError(
          "target-uncertain",
          "No target window has keyboard focus. Click or focus the target field first.",
        );
      }
      return {
        id: target.id,
        title: target.title,
        windowClass: target.windowClass,
        isBrowser: target.isBrowser,
      };
    }
    if (!point || action.action === "move") return undefined;
    const found = await this.windowAt(point);
    return (
      found && {
        id: found.id,
        title: found.title,
        windowClass: found.windowClass,
        isBrowser: found.isBrowser,
      }
    );
  }

  async trackFocus(): Promise<void> {
    const active = await this.window("active");
    if (active && !active.own) this.lastTarget = active;
  }

  async execute(
    action: ComputerControlAction,
    point?: { x: number; y: number },
    toPoint?: { x: number; y: number },
    target?: InputTarget,
  ): Promise<void> {
    validateX11Action(action);
    this.stopped = false;
    await this.perform(action, point, toPoint, target);
  }

  private async perform(
    action: ComputerControlAction,
    point?: { x: number; y: number },
    toPoint?: { x: number; y: number },
    target?: InputTarget,
  ): Promise<void> {
    const needPoint = () => {
      if (!point) throw new Error(`${action.action} needs a mapped point.`);
      return point;
    };
    const focusTarget = async () => {
      if (target && (await this.window("active"))?.id !== target.id) {
        await this.activate(target);
      }
      await this.assertFocus(target);
    };
    switch (action.action) {
      case "screenshot":
        return; // Observe is served by main capture, not input adapter.
      case "move": {
        const p = needPoint();
        await this.send(["mousemove", String(p.x), String(p.y)]);
        return;
      }
      case "click": {
        const p = needPoint();
        const button = BUTTONS[action.button ?? "left"];
        await this.pointAt(p, target);
        await this.send([
          "mousemove",
          String(p.x),
          String(p.y),
          "click",
          ...((action.clickCount ?? 1) > 1
            ? ["--repeat", String(action.clickCount)]
            : []),
          button,
        ]);
        return;
      }
      case "drag": {
        const p = needPoint();
        if (!toPoint) throw new Error("drag needs a mapped target point.");
        const button = BUTTONS[action.button ?? "left"];
        await this.pointAt(toPoint);
        await this.pointAt(p, target);
        this.heldButtons.add(button);
        try {
          await this.send(["mousedown", button]);
          await this.send(["mousemove", String(toPoint.x), String(toPoint.y)]);
          await this.pause(50);
          await this.send(["mouseup", button]);
        } catch (error) {
          this.heldButtons.add(button);
          throw error;
        }
        this.heldButtons.delete(button);
        return;
      }
      case "scroll": {
        const p = needPoint();
        await this.pointAt(p, target);
        // Wheel buttons: 4 up, 5 down, 6 left, 7 right.
        for (const [steps, forward, back] of [
          [action.scrollY ?? 0, "5", "4"],
          [action.scrollX ?? 0, "7", "6"],
        ] as const) {
          for (
            let left = Math.abs(steps);
            left > 0;
            left -= SCROLL_CHUNK_STEPS
          ) {
            await this.send([
              "mousemove",
              String(p.x),
              String(p.y),
              "click",
              "--repeat",
              String(Math.min(left, SCROLL_CHUNK_STEPS)),
              "--delay",
              "20",
              steps > 0 ? forward : back,
            ]);
          }
        }
        return;
      }
      case "type": {
        if (!action.text) throw new Error("type needs text.");
        await focusTarget();
        const characters = Array.from(action.text);
        for (let i = 0; i < characters.length; i += TYPE_CHUNK_LENGTH) {
          if (i > 0) await this.assertFocus(target);
          await this.send([
            "type",
            "--clearmodifiers",
            "--delay",
            "12",
            "--",
            characters.slice(i, i + TYPE_CHUNK_LENGTH).join(""),
          ]);
        }
        return;
      }
      case "key": {
        const keys = (action.keys ?? []).map(keysymFor);
        if (!keys.length) throw new Error("key needs named keys.");
        await focusTarget();
        await this.send(["key", "--clearmodifiers", keys.join("+")]);
        return;
      }
      case "focus": {
        const found = target ?? (await this.windowAt(needPoint()));
        if (!found) throw new Error("No window under the focus point.");
        await this.activate(found);
        await this.assertFocus(found);
        return;
      }
      case "wait": {
        await this.pause(Math.min(action.waitMs ?? 0, MAX_WAIT_MS));
        return;
      }
      case "sequence": {
        if (target) await focusTarget();
        let firstStep = true;
        for (const step of action.sequence ?? []) {
          this.assertRunning();
          if (
            !firstStep &&
            target &&
            step.step !== "wait" &&
            action.purpose === "visit-url"
          )
            await this.assertFocus(target);
          firstStep = false;
          await this.performStep(step as ComputerControlRawStep, target);
          this.assertRunning();
        }
        return;
      }
      case "raw": {
        if (target) await focusTarget();
        const steps: ComputerControlRawStep[] =
          action.sequence ??
          (action.keycodes ?? []).map((keycode) => ({
            step: "keycode",
            keycode,
          }));
        for (const step of steps) {
          this.assertRunning();
          await this.performStep(step, target);
          this.assertRunning();
        }
        await this.releaseKeycodes();
        return;
      }
    }
  }

  private async performStep(
    step: ComputerControlRawStep,
    target?: InputTarget,
  ): Promise<void> {
    switch (step.step) {
      case "wait":
        return await this.pause(Math.min(step.ms, MAX_WAIT_MS));
      case "keycode": {
        const state = step.state ?? "tap";
        if (state !== "release") await this.assertFocus();
        return await this.rawKeycodes([
          ...(state !== "release"
            ? [{ keycode: step.keycode, press: true }]
            : []),
          ...(state !== "press"
            ? [{ keycode: step.keycode, press: false }]
            : []),
        ]);
      }
      case "key":
        return await this.perform(
          { action: "key", keys: step.keys },
          undefined,
          undefined,
          target,
        );
      case "type":
        return await this.perform(
          { action: "type", text: step.text },
          undefined,
          undefined,
          target,
        );
      default: {
        const { step: action, ...rest } = step;
        return await this.perform(
          { ...rest, action },
          { x: step.x, y: step.y },
          undefined,
          target,
        );
      }
    }
  }

  private async releaseKeycodes(): Promise<void> {
    await this.rawKeycodes(
      [...this.heldKeycodes].map((keycode) => ({ keycode, press: false })),
    );
  }

  async releaseHeldInput(): Promise<void> {
    this.stopped = true;
    this.lastTarget = undefined;
    const buttons = [...this.heldButtons];
    this.heldButtons.clear();
    for (const button of buttons) {
      await this.run(["mouseup", button]).catch(() => {});
    }
    await this.releaseKeycodes().catch(() => {});
    this.heldKeycodes.clear();
  }
}
