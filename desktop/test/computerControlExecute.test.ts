import assert from "node:assert/strict";
import test from "node:test";

import {
  ComputerControlExecutor,
  type ExecuteDeps,
} from "../src/main/computerControl/execute.ts";
import {
  ComputerControlLeaseManager,
  FakeComputerControlAdapter,
} from "../src/main/computerControl/lease.ts";

const screen = {
  label: "Screen (primary)",
  dataUrl: "data:image/jpeg;base64,x",
  width: 1000,
  height: 500,
  displayId: "1",
  scaleFactor: 1,
  logicalWidth: 1000,
  logicalHeight: 500,
  logicalX: 0,
  logicalY: 0,
  layoutFingerprint: "fp1",
};

function setup(
  grants: unknown[] = [],
  opts: {
    confirm?: boolean;
    audit?: (e: never) => void;
    fingerprint?: string;
    deps?: Partial<ExecuteDeps>;
  } = {},
) {
  const executed: unknown[] = [];
  const audits: unknown[] = [];
  const manager = new ComputerControlLeaseManager(
    new FakeComputerControlAdapter(),
    "Ctrl+Alt+Esc",
    {
      confirmEnable: async () => true,
      registerStopShortcut: () => true,
      unregisterStopShortcut: () => {},
      showIndicator: () => {},
      hideIndicator: () => {},
      audit: (e) => audits.push(e),
    },
  );
  const executor = new ComputerControlExecutor({
    leaseManager: manager,
    adapter: {
      name: "fake",
      execute: async (action, point) => {
        executed.push({ action, point });
      },
      releaseHeldInput: () => {},
    },
    capture: async () => [screen],
    currentLayoutFingerprint: () => opts.fingerprint ?? "fp1",
    confirmAction: async () => opts.confirm ?? true,
    audit: opts.audit ?? ((e) => audits.push(e)),
    loadPolicyGrants: () => grants as never,
    ...opts.deps,
  });
  return { manager, executor, executed, audits };
}

const binding = { workspaceId: "ws1", engineGeneration: 1 };

test("interactive click executes after enable with geometry mapping", async () => {
  const { manager, executor, executed } = setup();
  await manager.enable({
    sessionId: "s1",
    workspaceId: "ws1",
    engineGeneration: 1,
    runKind: "interactive",
    layoutFingerprint: "fp1",
  });
  const shot = await executor.execute({
    action: { action: "screenshot" },
    sessionId: "s1",
    ...binding,
  });
  assert.equal(shot.ok, true);
  const click = await executor.execute({
    action: {
      action: "click",
      displayId: "1",
      x: 500,
      y: 250,
      geometryFingerprint: "fp1",
      targetSensitivity: "ordinary",
    },
    sessionId: "s1",
    ...binding,
  });
  assert.equal(click.ok, true);
  assert.deepEqual(click.point, { x: 500, y: 250 });
  assert.equal(executed.length, 1);
  assert.equal(click.screenshots?.length, 1);
});

