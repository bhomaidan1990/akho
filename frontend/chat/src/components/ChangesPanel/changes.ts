import { ApplyState, ToolCallState } from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";

export interface PendingFileChanges {
  filepath: string;
  applyStates: ApplyState[];
  diffCount: number;
  created: boolean;
}

/**
 * Groups unfinished apply operations by file so the Changes panel can present
 * one review row per file while retaining every underlying stream ID.
 */
export function groupPendingFileChanges(
  applyStates: ApplyState[],
  includeClosed = false,
): PendingFileChanges[] {
  const grouped = new Map<string, ApplyState[]>();

  for (const applyState of applyStates) {
    if (
      !applyState.filepath ||
      (!includeClosed && applyState.status === "closed") ||
      applyState.status === undefined
    ) {
      continue;
    }
    const existing = grouped.get(applyState.filepath) ?? [];
    existing.push(applyState);
    grouped.set(applyState.filepath, existing);
  }

  return Array.from(grouped.entries())
    .map(([filepath, states]) => ({
      filepath,
      applyStates: states,
      diffCount: states.reduce(
        (total, state) => total + (state.numDiffs ?? 1),
        0,
      ),
      created: states.some((state) => state.kind === "create"),
    }))
    .sort((a, b) => a.filepath.localeCompare(b.filepath));
}

export function getReviewableApplyStates(
  applyStates: ApplyState[],
): ApplyState[] {
  return applyStates.filter((state) => state.status === "done");
}

/**
 * Includes successfully created files alongside files with pending editor
 * diffs. Creation is performed directly by the existing create_new_file tool,
 * so those files do not produce ApplyState records.
 */
export function groupConversationFileChanges(
  applyStates: ApplyState[],
  toolCallStates: ToolCallState[],
  includeClosed = false,
): PendingFileChanges[] {
  const grouped = new Map(
    groupPendingFileChanges(applyStates, includeClosed).map((file) => [
      file.filepath,
      file,
    ]),
  );

  for (const toolCallState of toolCallStates) {
    if (
      toolCallState.status !== "done" ||
      toolCallState.toolCall.function.name !== BuiltInToolNames.CreateNewFile
    ) {
      continue;
    }

    for (const output of toolCallState.output ?? []) {
      const filepath =
        output.uri?.type === "file" ? output.uri.value : undefined;
      if (!filepath) {
        continue;
      }

      const existing = grouped.get(filepath);
      if (existing) {
        existing.created = true;
      } else {
        grouped.set(filepath, {
          filepath,
          applyStates: [],
          diffCount: 1,
          created: true,
        });
      }
    }
  }

  return Array.from(grouped.values()).sort((a, b) =>
    a.filepath.localeCompare(b.filepath),
  );
}

export interface DiffLine {
  kind: "context" | "added" | "removed";
  text: string;
  oldLine?: number;
  newLine?: number;
}

const MAX_DIFF_LINES = 4000;

/**
 * Line diff (LCS) between the original and edited file contents carried by
 * an ApplyState. Returns null when either side is missing or the file is
 * too large to diff in the renderer; callers then show counts only.
 */
export function diffApplyState(state: ApplyState): DiffLine[] | null {
  if (
    state.originalFileContent === undefined ||
    state.fileContent === undefined
  ) {
    return null;
  }
  const before = state.originalFileContent
    ? state.originalFileContent.split("\n")
    : [];
  const after = state.fileContent ? state.fileContent.split("\n") : [];
  if (before.length + after.length > MAX_DIFF_LINES) {
    return null;
  }
  const lcs: number[][] = Array.from({ length: before.length + 1 }, () =>
    new Array<number>(after.length + 1).fill(0),
  );
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      lcs[i][j] =
        before[i] === after[j]
          ? lcs[i + 1][j + 1] + 1
          : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      lines.push({
        kind: "context",
        text: before[i],
        oldLine: i + 1,
        newLine: j + 1,
      });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      lines.push({ kind: "removed", text: before[i], oldLine: i + 1 });
      i++;
    } else {
      lines.push({ kind: "added", text: after[j], newLine: j + 1 });
      j++;
    }
  }
  while (i < before.length) {
    lines.push({ kind: "removed", text: before[i], oldLine: i + 1 });
    i++;
  }
  while (j < after.length) {
    lines.push({ kind: "added", text: after[j], newLine: j + 1 });
    j++;
  }
  return lines;
}

export function diffStats(lines: DiffLine[] | null): {
  added: number;
  removed: number;
} {
  if (!lines) {
    return { added: 0, removed: 0 };
  }
  return {
    added: lines.filter((line) => line.kind === "added").length,
    removed: lines.filter((line) => line.kind === "removed").length,
  };
}

export interface DiffSegment {
  changed: boolean;
  start: number;
  lines: DiffLine[];
}

export function segmentDiff(lines: DiffLine[]): DiffSegment[] {
  const segments: DiffSegment[] = [];
  lines.forEach((line, index) => {
    const changed = line.kind !== "context";
    const last = segments.at(-1);
    if (last?.changed === changed) last.lines.push(line);
    else segments.push({ changed, start: index, lines: [line] });
  });
  for (const segment of segments.filter((item) => item.changed)) {
    segment.lines = [
      ...segment.lines.filter((line) => line.kind === "removed"),
      ...segment.lines.filter((line) => line.kind === "added"),
    ];
  }
  return segments;
}

export function rejectSegment(lines: DiffLine[], segment: DiffSegment): string {
  const end = segment.start + segment.lines.length;
  return lines
    .filter((line, index) =>
      index >= segment.start && index < end
        ? line.kind !== "added"
        : line.kind !== "removed",
    )
    .map((line) => line.text)
    .join("\n");
}

export function foldContext(
  { start, lines }: DiffSegment,
  total: number,
  context = 3,
) {
  const head = start === 0 ? 0 : context;
  const tail = start + lines.length === total ? 0 : context;
  if (lines.length <= head + tail + 1) {
    return { head: lines, hidden: [], tail: [] };
  }
  const end = lines.length - tail;
  return {
    head: lines.slice(0, head),
    hidden: lines.slice(head, end),
    tail: lines.slice(end),
  };
}
