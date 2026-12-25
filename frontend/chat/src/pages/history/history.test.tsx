import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { renderWithProviders } from "../../util/test/render";
import HistoryPage from "./index";

const mockIdeMessenger = new MockIdeMessenger();
mockIdeMessenger.responses["history/list"] = [
  {
    title: "Session 1",
    sessionId: "session-1",
    dateCreated: new Date().toString(),
    workspaceDirectory: "/tmp",
  },
  {
    title: "Remote Agent",
    sessionId: "remote-agent-123",
    dateCreated: new Date().toString(),
    workspaceDirectory: "",
  },
];
describe("history Page test", () => {
  it("History text is existed after render", async () => {
    await renderWithProviders(<HistoryPage />, {
      mockIdeMessenger,
    });
    expect(screen.getByTestId("history-sessions-note")).toBeInTheDocument();
  });

  it("has back and new-chat controls", async () => {
    await renderWithProviders(<HistoryPage />, {
      mockIdeMessenger,
    });
    expect(screen.getByTestId("history-back")).toBeInTheDocument();
    expect(screen.getByTestId("history-new-chat")).toBeInTheDocument();
  });

  it("History shows the first item in the list", async () => {
    await renderWithProviders(<HistoryPage />, {
      mockIdeMessenger,
    });
    const sessionElement = await screen.findByText(
      "Session 1",
      {},
      {
        timeout: 3000, // There is a 2000ms timeout before the first call to refreshSessionMetadata is called
      },
    );
    expect(sessionElement).toBeInTheDocument();
  });

  it("lists and searches only this workspace's sessions", async () => {
    (window as any).workspacePaths = [
      "file:///home/belal/Deutsch/test_benchmark",
    ];
    const messenger = new MockIdeMessenger();
    const sessions = [
      ["Rename images", "own", "/home/belal/Deutsch/test_benchmark/"],
      ["Repo listing", "foreign", "file:///home/belal/workspace/continue"],
      ["Legacy chat", "legacy", ""],
    ].map(([title, sessionId, workspaceDirectory]) => ({
      title,
      sessionId,
      workspaceDirectory,
      dateCreated: new Date().toString(),
    }));
    messenger.responses["history/list"] = sessions;
    messenger.responses["history/search"] = sessions.map((session) => ({
      ...session,
      snippet: "list files",
      score: 1,
      matchCount: 1,
    }));
    try {
      await renderWithProviders(<HistoryPage />, {
        mockIdeMessenger: messenger,
      });
      expect(
        await screen.findByText("Rename images", {}, { timeout: 3000 }),
      ).toBeInTheDocument();
      expect(screen.getByText("Legacy chat")).toBeInTheDocument();
      expect(screen.queryByText("Repo listing")).toBeNull();
      fireEvent.change(
        screen.getByPlaceholderText(
          "Search past sessions (titles and messages)",
        ),
        { target: { value: "list files" } },
      );
      await waitFor(() =>
        expect(screen.getAllByText("list files").length).toBeGreaterThan(0),
      );
      expect(screen.queryByText("Repo listing")).toBeNull();
      expect(screen.getByText("Rename images")).toBeInTheDocument();
    } finally {
      (window as any).workspacePaths = undefined;
    }
  });
});
