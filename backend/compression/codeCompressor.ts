import type { Node } from "web-tree-sitter";

import { getParserForFile } from "../util/treeSitter";

const BODY_TYPES = new Set([
  "statement_block",
  "block",
  "compound_statement",
  "constructor_body",
  "body_statement",
  "function_body",
]);

const CONTAINER_TYPES =
  /class|interface|struct|enum|trait|impl|module|namespace|object|record|protocol|extension/;

export interface CodeElision {
  from: number;
  to: number;
}

function docstringEnd(body: Node): number | undefined {
  const first = body.namedChildren[0];
  if (
    first?.type === "expression_statement" &&
    first.firstNamedChild?.type === "string"
  ) {
    return first.endPosition.row;
  }
  return undefined;
}

function collectElisions(
  node: Node,
  minBodyLines: number,
  out: CodeElision[],
): void {
  const body = node.childForFieldName("body");
  if (body && BODY_TYPES.has(body.type) && !CONTAINER_TYPES.test(node.type)) {
    const braced = body.text.startsWith("{");
    const docEnd = braced ? undefined : docstringEnd(body);
    const from =
      docEnd !== undefined
        ? docEnd + 1
        : body.startPosition.row + (braced ? 1 : 0);
    const to = body.endPosition.row - (braced ? 1 : 0);
    if (from > node.startPosition.row && to - from + 1 >= minBodyLines) {
      out.push({ from, to });
      return;
    }
  }
  for (const child of node.namedChildren) {
    if (child) collectElisions(child, minBodyLines, out);
  }
}

export function elisionMarker(
  indent: string,
  from: number,
  to: number,
): string {
  return `${indent}... [lines ${from + 1}-${to + 1} elided]`;
}

export async function findCodeElisions(
  filepath: string,
  content: string,
  minBodyLines: number,
): Promise<CodeElision[] | undefined> {
  const parser = await getParserForFile(filepath);
  if (!parser) return undefined;
  const tree = parser.parse(content);
  if (!tree) {
    parser.delete();
    return undefined;
  }
  try {
    if (tree.rootNode.hasError) return undefined;
    const elisions: CodeElision[] = [];
    collectElisions(tree.rootNode, minBodyLines, elisions);
    return elisions.sort((a, b) => a.from - b.from);
  } finally {
    tree.delete();
    parser.delete();
  }
}

export async function compressCode(
  filepath: string,
  content: string,
  minBodyLines: number,
): Promise<string | undefined> {
  const elisions = await findCodeElisions(filepath, content, minBodyLines);
  if (!elisions?.length) return undefined;
  const lines = content.split("\n");
  const out: string[] = [];
  let next = 0;
  let elidedLines = 0;
  for (const { from, to } of elisions) {
    out.push(...lines.slice(next, from));
    out.push(elisionMarker(lines[from].match(/^\s*/)![0], from, to));
    elidedLines += to - from + 1;
    next = to + 1;
  }
  out.push(...lines.slice(next));
  return [
    `[Outline of ${filepath}: ${elisions.length} function bodies (${elidedLines} lines) elided. Call read_file_range with the line numbers shown before editing or quoting elided code.]`,
    ...out,
  ].join("\n");
}