test("control off denied", async () => {
  const { executor } = setup();
  const result = await executor.execute({
    action: {
      action: "click",
      displayId: "1",
      x: 1,
      y: 1,
      geometryFingerprint: "fp1",
      targetSensitivity: "ordinary",
    },
    sessionId: "s1",
    ...binding,
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, "control-off");
});

test("unattended mcp denied without grant, allowed with grant and dump", async () => {
  const denied = setup();
  const no = await denied.executor.execute({
    action: { action: "screenshot" },
    sessionId: "mcp1",
    runKind: "mcp",
    ...binding,
  });
  assert.equal(no.ok, false);

  const grant = {
    grantId: "g1",
    runKinds: ["mcp", "skill", "subagent"],
    grantedClasses: ["observe", "click", "raw-event", "type-text"],
    rawKeycodeAllowlist: [38],
    maxLeaseDurationMs: 600000,
    maxActions: 10,
    debugDumpEnabled: true,
  };
  const { executor, executed } = setup([grant]);
  const raw = await executor.execute({
    action: { action: "raw", keycodes: [38] },
    sessionId: "mcp1",
    runKind: "mcp",
    ...binding,
  });
  assert.equal(raw.ok, true);
  assert.equal(raw.debugDump?.kind, "computer-control-debug-dump");
  assert.equal(executed.length, 1);
});

test("stale geometry rejected", async () => {
  const { manager, executor } = setup();
  await manager.enable({
    sessionId: "s1",
    workspaceId: "ws1",
    engineGeneration: 1,
    runKind: "interactive",
    layoutFingerprint: "fp1",
  });
  const result = await executor.execute({
    action: {
      action: "click",
      displayId: "missing",
      x: 1,
      y: 1,
      geometryFingerprint: "fp1",
      targetSensitivity: "ordinary",
    },
    sessionId: "s1",
    ...binding,
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, "stale-geometry");
});

async function enableInteractive(manager: never) {
  await (manager as { enable: (x: unknown) => Promise<unknown> }).enable({
    sessionId: "s1",
    workspaceId: "ws1",
    engineGeneration: 1,
    runKind: "interactive",
    layoutFingerprint: "fp1",
    grantedClasses: ["observe", "click", "drag", "raw-event", "key-chord"],
  });
}
test("stale fingerprint click and drag never retry against new geometry", async () => {
  const { manager, executor, executed } = setup([], { fingerprint: "fp2" });
  await enableInteractive(manager as never);
  for (const action of [
    {
      action: "click",
      displayId: "1",
      x: 1,
      y: 1,
      geometryFingerprint: "fp1",
      targetSensitivity: "ordinary",
    },
    {
      action: "drag",
      displayId: "1",
      x: 1,
      y: 1,
      toX: 2,
      toY: 2,
      geometryFingerprint: "fp1",
    },
  ] as never[]) {
    const r = await executor.execute({ action, sessionId: "s1", ...binding });
    assert.equal(r.error, "stale-geometry");
  }
  assert.equal(executed.length, 0);
});
test("unattended cannot reuse interactive or cross-kind lease", async () => {
  const grant = {
    grantId: "g1",
    runKinds: ["mcp", "skill"],
    grantedClasses: ["observe", "click", "submit-confirm", "destructive"],
    maxLeaseDurationMs: 600000,
    maxActions: 10,
    debugDumpEnabled: false,
  };
  const a = setup([grant]);
  await enableInteractive(a.manager as never);
  const r1 = await a.executor.execute({
    action: { action: "screenshot" },
    sessionId: "m1",
    runKind: "mcp",
    ...binding,
  });
  assert.equal(r1.error, "lease-busy");
  const b = setup([grant]);
  assert.equal(
    (
      await b.executor.execute({
        action: { action: "screenshot" },
        sessionId: "m1",
        runKind: "mcp",
        ...binding,
      })
    ).ok,
    true,
  );
  const r2 = await b.executor.execute({
    action: { action: "screenshot" },
    sessionId: "m1",
    runKind: "skill",
    ...binding,
  });
  assert.equal(r2.error, "lease-busy");
});
test("sensitive click needs fresh confirmation, unattended needs explicit classes", async () => {
  const denied = setup([], { confirm: false });
  await enableInteractive(denied.manager as never);
  await denied.executor.execute({
    action: { action: "screenshot" },
    sessionId: "s1",
    ...binding,
  });
  const r = await denied.executor.execute({
    action: {
      action: "click",
      displayId: "1",
      x: 1,
      y: 1,
      geometryFingerprint: "fp1",
      targetSensitivity: "destructive",
    },
    sessionId: "s1",
    ...binding,
  });
  assert.equal(r.error, "fresh-confirmation-required");
  assert.equal(denied.executed.length, 0);
  const grant = {
    grantId: "g1",
    runKinds: ["mcp"],
    grantedClasses: ["observe", "click"],
    maxLeaseDurationMs: 600000,
    maxActions: 10,
    debugDumpEnabled: false,
  };
  const un = setup([grant]);
  const r2 = await un.executor.execute({
    action: {
      action: "click",
      displayId: "1",
      x: 1,
      y: 1,
      geometryFingerprint: "fp1",
      targetSensitivity: "ordinary",
    },
    sessionId: "m1",
    runKind: "mcp",
    ...binding,
  });
  assert.equal(r2.ok, false);
  assert.equal(un.executed.length, 0);
});
test("forbidden chords rejected in executor before adapter", async () => {
  const { manager, executor, executed } = setup();
  await enableInteractive(manager as never);
  for (const action of [
    { action: "key", keys: ["control", "alt", "delete"] },
    { action: "raw", sequence: [{ step: "key", keys: ["alt", "f4"] }] },
    { action: "raw", keycodes: [64, 70] },
  ] as never[]) {
    assert.equal(
      (await executor.execute({ action, sessionId: "s1", ...binding })).error,
      "blocked-by-os",
    );
  }
  assert.equal(executed.length, 0);
});
test("post audit failure observable and never replays, pre audit denies", async () => {
  const post = setup([], {
    audit: ((e: { computerEvent: string }) => {
      if (e.computerEvent === "action-executed") throw new Error("disk");
    }) as never,
  });
  await enableInteractive(post.manager as never);
  await post.executor.execute({
    action: { action: "screenshot" },
    sessionId: "s1",
    ...binding,
  });
  const r = await post.executor.execute({
    action: {
      action: "click",
      displayId: "1",
      x: 1,
      y: 1,
      geometryFingerprint: "fp1",
      targetSensitivity: "ordinary",
    },
    sessionId: "s1",
    ...binding,
  });
  assert.equal(r.ok, true);
  assert.match(r.auditWarning ?? "", /not replayed/);
  assert.equal(post.executed.length, 1);
  const pre = setup([], {
    audit: ((e: { computerEvent: string }) => {
      if (e.computerEvent === "action-approved") throw new Error("disk");
    }) as never,
  });
  await enableInteractive(pre.manager as never);
  await pre.executor.execute({
    action: { action: "screenshot" },
    sessionId: "s1",
    ...binding,
  });
  const r2 = await pre.executor.execute({
    action: {
      action: "click",
      displayId: "1",
      x: 1,
      y: 1,
      geometryFingerprint: "fp1",
      targetSensitivity: "ordinary",
    },
    sessionId: "s1",
    ...binding,
  });
  assert.equal(r2.ok, false);
  assert.equal(pre.executed.length, 0);
});

test("raw sequence type and key steps require their own classes interactively", async () => {
  const denied = setup();
  await enableInteractive(denied.manager as never);
  const mixed = await denied.executor.execute({
    action: {
      action: "raw",
      sequence: [
        { step: "key", keys: ["tab"] },
        { step: "type", text: "hello" },
      ],
    },
    sessionId: "s1",
    ...binding,
  } as never);
  assert.equal(mixed.ok, false);
  assert.equal(mixed.error, "class-not-granted");
  assert.equal(denied.executed.length, 0);

  const allowed = setup();
  await (
    allowed.manager as { enable: (x: unknown) => Promise<unknown> }
  ).enable({
    sessionId: "s1",
    workspaceId: "ws1",
    engineGeneration: 1,
    runKind: "interactive",
    layoutFingerprint: "fp1",
    grantedClasses: ["observe", "raw-event", "type-text", "key-chord"],
  });
  const ok = await allowed.executor.execute({
    action: {
      action: "raw",
      sequence: [
        { step: "type", text: "hello" },
        { step: "key", keys: ["tab"] },
      ],
    },
    sessionId: "s1",
    ...binding,
  } as never);
  assert.equal(ok.ok, true);
  assert.equal(allowed.executed.length, 1);
});

test("raw sequence type and key steps require their own classes unattended", async () => {
  const baseGrant = {
    grantId: "g1",
    runKinds: ["mcp"],
    maxLeaseDurationMs: 600000,
    maxActions: 10,
    debugDumpEnabled: false,
  };
  const cases = [
    {
      grantedClasses: ["observe", "raw-event"],
      sequence: [{ step: "type", text: "hello" }],
    },
    {
      grantedClasses: ["observe", "raw-event", "type-text"],
      sequence: [{ step: "key", keys: ["tab"] }],
    },
    {
      grantedClasses: ["observe", "raw-event", "key-chord"],
      sequence: [
        { step: "key", keys: ["tab"] },
        { step: "type", text: "hello" },
      ],
    },
  ];
  for (const c of cases) {
    const denied = setup([{ ...baseGrant, grantedClasses: c.grantedClasses }]);
    const result = await denied.executor.execute({
      action: { action: "raw", sequence: c.sequence },
      sessionId: "m1",
      runKind: "mcp",
      ...binding,
    } as never);
    assert.equal(result.ok, false);
    assert.equal(result.error, "class-not-granted");
    assert.equal(denied.executed.length, 0);
  }

  const allowed = setup([
    {
      ...baseGrant,
      grantedClasses: ["observe", "raw-event", "type-text", "key-chord"],
    },
  ]);
  const ok = await allowed.executor.execute({
    action: {
      action: "raw",
      sequence: [
        { step: "type", text: "hello" },
        { step: "key", keys: ["tab"] },
      ],
    },
    sessionId: "m1",
    runKind: "mcp",
    ...binding,
  } as never);
  assert.equal(ok.ok, true);
  assert.equal(allowed.executed.length, 1);
});

const allClasses = [
  "observe",
  "pointer-move",
  "click",
  "scroll",
  "drag",
  "type-text",
  "key-chord",
  "raw-event",
];
async function ready(opts: Parameters<typeof setup>[1] = {}) {
  const context = setup([], opts);
  await context.manager.enable({
    sessionId: "s1",
    workspaceId: "ws1",
    engineGeneration: 1,
    runKind: "interactive",
    layoutFingerprint: "fp1",
    grantedClasses: allClasses as never,
  });
  const run = (action: unknown) =>
    context.executor.execute({
      action,
      sessionId: "s1",
      ...binding,
    } as never);
  return { ...context, run };
}
const clickAt = (x: number, y: number) => ({
  action: "click",
  displayId: "1",
  x,
  y,
  geometryFingerprint: "fp1",
  targetSensitivity: "ordinary",
});

test("one action waits for another action's confirmation", async () => {
  let answer = (_allowed: boolean) => {};
  let asked = () => {};
  const prompted = new Promise<void>((resolve) => (asked = resolve));
  const { run, executed } = await ready({
    deps: {
      confirmAction: () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
          asked();
        }),
    },
  });
  await run({ action: "screenshot" });
  const typing = run({ action: "type", text: "hello" });
  await prompted;
  const moving = run({ ...clickAt(1, 1), action: "move" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(executed.length, 0);
  answer(true);
  await Promise.all([typing, moving]);
  assert.deepEqual(
    executed.map(
      (entry) => (entry as { action: { action: string } }).action.action,
    ),
    ["type", "move"],
  );
});

test("stop during a confirmation sends nothing, even if it is then allowed", async () => {
  const context = await ready({
    deps: {
      confirmAction: async () => {
        await context.manager.stop();
        return true;
      },
    },
  });
  const result = await context.run({ action: "type", text: "hello" });
  assert.equal(result.error, "stopped-by-user");
  assert.equal(context.executed.length, 0);
});

test("stop during input is reported as stopped", async () => {
  const context = await ready({
    deps: {
      adapter: {
        name: "fake",
        releaseHeldInput: () => {},
        execute: async () => {
          await context.manager.stop();
          throw new Error("interrupted");
        },
      },
    },
  });
  const result = await context.run({ action: "type", text: "hello" });
  assert.equal(result.ok, false);
  assert.equal(result.error, "stopped-by-user");
});

test("the confirmation shows the target and every step", async () => {
  const shown: string[] = [];
  const { run } = await ready({
    deps: {
      confirmAction: async ({ details }) => {
        shown.push(details);
        return true;
      },
      adapter: {
        name: "fake",
        releaseHeldInput: () => {},
        execute: async () => {},
        resolveTarget: async () => ({ id: "1", title: "Mail\u202e draft" }),
      },
    },
  });
  await run({ action: "screenshot" });
  await run({
    action: "raw",
    reason: "Fill the form",
    sequence: [
      { step: "type", text: "hello\u202e" },
      { step: "key", keys: ["tab"] },
      {
        step: "click",
        displayId: "1",
        x: 10,
        y: 20,
        geometryFingerprint: "fp1",
        targetSensitivity: "ordinary",
      },
    ],
  });
  assert.equal(shown.length, 1);
  for (const text of [
    "1. Type: hello\\u{202e}",
    "2. Press tab",
    "3. Click the left button at 10, 20",
    "Window: Mail\\u{202e} draft",
    "Agent's reason: Fill the form",
  ]) {
    assert.ok(shown[0].includes(text), `${text} missing from:\n${shown[0]}`);
  }
});

test("points are converted for the adapter but reported in screen points", async () => {
  const { run, executed } = await ready({
    deps: { toInputPoint: ({ x, y }) => ({ x: x * 2, y: y * 2 }) },
  });
  await run({ action: "screenshot" });
  const result = await run(clickAt(100, 50));
  assert.deepEqual(result.point, { x: 100, y: 50 });
  assert.deepEqual((executed[0] as { point: unknown }).point, {
    x: 200,
    y: 100,
  });
});

test("a screenshot from another tool is enough for the first click", async () => {
  const { run, executor } = await ready();
  executor.remember([screen]);
  assert.equal((await run(clickAt(1, 1))).ok, true);
});

test("a made-up display is refused and the real one is attached", async () => {
  const { run } = await ready();
  const result = await run({ action: "screenshot", displayId: "made-up" });
  assert.equal(result.error, "invalid-action");
  assert.equal(result.screenshots?.[0].displayId, "1");
});

test("input waits until the audit entry is stored", async () => {
  const { run, executed } = await ready({
    deps: {
      audit: async (event) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (event.computerEvent === "action-approved") throw new Error("disk");
      },
    },
  });
  assert.equal((await run({ action: "type", text: "hello" })).ok, false);
  assert.equal(executed.length, 0);
});

test("shortcut blocks cover supersets and text typed while a raw key is held", async () => {
  const { run, executed } = await ready();
  for (const action of [
    { action: "key", keys: ["super", "l"] },
    { action: "key", keys: ["ctrl", "alt", "f3"] },
    { action: "key", keys: ["ctrl", "alt", "esc"] },
    { action: "key", keys: ["ctrl", "alt", "shift", "delete"] },
    {
      action: "raw",
      sequence: [
        { step: "keycode", keycode: 133, state: "press" },
        { step: "type", text: "l" },
      ],
    },
  ]) {
    assert.equal((await run(action)).error, "blocked-by-os");
  }
  assert.equal(executed.length, 0);
});

test("a grant for typing alone cannot press Enter through a newline", async () => {
  const { executor, executed } = setup([
    {
      grantId: "g1",
      runKinds: ["mcp"],
      grantedClasses: ["observe", "type-text"],
      maxLeaseDurationMs: 600000,
      maxActions: 10,
      debugDumpEnabled: false,
    },
  ]);
  const result = await executor.execute({
    action: { action: "type", text: "rm -rf x\n" },
    sessionId: "m1",
    runKind: "mcp",
    ...binding,
  });
  assert.equal(result.error, "class-not-granted");
  assert.equal(executed.length, 0);
});

test("normalized click resolves against last screenshot, fails closed before it", async () => {
  const { manager, executor, executed } = setup();
  await manager.enable({
    sessionId: "s1",
    workspaceId: "ws1",
    engineGeneration: 1,
    runKind: "interactive",
    layoutFingerprint: "fp1",
  });
  const early = await executor.execute({
    action: {
      action: "click",
      x: 500,
      y: 500,
      coordinateSpace: "normalized-1000",
      targetSensitivity: "ordinary",
    },
    sessionId: "s1",
    ...binding,
  });
  assert.equal(early.ok, false);
  assert.equal(early.error, "stale-geometry");
  await executor.execute({
    action: { action: "screenshot" },
    sessionId: "s1",
    ...binding,
  });
  const click = await executor.execute({
    action: {
      action: "click",
      x: 500,
      y: 500,
      coordinateSpace: "normalized-1000",
      targetSensitivity: "ordinary",
    },
    sessionId: "s1",
    ...binding,
  });
  assert.equal(click.ok, true);
  // Screen is 1000x500 logical, normalized center maps to 500,250.
  assert.deepEqual(click.point, { x: 500, y: 250 });
  assert.equal(executed.length, 1);
});

test("normalized uses last screenshot primary geometry, edge clamps inside", async () => {
  const second = {
    ...screen,
    label: "Screen 2",
    displayId: "2",
    isPrimary: false,
    logicalX: 1000,
    logicalWidth: 800,
    width: 800,
  };
  const primary = {
    ...screen,
    label: "Screen 1",
    displayId: "1",
    isPrimary: true,
  };
  let captures = 0;
  const { manager, executor, executed } = setup([], {
    deps: {
      capture: async () =>
        ++captures === 1 ? [second, primary] : [primary, second],
    },
  });
  await manager.enable({
    sessionId: "s1",
    workspaceId: "ws1",
    engineGeneration: 1,
    runKind: "interactive",
    layoutFingerprint: "fp1",
  });
  await executor.execute({
    action: { action: "screenshot" },
    sessionId: "s1",
    ...binding,
  });
  const click = await executor.execute({
    action: {
      action: "click",
      x: 1000,
      y: 1000,
      coordinateSpace: "normalized-1000",
      targetSensitivity: "ordinary",
      clickCount: 3,
    },
    sessionId: "s1",
    ...binding,
  });
  assert.equal(click.ok, true);
  assert.deepEqual(click.point, { x: 999, y: 499 });
  assert.equal(
    (executed[0] as { action: { clickCount?: number } }).action.clickCount,
    3,
  );
});
test("sequence one confirmation, no raw-event grant needed, partial failure clear", async () => {
  let confirms = 0;
  const { manager, executor, executed } = setup([], {
    deps: {
      confirmAction: async () => {
        confirms++;
        return true;
      },
    },
  });
  await manager.enable({
    sessionId: "s1",
    workspaceId: "ws1",
    engineGeneration: 1,
    runKind: "interactive",
    layoutFingerprint: "fp1",
    grantedClasses: ["observe", "type-text", "key-chord"],
  });
  const r = await executor.execute({
    action: {
      action: "sequence",
      sequence: [
        { step: "key", keys: ["ctrl", "l"] },
        { step: "type", text: "https://example.com" },
        { step: "key", keys: ["enter"] },
      ],
    },
    sessionId: "s1",
    ...binding,
  });
  assert.equal(r.ok, true);
  assert.equal(confirms, 1);
  assert.equal(executed.length, 1);
  const failing = setup([], {
    deps: {
      adapter: {
        name: "fake",
        execute: async () => {
          throw new Error("focus lost mid sequence");
        },
        releaseHeldInput: () => {},
      },
    },
  });
  await failing.manager.enable({
    sessionId: "s1",
    workspaceId: "ws1",
    engineGeneration: 1,
    runKind: "interactive",
    layoutFingerprint: "fp1",
    grantedClasses: ["observe", "type-text", "key-chord"],
  });
  const bad = await failing.executor.execute({
    action: { action: "sequence", sequence: [{ step: "type", text: "x" }] },
    sessionId: "s1",
    ...binding,
  });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /part.*may have been sent/i);
  assert.match(bad.message, /screenshot/i);
});
test("wait executes adapter then screenshot", async () => {
  const { manager, executor, executed } = setup();
  await manager.enable({
    sessionId: "s1",
    workspaceId: "ws1",
    engineGeneration: 1,
    runKind: "interactive",
    layoutFingerprint: "fp1",
  });
  const r = await executor.execute({
    action: { action: "wait", waitMs: 10 },
    sessionId: "s1",
    ...binding,
  });
  assert.equal(r.ok, true);
  assert.equal(executed.length, 1);
  assert.equal(r.screenshots?.length, 1);
});

