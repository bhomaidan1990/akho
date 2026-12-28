import { render, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { IdeMessengerContext } from "../../../../context/IdeMessenger";
import {
  createMockStore,
  getEmptyRootState,
} from "../../../../util/test/mockStore";
import { BlockSettingsTopToolbar } from "./BlockSettingsTopToolbar";

function setup(
  configError?: {
    fatal: boolean;
    message: string;
    severity?: "error" | "warning" | "info";
  }[],
) {
  const { mockIdeMessenger, ...store } = createMockStore({
    config: { ...getEmptyRootState().config, configError },
  });
  render(
    <MemoryRouter>
      <Provider store={store}>
        <IdeMessengerContext.Provider value={mockIdeMessenger}>
          <BlockSettingsTopToolbar />
        </IdeMessengerContext.Provider>
      </Provider>
    </MemoryRouter>,
  );
}

describe("BlockSettingsTopToolbar", () => {
  it("shows the workspace folders as context instead of the config badge", async () => {
    setup();
    const chips = await screen.findAllByTestId("workspace-folder-chip");
    expect(chips.map((chip) => chip.textContent)).toEqual([
      "workspace1",
      "workspace2",
    ]);
    expect(screen.queryByText("Configure rules")).toBeNull();
    expect(
      screen.queryByTestId("block-settings-toolbar-icon-error"),
    ).toBeNull();
  });

  it("does not warn for info migration notices", async () => {
    setup([
      { fatal: false, severity: "info", message: "codebase was removed" },
    ]);
    expect(await screen.findAllByTestId("workspace-folder-chip")).toBeTruthy();
    expect(
      screen.queryByTestId("block-settings-toolbar-icon-error"),
    ).toBeNull();
  });

  it("still links to config errors", async () => {
    setup([{ fatal: false, message: "bad" }]);
    expect(
      await screen.findByTestId("block-settings-toolbar-icon-error"),
    ).toBeTruthy();
  });
});
