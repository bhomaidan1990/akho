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

  it("no session id is a no-op", () => {
    recordBuiltInLoopFailure(undefined, "terminal_session", {}, "X");
    recordBuiltInLoopFailure(undefined, "terminal_session", {}, "X");
    expect(
      builtInLoopBlockedMessage(undefined, "terminal_session", {}),
    ).toBeUndefined();
  });
});
