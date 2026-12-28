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
