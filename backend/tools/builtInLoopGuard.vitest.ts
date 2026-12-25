import { beforeEach, describe, expect, it } from "vitest";
import {
  builtInLoopBlockedMessage,
  recordBuiltInLoopFailure,
  recordBuiltInLoopSuccess,
  resetBuiltInLoopGuardForTests,
} from "./builtInLoopGuard";

describe("builtInLoopGuard", () => {
  beforeEach(() => resetBuiltInLoopGuardForTests());

  it("blocks the third identical failure, corrected args allowed", () => {
    const bad = { action: "poll", session_id: "session_1" };
    expect(
      builtInLoopBlockedMessage("s1", "terminal_session", bad),
    ).toBeUndefined();
    recordBuiltInLoopFailure(
      "s1",
      "terminal_session",
      bad,
      "RESOURCE_NOT_FOUND",
    );
    const escalation = recordBuiltInLoopFailure(
      "s1",
      "terminal_session",
      bad,
      "RESOURCE_NOT_FOUND",
    );
    expect(escalation).toContain("second identical");
    expect(builtInLoopBlockedMessage("s1", "terminal_session", bad)).toContain(
      "Blocked repeated",
    );
    expect(
      builtInLoopBlockedMessage("s1", "terminal_session", {
        action: "list",
      }),
    ).toBeUndefined();
    // Other sessions are unaffected.
    expect(
      builtInLoopBlockedMessage("s2", "terminal_session", bad),
    ).toBeUndefined();
  });

  it("success resets identical and consecutive counts", () => {
    const bad = { action: "poll", session_id: "session_1" };
    recordBuiltInLoopFailure(
      "s1",
      "terminal_session",
      bad,
      "RESOURCE_NOT_FOUND",
    );
    recordBuiltInLoopFailure(
      "s1",
      "terminal_session",
      bad,
      "RESOURCE_NOT_FOUND",
    );
    expect(
      builtInLoopBlockedMessage("s1", "terminal_session", bad),
    ).toBeTruthy();
    recordBuiltInLoopSuccess("s1", "terminal_session");
    expect(
      builtInLoopBlockedMessage("s1", "terminal_session", bad),
    ).toBeUndefined();
  });

  it("alternating failures exhaust the consecutive budget", () => {
    for (let i = 0; i < 5; i++) {
      recordBuiltInLoopFailure(
        "s1",
        i % 2 ? "read_file" : "terminal_session",
        { attempt: i },
        "VALIDATION_FAILED",
      );
    }
    expect(builtInLoopBlockedMessage("s1", "ls", { dirPath: "." })).toContain(
      "failure loop",
    );
    recordBuiltInLoopSuccess("s1", "ls");
    expect(
      builtInLoopBlockedMessage("s1", "ls", { dirPath: "." }),
    ).toBeUndefined();
  });

  it("duplicate delivery of one failure event counts exactly once", () => {
    const bad = { action: "poll", session_id: "session_1" };
    // Same originating tool call id delivered repeatedly (for example a
    // retried IPC delivery) must not escalate or block prematurely.
    for (let i = 0; i < 5; i++) {
      expect(
        recordBuiltInLoopFailure(
          "s1",
          "terminal_session",
          bad,
          "RESOURCE_NOT_FOUND",
          "call-1",
        ),
      ).toBeUndefined();
    }
    expect(
      builtInLoopBlockedMessage("s1", "terminal_session", bad),
    ).toBeUndefined();

    // A distinct second failure still escalates, and the third
    // identical call is blocked before execution.
    const escalation = recordBuiltInLoopFailure(
      "s1",
      "terminal_session",
      bad,
      "RESOURCE_NOT_FOUND",
      "call-2",
    );
    expect(escalation).toContain("second identical");
    // Redelivering that second event returns the same guidance and
    // does not count a third time.
    expect(
      recordBuiltInLoopFailure(
        "s1",
        "terminal_session",
        bad,
        "RESOURCE_NOT_FOUND",
        "call-2",
      ),
    ).toBe(escalation);
    expect(builtInLoopBlockedMessage("s1", "terminal_session", bad)).toContain(
      "failed 2 times",
    );
  });

  it("no session id is a no-op", () => {
    recordBuiltInLoopFailure(undefined, "terminal_session", {}, "X");
    recordBuiltInLoopFailure(undefined, "terminal_session", {}, "X");
    expect(
      builtInLoopBlockedMessage(undefined, "terminal_session", {}),
    ).toBeUndefined();
  });
});
