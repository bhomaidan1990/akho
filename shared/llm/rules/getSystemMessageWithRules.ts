import { minimatch } from "minimatch";
import {
  ContextItemWithId,
  RuleMetadata,
  RuleWithSource,
  ToolResultChatMessage,
  UserChatMessage,
} from "../..";
import { renderChatMessage } from "../../util/messageContent";
import { extractContentFromCodeBlock } from "../utils/extractContentFromCodeBlocks";
import { extractPathsFromCodeBlocks } from "../utils/extractPathsFromCodeBlocks";
import { RulePolicies } from "./types";

/**
 * Checks if a path matches any of the provided globs
 * Supports negative patterns with ! prefix
 */
const matchesGlobs = (
  filePath: string,
  globs: string | string[] | undefined,
): boolean => {
  if (!globs) return true;

  // Handle single string glob
  if (typeof globs === "string") {
    if (globs.startsWith("!")) {
      // Negative pattern - return false if it matches
      return !minimatch(filePath, globs.substring(1));
    }
    return minimatch(filePath, globs);
  }

  // Handle array of globs
  if (Array.isArray(globs)) {
    // Split into positive and negative patterns
    const positivePatterns = globs.filter((g) => !g.startsWith("!"));
    const negativePatterns = globs
      .filter((g) => g.startsWith("!"))
      .map((g) => g.substring(1)); // Remove ! prefix

    // If there are no positive patterns, the file matches unless it matches a negative pattern
    if (positivePatterns.length === 0) {
      return !negativePatterns.some((pattern) => minimatch(filePath, pattern));
    }

    // File must match at least one positive pattern AND not match any negative patterns
    return (
      positivePatterns.some((pattern) => minimatch(filePath, pattern)) &&
      !negativePatterns.some((pattern) => minimatch(filePath, pattern))
    );
  }

  return false;
};

/**
 * Checks if file content matches any of the provided regex regex
 *
 * @param fileContent - The content of the file to check
 * @param regex - A single regex pattern string or array of regex pattern strings
 * @returns true if the content matches any pattern (or if no regex is provided), false otherwise
 */
const contentMatchesRegex = (
  fileContent: string,
  regex: string | string[],
): boolean => {
  // Handle single string pattern
  if (typeof regex === "string") {
    try {
      const expression = new RegExp(regex);
      return expression.test(fileContent);
    } catch (e) {
      console.error(`Invalid regex pattern: ${regex}`, e);
      return false;
    }
  }

  // Handle array of regex
  if (Array.isArray(regex)) {
    if (regex.length === 0) return true;

    // Content must match at least one pattern
    return regex.some((pattern) => {
      try {
        const regex = new RegExp(pattern);
        return regex.test(fileContent);
      } catch (e) {
        console.error(`Invalid regex pattern: ${pattern}`, e);
        return false;
      }
    });
  }

  return false;
};

/**
 * Determines if a file path is within a specific directory or its subdirectories
 *
 * @param filePath - The file path to check
 * @param directoryPath - The directory path to check against
 * @returns true if the file is in the directory or subdirectory, false otherwise
 */
