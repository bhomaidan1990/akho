import { describe, expect, it } from "vitest";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import {
  classifyToolRisk,
  decidePermission,
  makeAuditEntry,
  validatePermissionRule,
} from "@continuedev/shared/tools/permissions/permissionModes";

describe("interactive terminal permission policy", () => {
  const base = {
    mode: "autonomous" as const,
    autonomousOptedIn: true,
    toolName: BuiltInToolNames.InteractiveTerminal,
    args: {
      action: "write",
      input: "a-sensitive-value",
      session_id: "sensitive-session-id",
    },
    basePolicy: "allowedWithoutPermission" as const,
    defaultToolPolicy: "allowedWithoutPermission" as const,
    readonly: false,
  };

  it("classifies PTY access as shell execution", () => {
    expect(classifyToolRisk(BuiltInToolNames.InteractiveTerminal)).toBe(
      "shell",
    );
  });

  it("auto-approves under Autonomous opt-in, remembered allow stays invalid", () => {
    const decision = decidePermission({
      ...base,
      rules: [
        {
          id: "remembered",
          toolName: BuiltInToolNames.InteractiveTerminal,
          decision: "allow",
          createdAt: 1,
        },
      ],
    });
    expect(decision.policy).toBe("allowedWithoutPermission");
    expect(decision.reason).toBe("autonomous-auto");
    expect(decision.autoApproved).toBe(true);
  });

  it("preserves hard denials", () => {
    expect(decidePermission({ ...base, basePolicy: "disabled" }).policy).toBe(
      "disabled",
    );
    expect(
      decidePermission({
        ...base,
        rules: [
          {
            id: "deny",
            toolName: BuiltInToolNames.InteractiveTerminal,
            decision: "deny",
            createdAt: 1,
          },
        ],
      }).policy,
    ).toBe("disabled");
  });

  it("redacts all typed input from the permission audit entry", () => {
    const entry = makeAuditEntry(base, decidePermission(base), 123);
    expect(entry.argSummary).toContain("action=write");
    expect(entry.argSummary).toContain("input=[redacted]");
    expect(entry.argSummary).not.toContain("a-sensitive-value");
    expect(entry.argSummary).not.toContain("sensitive-session-id");
  });

  it("rejects remembered allow rules", () => {
    expect(
      validatePermissionRule({
        toolName: BuiltInToolNames.InteractiveTerminal,
        decision: "allow",
      }),
    ).toMatch(/cannot have a remembered allow rule/);
    expect(
      validatePermissionRule({
        toolName: BuiltInToolNames.InteractiveTerminal,
        decision: "deny",
      }),
    ).toBeUndefined();
  });
});
