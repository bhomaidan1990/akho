import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ComputerControlPublicState } from "@continuedev/shared/contracts/computerControl";

import { IdeMessengerContext } from "../context/IdeMessenger";
import ComputerControlBanner, {
  computerControlBannerText,
} from "./ComputerControlBanner";

const capability = {
  platform: "linux" as const,
  displayServer: "x11" as const,
  screenshotRoute: "desktopCapturer",
  inputRoute: "fake",
  availableClasses: ["observe" as const],
  permissionState: "not-applicable" as const,
  unsupportedReasons: [],
};

describe("computerControlBannerText", () => {
  it("states off by default with enable guidance", () => {
    const state: ComputerControlPublicState = {
      state: "off",
      capability,
      stopShortcut: "Ctrl+Alt+Esc",
    };
    expect(computerControlBannerText(state, "s1")).toMatch(/off/);
    expect(computerControlBannerText(state, "s1")).toMatch(/10 minutes/);
  });

  it("names control, remaining time, and stop shortcut when active", () => {
    const state: ComputerControlPublicState = {
      state: "active",
      capability,
      stopShortcut: "Ctrl+Alt+Esc",
      lease: {
        sessionId: "s1",
        workspaceId: "w1",
        grantedClasses: ["observe"],
        runKind: "interactive",
        debugDumpEnabled: false,
        expiresAt: Date.now() + 9 * 60000,
        remainingMs: 9 * 60000,
      },
    };
    const text = computerControlBannerText(state, "s1");
    expect(text).toMatch(/controlling mouse and keyboard/);
    expect(text).toMatch(/9 min left/);
    expect(text).toMatch(/Ctrl\+Alt\+Esc/);
    expect(computerControlBannerText(state, "other")).toMatch(
      /another session/,
    );
  });

  it("shows unsupported reason instead of pretending control works", () => {
    const state: ComputerControlPublicState = {
      state: "off",
      capability: {
        ...capability,
        availableClasses: [],
        unsupportedReasons: ["No input route yet."],
      },
      stopShortcut: "Ctrl+Alt+Esc",
    };
    expect(computerControlBannerText(state, "s1")).toMatch(
      /No input route yet/,
    );
  });
  it("does not crash on a malformed state payload", () => {
    const malformed = { done: true, status: "success" } as never;
    expect(computerControlBannerText(malformed, "s1")).toMatch(/off/);
  });
});

describe("ComputerControlBanner", () => {
  function show(state: ComputerControlPublicState) {
    const request = vi.fn(async (type: string, _data: unknown) => ({
      status: "success",
      content: type === "desktop/computerControlEnable" ? { state } : state,
    }));
    render(
      <IdeMessengerContext.Provider value={{ request } as never}>
        <ComputerControlBanner sessionId="s1" />
      </IdeMessengerContext.Provider>,
    );
    return request;
  }
  const off: ComputerControlPublicState = {
    state: "off",
    capability,
    stopShortcut: "Ctrl+Alt+Esc",
  };

  it("asks for keyboard control only when the user ticks it", async () => {
    const request = show(off);
    const typing = await screen.findByLabelText("Type and press keys");
    expect(typing).not.toBeChecked();
    fireEvent.click(typing);
    fireEvent.click(screen.getByText("Allow computer control"));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("desktop/computerControlEnable", {
        sessionId: "s1",
        sessionTitle: undefined,
        grantedClasses: [
          "observe",
          "pointer-move",
          "click",
          "scroll",
          "type-text",
          "key-chord",
        ],
      }),
    );
  });

  it("stays hidden where control is unsupported", async () => {
    const request = show({
      ...off,
      capability: { ...capability, unsupportedReasons: ["Wayland"] },
    });
    await waitFor(() => expect(request).toHaveBeenCalled());
    await Promise.resolve();
    expect(screen.queryByTestId("computer-control-banner")).toBeNull();
  });
});
