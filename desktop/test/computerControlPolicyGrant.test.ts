import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  COMPUTER_CONTROL_POLICY_GRANTS_SETTINGS_KEY,
  MAX_POLICY_GRANT_ACTIONS,
  MAX_POLICY_GRANT_LEASE_DURATION_MS,
  findComputerControlPolicyGrant,
  loadComputerControlPolicyGrants,
  parseComputerControlPolicyGrants,
  policyGrantAllowsAction,
  policyGrantLeaseDurationMs,
  saveComputerControlPolicyGrants,
  validateComputerControlPolicyGrant,
  type ComputerControlPolicyGrant,
} from "../src/main/computerControl/policyGrant.ts";

const validGrant: ComputerControlPolicyGrant = {
  grantId: "scheduler-observe",
  runKinds: ["scheduler"],
  grantedClasses: ["observe", "click"],
  maxLeaseDurationMs: 60_000,
  maxActions: 10,
  debugDumpEnabled: false,
};

function settingsWith(grants: unknown) {
  return { [COMPUTER_CONTROL_POLICY_GRANTS_SETTINGS_KEY]: grants };
}

function tempDir(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "continue-policy-grant-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("default is no grants, alternate locations create none", () => {
  assert.deepEqual(parseComputerControlPolicyGrants(undefined), []);
  assert.deepEqual(parseComputerControlPolicyGrants(null), []);
  assert.deepEqual(parseComputerControlPolicyGrants({}), []);
  assert.deepEqual(parseComputerControlPolicyGrants("grants"), []);
  assert.deepEqual(
    parseComputerControlPolicyGrants(settingsWith("not-an-array")),
    [],
  );
  // Workspace, MCP, or Skill shaped payloads under other keys are not
  // user settings grants and must not create scope.
  assert.deepEqual(
    parseComputerControlPolicyGrants({ policyGrants: [validGrant] }),
    [],
  );
  assert.deepEqual(
    parseComputerControlPolicyGrants({
      computerControl: { policyGrants: [validGrant] },
    }),
    [],
  );
  assert.deepEqual(
    parseComputerControlPolicyGrants({
      workspace: settingsWith([validGrant]),
    }),
    [],
  );
});

test("valid grant parses canonical, debug dump defaults off", () => {
  const parsed = parseComputerControlPolicyGrants(
    settingsWith([
      {
        ...validGrant,
        runKinds: ["scheduler", "scheduler", "mcp"],
        grantedClasses: ["observe", "observe", "submit-confirm"],
        debugDumpEnabled: undefined,
      },
    ]),
  );
  assert.deepEqual(parsed, [
    {
      ...validGrant,
      runKinds: ["scheduler", "mcp"],
      grantedClasses: ["observe", "submit-confirm"],
      debugDumpEnabled: false,
    },
  ]);
  // Bare array from a dedicated file parses the same way.
  assert.deepEqual(parseComputerControlPolicyGrants([validGrant]), [
    validGrant,
  ]);
});

