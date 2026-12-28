import assert from "node:assert/strict";
import test from "node:test";

import {
  X11ComputerControlAdapter,
  keysymFor,
} from "../src/main/computerControl/x11.ts";

const editor = { id: "12345", pid: 50, title: "Editor" };
const continueWindow = { id: "900", pid: 7, title: "Continue" };

function fakeAdapter(env: NodeJS.ProcessEnv = { DISPLAY: ":0" }) {
  const calls: Array<{ file: string; args: string[] }> = [];
  const desktop = {
    pointer: editor,
    active: editor,
    onInput: (_args: string[]): void | Promise<void> => undefined,
  };
  const adapter = new X11ComputerControlAdapter({
    env,
    ownPid: continueWindow.pid,
    fileExists: () => true,
    runner: async (file, args) => {
      const query = args[2];
      if (query === "pointer" || query === "active") {
        const { id, pid, title } = desktop[query];
        return { stdout: `${id} ${pid} ${title}\n` };
      }
      calls.push({ file, args });
      if (args[0] === "windowactivate") {
        desktop.active = args.at(-1) === editor.id ? editor : continueWindow;
      }
      await desktop.onInput(args);
      return { stdout: "" };
    },
  });
  return { adapter, calls, desktop };
}

test("capability honest without DISPLAY", () => {
  const { adapter } = fakeAdapter({});
  const cap = adapter.capability();
  assert.equal(cap.availableClasses.length, 0);
  assert.match(cap.unsupportedReasons[0], /DISPLAY/);
});

test("capability available on X11 with xdotool", () => {
  const { adapter } = fakeAdapter();
  const cap = adapter.capability();
  assert.ok(cap.availableClasses.includes("raw-event"));
  assert.equal(cap.unsupportedReasons.length, 0);
});

test("click uses xdotool argv, no shell", async () => {
  const { adapter, calls } = fakeAdapter();
  await adapter.execute(
    {
      action: "click",
      displayId: "d",
      x: 10,
      y: 20,
      geometryFingerprint: "fp",
      targetSensitivity: "ordinary",
      button: "right",
    },
    { x: 100, y: 200 },
  );
  assert.deepEqual(calls, [
    { file: "/usr/bin/xdotool", args: ["mousemove", "100", "200"] },
    {
      file: "/usr/bin/xdotool",
      args: ["mousemove", "100", "200", "click", "3"],
    },
  ]);
});

test("type passes text as one argv after --", async () => {
  const { adapter, calls } = fakeAdapter();
  await adapter.execute({ action: "type", text: "a; rm -rf /" });
  assert.deepEqual(calls[0].args, [
    "type",
    "--clearmodifiers",
    "--delay",
    "12",
    "--",
    "a; rm -rf /",
  ]);
});

test("key chord maps names to keysyms", async () => {
  const { adapter, calls } = fakeAdapter();
  await adapter.execute({ action: "key", keys: ["ctrl", "enter"] });
  assert.deepEqual(calls[0].args, ["key", "--clearmodifiers", "ctrl+Return"]);
  assert.equal(keysymFor("F5"), "F5");
  assert.throws(() => keysymFor("bogus-key"));
});

test("raw keycodes go through XTest helper argv integers", async () => {
  const { adapter, calls } = fakeAdapter();
  await adapter.execute({ action: "raw", keycodes: [38] });
  assert.equal(calls[0].file, "/usr/bin/python3");
  assert.deepEqual(calls[0].args.slice(2), ["38:1", "38:0"]);
});

test("a raw key still pressed at the end of an action is released", async () => {
  const { adapter, calls } = fakeAdapter();
  await adapter.execute({
    action: "raw",
    sequence: [{ step: "keycode", keycode: 50, state: "press" }],
  });
  await adapter.releaseHeldInput();
  assert.deepEqual(
    calls.map((call) => call.args[2]),
    ["50:1", "50:0"],
  );
});