const normalizePathSegments = (path: string): string[] => {
  let normalized = path.replace(/\\/g, "/");
  normalized = normalized.replace(/^file:\/\//, "");
  try {
    normalized = decodeURIComponent(normalized);
  } catch {
    // Keep the raw path if it is not valid URI encoding.
  }
  return normalized.split("/").filter((part) => part && part !== ".");
};

const isAbsolutePath = (path: string): boolean =>
  path.startsWith("/") ||
  path.startsWith("file://") ||
  /^[a-zA-Z]:[\\/]/.test(path);

/**
 * Segment-boundary containment: a file is in a directory only when the
 * directory segments are a prefix of the file segments. This prevents
 * sibling leaks such as `src/` matching `src-other/` or a same-named
 * directory elsewhere in the path. When the file path is relative and the
 * directory is absolute, the relative path is treated as workspace-relative
 * and matched against the directory's workspace-relative suffix when the
 * workspace root is known; otherwise it must match the directory's trailing
 * segments exactly as a prefix (documented ambiguity for bare relative
 * paths, which carry no root information).
 */
const isFileInDirectory = (
  filePath: string,
  directoryPath: string,
  workspaceDirectory?: string,
): boolean => {
  const fileSegments = normalizePathSegments(filePath);
  const dirSegments = normalizePathSegments(directoryPath);
  if (dirSegments.length === 0) {
    return false;
  }

  const hasPrefix = (segments: string[], prefix: string[]): boolean =>
    prefix.length <= segments.length &&
    prefix.every((part, i) => segments[i] === part);

  if (isAbsolutePath(filePath) || !isAbsolutePath(directoryPath)) {
    return hasPrefix(fileSegments, dirSegments);
  }

  // Relative file path, absolute directory.
  if (workspaceDirectory) {
    const workspaceSegments = normalizePathSegments(workspaceDirectory);
    if (hasPrefix(dirSegments, workspaceSegments)) {
      const relativeDir = dirSegments.slice(workspaceSegments.length);
      // Workspace-root scope matches any workspace-relative file.
      return relativeDir.length === 0 || hasPrefix(fileSegments, relativeDir);
    }
    return false;
  }
  // Legacy unscoped rules carry no workspace root: a workspace-relative
  // path may match only when it starts with the directory's own name
  // segment. A same-named directory deeper in the path does not match.
  // Scoped rules (scopeWorkspaceDirectory set) never take this path.
  return fileSegments[0] === dirSegments[dirSegments.length - 1];
};

/** Depth of a rule's scope for ancestor-to-descendant ordering. */
const ruleScopeDepth = (rule: RuleWithSource): number => {
  return rule.scopeDirectory
    ? normalizePathSegments(rule.scopeDirectory).length
    : -1;
};

/**
 * Checks if a rule is a root-level rule (.continue directory or no file path)
 */
const isRootLevelRule = (rule: RuleWithSource): boolean => {
  return !rule.sourceFile || rule.sourceFile.includes(".continue/"); // sourceFile path is absolute - hence we need to check for it in between
};

/**
 * Determines if a rule should be considered global and always applied
 * This includes rules with alwaysApply: true OR root-level rules with no globs
 */
const isGlobalRule = (rule: RuleWithSource): boolean => {
  // Rules with alwaysApply: true are always global
  if (rule.alwaysApply === true) {
    return true;
  }

  // Root-level rules with no globs or regex are implicitly global
  if (
    isRootLevelRule(rule) &&
    !rule.globs &&
    !rule.regex &&
    rule.alwaysApply !== false
  ) {
    return true;
  }

  return false;
};

const checkGlobsAndRegex = ({
  rule,
  filePaths,
  fileContents,
}: {
  rule: RuleWithSource;
  filePaths: string[];
  fileContents: Record<string, string>;
}) => {
  const matchingFiles = rule.globs
    ? filePaths.filter((filePath) => {
        if (rule.scopeWorkspaceDirectory && isAbsolutePath(filePath)) {
          const root = normalizePathSegments(rule.scopeWorkspaceDirectory);
          const relativePath = normalizePathSegments(filePath)
            .slice(root.length)
            .join("/");
          return matchesGlobs(relativePath, rule.globs);
        }
        return matchesGlobs(filePath, rule.globs);
      })
    : filePaths;

  // If no files match the globs, don't apply the rule
  if (matchingFiles.length === 0) {
    return false;
  }

  // Now check for pattern matches in file contents if regex are specified
  if (rule.regex) {
    // Check if any of the matching files also match the content regex
    return matchingFiles.some((filePath) => {
      const content = fileContents[filePath];
      // If we don't have the content, we can't check regex
      if (!content) return false;
      return contentMatchesRegex(content, rule.regex!);
    });
  }

  // If we have no regex or if we couldn't check regex (no content),
  // just go with the glob matches
  return matchingFiles.length > 0;
};

/**
 * Determines if a rule should be applied based on its properties and file matching
 *
 * @param rule - The rule to check
 * @param filePaths - Array of file paths to check against the rule's globs
 * @param fileContents - Map of file paths to their contents for pattern matching
 * @param rulePolicies - Optional policies that can override normal rule behavior
 * @returns true if the rule should be applied, false otherwise
 */
export const shouldApplyRule = (
  rule: RuleWithSource,
  filePaths: string[],
  rulePolicies: RulePolicies = {},
  fileContents: Record<string, string> = {},
): boolean => {
  const policy =
    (rule.scopeDirectory && rule.sourceFile
      ? rulePolicies[rule.sourceFile]
      : undefined) ?? rulePolicies[rule.name || ""];

  // Never apply if policy is "off". Runtime policy/security always wins
  // over instruction-file content.
  if (policy === "off") {
    return false;
  }

  // Scoped rules (e.g. AGENTS.md) only apply inside their directory
  // subtree. With no target files, only an always-apply scoped rule
  // (single-root workspace root) applies.
  if (rule.scopeDirectory) {
    if (filePaths.length === 0) {
      return rule.alwaysApply === true;
    }
    const filesInScope = filePaths.filter(
      (filePath) =>
        (!rule.scopeRequiresAbsolutePath || isAbsolutePath(filePath)) &&
        isFileInDirectory(
          filePath,
          rule.scopeDirectory!,
          rule.scopeWorkspaceDirectory,
        ),
    );
    if (filesInScope.length === 0) {
      return false;
    }
    return checkGlobsAndRegex({
      filePaths: filesInScope,
      fileContents,
      rule,
    });
  }

  // If it's a global rule, always apply it regardless of file paths
  if (isGlobalRule(rule)) {
    return true;
  }

  // If there are no file paths to check and we've made it here:
  // - We've already handled global rules above
  // - Don't apply other rules since we have no files to match against
  if (filePaths.length === 0) {
    return false;
  }

  // Check if this is a root-level rule (in .continue directory or no file path)
  const isRootRule = isRootLevelRule(rule);

  // For non-root rules, we need to check if any files are in the rule's directory
  if (!isRootRule && rule.sourceFile) {
    const ruleDirectory = rule.sourceFile;
    const lastSlashIndex = ruleDirectory.lastIndexOf("/");
    const ruleDirPath =
      lastSlashIndex !== -1 ? ruleDirectory.substring(0, lastSlashIndex) : "";

    // Filter to only files in this directory or its subdirectories
    const filesInRuleDirectory = filePaths.filter((filePath) =>
      isFileInDirectory(filePath, ruleDirPath),
    );

    return checkGlobsAndRegex({
      filePaths: filesInRuleDirectory,
      fileContents,
      rule,
    });
  }

  // If alwaysApply is explicitly false, we need to check globs and/or regex
  if (
    rule.alwaysApply === false &&
    rule.globs === undefined &&
    rule.regex === undefined
  ) {
    return false;
  }

  return checkGlobsAndRegex({
    filePaths,
    fileContents,
    rule,
  });
};

/**
 * Filters rules that apply to the given message and/or context items
 *
 * @param userMessage - The user or tool message to check for file paths in code blocks
 * @param rules - The list of rules to filter
 * @param contextItems - Context items to check for file paths
 * @returns List of applicable rules
 */
export const getApplicableRules = (
  userMessage: UserChatMessage | ToolResultChatMessage | undefined,
  rules: RuleWithSource[],
  contextItems: Pick<ContextItemWithId, "uri" | "content">[],
  rulePolicies: RulePolicies = {},
): RuleWithSource[] => {
  // Get file paths from message and context for rule matching
  const filePathsFromMessage = userMessage
    ? extractPathsFromCodeBlocks(renderChatMessage(userMessage))
    : [];

  // Extract file paths from context items
  const filePathsFromContextItems = contextItems
    .filter((item) => item.uri?.type === "file" && item.uri?.value)
    .map((item) => item.uri!.value);

  // Combine file paths from both sources
  const allFilePaths = [...filePathsFromMessage, ...filePathsFromContextItems];
  const scopedFilePaths = filePathsFromContextItems.length
    ? filePathsFromContextItems
    : filePathsFromMessage;

  // Create a map of file paths to their contents for pattern matching
  const fileContents: Record<string, string> = {};

  // Extract contents from context items with file URIs
  contextItems.forEach((item) => {
    if (item.uri?.type === "file" && item.uri?.value) {
      fileContents[item.uri.value] = item.content;
    }
  });

  // Extract contents from code blocks in the message for paths that don't have content yet
  if (userMessage) {
    const messageContent = renderChatMessage(userMessage);
    filePathsFromMessage.forEach((path) => {
      // Only extract content if we don't already have it from context items
      if (!fileContents[path]) {
        const blockContent = extractContentFromCodeBlock(messageContent, path);
        if (blockContent) {
          fileContents[path] = blockContent;
        }
      }
    });
  }

  // Apply shouldApplyRule to all rules - this will handle global rules, rule policies,
  // and path matching in a consistent way
  const applicableRules = rules.filter((rule) =>
    shouldApplyRule(
      rule,
      rule.scopeDirectory ? scopedFilePaths : allFilePaths,
      rulePolicies,
      fileContents,
    ),
  );

  // Deterministic ancestor-to-descendant order: unscoped/global rules
  // first, then shallower scopes before deeper scopes, so descendant
  // instructions are read last (most specific wins on conflict).
  return applicableRules.sort((a, b) => {
    const depthDiff = ruleScopeDepth(a) - ruleScopeDepth(b);
    if (depthDiff !== 0 || !a.scopeDirectory) {
      return depthDiff;
    }
    return (a.sourceFile ?? "").localeCompare(b.sourceFile ?? "");
  });
};

export function getRuleId(rule: RuleMetadata): string {
  return rule.slug ?? rule.sourceFile ?? rule.name ?? rule.source;
}

export const getSystemMessageWithRules = ({
  baseSystemMessage,
  userMessage,
  availableRules,
  contextItems,
  rulePolicies = {},
}: {
  baseSystemMessage?: string;
  userMessage: UserChatMessage | ToolResultChatMessage | undefined;
  availableRules: RuleWithSource[];
  contextItems: Pick<ContextItemWithId, "uri" | "content">[];
  rulePolicies?: RulePolicies;
}): {
  systemMessage: string;
  appliedRules: RuleMetadata[];
} => {
  const appliedRules = getApplicableRules(
    userMessage,
    availableRules,
    contextItems,
    rulePolicies,
  );
  let systemMessage = baseSystemMessage ?? "";

  for (const rule of appliedRules) {
    if (systemMessage) {
      systemMessage += "\n\n";
    }
    systemMessage += rule.rule;
  }

  const ruleMetadata = appliedRules.map(({ rule, ...rest }) => rest);

  return {
    systemMessage,
    appliedRules: ruleMetadata,
  };
};
