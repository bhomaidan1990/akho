import { fireEvent, render, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { createMockStore, getEmptyRootState } from "../../util/test/mockStore";
import { McpStatus } from "./ContextStatus";

function setup(statuses: { name: string; status: string }[]) {
  const empty = getEmptyRootState();
  const { mockIdeMessenger: _messenger, ...store } = createMockStore({
    config: {
      ...empty.config,
      config: {
        ...empty.config.config,
        mcpServerStatuses: statuses.map((server) => ({
          id: server.name,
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
  it("shows connected enabled servers and opens MCP settings", () => {
    setup([
      { name: "blender", status: "connected" },
      { name: "github", status: "error" },
      { name: "off", status: "disabled" },
    ]);
    const status = screen.getByTestId("mcp-status");
    expect(status).toHaveTextContent("MCP 1/2");
    expect(status.getAttribute("title")).toBe(
      "blender: connected\ngithub: error",
    );
    fireEvent.click(status);
    expect(screen.getByTestId("mcp-settings")).toBeInTheDocument();
  });

  it("renders nothing when no MCP server is enabled", () => {
    setup([{ name: "off", status: "disabled" }]);
    expect(screen.queryByTestId("mcp-status")).toBeNull();
  });
});