test("focus activates window under point", async () => {
  const { adapter, calls } = fakeAdapter();
  await adapter.execute(
    { action: "focus", displayId: "d", x: 1, y: 2, geometryFingerprint: "fp" },
    { x: 10, y: 20 },
  );
  assert.deepEqual(calls.at(-1)?.args, ["windowactivate", "--sync", "12345"]);
});

test("scroll uses wheel buttons", async () => {
  const { adapter, calls } = fakeAdapter();
  await adapter.execute(
    {
      action: "scroll",
      displayId: "d",
      x: 1,
      y: 2,
      geometryFingerprint: "fp",
      scrollY: 3,
    },
    { x: 10, y: 20 },
  );
  assert.deepEqual(calls[1].args, [
    "mousemove",
    "10",
    "20",
    "click",
    "--repeat",
    "3",
    "--delay",
    "20",
    "5",
  ]);
});

test("forbidden sequence validated before any input", async () => {
  const { adapter, calls } = fakeAdapter();
  await assert.rejects(
    adapter.execute({
      action: "raw",
      sequence: [
        { step: "type", text: "x" },
        { step: "key", keys: ["alt", "f4"] },
      ],
    }),
  );
  await assert.rejects(adapter.execute({ action: "raw", keycodes: [64, 70] }));
  assert.equal(calls.length, 0);
});

test("typing goes back to the target after a prompt took the focus", async () => {
  const { adapter, calls, desktop } = fakeAdapter();
  await adapter.trackFocus();
  desktop.active = continueWindow;
  const action = { action: "type" as const, text: "hello" };
  const target = await adapter.resolveTarget(action);
  assert.equal(target?.id, editor.id);
  assert.equal(target?.title, editor.title);
  assert.equal(target?.isBrowser, false);
  await adapter.execute(action, undefined, undefined, target);
  assert.deepEqual(
    calls.map((call) => call.args[0]),
    ["windowactivate", "type"],
  );
});

test("typing stops when the target loses focus partway", async () => {
  const { adapter, calls, desktop } = fakeAdapter();
  desktop.onInput = (args) => {
    if (args[0] === "type") desktop.active = continueWindow;
  };
  await assert.rejects(
    adapter.execute(
      { action: "type", text: "x".repeat(50) },
      undefined,
      undefined,
      {
        id: editor.id,
        title: editor.title,
      },
    ),
    { code: "target-uncertain" },
  );
  assert.equal(calls.filter((call) => call.args[0] === "type").length, 1);
});

test("Continue's own window is never clicked, dragged onto, or typed into", async () => {
  const { adapter, calls, desktop } = fakeAdapter();
  desktop.pointer = continueWindow;
  desktop.active = continueWindow;
  const at = {
    displayId: "d",
    x: 1,
    y: 1,
    geometryFingerprint: "fp",
    targetSensitivity: "ordinary" as const,
  };
  const point = { x: 1, y: 1 };
  for (const run of [
    () => adapter.resolveTarget({ action: "click", ...at }, point),
    () => adapter.execute({ action: "click", ...at }, point),
    () =>
      adapter.execute({ action: "drag", ...at, toX: 5, toY: 5 }, point, {
        x: 5,
        y: 5,
      }),
    () => adapter.resolveTarget({ action: "type", text: "x" }),
    () => adapter.execute({ action: "type", text: "x" }),
    () => adapter.execute({ action: "raw", keycodes: [38] }),
  ]) {
    await assert.rejects(run, { code: "target-uncertain" });
  }
  assert.ok(calls.every((call) => call.args.length === 3));
});

test("stop interrupts a raw sequence", async () => {
  const { adapter, calls, desktop } = fakeAdapter();
  desktop.onInput = async (args) => {
    if (args.at(-1) === "one") await adapter.releaseHeldInput();
  };
  await assert.rejects(
    adapter.execute({
      action: "raw",
      sequence: [
        { step: "type", text: "one" },
        { step: "type", text: "two" },
      ],
    }),
    { code: "stopped-by-user" },
  );
  assert.deepEqual(
    calls.map((call) => call.args.at(-1)),
    ["one"],
  );
});

