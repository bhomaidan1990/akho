import { describe, expect, it } from "vitest";

import {
  actionClassFor,
  COMPUTER_CONTROL_ERROR_CODES,
  isStaleGeometry,
  layoutFingerprintFor,
  mapScreenshotPoint,
  resolveScreenshotPoint,
  parseComputerControlAction,
  buildDebugDump,
} from "../contracts/computerControl.js";
import {
  decideComputerControl,
  DEFAULT_GRANTED_CLASSES,
  NEVER_GRANTABLE_CLASSES,
} from "../tools/permissions/computerControlPolicy.js";
import {
  classifyToolRisk,
  decidePermission,
  validatePermissionRule,
} from "../tools/permissions/permissionModes.js";

describe("computer control action schema", () => {
  it("accepts a typed click and maps it to the click class", () => {
    const parsed = parseComputerControlAction({
      action: "click",
      displayId: "display-1",
      x: 100,
      y: 50,
      geometryFingerprint: "layout-a",
      targetSensitivity: "ordinary",
      button: "left",
      clickCount: 1,
      reason: "open the file",
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(actionClassFor(parsed.value)).toBe("click");
    }
  });

  it("accepts normalized-1000 click without display binding, rejects out of range", () => {
    const parsed = parseComputerControlAction({
      action: "click",
      x: 499.2,
      y: 934.7,
      coordinateSpace: "normalized-1000",
      targetSensitivity: "ordinary",
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.coordinateSpace).toBe("normalized-1000");
    }
    expect(
      parseComputerControlAction({
        action: "click",
        x: 1500,
        y: 10,
        coordinateSpace: "normalized-1000",
        targetSensitivity: "ordinary",
      }).ok,
    ).toBe(false);
  });

  it("rejects unknown actions, raw keycodes, and missing coordinates", () => {
    expect(parseComputerControlAction({ action: "shell" }).ok).toBe(false);
    expect(parseComputerControlAction({ action: "key", keys: [36] }).ok).toBe(
      false,
    );
    expect(
      parseComputerControlAction({ action: "click", displayId: "d" }).ok,
    ).toBe(false);
    expect(
      parseComputerControlAction({
        action: "click",
        displayId: "d",
        x: -1,
        y: 0,
        geometryFingerprint: "layout-a",
        targetSensitivity: "ordinary",
      }).ok,
    ).toBe(false);
  });

  it("rejects dangerous chords and secret-looking typed text", () => {
    expect(
      parseComputerControlAction({
        action: "key",
        keys: ["ctrl", "alt", "delete"],
      }).ok,
    ).toBe(false);
    const secret = parseComputerControlAction({
      action: "type",
      text: "sk-1234567890abcdef",
    });
    expect(secret.ok).toBe(false);
    if (!secret.ok) {
      expect(secret.error).toBe("secret-refused");
    }
  });

  it("classifies sensitive clicks and requires geometry binding", () => {
    for (const [targetSensitivity, cls] of [
      ["submit", "submit-confirm"],
      ["destructive", "destructive"],
    ] as const) {
      const parsed = parseComputerControlAction({
        action: "click",
        displayId: "d",
        x: 1,
        y: 1,
        geometryFingerprint: "fp",
        targetSensitivity,
      });
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(actionClassFor(parsed.value)).toBe(cls);
    }
    expect(
      parseComputerControlAction({
        action: "click",
        displayId: "d",
        x: 1,
        y: 1,
        targetSensitivity: "ordinary",
      }).ok,
    ).toBe(false);
    expect(
      parseComputerControlAction({ action: "focus", displayId: "d" }).ok,
    ).toBe(false);
    expect(
      parseComputerControlAction({
        action: "focus",
        displayId: "d",
        x: 1,
        y: 1,
        geometryFingerprint: "fp",
      }).ok,
    ).toBe(true);
  });

  it("canonical key validator covers aliases, sequence, and raw keycodes", () => {
    expect(
      parseComputerControlAction({
        action: "key",
        keys: ["control", "alt", "delete"],
      }).ok,
    ).toBe(false);
    expect(
      parseComputerControlAction({
        action: "raw",
        sequence: [
          { step: "type", text: "x" },
          { step: "key", keys: ["alt", "f4"] },
        ],
      }).ok,
    ).toBe(false);
    expect(
      parseComputerControlAction({ action: "raw", keycodes: [64, 70] }).ok,
    ).toBe(false);
    expect(
      parseComputerControlAction({
        action: "raw",
        sequence: [
          { step: "keycode", keycode: 37 },
          { step: "keycode", keycode: 119 },
        ],
      }).ok,
    ).toBe(false);
  });

  it("bounds scroll steps and text length", () => {
    expect(
      parseComputerControlAction({
        action: "scroll",
        displayId: "d",
        x: 1,
        y: 1,
        geometryFingerprint: "layout-a",
        scrollY: 1000,
      }).ok,
    ).toBe(false);
    expect(
      parseComputerControlAction({ action: "type", text: "x".repeat(501) }).ok,
    ).toBe(false);
  });
});

describe("first screenshot and raw limits", () => {
  it("allows a screenshot without a display id", () => {
    expect(parseComputerControlAction({ action: "screenshot" }).ok).toBe(true);
  });

  it("rejects raw sequences longer than the per-minute limit", () => {
    const wait = { step: "wait", ms: 1 };
    const raw = (count: number) =>
      parseComputerControlAction({
        action: "raw",
        sequence: Array.from({ length: count }, () => wait),
      }).ok;
    expect(raw(30)).toBe(true);
    expect(raw(31)).toBe(false);
  });
});

describe("screenshot geometry", () => {
  const geometry = {
    displayId: "display-1",
    screenshotWidth: 1568,
    screenshotHeight: 882,
    logicalWidth: 1920,
    logicalHeight: 1080,
    scaleFactor: 1.25,
    layoutFingerprint: "layout-a",
  };

  it("maps screenshot pixels to logical display coordinates", () => {
    expect(mapScreenshotPoint(geometry, 784, 441)).toEqual({
      x: 960,
      y: 540,
    });
  });

  it("maps into global logical coordinates on a second display", () => {
    const second = { ...geometry, logicalX: -1920, logicalY: 120 };
    expect(mapScreenshotPoint(second, 784, 441)).toEqual({
      x: -960,
      y: 660,
    });
    expect(isStaleGeometry(second, geometry)).toBe(true);
  });

  it("fingerprints layout independent of display order", () => {
    const displays = [
      {
        displayId: "2",
        logicalX: -1920,
        logicalY: 120,
        logicalWidth: 1920,
        logicalHeight: 1080,
        scaleFactor: 1,
      },
      {
        displayId: "1",
        logicalX: 0,
        logicalY: 0,
        logicalWidth: 1920,
        logicalHeight: 1080,
        scaleFactor: 1.25,
      },
    ];
    const fingerprint = layoutFingerprintFor(displays);
    // Pinned vector: desktop screenCapture copy must match byte for byte.
    expect(fingerprint).toBe("063b0882fd0e79af");
    expect(layoutFingerprintFor([...displays].reverse())).toBe(fingerprint);
    expect(
      layoutFingerprintFor(
        displays.map((d) =>
          d.displayId === "1" ? { ...d, scaleFactor: 1.5 } : d,
        ),
      ),
    ).not.toBe(fingerprint);
    expect(
      layoutFingerprintFor(
        displays.map((d) => (d.displayId === "2" ? { ...d, logicalX: 0 } : d)),
      ),
    ).not.toBe(fingerprint);
  });

  it("resolves a point only against matching current geometry", () => {
    expect(resolveScreenshotPoint(geometry, [geometry], 784, 441)).toEqual({
      ok: true,
      displayId: "display-1",
      point: { x: 960, y: 540 },
    });
    const removed = resolveScreenshotPoint(geometry, [], 10, 10);
    expect(removed.ok).toBe(false);
    if (!removed.ok) expect(removed.error).toBe("stale-geometry");
    const moved = resolveScreenshotPoint(
      geometry,
      [{ ...geometry, layoutFingerprint: "layout-b" }],
      10,
      10,
    );
    expect(moved.ok).toBe(false);
    if (!moved.ok) expect(moved.error).toBe("stale-geometry");
    const outside = resolveScreenshotPoint(geometry, [geometry], 9999, 10);
    expect(outside.ok).toBe(false);
  });

  it("detects stale geometry on layout or size change", () => {
    expect(isStaleGeometry(geometry, geometry)).toBe(false);
    expect(
      isStaleGeometry(geometry, { ...geometry, layoutFingerprint: "b" }),
    ).toBe(true);
    expect(
      isStaleGeometry(geometry, { ...geometry, screenshotWidth: 800 }),
    ).toBe(true);
  });
});

describe("computer control policy", () => {
  it("defaults grant only observe, pointer-move, click, scroll", () => {
    expect([...DEFAULT_GRANTED_CLASSES].sort()).toEqual([
      "click",
      "observe",
      "pointer-move",
      "scroll",
    ]);
    expect(NEVER_GRANTABLE_CLASSES).toContain("clipboard-read");
    expect(NEVER_GRANTABLE_CLASSES).not.toContain("submit-confirm");
  });

  it("denies without lease or policy grant, allows unattended with grant", () => {
    expect(
      decideComputerControl({
        actionClass: "click",
        leaseActive: false,
        grantedClasses: ["click"],
        runKind: "interactive",
      }).outcome,
    ).toBe("deny");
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
      const denied = decideComputerControl({
        actionClass: "raw-event",
        leaseActive: true,
        grantedClasses: ["raw-event"],
        runKind,
      });
      expect(denied.outcome).toBe("deny");
      const allowed = decideComputerControl({
        actionClass: "raw-event",
        leaseActive: true,
        grantedClasses: ["raw-event"],
        runKind,
        policyGrant: {
          grantId: "g1",
          runKinds: [runKind],
          grantedClasses: ["raw-event", "submit-confirm"],
          maxLeaseDurationMs: 600000,
          maxActions: 10,
          debugDumpEnabled: true,
          rawKeycodeAllowlist: [36],
        },
        keycodes: [36],
      });
      expect(allowed.outcome).toBe("allow");
    }
    // raw does not imply type or submit; cap and allowlist enforced
    const grant = {
      grantId: "g1",
      runKinds: ["mcp" as const],
      grantedClasses: ["raw-event" as const],
      maxLeaseDurationMs: 600000,
      maxActions: 1,
      debugDumpEnabled: true,
      rawKeycodeAllowlist: [36],
    };
    expect(
      decideComputerControl({
        actionClass: "type-text",
        leaseActive: true,
        grantedClasses: ["type-text"],
        runKind: "mcp",
        policyGrant: grant,
      }).outcome,
    ).toBe("deny");
    expect(
      decideComputerControl({
        actionClass: "raw-event",
        leaseActive: true,
        grantedClasses: ["raw-event"],
        runKind: "mcp",
        policyGrant: grant,
        keycodes: [99],
      }).outcome,
    ).toBe("deny");
    expect(
      decideComputerControl({
        actionClass: "raw-event",
        leaseActive: true,
        grantedClasses: ["raw-event"],
        runKind: "mcp",
        policyGrant: grant,
        actionsUsed: 1,
      }).error,
    ).toBe("rate-limited");
  });

  it("parses raw keycodes and xdotool-style typed sequence, rejects shell", () => {
    const raw = parseComputerControlAction({
      action: "raw",
      keycodes: [36, 38],
    });
    expect(raw.ok).toBe(true);
    if (raw.ok) expect(actionClassFor(raw.value)).toBe("raw-event");
    expect(
      parseComputerControlAction({
        action: "raw",
        sequence: [
          { step: "keycode", keycode: 36 },
          { step: "type", text: "hello" },
          { step: "wait", ms: 10 },
        ],
      }).ok,
    ).toBe(true);
    expect(
      parseComputerControlAction({
        action: "raw",
        sequence: [{ step: "shell", command: "xdotool key Return" }],
      }).ok,
    ).toBe(false);
    expect(
      parseComputerControlAction({ action: "raw", keycodes: [999999] }).ok,
    ).toBe(false);
  });

  it("debug dump is separate and only when enabled, secrets redacted", () => {
    expect(
      buildDebugDump({ enabled: false, runKind: "mcp", entries: [{ a: 1 }] }),
    ).toBeUndefined();
    const dump = buildDebugDump({
      enabled: true,
      runKind: "subagent",
      leaseId: "l1",
      parentLeaseId: "p1",
      entries: [{ keycode: 36, note: "sk-1234567890abcdef" }],
    });
    expect(dump?.kind).toBe("computer-control-debug-dump");
    expect(JSON.stringify(dump)).not.toContain("sk-1234567890abcdef");
  });

  it("allows granted classes, asks for per-action classes, fresh-confirms submit", () => {
    expect(
      decideComputerControl({
        actionClass: "click",
        leaseActive: true,
        grantedClasses: ["click"],
        runKind: "interactive",
      }).outcome,
    ).toBe("allow");
    expect(
      decideComputerControl({
        actionClass: "type-text",
        leaseActive: true,
        grantedClasses: ["type-text"],
        runKind: "interactive",
      }).outcome,
    ).toBe("ask");
    const submit = decideComputerControl({
      actionClass: "submit-confirm",
      leaseActive: true,
      grantedClasses: ["submit-confirm"],
      runKind: "interactive",
    });
    expect(submit.outcome).toBe("fresh-confirmation");
    expect(submit.error).toBe("fresh-confirmation-required");
    expect(
      decideComputerControl({
        actionClass: "clipboard-read",
        leaseActive: true,
        grantedClasses: ["clipboard-read"],
        runKind: "interactive",
      }).outcome,
    ).toBe("deny");
  });

  it("exposes the full error taxonomy", () => {
    expect(COMPUTER_CONTROL_ERROR_CODES).toContain("stale-geometry");
    expect(COMPUTER_CONTROL_ERROR_CODES).toContain("stopped-by-user");
    expect(COMPUTER_CONTROL_ERROR_CODES).toContain("secret-refused");
  });
});