test("normalized geometry is lease bound and primary must be identified", async () => {
  const { manager, executor, executed } = setup();
  await manager.enable({
    sessionId: "s1",
    workspaceId: "ws1",
    engineGeneration: 1,
    runKind: "interactive",
    layoutFingerprint: "fp1",
  });
  const click = {
    action: "click",
    x: 500,
    y: 500,
    coordinateSpace: "normalized-1000",
    targetSensitivity: "unknown",
  };
  assert.equal(
    (await executor.execute({ action: click, sessionId: "s1", ...binding }))
      .error,
    "stale-geometry",
  );
  await executor.execute({
    action: { action: "screenshot" },
    sessionId: "s1",
    ...binding,
  });
  assert.equal(
    (await executor.execute({ action: click, sessionId: "s1", ...binding })).ok,
    true,
  );
  assert.equal(executed.length, 1);
});
test("visit-url sequence refuses non-browser target before input", async () => {
  const { manager, executor, executed } = setup([], {
    deps: {
      adapter: {
        name: "fake",
        execute: async () => {
          executed.push(1);
        },
        releaseHeldInput: () => {},
        resolveTarget: async () => ({
          id: "9",
          title: "Terminal",
          isBrowser: false,
        }),
      },
    },
  });
  await manager.enable({
    sessionId: "s1",
    workspaceId: "ws1",
    engineGeneration: 1,
    runKind: "interactive",
    layoutFingerprint: "fp1",
    grantedClasses: ["observe", "type-text", "key-chord"],
  });
  const result = await executor.execute({
    action: {
      action: "sequence",
      purpose: "visit-url",
      sequence: [
        { step: "key", keys: ["ctrl", "l"] },
        { step: "type", text: "https://example.com/" },
        { step: "key", keys: ["enter"] },
      ],
    },
    sessionId: "s1",
    ...binding,
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /browser/);
  assert.match(result.message, /No input was sent/);
  assert.equal(executed.length, 0);
});
