import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { renderWithProviders } from "../../util/test/render";
import { HistoryTableRow } from "./HistoryTableRow";

describe("history export", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["Export as Markdown", "markdown", "chat.md"],
    ["Export as HTML", "html", "chat.html"],
  ])("%s downloads the session", async (label, format, filename) => {
    const messenger = new MockIdeMessenger();
    messenger.responses["history/export"] = { filename, content: "hello" };
    const request = vi.spyOn(messenger, "request");
    URL.createObjectURL = vi.fn(() => "blob:chat");
    URL.revokeObjectURL = vi.fn();
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloads.push(this.download);
    });
    await renderWithProviders(
      <table>
        <tbody>
          <HistoryTableRow
            index={0}
            sessionMetadata={{
              sessionId: "s1",
              title: "Chat",
              dateCreated: "1766361600000",
              workspaceDirectory: "",
            }}
          />
        </tbody>
      </table>,
      { mockIdeMessenger: messenger },
    );
    fireEvent.mouseEnter(screen.getByTestId("history-row-0"));
    fireEvent.click(await screen.findByLabelText(label));
    await waitFor(() => expect(downloads).toEqual([filename]));
    expect(request).toHaveBeenCalledWith("history/export", {
      id: "s1",
      format,
    });
  });
});

describe("history row actions", () => {
  const sessionMetadata = {
    sessionId: "s1",
    title: "Chat",
    dateCreated: "1766361600000",
    workspaceDirectory: "",
  };

  async function setup() {
    const messenger = new MockIdeMessenger();
    const request = vi.spyOn(messenger, "request");
    const { store } = await renderWithProviders(
      <table>
        <tbody>
          <HistoryTableRow index={0} sessionMetadata={sessionMetadata} />
        </tbody>
      </table>,
      { mockIdeMessenger: messenger },
    );
    fireEvent.mouseEnter(screen.getByTestId("history-row-0"));
    const deletes = () =>
      request.mock.calls.filter(([type]) => type === "history/delete");
    return { messenger, request, store, deletes };
  }

  it.each([
    ["Cancel", 0],
    ["Delete", 1],
  ])("%s in the delete dialog sends %i deletions", async (button, count) => {
    const { messenger, store, deletes } = await setup();
    fireEvent.click(await screen.findByLabelText("Delete"));
    expect(store.getState().ui.showDialog).toBe(true);
    expect(deletes()).toHaveLength(0);

    const dialog = await renderWithProviders(
      <>{store.getState().ui.dialogMessage}</>,
      { mockIdeMessenger: messenger, store },
    );
    fireEvent.click(within(dialog.container).getByText(button));
    await waitFor(() => expect(store.getState().ui.showDialog).toBe(false));
    expect(deletes()).toHaveLength(count);
  });
});