describe("permission carve-out", () => {
  const base = {
    mode: "autonomous" as const,
    autonomousOptedIn: true,
    toolName: "computer_control",
    args: { action: "click" },
    basePolicy: "allowedWithPermission" as const,
    defaultToolPolicy: "allowedWithPermission" as const,
  };

  it("classifies computer_control as sensitive", () => {
    expect(classifyToolRisk("computer_control")).toBe("sensitive");
  });

  it("never auto-approves via Autonomous or remembered allow", () => {
    expect(decidePermission(base).policy).toBe("allowedWithPermission");
    const remembered = decidePermission({
      ...base,
      rules: [
        {
          id: "r1",
          toolName: "computer_control",
          decision: "allow" as const,
          createdAt: 0,
        },
      ],
    });
    expect(remembered.policy).toBe("allowedWithPermission");
    expect(remembered.autoApproved).toBe(false);
  });

  it("honors remembered deny and base disabled, rejects allow rules", () => {
    const denied = decidePermission({
      ...base,
      rules: [
        {
          id: "r1",
          toolName: "computer_control",
          decision: "deny" as const,
          createdAt: 0,
        },
      ],
    });
    expect(denied.policy).toBe("disabled");
    expect(decidePermission({ ...base, basePolicy: "disabled" }).policy).toBe(
      "disabled",
    );
    expect(
      validatePermissionRule({
        toolName: "computer_control",
        decision: "allow",
      }),
    ).toBeTruthy();
    expect(
      validatePermissionRule({
        toolName: "computer_control",
        decision: "deny",
      }),
    ).toBeUndefined();
  });
});

