import { ToolImpl } from ".";
import { originalStore } from "../../compression/originalStore";
import { resolveToolOutputCompressionSettings } from "../../compression/settings";
import { getNumberArg, getOptionalStringArg, getStringArg } from "../parseArgs";

export const expandToolOutputImpl: ToolImpl = async (args, extras) => {
  const ref = getStringArg(args, "ref");
  const original = originalStore.get(ref);
  if (original === undefined) {
    throw new Error(
      `No stored original for ref "${ref}". Originals are kept in memory for the running app only and older ones are trimmed; rerun the original tool call if you still need the full output.`,
    );
  }
  const lines = original.split("\n");
  const startLine =
    args?.startLine === undefined ? 1 : getNumberArg(args, "startLine");
  const endLine =
    args?.endLine === undefined ? lines.length : getNumberArg(args, "endLine");
  if (startLine < 1 || endLine < startLine) {
    throw new Error(
      `Invalid range ${startLine}-${endLine}: use 1 <= startLine <= endLine.`,
    );
  }
  const startChar =
    args?.startChar === undefined ? 1 : getNumberArg(args, "startChar");
  const startLineLength =
    startLine <= lines.length ? lines[startLine - 1].length : 0;
  if (
    !Number.isInteger(startChar) ||
    startChar < 1 ||
    startChar > Math.max(1, startLineLength)
  ) {
    throw new Error(
      `Invalid startChar ${startChar} for line ${startLine} (${startLineLength} chars): use 1 <= startChar <= ${Math.max(1, startLineLength)}.`,
    );
  }
  const query = getOptionalStringArg(args, "query")?.toLowerCase();
  const budget = Math.max(
    256,
    resolveToolOutputCompressionSettings(extras.config.experimental)
      .targetChars,
  );
  const out: string[] = [];
  let used = 0;
  let nextLine: number | undefined;
  let nextStartChar: number | undefined;
  let matches = 0;
  for (let line = startLine; line <= Math.min(endLine, lines.length); line++) {
    const text = lines[line - 1];
    if (query && !text.toLowerCase().includes(query)) continue;
    const segmentStart = line === startLine ? startChar - 1 : 0;
    const segment = text.slice(segmentStart);
    const prefix =
      segmentStart > 0
        ? `${line} (from char ${segmentStart + 1}): `
        : `${line}: `;
    const numbered = `${prefix}${segment}`;
    if (out.length && used + numbered.length + 1 > budget) {
      nextLine = line;
      if (segmentStart > 0) nextStartChar = segmentStart + 1;
      break;
    }
    if (numbered.length > budget) {
      let shownChars = Math.max(0, budget - prefix.length);
      if (shownChars > 0) {
        const code = segment.charCodeAt(shownChars - 1);
        if (code >= 0xd800 && code <= 0xdbff) shownChars--;
      }
      out.push(`${prefix}${segment.slice(0, shownChars)}`);
      used += prefix.length + shownChars + 1;
      matches++;
      nextLine = line;
      nextStartChar = segmentStart + shownChars + 1;
      break;
    }
    out.push(numbered);
    used += numbered.length + 1;
    matches++;
  }
  const header = `Original output ref ${ref}: ${lines.length} lines${query ? `, ${matches} shown matching "${query}"` : ""}.`;
  const footer =
    nextLine !== undefined
      ? [
          `[More available: call again with startLine ${nextLine}${nextStartChar !== undefined && nextStartChar > 1 ? ` startChar ${nextStartChar}` : ""}${query ? " and the same query" : ""}.]`,
        ]
      : [];
  return [
    {
      name: "Expanded tool output",
      description: `ref ${ref}`,
      content: [
        header,
        ...(out.length ? out : ["(no matching lines)"]),
        ...footer,
      ].join("\n"),
    },
  ];
};
