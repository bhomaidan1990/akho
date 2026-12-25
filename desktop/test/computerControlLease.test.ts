import assert from "node:assert/strict";
import test from "node:test";

import {
  ComputerControlLeaseManager,
  FakeComputerControlAdapter,
  UnsupportedComputerControlAdapter,
  parseEnableRequest,
  type ComputerControlAuditSinkEvent,
  type EnableComputerControlRequest,
} from "../src/main/computerControl/lease.ts";

function harness(options?: { confirm?: boolean; shortcut?: boolean }) {
  let now = 1_000_000;
  const audits: ComputerControlAuditSinkEvent[] = [];
  const adapter = new FakeComputerControlAdapter();
  let indicatorShown = 0;
  let indicatorHidden = 0;
  let shortcutRegistered = 0;
  let shortcutUnregistered = 0;
  const manager = new ComputerControlLeaseManager(adapter, "Ctrl+Alt+Esc", {
    confirmEnable: async () => options?.confirm ?? true,
    registerStopShortcut: () => {
      shortcutRegistered += 1;
      return options?.shortcut ?? true;
    },
    unregisterStopShortcut: () => {
      shortcutUnregistered += 1;
    },
    showIndicator: () => {
      indicatorShown += 1;
    },
    hideIndicator: () => {
      indicatorHidden += 1;
    },
    audit: (event) => audits.push(event),
    now: () => now,
    newLeaseId: () => "lease-test-1",
  });
  return {
    manager,
    adapter,
    audits,
    advance: (ms: number) => {
      now += ms;
    },
    counts: () => ({
      indicatorShown,
      indicatorHidden,
      shortcutRegistered,
      shortcutUnregistered,
    }),
  };
}

const request: EnableComputerControlRequest = {
  sessionId: "session-1",
  workspaceId: "workspace-1",
  engineGeneration: 3,
  runKind: "interactive",
};

test("off by default, enable grants lease, indicator and shortcut first", async () => {
  const h = harness();
  assert.equal(h.manager.publicState().state, "off");
  assert.equal(h.manager.activeLease(), undefined);
  const result = await h.manager.enable(request);
  assert.equal(result.ok, true);
  assert.equal(h.manager.publicState().state, "active");
  assert.deepEqual(h.manager.publicState().lease?.grantedClasses, [
    "observe",
    "pointer-move",
    "click",
    "scroll",
  ]);
  assert.equal(h.counts().indicatorShown, 1);
  assert.equal(h.counts().shortcutRegistered, 1);
  assert.equal(h.audits.at(-1)?.computerEvent, "lease-enabled");
  assert.ok(h.audits.at(-1)?.leaseFingerprint);
  assert.equal(h.audits.at(-1)?.sessionId, "session-1");
});

test("cancelled confirmation stays off and audits denial", async () => {
  const h = harness({ confirm: false });
  const result = await h.manager.enable(request);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error, "stopped-by-user");
  assert.equal(h.manager.publicState().state, "off");
  assert.equal(h.counts().indicatorShown, 0);
  assert.equal(h.audits.at(-1)?.computerEvent, "lease-denied");
});

test("second session gets lease-busy, never a queue", async () => {
  const h = harness();
  assert.equal((await h.manager.enable(request)).ok, true);
  const second = await h.manager.enable({
    ...request,
    sessionId: "session-2",
  });
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.error, "lease-busy");
  assert.equal(h.manager.publicState().lease?.sessionId, "session-1");
});

test("unattended runs denied without grant, allowed with policy grant", async () => {
  for (const runKind of [
    "scheduler",
    "automation",
    "headless",
    "docker",
    "mcp",
    "skill",
    "background",
    "subagent",
  ] as const) {
    const h = harness();
    const denied = await h.manager.enable({ ...request, runKind });
    assert.equal(denied.ok, false, runKind);
    const h2 = harness({ confirm: false });
    const allowed = await h2.manager.enable({
      ...request,
      runKind,
      parentLeaseId: "parent-1",
      policyGrant: {
        grantId: "g1",
        runKinds: [runKind],
        grantedClasses: ["observe", "raw-event", "submit-confirm"],
        maxLeaseDurationMs: 60000,
        maxActions: 2,
        debugDumpEnabled: true,
      },
    });
    assert.equal(allowed.ok, true, runKind);
    if (allowed.ok) {
      assert.equal(allowed.lease.runKind, runKind);
      assert.equal(allowed.lease.debugDumpEnabled, true);
      assert.equal(h2.manager.noteAction(allowed.lease.leaseId), true);
      assert.equal(h2.manager.noteAction(allowed.lease.leaseId), true);
      assert.equal(h2.manager.noteAction(allowed.lease.leaseId), false);
    }
  }
});

