import { render, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import StyledMarkdownPreview from ".";
import { renderWithProviders } from "../../util/test/render";
import SvgDiagram, { sanitizeSvg } from "./SvgBlock";

const VALID =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40">' +
  '<rect x="1" y="1" width="98" height="38" fill="none" stroke="red"/>' +
  '<text x="50" y="24" text-anchor="middle">Hello SVG</text></svg>';

describe("sanitizeSvg", () => {
  it("keeps a valid diagram", () => {
    const clean = sanitizeSvg(VALID);
    expect(clean).toContain("Hello SVG");
    expect(clean).toContain("<rect");
  });

  it("strips script, handlers, javascript hrefs and foreignObject", () => {
    const clean = sanitizeSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">' +
        "<script>alert(2)</script>" +
        '<a href="javascript:alert(3)"><text>x</text></a>' +
        '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">y</div></foreignObject>' +
        '<circle r="5" onclick="alert(4)"/></svg>',
    );
    expect(clean).not.toBeNull();
    expect(clean!.toLowerCase()).not.toContain("<script");
    expect(clean!.toLowerCase()).not.toContain("onload");
    expect(clean!.toLowerCase()).not.toContain("onclick");
    expect(clean!.toLowerCase()).not.toContain("javascript:");
    expect(clean!.toLowerCase()).not.toContain("foreignobject");
  });

  it("blocks external references but keeps fragment references", () => {
    const clean = sanitizeSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">' +
        '<defs><path id="p" d="M0 0L10 10"/></defs>' +
        '<rect fill="url(#p)" width="5" height="5"/>' +
        '<image href="https://example.com/tracker.png"/>' +
        '<use xlink:href="https://example.com/sprite.svg#x"/>' +
        '<rect style="fill:url(https://example.com/x)" width="5" height="5"/>' +
        "</svg>",
    );
    expect(clean).toContain("url(#p)");
    expect(clean).not.toContain("example.com");
  });

  it("rejects invalid, non-svg, and oversized input", () => {
    expect(sanitizeSvg("not svg at all")).toBeNull();
    expect(sanitizeSvg("<div>hello</div>")).toBeNull();
    expect(sanitizeSvg("<svg><unclosed>")).toBeNull();
    expect(sanitizeSvg("")).toBeNull();
    expect(sanitizeSvg(`<svg>${"x".repeat(200_001)}</svg>`)).toBeNull();
  });
});

describe("SvgDiagram", () => {
  it("renders a valid diagram", () => {
    const { container } = render(<SvgDiagram code={VALID} />);
    expect(container.querySelector("svg")).not.toBeNull();
    expect(container.textContent).toContain("Hello SVG");
  });

  it("falls back to source for invalid SVG without crashing", () => {
    const { container } = render(<SvgDiagram code="<svg><broken>" />);
    expect(container.querySelector("svg")).toBeNull();
    expect(container.textContent).toContain("<broken>");
  });
});

it("renders an svg fenced block through the markdown pipeline", async () => {
  const fence = "`".repeat(3);
  const source = `${fence}svg\n${VALID}\n${fence}`;
  const { container } = await renderWithProviders(
    <StyledMarkdownPreview source={source} itemIndex={0} />,
  );
  await waitFor(() => expect(container.textContent).toContain("Hello SVG"), {
    timeout: 4000,
  });
  expect(container.querySelector("svg")).not.toBeNull();
  expect(container.textContent).not.toContain("[object Object]");
});

it("keeps fragment style urls and strips external and data urls", () => {
  for (const ref of [
    "url(#p)",
    "url( #p )",
    "url(&#39;#p&#39;)",
    "url(&quot;#p&quot;)",
  ]) {
    const out = sanitizeSvg(
      `<svg xmlns="http://www.w3.org/2000/svg"><rect style='fill:${ref}' width="10" height="10"/></svg>`,
    );
    expect(out, ref).toContain("#p");
    expect(out, ref).toContain("style");
  }
  for (const ref of [
    "url(&quot;https://example.com/x.png&quot;)",
    "url(data:image/png;base64,AAAA)",
    "url( https://example.com/x.png )",
  ]) {
    const out = sanitizeSvg(
      `<svg xmlns="http://www.w3.org/2000/svg"><rect style='fill:${ref}' width="10" height="10"/></svg>`,
    );
    expect(out, ref).not.toContain("example.com");
    expect(out, ref).not.toContain("data:image");
  }
});

it("uses the sanitized svg title as the accessible label", () => {
  const { container } = render(
    <SvgDiagram
      code={`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><title>  Flow chart  </title><rect width="10" height="10"/></svg>`}
    />,
  );
  expect(
    container.querySelector('[role="img"]')?.getAttribute("aria-label"),
  ).toBe("Flow chart");
});
