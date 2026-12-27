import { fireEvent, render, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { createMockStore, getEmptyRootState } from "../../util/test/mockStore";
import { McpStatus } from "./ContextStatus";

function setup(
  statuses: { name: string; status: string; tools?: unknown[] }[],
) {
  const empty = getEmptyRootState();
  const { mockIdeMessenger: _messenger, ...store } = createMockStore({
    config: {
      ...empty.config,
      config: {
        ...empty.config.config,
        mcpServerStatuses: statuses.map((server) => ({
          id: server.name,
          tools: [],
          ...server,
        })) as any,
      },
    },
  });
  render(
    <MemoryRouter>
      <Provider store={store}>
        <Routes>
          <Route path="/" element={<McpStatus />} />
          <Route path="/config" element={<div data-testid="mcp-settings" />} />
        </Routes>
      </Provider>
    </MemoryRouter>,
  );
}

describe("McpStatus", () => {
  it("click opens the used MCP list in place, not Settings", () => {
    setup([
      { name: "blender", status: "connected", tools: [{}, {}] },
      { name: "github", status: "error" },
      { name: "off", status: "disabled" },
    ]);
    const status = screen.getByTestId("mcp-status");
    expect(status).toHaveTextContent("MCP 1/2");
    fireEvent.click(status);
    const list = screen.getByTestId("mcp-used-list");
    expect(list).toHaveTextContent("blender");
    expect(list).toHaveTextContent("connected");
    expect(list).toHaveTextContent("2 tools");
    expect(list).toHaveTextContent("github");
    expect(list).toHaveTextContent("error");
    // Used only: disabled servers are not listed.
    expect(screen.queryByTestId("mcp-used-off")).toBeNull();
    expect(screen.queryByTestId("mcp-settings")).toBeNull();
    expect(status.getAttribute("aria-expanded")).toBe("true");
  });

  it("closes on toggle, Escape, and outside click", () => {
    setup([{ name: "blender", status: "connected" }]);
    const status = screen.getByTestId("mcp-status");
    fireEvent.click(status);
    expect(screen.getByTestId("mcp-used-list")).toBeInTheDocument();
    fireEvent.click(status);
    expect(screen.queryByTestId("mcp-used-list")).toBeNull();

    fireEvent.click(status);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("mcp-used-list")).toBeNull();

    fireEvent.click(status);
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId("mcp-used-list")).toBeNull();
  });

  it("shows an empty state when no MCP server is used", () => {
    setup([{ name: "off", status: "disabled" }]);
    fireEvent.click(screen.getByTestId("mcp-status"));
    expect(screen.getByTestId("mcp-used-empty")).toHaveTextContent(
      "No MCP servers in use",
    );
    expect(screen.queryByTestId("mcp-settings")).toBeNull();
  });

  it("Settings is a secondary entry inside the list", () => {
    setup([{ name: "blender", status: "connected" }]);
    fireEvent.click(screen.getByTestId("mcp-status"));
    fireEvent.click(screen.getByTestId("mcp-open-settings"));
    expect(screen.getByTestId("mcp-settings")).toBeInTheDocument();
  });
});