test("malformed and widening grants are dropped whole", () => {
  const bad: unknown[] = [
    null,
    "grant",
    [],
    { ...validGrant, grantId: "" },
    { ...validGrant, grantId: "has space" },
    { ...validGrant, grantId: 7 },
    { ...validGrant, runKinds: [] },
    { ...validGrant, runKinds: ["interactive"] },
    { ...validGrant, runKinds: ["unknown-kind"] },
    { ...validGrant, grantedClasses: [] },
    { ...validGrant, grantedClasses: ["all"] },
    { ...validGrant, grantedClasses: ["*"] },
    { ...validGrant, grantedClasses: ["observe", "bogus"] },
    // Pilot-denied classes can never be pre-granted.
    { ...validGrant, grantedClasses: ["clipboard-read"] },
    { ...validGrant, grantedClasses: ["clipboard-write"] },
    { ...validGrant, grantedClasses: ["file-dialog"] },
    // Credential and payment entry are never grantable.
    { ...validGrant, grantedClasses: ["credential-entry"] },
    { ...validGrant, grantedClasses: ["payment"] },
    { ...validGrant, grantedClasses: ["one-time-code"] },
    // Caps: zero, negative, fractional, and over ceiling all fail.
    { ...validGrant, maxLeaseDurationMs: 0 },
    { ...validGrant, maxLeaseDurationMs: -1 },
    { ...validGrant, maxLeaseDurationMs: 1.5 },
    {
      ...validGrant,
      maxLeaseDurationMs: MAX_POLICY_GRANT_LEASE_DURATION_MS + 1,
    },
    { ...validGrant, maxActions: 0 },
    { ...validGrant, maxActions: -3 },
    { ...validGrant, maxActions: 2.5 },
    { ...validGrant, maxActions: MAX_POLICY_GRANT_ACTIONS + 1 },
    { ...validGrant, maxActions: "10" },
    // Debug dump must be an explicit boolean.
    { ...validGrant, debugDumpEnabled: "true" },
    { ...validGrant, debugDumpEnabled: 1 },
    // Raw lists need the raw-event class and valid keycodes.
    { ...validGrant, rawKeycodeAllowlist: [30] },
    {
      ...validGrant,
      grantedClasses: ["raw-event"],
      rawKeycodeAllowlist: [-1],
    },
    {
      ...validGrant,
      grantedClasses: ["raw-event"],
      rawKeycodeDenylist: [1.5],
    },
    {
      ...validGrant,
      grantedClasses: ["raw-event"],
      rawKeycodeAllowlist: [0x10000],
    },
    {
      ...validGrant,
      grantedClasses: ["raw-event"],
      rawKeycodeAllowlist: [30],
      rawKeycodeDenylist: [30],
    },
    // Widening or provenance fields reject instead of being ignored.
    { ...validGrant, allowAll: true },
    { ...validGrant, allowCredentials: true },
    { ...validGrant, source: "mcp" },
    { ...validGrant, workspacePath: "/work" },
    { ...validGrant, expiresAt: Date.now() + 1000 },
  ];
  for (const entry of bad) {
    assert.equal(
      validateComputerControlPolicyGrant(entry),
      undefined,
      JSON.stringify(entry),
    );
    assert.deepEqual(parseComputerControlPolicyGrants([entry]), []);
  }
  // A bad entry does not poison a separate valid grant.
  assert.deepEqual(parseComputerControlPolicyGrants([bad[0], validGrant]), [
    validGrant,
  ]);
});

test("caps at the ceiling are accepted, duration clamps to grant", () => {
  const atCeiling = {
    ...validGrant,
    maxLeaseDurationMs: MAX_POLICY_GRANT_LEASE_DURATION_MS,
    maxActions: MAX_POLICY_GRANT_ACTIONS,
  };
  assert.deepEqual(validateComputerControlPolicyGrant(atCeiling), atCeiling);
  assert.equal(policyGrantLeaseDurationMs(validGrant), 60_000);
  assert.equal(policyGrantLeaseDurationMs(validGrant, 30_000), 30_000);
  assert.equal(policyGrantLeaseDurationMs(validGrant, 999_999), 60_000);
  assert.equal(policyGrantLeaseDurationMs(validGrant, 0), undefined);
  assert.equal(policyGrantLeaseDurationMs({ bogus: true }), undefined);
});

test("duplicate ids and overlapping run kinds reject the later grant", () => {
  const other: ComputerControlPolicyGrant = {
    ...validGrant,
    grantId: "other",
    runKinds: ["automation"],
  };
  assert.deepEqual(
    parseComputerControlPolicyGrants([
      validGrant,
      { ...other, grantId: validGrant.grantId },
      { ...other, runKinds: ["scheduler", "skill"] },
      other,
    ]),
    [validGrant, other],
  );
});

test("oversized grant set parses as no grants", () => {
  assert.deepEqual(
    parseComputerControlPolicyGrants(
      Array.from({ length: 33 }, () => validGrant),
    ),
    [],
  );
});

test("find grant by run kind, ambiguous or interactive finds none", () => {
  const grants = parseComputerControlPolicyGrants([validGrant]);
  const found = findComputerControlPolicyGrant(grants, "scheduler");
  assert.deepEqual(found, validGrant);
  assert.equal(findComputerControlPolicyGrant(grants, "mcp"), undefined);
  assert.equal(
    findComputerControlPolicyGrant(grants, "interactive"),
    undefined,
  );
  // Two grants covering one kind, bypassing parse, is ambiguous.
  assert.equal(
    findComputerControlPolicyGrant(
      [validGrant, { ...validGrant, grantId: "second" }],
      "scheduler",
    ),
    undefined,
  );
  // Mutating the returned copy cannot widen the stored grant.
  found?.grantedClasses.push("destructive");
  assert.deepEqual(grants[0].grantedClasses, ["observe", "click"]);
});