test("a failed drag still releases the button", async () => {
  const { adapter, calls, desktop } = fakeAdapter();
  let pressed = false;
  desktop.onInput = (args) => {
    if (args[0] === "mousedown") pressed = true;
    else if (args[0] === "mousemove" && pressed) throw new Error("timed out");
  };
  await assert.rejects(
    adapter.execute(
      {
        action: "drag",
        displayId: "d",
        x: 1,
        y: 1,
        toX: 5,
        toY: 5,
        geometryFingerprint: "fp",
      },
      { x: 1, y: 1 },
      { x: 5, y: 5 },
    ),
  );
  await adapter.releaseHeldInput();
  assert.deepEqual(calls.at(-1)?.args, ["mouseup", "1"]);
});

test("a long scroll is split so no command nears the runner timeout", async () => {
  const { adapter, calls } = fakeAdapter();
  await adapter.execute(
    {
      action: "scroll",
      displayId: "d",
      x: 1,
      y: 1,
      geometryFingerprint: "fp",
      scrollY: -45,
    },
    { x: 1, y: 1 },
  );
  const repeats = calls
    .filter((call) => call.args.includes("--repeat"))
    .map((call) => Number(call.args[5]));
  assert.deepEqual(repeats, [10, 10, 10, 10, 5]);
});

test("triple click repeats 3, new keysyms, sequence keeps target focus", async () => {
  const { adapter, calls, desktop } = fakeAdapter();
  await adapter.execute(
    {
      action: "click",
      x: 1,
      y: 1,
      coordinateSpace: "normalized-1000",
      targetSensitivity: "ordinary",
      clickCount: 3,
    },
    { x: 10, y: 20 },
  );
  assert.ok(calls.at(-1)?.args.includes("3"));
  assert.equal(keysymFor("minus"), "minus");
  assert.equal(keysymFor("capslock"), "Caps_Lock");
  assert.equal(keysymFor("printscreen"), "Print");
  const seq = {
    action: "sequence" as const,
    sequence: [
      { step: "key" as const, keys: ["ctrl", "l"] },
      { step: "type" as const, text: "https://example.com" },
      { step: "key" as const, keys: ["enter"] },
    ],
  };
  const target = await adapter.resolveTarget(seq);
  desktop.onInput = (args) => {
    if (args[0] === "key" && args.at(-1) === "ctrl+l")
      desktop.active = continueWindow;
  };
  await adapter.execute(seq, undefined, undefined, target);
  // Target focus is restored before typing, Enter reaches same window.
  assert.ok(calls.some((c) => c.args[0] === "windowactivate"));
  assert.equal(desktop.active.id, editor.id);
  assert.ok(calls.some((c) => c.args[0] === "type"));
  assert.ok(calls.some((c) => c.args.at(-1) === "Return"));
});
test("wait pauses bounded then returns", async () => {
  const { adapter } = fakeAdapter();
  const start = Date.now();
  await adapter.execute({ action: "wait", waitMs: 60 });
  assert.ok(Date.now() - start >= 50);
});

test("describeAction names triple click, sequence steps, and wait", async () => {
  const { describeAction } =
    await import("../src/main/computerControl/describeAction.ts");
  assert.match(
    describeAction(
      {
        action: "click",
        x: 1,
        y: 2,
        clickCount: 3,
        targetSensitivity: "ordinary",
      },
      "Browser",
    ) ?? "",
    /Triple-click/,
  );
  const seq =
    describeAction(
      {
        action: "sequence",
        sequence: [
          { step: "key", keys: ["ctrl", "l"] },
          { step: "type", text: "https://example.com" },
          { step: "key", keys: ["enter"] },
        ],
      },
      "Browser",
    ) ?? "";
  assert.match(seq, /ctrl\+l/);
  assert.match(seq, /example\.com/);
  assert.match(seq, /enter/);
  assert.match(
    describeAction({ action: "wait", waitMs: 250 }, "Browser") ?? "",
    /Wait 250 ms/,
  );
});
