import { fireEvent, render, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { describe, expect, it } from "vitest";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { RootState } from "../../redux/store";
import { createMockStore } from "../../util/test/mockStore";
import { TabBar } from "./TabBar";

describe("TabBar", () => {
  it("toggles the history panel", () => {
    const { mockIdeMessenger, ...store } = createMockStore();
    render(
      <Provider store={store}>
        <IdeMessengerContext.Provider value={mockIdeMessenger}>
          <TabBar />
        </IdeMessengerContext.Provider>
      </Provider>,
    );
    const isOpen = () => (store.getState() as RootState).ui.isHistoryOpen;
    expect(isOpen()).toBe(false);
    fireEvent.click(screen.getByTestId("tab-bar-history"));
    expect(isOpen()).toBe(true);
    fireEvent.click(screen.getByTestId("tab-bar-history"));
    expect(isOpen()).toBe(false);
  });
});