test("action check needs explicit class, cap headroom, raw lists", () => {
  const grant: ComputerControlPolicyGrant = {
    ...validGrant,
    grantedClasses: ["observe", "raw-event", "submit-confirm"],
    rawKeycodeAllowlist: [30, 31],
    rawKeycodeDenylist: [31],
  };
  // Allow and deny overlap rejects the grant itself.
  assert.equal(validateComputerControlPolicyGrant(grant), undefined);
  const clean: ComputerControlPolicyGrant = {
    ...grant,
    rawKeycodeAllowlist: [30],
    rawKeycodeDenylist: [31],
  };
  const check = (over: object) =>
    policyGrantAllowsAction(clean, {
      runKind: "scheduler",
      actionClass: "observe",
      ...over,
    });
  assert.equal(check({}), true);
  // Submit is allowed only because it is named explicitly.
  assert.equal(check({ actionClass: "submit-confirm" }), true);
  assert.equal(check({ actionClass: "destructive" }), false);
  assert.equal(check({ actionClass: "clipboard-read" }), false);
  assert.equal(check({ actionClass: "credential-entry" as never }), false);
  assert.equal(check({ runKind: "mcp" }), false);
  assert.equal(check({ actionsUsed: 9 }), true);
  assert.equal(check({ actionsUsed: 10 }), false);
  assert.equal(check({ actionClass: "raw-event", keycodes: [30] }), true);
  assert.equal(check({ actionClass: "raw-event", keycodes: [31] }), false);
  assert.equal(check({ actionClass: "raw-event", keycodes: [32] }), false);
  // Keycodes without raw-event in the grant never pass.
  assert.equal(
    policyGrantAllowsAction(validGrant, {
      runKind: "scheduler",
      actionClass: "observe",
      keycodes: [30],
    }),
    false,
  );
});

test("save and load roundtrip preserves other settings, mode 0600", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "nested", "settings.json");
  assert.deepEqual(loadComputerControlPolicyGrants(path), []);
  const saved = saveComputerControlPolicyGrants(path, [validGrant]);
  assert.deepEqual(saved, [validGrant]);
  assert.deepEqual(loadComputerControlPolicyGrants(path), [validGrant]);
  if (process.platform !== "win32") {
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
  assert.deepEqual(readdirSync(join(dir, "nested")), ["settings.json"]);

  // Existing unrelated user settings survive a grant update.
  const existing = { theme: "light", recent: ["/work"] };
  writeFileSync(path, JSON.stringify(existing));
  saveComputerControlPolicyGrants(path, [validGrant]);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    ...existing,
    ...settingsWith([validGrant]),
  });

  // Revocation persists as an explicit empty set.
  saveComputerControlPolicyGrants(path, []);
  assert.deepEqual(loadComputerControlPolicyGrants(path), []);
  assert.deepEqual(
    JSON.parse(readFileSync(path, "utf8"))[
      COMPUTER_CONTROL_POLICY_GRANTS_SETTINGS_KEY
    ],
    [],
  );
});

test("dedicated bare-array file keeps its shape", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "policy-grants.json");
  writeFileSync(path, JSON.stringify([validGrant]));
  assert.deepEqual(loadComputerControlPolicyGrants(path), [validGrant]);
  saveComputerControlPolicyGrants(path, []);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), []);
});

test("malformed file loads as no grants and save refuses to overwrite", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "settings.json");
  writeFileSync(path, '{"computerControlPolicyGrants": [');
  assert.deepEqual(loadComputerControlPolicyGrants(path), []);
  assert.throws(
    () => saveComputerControlPolicyGrants(path, [validGrant]),
    /malformed/,
  );
  assert.equal(readFileSync(path, "utf8"), '{"computerControlPolicyGrants": [');
});

test("invalid save writes nothing, existing file unchanged", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "settings.json");
  assert.throws(
    () =>
      saveComputerControlPolicyGrants(path, [
        { ...validGrant, grantedClasses: ["clipboard-read"] },
      ]),
    /Invalid/,
  );
  assert.deepEqual(readdirSync(dir), []);
  saveComputerControlPolicyGrants(path, [validGrant]);
  const before = readFileSync(path, "utf8");
  assert.throws(
    () =>
      saveComputerControlPolicyGrants(path, [
        validGrant,
        { ...validGrant, grantId: "second" },
      ]),
    /same run kind/,
  );
  assert.equal(readFileSync(path, "utf8"), before);
  assert.deepEqual(readdirSync(dir), ["settings.json"]);
});
