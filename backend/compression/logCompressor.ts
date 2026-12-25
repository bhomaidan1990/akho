export interface LogCompressionOptions {
  targetChars: number;
  contextLines: number;
  maxLineChars: number;
}

const IMPORTANT_LINE =
  /\b(errors?|failed|failures?|fail|fatal|panic(ked)?|exceptions?|traceback|assert(ion)?(error)?|denied|refused|timed? ?out|segmentation fault|cannot|could not|unable to|not found|undefined reference|warn(ing)?s?|exit (code|status))\b|[✗✘×❌]|^\s*E\s{2,}|^\s+at\s.+:\d+/i;

export function isImportantLine(line: string): boolean {
  return IMPORTANT_LINE.test(line);
}

function resolveCarriageReturns(line: string): string {
  if (!line.includes("\r")) return line;
  const parts = line.split("\r").filter((part) => part.length > 0);
  return parts.length ? parts[parts.length - 1] : "";
}

function truncateLine(line: string, maxLineChars: number): string {
  if (line.length <= maxLineChars) return line;
  return `${line.slice(0, maxLineChars)} [+${line.length - maxLineChars} chars]`;
}

function lineShape(line: string): string {
  return line.replace(/\d+(\.\d+)?/g, "#").trim();
}

export function collapseRepeatedLines(lines: string[]): string[] {
  const out: string[] = [];
  let start = 0;
  while (start < lines.length) {
    const line = lines[start];
    const shape = lineShape(line);
    let end = start + 1;
    while (end < lines.length && lineShape(lines[end]) === shape) end++;
    const run = lines.slice(start, end);
    const identical = run.every((candidate) => candidate === line);
    if (shape === "") {
      out.push("");
    } else if (run.length < 3) {
      out.push(...run);
    } else if (identical) {
      out.push(
        line,
        `[... previous line repeated ${run.length - 1} more times]`,
      );
    } else if (run.some(isImportantLine)) {
      out.push(...run);
    } else {
      out.push(
        line,
        `[... ${run.length - 2} similar lines]`,
        run[run.length - 1],
      );
    }
    start = end;
  }
  return out;
}

function omissionMarker(count: number): string {
  return `[... ${count} line${count === 1 ? "" : "s"} omitted ...]`;
}

function renderSelection(lines: string[], keep: boolean[]): string[] {
  const out: string[] = [];
  let omitted = 0;
  lines.forEach((line, index) => {
    if (keep[index]) {
      if (omitted) out.push(omissionMarker(omitted));
      omitted = 0;
      out.push(line);
    } else {
      omitted++;
    }
  });
  if (omitted) out.push(omissionMarker(omitted));
  return out;
}

function selectLines(
  lines: string[],
  importantIndexes: number[],
  contextLines: number,
  edgeLines: number,
): boolean[] {
  const keep = lines.map(
    (_, index) => index < edgeLines || index >= lines.length - edgeLines,
  );
  for (const index of importantIndexes) {
    const from = Math.max(0, index - contextLines);
    const to = Math.min(lines.length - 1, index + contextLines);
    for (let i = from; i <= to; i++) keep[i] = true;
  }
  return keep;
}

function size(lines: string[]): number {
  return lines.reduce((sum, line) => sum + line.length + 1, 0);
}

function fitImportantLines(
  lines: string[],
  importantIndexes: number[],
  targetChars: number,
): string[] {
  const kept: number[] = [];
  let budget = targetChars;
  let low = 0;
  let high = importantIndexes.length - 1;
  let takeLow = true;
  while (low <= high) {
    const index = takeLow ? importantIndexes[low++] : importantIndexes[high--];
    const cost = lines[index].length + omissionMarker(lines.length).length + 2;
    if (cost > budget) break;
    budget -= cost;
    kept.push(index);
    takeLow = !takeLow;
  }
  const keep = lines.map(() => false);
  kept.forEach((index) => (keep[index] = true));
  return renderSelection(lines, keep);
}

export function compressLog(
  text: string,
  options: LogCompressionOptions,
): string {
  const normalized = text
    .split("\n")
    .map(resolveCarriageReturns)
    .map((line) => truncateLine(line.trimEnd(), options.maxLineChars));
  const lines = collapseRepeatedLines(normalized);
  if (size(lines) <= options.targetChars) return lines.join("\n");

  const importantIndexes = lines
    .map((line, index) => (isImportantLine(line) ? index : -1))
    .filter((index) => index >= 0);
  for (const [contextLines, edgeLines] of [
    [options.contextLines, 10],
    [options.contextLines, 4],
    [0, 4],
    [0, 1],
  ]) {
    const selected = renderSelection(
      lines,
      selectLines(lines, importantIndexes, contextLines, edgeLines),
    );
    if (size(selected) <= options.targetChars) return selected.join("\n");
  }
  if (importantIndexes.length) {
    return fitImportantLines(lines, importantIndexes, options.targetChars).join(
      "\n",
    );
  }
  return renderSelection(
    lines,
    selectLines(
      lines,
      [],
      0,
      Math.max(1, Math.floor(options.targetChars / 200)),
    ),
  ).join("\n");
}
