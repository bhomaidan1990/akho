import { DiffLine } from "..";
import type { ModelCapability } from "@continuedev/shared";

export function isNextEditTest(): boolean {
  const enabled = process.env.NEXT_EDIT_TEST_ENABLED;

  if (enabled === "false") {
    return false;
  }

  if (enabled === "true") {
    return true;
  }

  return false;
}

export function isWhitespaceOnlyDeletion(diffLines: DiffLine[]): boolean {
  return diffLines.every(
    (diff) =>
      diff.type === "old" &&
      (diff.line.trim() === "" || /^\s+$/.test(diff.line)),
  );
}

/**
 * The next-edit template identifier is capability metadata only.
 * A renamed model with the same metadata behaves identically, and a
 * familiar name without metadata grants nothing.
 */
export function nextEditTemplateId(
  capabilities: ModelCapability | undefined,
): string | undefined {
  return capabilities?.nextEdit ? capabilities.nextEditTemplate : undefined;
}