test("pilot-denied and submit classes cannot be interactive session grants", async () => {
  for (const cls of ["clipboard-read", "submit-confirm"] as const) {
    const h = harness();
    const result = await h.manager.enable({
      ...request,
      grantedClasses: ["observe", cls],
    });
    assert.equal(result.ok, false, cls);
    if (!result.ok) assert.equal(result.error, "class-not-granted");
  }
});

test("stop shortcut registration failure blocks the lease", async () => {
  const h = harness({ shortcut: false });
  const result = await h.manager.enable(request);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error, "blocked-by-os");
  assert.equal(h.manager.publicState().state, "off");
  assert.equal(h.counts().indicatorShown, 0);
});

test("unsupported adapter reports capability and stays off", async () => {
  const audits: ComputerControlAuditSinkEvent[] = [];
  const manager = new ComputerControlLeaseManager(
    new UnsupportedComputerControlAdapter("No input route yet."),
    "Ctrl+Alt+Esc",
    {
      confirmEnable: async () => true,
      registerStopShortcut: () => true,
      unregisterStopShortcut: () => {},
      showIndicator: () => {},
      hideIndicator: () => {},
      audit: (event) => audits.push(event),
    },
  );
  const result = await manager.enable(request);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error, "unsupported-platform");
  assert.equal(audits.at(-1)?.computerEvent, "capability-unsupported");
});

test("stop releases held input, hides indicator, unregisters shortcut", async () => {
  const h = harness();
  await h.manager.enable(request);
  await h.manager.stop();
  assert.equal(h.manager.publicState().state, "off");
  assert.equal(h.adapter.releasedCount, 1);
  assert.equal(h.counts().indicatorHidden, 1);
  assert.equal(h.counts().shortcutUnregistered, 1);
  assert.equal(h.audits.at(-1)?.computerEvent, "stop-pressed");
  // Stop again is a no-op, never throws.
  await h.manager.stop();
  assert.equal(h.adapter.releasedCount, 1);
});

test("idle expiry ends an unused lease, action resets idle clock", async () => {
  const h = harness();
  const result = await h.manager.enable(request);
  assert.equal(result.ok, true);
  h.advance(60_000);
  assert.equal(h.manager.tick(), false);
  if (result.ok) assert.equal(h.manager.noteAction(result.lease.leaseId), true);
  h.advance(119_000);
  assert.equal(h.manager.tick(), false);
  h.advance(2_000);
  assert.equal(h.manager.tick(), true);
  assert.equal(h.manager.publicState().state, "off");
  assert.equal(h.manager.publicState().lastError?.error, "lease-expired");
  assert.equal(h.audits.at(-1)?.computerEvent, "lease-expired");
  assert.equal(h.adapter.releasedCount, 1);
});

test("duration expiry ends lease at 10 minutes even when active", async () => {
  const h = harness();
  const result = await h.manager.enable(request);
  assert.equal(result.ok, true);
  for (let minute = 0; minute < 9; minute += 1) {
    h.advance(60_000);
    if (result.ok) h.manager.noteAction(result.lease.leaseId);
    assert.equal(h.manager.tick(), false);
  }
  h.advance(60_000);
  assert.equal(h.manager.tick(), true);
  assert.equal(h.manager.publicState().state, "off");
});

test("revoke on workspace switch closes lease with audit", async () => {
  const h = harness();
  await h.manager.enable(request);
  await h.manager.revoke("workspace-switch");
  assert.equal(h.manager.publicState().state, "off");
  assert.equal(h.audits.at(-1)?.computerEvent, "lease-revoked");
  assert.match(h.audits.at(-1)?.argSummary ?? "", /workspace-switch/);
});

test("parseEnableRequest fails closed on renderer payloads", () => {
  assert.equal(parseEnableRequest(undefined), undefined);
  assert.equal(parseEnableRequest({ sessionId: "" }), undefined);
  assert.equal(
    parseEnableRequest({ sessionId: "s", grantedClasses: ["bogus"] }),
    undefined,
  );
  const parsed = parseEnableRequest({
    sessionId: "s1",
    sessionTitle: "Chat",
    workspaceId: "forged",
    engineGeneration: 99,
    runKind: "scheduler",
  });
  // Binding fields from the renderer are never trusted.
  assert.equal(parsed?.workspaceId, "");
  assert.equal(parsed?.engineGeneration, -1);
  assert.equal(parsed?.runKind, "interactive");
});