describe("review fixes contract", () => {
  const click = (clickCount: unknown) =>
    parseComputerControlAction({
      action: "click",
      x: 1,
      y: 1,
      coordinateSpace: "normalized-1000",
      targetSensitivity: "ordinary",
      clickCount,
    });
  it("clickCount 3 accepted, 0 and 4 rejected", () => {
    expect(click(3).ok).toBe(true);
    expect(click(0).ok).toBe(false);
    expect(click(4).ok).toBe(false);
  });
  it("sequence and wait parse with derived classes, caps enforced", () => {
    const seq = parseComputerControlAction({
      action: "sequence",
      sequence: [
        { step: "key", keys: ["ctrl", "l"] },
        { step: "type", text: "https://example.com" },
        { step: "wait", ms: 100 },
        { step: "key", keys: ["enter"] },
      ],
    });
    expect(seq.ok).toBe(true);
    if (seq.ok) expect(actionClassFor(seq.value)).toBe("type-text");
    expect(
      parseComputerControlAction({
        action: "sequence",
        sequence: [{ step: "keycode", keycode: 38 }],
      }).ok,
    ).toBe(false);
    expect(
      parseComputerControlAction({
        action: "sequence",
        sequence: [{ step: "wait", ms: 5001 }],
      }).ok,
    ).toBe(false);
    const wait = parseComputerControlAction({ action: "wait", waitMs: 5000 });
    expect(wait.ok).toBe(true);
    if (wait.ok) expect(actionClassFor(wait.value)).toBe("observe");
    expect(
      parseComputerControlAction({ action: "wait", waitMs: 5001 }).ok,
    ).toBe(false);
    expect(parseComputerControlAction({ action: "wait", waitMs: -1 }).ok).toBe(
      false,
    );
  });
  it("new safe keys accepted, unknown named, forbidden refused", () => {
    expect(
      parseComputerControlAction({ action: "key", keys: ["minus"] }).ok,
    ).toBe(true);
    expect(
      parseComputerControlAction({ action: "key", keys: ["capslock"] }).ok,
    ).toBe(true);
    const arrow = parseComputerControlAction({
      action: "key",
      keys: ["arrowup"],
    });
    expect(arrow.ok).toBe(true);
    if (arrow.ok) expect(arrow.value.keys).toEqual(["up"]);
    const bad = parseComputerControlAction({
      action: "key",
      keys: ["hyperdrive"],
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.message).toContain("hyperdrive");
    expect(
      parseComputerControlAction({ action: "key", keys: ["alt", "f4"] }).ok,
    ).toBe(false);
  });
  it("invalid action carries recoverable validation message", () => {
    const p = parseComputerControlAction({
      action: "invalid",
      validationError: "Unknown key: hyperdrive",
    });
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.message).toContain("hyperdrive");
  });
});

