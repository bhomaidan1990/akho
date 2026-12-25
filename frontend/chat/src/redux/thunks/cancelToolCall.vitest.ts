import { describe, expect, it, vi } from "vitest";

vi.mock("./streamResponseAfterToolCall", () => ({
  streamResponseAfterToolCall: vi.fn((arg: unknown) => ({
    type: "test/streamResponseAfterToolCall",
    payload: arg,
  })),
}));

import { cancelToolCallThunk } from "./cancelToolCall";

describe("cancelToolCallThunk user rejection", () => {
  it("never counts loop accounting or diagnostics for a user skip", async () => {
    const dispatched: any[] = [];
    const request = vi.fn();
    const state = {
      session: { id: "s-reject" },
      backgroundSessions: {},
      config: {
        config: {
          ui: { continueAfterToolRejection: true },
          selectedModelByRole: { chat: null },
          modelsByRole: { chat: [] },
        },
      },
    } as any;
    const dispatch = vi.fn((action: any) => {
      dispatched.push(action);
      return action;
    });
    await (cancelToolCallThunk as any)({ toolCallId: "call-1" })(
      dispatch,
      () => state,
      { ideMessenger: { request } },
    );
    expect(request).not.toHaveBeenCalled();
    expect(
      dispatched.some(
        (action) =>
          JSON.stringify(action).includes("recordLoopFailure") ||
          JSON.stringify(action).includes("POLICY_DENIED"),
      ),
    ).toBe(false);
    expect(
      dispatched.some((action) => action.type === "session/cancelToolCall"),
    ).toBe(true);
  });
});
