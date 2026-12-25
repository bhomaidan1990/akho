import { ToolImpl } from ".";
import { ContextItem } from "../..";
import { pruneStringFromBottom } from "../../llm/countTokens";

export const DEFAULT_GIT_DIFF_LINE_LIMIT = 5000;

function decodeGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('"')) {
    return trimmed;
  }
  const bytes: number[] = [];
  const body = trimmed.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\" && /[0-7]{3}/.test(body.slice(i + 1, i + 4))) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else if (body[i] === "\\" && i + 1 < body.length) {
      bytes.push(body.charCodeAt(++i));
    } else {
      bytes.push(body.charCodeAt(i));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function diffFileNames(diff: string): string[] {
  const names: string[] = [];
  let pendingOld: string | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("--- ")) {
      pendingOld = decodeGitPath(line.slice(4)).replace(/^a\//, "");
    } else if (line.startsWith("+++ ")) {
      const name = decodeGitPath(line.slice(4)).replace(/^b\//, "");
      names.push(name === "/dev/null" ? (pendingOld ?? name) : name);
      pendingOld = undefined;
    }
  }
  if (names.length) {
    return names;
  }
  // Binary diffs have no ---/+++ lines.
  return [...diff.matchAll(/^diff --git a\/(.+?) b\//gm)].map((m) => m[1]);
}

export const viewDiffImpl: ToolImpl = async (args, extras) => {
  const diffs = await extras.ide.getDiff(true);
  // TODO includeUnstaged should be an option

  const deletion = (diff: string) => Number(/^deleted file mode /m.test(diff));
  const combinedDiff = diffs
    .sort((a, b) => deletion(a) - deletion(b))
    .join("\n");

  if (!combinedDiff.trim()) {
    return [
      {
        name: "Diff",
        description: "current Git diff",
        content:
          "No staged or unstaged tracked changes. Git diff does not include untracked files.",
      },
    ];
  }

  const diffLines = combinedDiff.split("\n");

  const lineLimited = diffLines
    .slice(0, DEFAULT_GIT_DIFF_LINE_LIMIT)
    .join("\n");
  const processedDiff = pruneStringFromBottom(
    extras.llm.model,
    Math.floor(extras.llm.contextLength / 2),
    lineLimited,
  );

  const files = [...new Set(diffFileNames(combinedDiff))];
  const truncated = processedDiff !== combinedDiff;
  const header = [
    "Fetched by the view_diff tool from the working tree. The user did not paste this diff.",
    files.length
      ? `${files.length} changed file(s): ${files.join(", ")}`
      : "Changed files could not be listed from the diff headers.",
    "Untracked files are not included in a git diff.",
    truncated
      ? "The diff below is truncated, so this review is partial. Say so plainly and do not claim to have reviewed files whose changes are not shown."
      : "The full tracked diff is shown below.",
  ].join("\n");
  const contextItems: ContextItem[] = [
    {
      name: "Diff summary",
      description: "What the git diff contains",
      content: header,
    },
    {
      name: "Diff",
      description: "The current git diff",
      content: processedDiff,
    },
  ];

  if (processedDiff !== combinedDiff) {
    const limit =
      processedDiff !== lineLimited
        ? "the model's input budget"
        : `${DEFAULT_GIT_DIFF_LINE_LIMIT} lines`;
    contextItems.push({
      name: "Truncation warning",
      description: "",
      content: `The Git diff was truncated because it exceeded ${limit}. Report that the review is partial.`,
    });
  }

  return contextItems;
};
