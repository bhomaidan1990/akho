import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "../util/test/render";

describe("code colours before the desktop theme is injected", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [true, "#0000ff"],
    [false, "#569cd6"],
  ])("follows the system scheme (light: %s)", async (light, keyword) => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: light && query.includes("light"),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    vi.resetModules();
    const { useVscTheme } = await import("./VscTheme");
    const Probe = () => <p>{useVscTheme().theme[".hljs-keyword"]}</p>;
    const { container } = await renderWithProviders(<Probe />);
    expect(container.textContent).toContain(keyword);
  });
});
