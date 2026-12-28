import { DiffLine, ILLM } from "../..";
import { generateLines } from "../../diff/util";
import { supportedLanguages } from "../../util/treeSitter";
import { getUriFileExtension } from "@continuedev/shared/util/uri";
import { deterministicApplyLazyEdit } from "./deterministic";
import { lazyApplyPromptForCapabilities, UNCHANGED_CODE } from "./prompts";
import { streamLazyApply } from "./streamLazyApply";
import { applyUnifiedDiff, isUnifiedDiffFormat } from "./unifiedDiffApply";

function canUseInstantApply(filename: string) {
  const fileExtension = getUriFileExtension(filename);
  return supportedLanguages[fileExtension] !== undefined;
}

export async function applyCodeBlock(
  oldFile: string,
  newLazyFile: string,
  filename: string,
  llm: ILLM,
  abortController: AbortController,
): Promise<{
  isInstantApply: boolean;
  diffLinesGenerator: AsyncGenerator<DiffLine>;
}> {
  if (canUseInstantApply(filename)) {
    const diffLines = await deterministicApplyLazyEdit({
      oldFile,
      newLazyFile,
      filename,
      onlyFullFileRewrite: true,
    });

    if (diffLines !== undefined) {
      return {
        isInstantApply: true,
        diffLinesGenerator: generateLines(diffLines!),
      };
    }
  }

  // If the code block is a diff
  if (isUnifiedDiffFormat(newLazyFile)) {
    try {
      const diffLines = applyUnifiedDiff(oldFile, newLazyFile);
      return {
        isInstantApply: true,
        diffLinesGenerator: generateLines(diffLines!),
      };
    } catch (e) {
      console.error("Failed to apply unified diff", e);
    }
  }

  // Capability gate: models without a lazy-apply prompt (unknown or
  // unsupported, including SSH overlay models) fall back to a full-file
  // replacement diff instead of surfacing an app error. The edit the
  // user asked for is preserved; unchanged-code markers cannot be
  // reconstructed without lazy apply, so those lines are dropped only
  // when the rest is a complete replacement.
  if (!lazyApplyPromptForCapabilities(llm.capabilities)) {
    const newLines = newLazyFile
      .split("\n")
      .filter((line) => !line.includes(UNCHANGED_CODE));
    const oldLines = oldFile.split("\n");
    const diffLines: DiffLine[] = [
      ...oldLines
        .filter((line) => !newLines.includes(line))
        .map((line) => ({ type: "old" as const, line })),
      ...newLines.map((line) => ({
        type: (oldLines.includes(line) ? "same" : "new") as DiffLine["type"],
        line,
      })),
    ];
    return {
      isInstantApply: true,
      diffLinesGenerator: generateLines(diffLines),
    };
  }

  return {
    isInstantApply: false,
    diffLinesGenerator: streamLazyApply(
      oldFile,
      filename,
      newLazyFile,
      llm,
      abortController,
    ),
  };
}
