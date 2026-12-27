import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ComputerControlPublicState } from "@continuedev/shared/contracts/computerControl";

import { IdeMessengerContext } from "../context/IdeMessenger";
import ComputerControlBanner from "./ComputerControlBanner";

const capability = {
  platform: "linux" as const,
  displayServer: "x11" as const,
  screenshotRoute: "desktopCapturer",
  inputRoute: "fake",
  availableClasses: ["observe" as const],
  permissionState: "not-applicable" as const,
  unsupportedReasons: [],
};
const off: ComputerControlPublicState = {
  state: "off",
  capability,
  stopShortcut: "Ctrl+Alt+Esc",
};
const active: ComputerControlPublicState = {
  state: "active",
  capability,
  stopShortcut: "Ctrl+Alt+Esc",
  lease: {
    sessionId: "s1",
    workspaceId: "w1",
    grantedClasses: ["observe"],
    runKind: "interactive",
    debugDumpEnabled: false,
    expiresAt: Date.now() + 522000,
    remainingMs: 522000,
  },
};

function show(initial: ComputerControlPublicState) {
  const request = vi.fn(async (type: string, _data: unknown) => ({
    status: "success",
    content:
      type === "desktop/computerControlEnable"
        ? { ok: true, state: active }
        : type === "desktop/computerControlStop"
          ? off
          : initial,
  }));
  render(
    <IdeMessengerContext.Provider value={{ request } as never}>
      <ComputerControlBanner sessionId="s1" sessionTitle="New Session" />
    </IdeMessengerContext.Provider>,
  );
  return request;
}

describe("ComputerControlBanner", () => {
  it("shows one off strip, then one consent card, Cancel enables nothing", async () => {
    const request = show(off);
    expect(await screen.findByText("Computer control is off")).toBeTruthy();
    expect(screen.queryByLabelText("Type and press keys")).toBeNull();
    fireEvent.click(screen.getByText("Enable"));
    expect(
      screen.getByText("Allow computer control for this session?"),
    ).toBeTruthy();
    expect(screen.getByLabelText("Type and press keys")).not.toBeChecked();
    expect(screen.getByText(/no OS consent prompt/)).toBeTruthy();
    expect(screen.getByText(/Nothing is enabled until you allow/)).toBeTruthy();
    fireEvent.click(screen.getByText("Cancel"));
    expect(screen.getByText("Computer control is off")).toBeTruthy();
    expect(request).not.toHaveBeenCalledWith(
      "desktop/computerControlEnable",
      expect.anything(),
    );
  });

  it("asks for keyboard control only when ticked, then shows active and stopped", async () => {
    const request = show(off);
    fireEvent.click(await screen.findByText("Enable"));
    fireEvent.click(screen.getByLabelText("Type and press keys"));
    fireEvent.click(screen.getByText("Allow computer control"));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("desktop/computerControlEnable", {
        sessionId: "s1",
        sessionTitle: "New Session",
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
    expect(await screen.findByText("Computer control active")).toBeTruthy();
    expect(screen.getByText(/8:42 left/)).toBeTruthy();
    fireEvent.click(screen.getByText("Stop"));
    expect(await screen.findByText("Computer control stopped")).toBeTruthy();
    expect(screen.getByText("Enable again")).toBeTruthy();
  });

  it("shows expired lease as stopped strip with Enable again", async () => {
    show({
      ...off,
      lastError: { error: "lease-expired", message: "expired" },
    });
    expect(await screen.findByText("Computer control stopped")).toBeTruthy();
    fireEvent.click(screen.getByText("Enable again"));
    expect(
      screen.getByText("Allow computer control for this session?"),
    ).toBeTruthy();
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
