import { screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { renderWithProviders } from "../../util/test/render";
import ConfigPage from "./index";

beforeEach(() => {
  vi.stubGlobal("isDesktopShell", true);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  ["mcp", "mcp"],
  ["no-such-tab", "settings"],
])("opens %s as the %s tab", async (requested, shown) => {
  await renderWithProviders(<ConfigPage />, {
    routerProps: { initialEntries: [`/config?tab=${requested}`] },
  });
  const main = screen.getByRole("main");
  expect(main).toHaveAttribute("data-config-tab", shown);
  expect(main).toHaveTextContent(/\S/);
});
