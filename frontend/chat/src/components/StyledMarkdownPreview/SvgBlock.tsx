import DOMPurify from "dompurify";
import { useMemo } from "react";
import styled from "styled-components";

const MAX_SVG_LENGTH = 200_000;

const SvgContainer = styled.div`
  max-width: 100%;
  overflow-x: auto;
  padding: 8px 0;

  svg {
    max-width: 100%;
    height: auto;
  }
`;

/**
 * Sanitize model-supplied SVG for inline rendering in chat.
 *
 * DOMPurify with the SVG profile strips script elements, event handler
 * attributes, foreignObject, and javascript: URLs. On top of that, any
 * reference that is not a same-document fragment is removed, so a diagram
 * cannot load external images, styles, or links. Returns null when the
 * input is not a single well-formed SVG document, so callers can fall
 * back to showing the source as a code block.
 */
export function sanitizeSvg(code: string): string | null {
  const trimmed = code.trim();
  if (!trimmed || trimmed.length > MAX_SVG_LENGTH) {
    return null;
  }
  const parsed = new DOMParser().parseFromString(trimmed, "image/svg+xml");
  const root = parsed.documentElement;
  if (
    !root ||
    root.localName !== "svg" ||
    parsed.querySelector("parsererror")
  ) {
    return null;
  }
  const clean = DOMPurify.sanitize(trimmed, {
    USE_PROFILES: { svg: true, svgFilters: true },
  });
  const reparsed = new DOMParser().parseFromString(clean, "image/svg+xml");
  const cleanRoot = reparsed.documentElement;
  if (!cleanRoot || cleanRoot.localName !== "svg") {
    return null;
  }
  reparsed.querySelectorAll("*").forEach((element) => {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value.trim();
      if (name.startsWith("on")) {
        element.removeAttribute(attribute.name);
      } else if (
        (name === "href" || name.endsWith(":href")) &&
        !value.startsWith("#")
      ) {
        element.removeAttribute(attribute.name);
      } else if (
        name === "style" &&
        [...value.matchAll(/url\(([^)]*)\)/gi)].some(
          (match) =>
            !match[1]
              .trim()
              .replace(/^['"]|['"]$/g, "")
              .startsWith("#"),
        )
      ) {
        element.removeAttribute(attribute.name);
      }
    }
  });
  return new XMLSerializer().serializeToString(cleanRoot);
}

export default function SvgDiagram({ code }: { code: string }) {
  const sanitized = useMemo(() => sanitizeSvg(code), [code]);
  const label = useMemo(() => {
    if (!sanitized) return "SVG diagram";
    const title = new DOMParser()
      .parseFromString(sanitized, "image/svg+xml")
      .querySelector("title")
      ?.textContent?.trim()
      .slice(0, 120);
    return title || "SVG diagram";
  }, [sanitized]);
  if (!sanitized) {
    return (
      <code className="language-svg" style={{ whiteSpace: "pre-wrap" }}>
        {code}
      </code>
    );
  }
  return (
    <SvgContainer
      role="img"
      aria-label={label}
      dangerouslySetInnerHTML={{ __html: sanitized }}
    />
  );
}