describe("followup contract issues 112 113", () => {
  it("unknown sensitivity is submit-confirm class, never ordinary", () => {
    const p = parseComputerControlAction({
      action: "click",
      x: 1,
      y: 2,
      coordinateSpace: "normalized-1000",
      targetSensitivity: "unknown",
    });
    expect(p.ok).toBe(true);
    if (p.ok) expect(actionClassFor(p.value)).toBe("submit-confirm");
  });
  it("aggregate sequence caps and visit-url purpose", () => {
    expect(
      parseComputerControlAction({
        action: "sequence",
        purpose: "visit-url",
        sequence: [
          { step: "key", keys: ["ctrl", "l"] },
          { step: "type", text: "https://example.com/" },
          { step: "key", keys: ["enter"] },
        ],
      }).ok,
    ).toBe(true);
    expect(
      parseComputerControlAction({
        action: "sequence",
        sequence: [
          { step: "type", text: "a".repeat(400) },
          { step: "type", text: "b".repeat(200) },
        ],
      }).ok,
    ).toBe(false);
    expect(
      parseComputerControlAction({
        action: "sequence",
        sequence: [
          { step: "wait", ms: 4000 },
          { step: "wait", ms: 2000 },
        ],
      }).ok,
    ).toBe(false);
    expect(
      parseComputerControlAction({
        action: "raw",
        sequence: [
          { step: "type", text: "a".repeat(400) },
          { step: "type", text: "b".repeat(200) },
        ],
      }).ok,
    ).toBe(false);
  });
  it("coordinate fields rejected on non-point and contradictory normalized binding", () => {
    expect(
      parseComputerControlAction({
        action: "type",
        text: "hi",
        x: 1,
        y: 2,
        coordinateSpace: "normalized-1000",
      }).ok,
    ).toBe(false);
    expect(
      parseComputerControlAction({
        action: "click",
        x: 1,
        y: 2,
        coordinateSpace: "normalized-1000",
        displayId: "d",
        targetSensitivity: "unknown",
      }).ok,
    ).toBe(false);
    expect(
      parseComputerControlAction({
        action: "focus",
        x: 1,
        y: 2,
        coordinateSpace: "normalized-1000",
      }).ok,
    ).toBe(false);
    const badKey = parseComputerControlAction({
      action: "key",
      keys: ["hyperdrive"],
    });
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.error).toBe("invalid-action");
  });
});
