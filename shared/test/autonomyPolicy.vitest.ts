import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  applyAuditGate,
  auditRequiredBeforeExecution,
  resolveAutonomySettings,
} from "../tools/permissions/autonomyPolicy.js";

describe("autonomy audit gate (deny paths)", () => {
  it("auto-approval requires a successful durable audit append", () => {
    expect(auditRequiredBeforeExecution("allowedWithoutPermission")).toBe(true);
    expect(applyAuditGate("allowedWithoutPermission", true)).toEqual({
      policy: "allowedWithoutPermission",
      outcome: "auto-approved",
      downgraded: false,
    });
    // Audit unavailable/corrupt: degrade to ask-first, never execute.
    expect(applyAuditGate("allowedWithoutPermission", false)).toEqual({
      policy: "allowedWithPermission",
      outcome: "ask",
      downgraded: true,
    });
  });

  it("audit failure never weakens a deny or an ask", () => {
    expect(applyAuditGate("disabled", false)).toEqual({
      policy: "disabled",
      outcome: "denied",
      downgraded: false,
    });
    expect(applyAuditGate("allowedWithPermission", false)).toEqual({
      policy: "allowedWithPermission",
      outcome: "ask",
      downgraded: false,
    });
    expect(applyAuditGate("disabled", true).policy).toBe("disabled");
  });

  it("missing settings fail closed to Manual without opt-in", () => {
    expect(resolveAutonomySettings(undefined)).toEqual({
      mode: "manual",
      autonomousOptedIn: false,
    });
    expect(resolveAutonomySettings(null)).toEqual({
      mode: "manual",
      autonomousOptedIn: false,
    });
    expect(resolveAutonomySettings({})).toEqual({
      mode: "manual",
      autonomousOptedIn: false,
    });
  });

  it("invalid mode degrades to Manual; opt-in must be exactly true", () => {
    expect(
      resolveAutonomySettings({
        mode: "yolo" as any,
        autonomousOptedIn: "yes" as any,
      }),
    ).toEqual({ mode: "manual", autonomousOptedIn: false });
    expect(
      resolveAutonomySettings({ mode: "autonomous", autonomousOptedIn: true }),
    ).toEqual({ mode: "autonomous", autonomousOptedIn: true });
  });
});

describe("autonomy audit gate properties", () => {
  it("never weakens ask or deny and never auto-approves after audit failure", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "disabled" as const,
          "allowedWithPermission" as const,
          "allowedWithoutPermission" as const,
        ),
        fc.boolean(),
        (policy, auditOk) => {
          const result = applyAuditGate(policy, auditOk);

          if (policy === "disabled") {
            expect(result.policy).toBe("disabled");
            expect(result.outcome).toBe("denied");
            expect(result.downgraded).toBe(false);
          } else if (policy === "allowedWithPermission") {
            expect(result.policy).toBe("allowedWithPermission");
            expect(result.outcome).toBe("ask");
            expect(result.downgraded).toBe(false);
          } else if (auditOk) {
            expect(result.policy).toBe("allowedWithoutPermission");
            expect(result.outcome).toBe("auto-approved");
            expect(result.downgraded).toBe(false);
          } else {
            expect(result.policy).toBe("allowedWithPermission");
            expect(result.outcome).toBe("ask");
            expect(result.downgraded).toBe(true);
          }

          return true;
        },
      ),
      { seed: 3157, numRuns: 100 },
    );
  });
});
