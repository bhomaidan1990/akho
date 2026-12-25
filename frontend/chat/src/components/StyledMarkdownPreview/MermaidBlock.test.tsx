import { render, waitFor } from "@testing-library/react";
import mermaid from "mermaid";
import { beforeAll, expect, it, vi } from "vitest";
import MermaidDiagram from "./MermaidBlock";

vi.mock("../gui/Tooltip", () => ({
  ToolTip: ({ children }: any) => children,
}));

beforeAll(() => {
  Object.assign(window.SVGElement.prototype, {
    getBBox: () => ({ x: 0, y: 0, width: 10, height: 10 }),
    getComputedTextLength: () => 10,
  });
});

it("renders strictly and without clickable links", async () => {
  const { container } = render(
    <MermaidDiagram
      code={[
        "flowchart TD",
        "  A[Start] --> B[Docs]",
        '  click B href "https://example.com/"',
      ].join("\n")}
    />,
  );

  await waitFor(() => expect(container.textContent).toContain("Docs"), {
    timeout: 4000,
  });
  expect(mermaid.mermaidAPI.getConfig().securityLevel).toBe("strict");
  expect(container.querySelector("a[href]")).toBeNull();
  expect(container.innerHTML).not.toContain("example.com");
});
