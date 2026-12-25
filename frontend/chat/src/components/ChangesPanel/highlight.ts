import { diffWordsWithSpace } from "diff";
import { createLowlight } from "lowlight";
import { highlightLanguages } from "../StyledMarkdownPreview/rehypeHighlightPlugin";
import type { DiffLine } from "./changes";

export interface Token {
  text: string;
  className?: string;
  changed?: boolean;
}

type HighlightNode = ReturnType<
  ReturnType<typeof createLowlight>["highlight"]
>["children"][number];

const lowlight = createLowlight(highlightLanguages);

export function highlightLines(content: string, language: string): Token[][] {
  if (!lowlight.registered(language)) {
    return content.split("\n").map((text) => [{ text }]);
  }
  const lines: Token[][] = [[]];
  const visit = (nodes: HighlightNode[], classes: string[]) => {
    for (const node of nodes) {
      if (node.type === "element") {
        const own = (node.properties.className ?? []) as string[];
        visit(node.children, [...classes, ...own]);
      } else if (node.type === "text") {
        node.value.split("\n").forEach((text, index) => {
          if (index > 0) lines.push([]);
          if (text) {
            lines.at(-1)!.push({
              text,
              className: classes.join(" ") || undefined,
            });
          }
        });
      }
    }
  };
  visit(lowlight.highlight(language, content).children, []);
  return lines;
}

export function changedWords(lines: DiffLine[]): [number, number][][] {
  const ranges: [number, number][][] = lines.map(() => []);
  const removed = lines.filter((line) => line.kind === "removed").length;
  if (removed * 2 !== lines.length) return ranges;
  for (let index = 0; index < removed; index++) {
    const parts = diffWordsWithSpace(
      lines[index].text,
      lines[index + removed].text,
    );
    if (!parts.some((p) => !p.added && !p.removed && p.value.trim())) continue;
    let before = 0;
    let after = 0;
    for (const { added, removed: deleted, value } of parts) {
      if (deleted) ranges[index].push([before, before + value.length]);
      if (added) ranges[index + removed].push([after, after + value.length]);
      if (!added) before += value.length;
      if (!deleted) after += value.length;
    }
  }
  return ranges;
}

export function markRanges(
  tokens: Token[],
  ranges: [number, number][],
): Token[] {
  if (!ranges.length) return tokens;
  let offset = 0;
  return tokens.flatMap((token) => {
    const start = offset;
    offset += token.text.length;
    const cuts = ranges
      .flat()
      .filter((cut) => cut > start && cut < offset)
      .concat(start, offset)
      .sort((a, b) => a - b);
    return cuts.slice(0, -1).map((from, index) => ({
      ...token,
      text: token.text.slice(from - start, cuts[index + 1] - start),
      changed: ranges.some(([low, high]) => from >= low && from < high),
    }));
  });
}
